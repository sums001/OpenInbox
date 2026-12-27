// OAuth 2.0 / OIDC service: provider configuration, PKCE (S256) + state, discovery, and token exchange.
import type { Env } from '../env';
import type { AppSettings } from '../db/settings';
import { all, first, run } from '../db/db';
import { decrypt, encrypt, fromBase64Url, randomToken, sha256Hex, toBase64Url } from '../lib/crypto';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { detectOAuthBrand, isLocalHttpHost, isSafeOAuthEndpointUrl, type OAuthBrand } from '../../shared/oauth';
import type { UserRow } from './users';

const STATE_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
const DISCOVERY_MAX_ENTRIES = 50;
const INVITE_TTL_MS = 7 * 86_400_000;
export const OAUTH_REAUTH_TTL_MS = 5 * 60_000;

export interface OAuthProviderRow {
  id: number;
  name: string;
  enabled: number;
  client_id: string;
  client_secret: string;
  issuer_url: string | null;
  authorization_url: string | null;
  token_url: string | null;
  userinfo_url: string | null;
  scopes: string;
  created_at: number;
  updated_at: number;
}

export interface OAuthStateRow {
  state: string;
  provider_id: number;
  user_id: number | null;
  session_id: string | null;
  invite_id: number | null;
  intent: 'login' | 'link' | 'invite' | 'reauth';
  code_verifier: string;
  redirect_uri: string;
  next_path: string | null;
  created_at: number;
  expires_at: number;
}

export interface OAuthIdentity {
  providerUserId: string;
  email: string | null;
  displayName: string | null;
}

export interface OAuthProviderInput {
  name: string;
  enabled: boolean;
  clientId: string;
  clientSecret?: string;
  issuerUrl?: string | null;
  authorizationUrl?: string | null;
  tokenUrl?: string | null;
  userinfoUrl?: string | null;
  scopes: string;
}

interface DiscoveryDoc {
  authorization_endpoint?: string;
  token_endpoint?: string;
  userinfo_endpoint?: string;
}

interface ResolvedEndpoints {
  authorizationUrl: string;
  tokenUrl: string;
  userinfoUrl: string | null;
}

const discoveryCache = new Map<string, { at: number; doc: DiscoveryDoc }>();

export function oauthCallbackUrl(reqUrl: string, appUrl?: string | null): string {
  const base = (appUrl?.replace(/\/+$/, '') || new URL(reqUrl).origin);
  return `${base}/api/auth/oauth/callback`;
}

function assertSafeEndpoint(url: string, label: string, allowLocalHttp: boolean): string {
  if (!isSafeOAuthEndpointUrl(url, allowLocalHttp)) {
    throw new HttpError(502, 'oauth_invalid_endpoint', `OAuth provider ${label} must be a public HTTPS URL.`);
  }
  return new URL(url).toString();
}

async function fetchDiscovery(issuerUrl: string, allowLocalHttp: boolean): Promise<DiscoveryDoc> {
  const normalized = issuerUrl.replace(/\/+$/, '');
  const cached = discoveryCache.get(normalized);
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.doc;

  const url = assertSafeEndpoint(`${normalized}/.well-known/openid-configuration`, 'discovery URL', allowLocalHttp);
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'OpenInbox' },
    redirect: 'manual',
  });
  if (!res.ok) {
    throw new HttpError(502, 'oauth_discovery_failed', `Failed to load OIDC discovery document (${res.status}) from ${normalized}.`);
  }
  const doc = (await res.json()) as DiscoveryDoc;
  if (discoveryCache.size >= DISCOVERY_MAX_ENTRIES) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest !== undefined) discoveryCache.delete(oldest);
  }
  discoveryCache.set(normalized, { at: Date.now(), doc });
  return doc;
}

async function resolveEndpoints(provider: OAuthProviderRow, allowLocalHttp: boolean): Promise<ResolvedEndpoints> {
  let authorizationUrl = provider.authorization_url?.trim() || '';
  let tokenUrl = provider.token_url?.trim() || '';
  let userinfoUrl = provider.userinfo_url?.trim() || '';

  if (provider.issuer_url && (!authorizationUrl || !tokenUrl || !userinfoUrl)) {
    const doc = await fetchDiscovery(provider.issuer_url, allowLocalHttp);
    authorizationUrl ||= doc.authorization_endpoint ?? '';
    tokenUrl ||= doc.token_endpoint ?? '';
    userinfoUrl ||= doc.userinfo_endpoint ?? '';
  }

  if (!authorizationUrl || !tokenUrl) {
    throw new HttpError(502, 'oauth_missing_endpoints', 'OAuth provider is missing authorization or token endpoint.');
  }

  return {
    authorizationUrl: assertSafeEndpoint(authorizationUrl, 'authorization URL', allowLocalHttp),
    tokenUrl: assertSafeEndpoint(tokenUrl, 'token URL', allowLocalHttp),
    userinfoUrl: userinfoUrl ? assertSafeEndpoint(userinfoUrl, 'userinfo URL', allowLocalHttp) : null,
  };
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

export async function consumeOAuthState(db: D1Database, state: string): Promise<OAuthStateRow | null> {
  if (!state) return null;
  const now = Date.now();
  const row = await first<OAuthStateRow>(
    db,
    'SELECT * FROM oauth_states WHERE state = ? AND expires_at >= ?',
    state,
    now,
  );
  if (!row) return null;
  const res = await run(db, 'DELETE FROM oauth_states WHERE state = ?', state);
  return res.meta.changes > 0 ? row : null;
}

export async function beginOAuthFlow(
  db: D1Database,
  providerId: number,
  opts: {
    intent: 'login' | 'link' | 'invite' | 'reauth';
    userId: number | null;
    sessionId?: string | null;
    inviteId?: number | null;
    reqUrl: string;
    nextPath?: string | null;
  },
): Promise<{ url: string }> {
  const provider = await first<OAuthProviderRow>(
    db,
    'SELECT * FROM oauth_providers WHERE id = ? AND enabled = 1',
    providerId,
  );
  if (!provider) throw notFound('OAuth provider not found or disabled.');

  const allowLocalHttp = isLocalHttpHost(opts.reqUrl);
  const endpoints = await resolveEndpoints(provider, allowLocalHttp);
  const state = randomToken(24);
  const codeVerifier = randomToken(32);
  const codeChallenge = await pkceChallenge(codeVerifier);
  // Always use the request origin so the callback returns to the host holding the session cookie.
  const redirectUri = `${new URL(opts.reqUrl).origin}/api/auth/oauth/callback`;
  const now = Date.now();

  await db.batch([
    db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').bind(now),
    db
      .prepare(
        'INSERT INTO oauth_states (state, provider_id, user_id, session_id, invite_id, intent, code_verifier, redirect_uri, next_path, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        state,
        provider.id,
        opts.userId,
        opts.sessionId ?? null,
        opts.inviteId ?? null,
        opts.intent,
        codeVerifier,
        redirectUri,
        opts.nextPath ?? null,
        now,
        now + STATE_TTL_MS,
      ),
  ]);

  const authUrl = new URL(endpoints.authorizationUrl);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', provider.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', provider.scopes.trim().replace(/\s+/g, ' ') || 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return { url: authUrl.toString() };
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[1]) return {};
  try {
    const json = new TextDecoder().decode(fromBase64Url(parts[1]));
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const t = value.trim();
    return t ? t : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

async function fetchGitHubPrimaryEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'OpenInbox',
      },
    });
    if (!res.ok) return null;
    const emails = (await res.json()) as { email?: string; primary?: boolean; verified?: boolean }[];
    if (!Array.isArray(emails)) return null;
    const pick =
      emails.find((e) => e.primary && e.verified) ??
      emails.find((e) => e.primary) ??
      emails.find((e) => e.verified) ??
      emails[0];
    return asNonEmptyString(pick?.email);
  } catch {
    return null;
  }
}

export async function completeOAuthCallback(
  env: Env,
  code: string,
  state: string,
  reqUrl?: string,
): Promise<{ stateRow: OAuthStateRow; provider: OAuthProviderRow; identity: OAuthIdentity }> {
  const stateRow = await consumeOAuthState(env.DB, state);
  if (!stateRow) {
    throw badRequest('Your sign-in session expired or was invalid. Please try again.', 'invalid_state');
  }

  const provider = await first<OAuthProviderRow>(
    env.DB,
    'SELECT * FROM oauth_providers WHERE id = ? AND enabled = 1',
    stateRow.provider_id,
  );
  if (!provider) {
    throw badRequest('This OAuth provider is no longer enabled.', 'provider_disabled');
  }

  const allowLocalHttp = isLocalHttpHost(reqUrl ?? stateRow.redirect_uri);
  const endpoints = await resolveEndpoints(provider, allowLocalHttp);
  const clientSecret = await decrypt(env, provider.client_secret);

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: stateRow.redirect_uri,
    client_id: provider.client_id,
    client_secret: clientSecret,
    code_verifier: stateRow.code_verifier,
  });

  const tokenRes = await fetch(endpoints.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': 'OpenInbox',
    },
    body: form.toString(),
    redirect: 'manual',
  });

  if (!tokenRes.ok) {
    throw new HttpError(502, 'oauth_token_failed', `Could not exchange authorization code (${tokenRes.status}).`);
  }

  const tokenBody = (await tokenRes.json()) as {
    access_token?: string;
    id_token?: string;
    error?: string;
    error_description?: string;
  };
  if (tokenBody.error) {
    throw badRequest(tokenBody.error_description || `OAuth error: ${tokenBody.error}`, 'oauth_error');
  }

  const idClaims = tokenBody.id_token ? decodeJwtPayload(tokenBody.id_token) : {};
  let userinfo: Record<string, unknown> = {};
  const brand = detectOAuthBrand({
    name: provider.name,
    issuerUrl: provider.issuer_url,
    authorizationUrl: provider.authorization_url,
  });

  const userinfoUrl = endpoints.userinfoUrl ?? (brand === 'github' ? 'https://api.github.com/user' : null);
  if (userinfoUrl && tokenBody.access_token) {
    const uRes = await fetch(userinfoUrl, {
      headers: {
        Authorization: `Bearer ${tokenBody.access_token}`,
        Accept: 'application/json',
        'User-Agent': 'OpenInbox',
      },
      redirect: 'manual',
    });
    if (!uRes.ok) {
      throw new HttpError(502, 'oauth_userinfo_failed', `Could not fetch profile from OAuth provider (${uRes.status}).`);
    }
    const parsed = await uRes.json();
    if (parsed && typeof parsed === 'object') userinfo = parsed as Record<string, unknown>;
  }

  // Validate basic OIDC claims whenever falling back to id_token without a userinfo response.
  const hasUserinfoSub = !!(asNonEmptyString(userinfo.sub) ?? asNonEmptyString(userinfo.id));
  if (!hasUserinfoSub && tokenBody.id_token) {
    const aud = idClaims.aud;
    const audOk = typeof aud === 'string' ? aud === provider.client_id : Array.isArray(aud) && aud.includes(provider.client_id);
    if (!audOk) {
      throw new HttpError(502, 'oauth_invalid_token', 'OAuth provider returned an ID token for a different client.');
    }
    if (typeof idClaims.exp === 'number' && idClaims.exp * 1000 < Date.now() - 60_000) {
      throw new HttpError(502, 'oauth_invalid_token', 'OAuth provider returned an expired ID token.');
    }
    if (provider.issuer_url && typeof idClaims.iss === 'string') {
      const expectedIss = provider.issuer_url.replace(/\/+$/, '');
      if (idClaims.iss.replace(/\/+$/, '') !== expectedIss) {
        throw new HttpError(502, 'oauth_invalid_token', 'OAuth provider returned an ID token with an unexpected issuer.');
      }
    }
  }

  const providerUserId =
    asNonEmptyString(userinfo.sub) ??
    asNonEmptyString(userinfo.id) ??
    asNonEmptyString(idClaims.sub);

  if (!providerUserId) {
    throw new HttpError(502, 'oauth_missing_subject', 'OAuth provider did not return a user identifier.');
  }

  let email = asNonEmptyString(userinfo.email) ?? asNonEmptyString(idClaims.email);
  if (!email && brand === 'github' && tokenBody.access_token) {
    email = await fetchGitHubPrimaryEmail(tokenBody.access_token);
  }

  const displayName =
    asNonEmptyString(userinfo.name) ??
    asNonEmptyString(userinfo.preferred_username) ??
    asNonEmptyString(userinfo.global_name) ??
    asNonEmptyString(userinfo.username) ??
    asNonEmptyString(userinfo.login) ??
    asNonEmptyString(idClaims.name) ??
    asNonEmptyString(idClaims.preferred_username);

  return {
    stateRow,
    provider,
    identity: { providerUserId, email, displayName },
  };
}

// Admin CRUD ---------------------------------------------------------------------------------------

export interface AdminOAuthProviderSummary {
  id: number;
  name: string;
  brand: OAuthBrand;
  enabled: boolean;
  clientId: string;
  hasClientSecret: boolean;
  issuerUrl: string | null;
  authorizationUrl: string | null;
  tokenUrl: string | null;
  userinfoUrl: string | null;
  scopes: string;
  linkedAccounts: number;
  createdAt: number;
  updatedAt: number;
}

export async function listAdminOAuthProviders(db: D1Database): Promise<AdminOAuthProviderSummary[]> {
  const rows = await all<OAuthProviderRow & { linked_accounts: number }>(
    db,
    `SELECT p.*, (SELECT COUNT(*) FROM oauth_accounts a WHERE a.provider_id = p.id) AS linked_accounts
       FROM oauth_providers p
      ORDER BY p.created_at ASC`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    brand: detectOAuthBrand({ name: r.name, issuerUrl: r.issuer_url, authorizationUrl: r.authorization_url }),
    enabled: !!r.enabled,
    clientId: r.client_id,
    hasClientSecret: !!r.client_secret,
    issuerUrl: r.issuer_url,
    authorizationUrl: r.authorization_url,
    tokenUrl: r.token_url,
    userinfoUrl: r.userinfo_url,
    scopes: r.scopes,
    linkedAccounts: r.linked_accounts ?? 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

function assertConfigUrlsSafe(input: OAuthProviderInput, allowLocalHttp: boolean): void {
  const fields: [string | null | undefined, string][] = [
    [input.issuerUrl, 'issuer URL'],
    [input.authorizationUrl, 'authorization URL'],
    [input.tokenUrl, 'token URL'],
    [input.userinfoUrl, 'userinfo URL'],
  ];
  for (const [val, label] of fields) {
    if (val && !isSafeOAuthEndpointUrl(val, allowLocalHttp)) {
      throw badRequest(`The ${label} must be a public HTTPS URL.`, 'invalid_endpoint');
    }
  }
}

export async function createOAuthProvider(env: Env, input: OAuthProviderInput, reqUrl?: string): Promise<{ id: number }> {
  assertConfigUrlsSafe(input, reqUrl ? isLocalHttpHost(reqUrl) : false);
  const secret = input.clientSecret?.trim();
  if (!secret) throw badRequest('Enter the Client Secret.', 'missing_secret');
  const id = newId();
  const now = Date.now();
  await run(
    env.DB,
    `INSERT INTO oauth_providers (id, name, enabled, client_id, client_secret, issuer_url, authorization_url, token_url, userinfo_url, scopes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.name.trim(),
    input.enabled ? 1 : 0,
    input.clientId.trim(),
    await encrypt(env, secret),
    input.issuerUrl ?? null,
    input.authorizationUrl ?? null,
    input.tokenUrl ?? null,
    input.userinfoUrl ?? null,
    input.scopes.trim() || 'openid profile email',
    now,
    now,
  );
  return { id };
}

export async function updateOAuthProvider(
  env: Env,
  settings: AppSettings,
  id: number,
  input: OAuthProviderInput,
  reqUrl?: string,
): Promise<void> {
  assertConfigUrlsSafe(input, reqUrl ? isLocalHttpHost(reqUrl) : false);
  const existing = await first<OAuthProviderRow>(env.DB, 'SELECT * FROM oauth_providers WHERE id = ?', id);
  if (!existing) throw notFound('OAuth provider not found.');

  if (existing.enabled && !input.enabled && settings.oauthOnly === 'on') {
    const enabledCount = await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM oauth_providers WHERE enabled = 1');
    if ((enabledCount?.n ?? 0) <= 1) {
      throw badRequest('Turn off "Enforce OAuth-only login" before disabling the last enabled OAuth provider.', 'last_provider');
    }
  }

  const secretEnc = input.clientSecret?.trim()
    ? await encrypt(env, input.clientSecret.trim())
    : existing.client_secret;

  await run(
    env.DB,
    `UPDATE oauth_providers
        SET name = ?, enabled = ?, client_id = ?, client_secret = ?, issuer_url = ?, authorization_url = ?, token_url = ?, userinfo_url = ?, scopes = ?, updated_at = ?
      WHERE id = ?`,
    input.name.trim(),
    input.enabled ? 1 : 0,
    input.clientId.trim(),
    secretEnc,
    input.issuerUrl ?? null,
    input.authorizationUrl ?? null,
    input.tokenUrl ?? null,
    input.userinfoUrl ?? null,
    input.scopes.trim() || 'openid profile email',
    Date.now(),
    id,
  );
}

export async function deleteOAuthProvider(db: D1Database, settings: AppSettings, id: number): Promise<string> {
  const existing = await first<Pick<OAuthProviderRow, 'id' | 'name' | 'enabled'>>(
    db,
    'SELECT id, name, enabled FROM oauth_providers WHERE id = ?',
    id,
  );
  if (!existing) throw notFound('OAuth provider not found.');

  if (existing.enabled && settings.oauthOnly === 'on') {
    const enabledCount = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM oauth_providers WHERE enabled = 1');
    if ((enabledCount?.n ?? 0) <= 1) {
      throw badRequest('Turn off "Enforce OAuth-only login" before deleting the last enabled OAuth provider.', 'last_provider');
    }
  }

  await run(db, 'DELETE FROM oauth_providers WHERE id = ?', id);
  return existing.name;
}

// Public config & user account linking -------------------------------------------------------------

export async function listPublicOAuthConfig(db: D1Database, settings: AppSettings) {
  const rows = await all<Pick<OAuthProviderRow, 'id' | 'name' | 'issuer_url' | 'authorization_url'>>(
    db,
    'SELECT id, name, issuer_url, authorization_url FROM oauth_providers WHERE enabled = 1 ORDER BY created_at ASC',
  );
  return {
    oauthOnly: settings.oauthOnly === 'on',
    providers: rows.map((r) => ({
      id: r.id,
      name: r.name,
      brand: detectOAuthBrand({ name: r.name, issuerUrl: r.issuer_url, authorizationUrl: r.authorization_url }),
    })),
  };
}

export interface UserOAuthProviderSummary {
  id: number;
  name: string;
  brand: OAuthBrand;
  enabled: boolean;
  linked: {
    email: string | null;
    displayName: string | null;
    createdAt: number;
    lastUsedAt: number | null;
  } | null;
}

export async function listUserOAuthStatuses(db: D1Database, userId: number): Promise<UserOAuthProviderSummary[]> {
  const rows = await all<
    Pick<OAuthProviderRow, 'id' | 'name' | 'enabled' | 'issuer_url' | 'authorization_url'> & {
      link_id: number | null;
      link_email: string | null;
      link_display_name: string | null;
      link_created_at: number | null;
      link_last_used_at: number | null;
    }
  >(
    db,
    `SELECT p.id, p.name, p.enabled, p.issuer_url, p.authorization_url,
            a.id AS link_id, a.email AS link_email, a.display_name AS link_display_name,
            a.created_at AS link_created_at, a.last_used_at AS link_last_used_at
       FROM oauth_providers p
       LEFT JOIN oauth_accounts a ON a.provider_id = p.id AND a.user_id = ?
      WHERE p.enabled = 1 OR a.id IS NOT NULL
      ORDER BY p.created_at ASC`,
    userId,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    brand: detectOAuthBrand({ name: r.name, issuerUrl: r.issuer_url, authorizationUrl: r.authorization_url }),
    enabled: !!r.enabled,
    linked: r.link_id !== null
      ? {
          email: r.link_email,
          displayName: r.link_display_name,
          createdAt: r.link_created_at ?? 0,
          lastUsedAt: r.link_last_used_at,
        }
      : null,
  }));
}

export async function linkOAuthAccount(
  db: D1Database,
  userId: number,
  providerId: number,
  identity: OAuthIdentity,
): Promise<void> {
  const existing = await first<{ user_id: number }>(
    db,
    'SELECT user_id FROM oauth_accounts WHERE provider_id = ? AND provider_user_id = ?',
    providerId,
    identity.providerUserId,
  );
  if (existing && existing.user_id !== userId) {
    throw conflict('This external account is already linked to another OpenInbox user.', 'oauth_already_linked');
  }
  const now = Date.now();
  await run(
    db,
    `INSERT INTO oauth_accounts (id, user_id, provider_id, provider_user_id, email, display_name, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, provider_id) DO UPDATE SET
       provider_user_id = excluded.provider_user_id,
       email = excluded.email,
       display_name = excluded.display_name,
       last_used_at = excluded.last_used_at`,
    newId(),
    userId,
    providerId,
    identity.providerUserId,
    identity.email,
    identity.displayName,
    now,
    now,
  );
}

export async function unlinkOAuthAccount(db: D1Database, userId: number, providerId: number): Promise<void> {
  const target = await first<{ id: number }>(
    db,
    'SELECT id FROM oauth_accounts WHERE user_id = ? AND provider_id = ?',
    userId,
    providerId,
  );
  if (!target) throw notFound('Linked OAuth account not found.');

  const policy = await first<{ oauth_only: number; n: number; active_n: number }>(
    db,
    `SELECT u.oauth_only,
            (SELECT COUNT(*) FROM oauth_accounts a WHERE a.user_id = u.id) AS n,
            (SELECT COUNT(*) FROM oauth_accounts a JOIN oauth_providers p ON p.id = a.provider_id WHERE a.user_id = u.id AND p.enabled = 1 AND a.provider_id != ?) AS active_n
       FROM users u
      WHERE u.id = ?`,
    providerId,
    userId,
  );
  if (policy?.oauth_only && (policy.n <= 1 || policy.active_n === 0)) {
    throw badRequest('Turn off OAuth-only login before unlinking your last active OAuth account.', 'last_oauth_account');
  }

  await run(db, 'DELETE FROM oauth_accounts WHERE id = ? AND user_id = ?', target.id, userId);
}

export async function setUserOAuthOnly(db: D1Database, userId: number, enabled: boolean): Promise<void> {
  if (enabled) {
    const linked = await first<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n
         FROM oauth_accounts a
         JOIN oauth_providers p ON p.id = a.provider_id
        WHERE a.user_id = ? AND p.enabled = 1`,
      userId,
    );
    if ((linked?.n ?? 0) === 0) {
      throw badRequest('Link at least one enabled OAuth account before enabling OAuth-only login.', 'no_linked_oauth');
    }
  }
  await run(db, 'UPDATE users SET oauth_only = ? WHERE id = ?', enabled ? 1 : 0, userId);
}

export async function assertAdminCanEnforceOAuthOnly(db: D1Database, adminUserId: number): Promise<void> {
  const enabledProviders = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM oauth_providers WHERE enabled = 1');
  if ((enabledProviders?.n ?? 0) === 0) {
    throw badRequest('Enable at least one OAuth provider before enforcing OAuth-only login.', 'no_oauth_providers');
  }
  const adminLinked = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n
       FROM oauth_accounts a
       JOIN oauth_providers p ON p.id = a.provider_id
      WHERE a.user_id = ? AND p.enabled = 1`,
    adminUserId,
  );
  if ((adminLinked?.n ?? 0) === 0) {
    throw badRequest(
      'Link your own account to an enabled OAuth provider in Settings → Security before enforcing OAuth-only login, so you do not lock yourself out.',
      'admin_not_linked',
    );
  }
}

// One-time OAuth invite links ----------------------------------------------------------------------

export interface OAuthInviteRecord {
  inviteId: number;
  userId: number;
  email: string;
  name: string;
  expiresAt: number;
}

interface InviteJoinRow {
  invite_id: number;
  user_id: number;
  expires_at: number;
  used_at: number | null;
  email: string;
  name: string;
  status: 'active' | 'disabled';
}

export async function hasEnabledOAuthProviders(db: D1Database): Promise<boolean> {
  const row = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM oauth_providers WHERE enabled = 1');
  return (row?.n ?? 0) > 0;
}

export async function createOAuthInviteStatements(
  db: D1Database,
  userId: number,
  createdBy: number,
): Promise<{ statements: D1PreparedStatement[]; token: string; expiresAt: number }> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + INVITE_TTL_MS;
  return {
    token,
    expiresAt,
    statements: [
      db.prepare('DELETE FROM oauth_invites WHERE user_id = ? AND used_at IS NULL').bind(userId),
      db
        .prepare('INSERT INTO oauth_invites (id, user_id, token_hash, created_by, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
        .bind(newId(), userId, tokenHash, createdBy, expiresAt, now),
    ],
  };
}

export async function createOAuthInvite(
  db: D1Database,
  userId: number,
  createdBy: number,
): Promise<{ token: string; expiresAt: number }> {
  const { statements, token, expiresAt } = await createOAuthInviteStatements(db, userId, createdBy);
  await db.batch(statements);
  return { token, expiresAt };
}

function assertInviteValid(row: InviteJoinRow | null): OAuthInviteRecord {
  if (!row) throw notFound('This invite link is not valid.', 'invalid_invite');
  if (row.used_at !== null) throw badRequest('This invite link has already been used. Sign in normally instead.', 'invite_used');
  if (row.expires_at < Date.now()) throw badRequest('This invite link has expired. Ask an admin for a new one.', 'invite_expired');
  if (row.status !== 'active') throw new HttpError(403, 'disabled', 'This account is disabled. Ask an admin.');
  return {
    inviteId: row.invite_id,
    userId: row.user_id,
    email: row.email,
    name: row.name,
    expiresAt: row.expires_at,
  };
}

export async function validateOAuthInvite(db: D1Database, rawToken: string): Promise<OAuthInviteRecord> {
  const trimmed = rawToken.trim();
  if (trimmed.length < 20 || trimmed.length > 120) {
    throw notFound('This invite link is not valid.', 'invalid_invite');
  }
  const tokenHash = await sha256Hex(trimmed);
  const row = await first<InviteJoinRow>(
    db,
    `SELECT i.id AS invite_id, i.user_id, i.expires_at, i.used_at, u.email, u.name, u.status
       FROM oauth_invites i
       JOIN users u ON u.id = i.user_id
      WHERE i.token_hash = ?`,
    tokenHash,
  );
  return assertInviteValid(row);
}

export async function validateOAuthInviteById(db: D1Database, inviteId: number): Promise<OAuthInviteRecord> {
  const row = await first<InviteJoinRow>(
    db,
    `SELECT i.id AS invite_id, i.user_id, i.expires_at, i.used_at, u.email, u.name, u.status
       FROM oauth_invites i
       JOIN users u ON u.id = i.user_id
      WHERE i.id = ?`,
    inviteId,
  );
  return assertInviteValid(row);
}

export async function consumeOAuthInvite(db: D1Database, inviteId: number): Promise<UserRow> {
  const invite = await validateOAuthInviteById(db, inviteId);
  const now = Date.now();
  const res = await run(
    db,
    'UPDATE oauth_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at >= ?',
    now,
    inviteId,
    now,
  );
  if (res.meta.changes === 0) {
    throw badRequest('This invite link has already been used or expired.', 'invite_used');
  }
  const user = await first<UserRow>(db, 'SELECT * FROM users WHERE id = ?', invite.userId);
  if (!user || user.status !== 'active') {
    throw new HttpError(403, 'disabled', 'This account is disabled. Ask an admin.');
  }
  return user;
}

export async function assertProviderLinkedToUser(db: D1Database, userId: number, providerId: number): Promise<void> {
  const row = await first<{ id: number }>(
    db,
    `SELECT a.id
       FROM oauth_accounts a
       JOIN oauth_providers p ON p.id = a.provider_id
      WHERE a.user_id = ? AND a.provider_id = ? AND p.enabled = 1`,
    userId,
    providerId,
  );
  if (!row) {
    throw badRequest('This OAuth provider is not linked to your account.', 'oauth_not_linked');
  }
}

export async function consumeSessionOAuthReauth(db: D1Database, sessionId: string): Promise<boolean> {
  const cutoff = Date.now() - OAUTH_REAUTH_TTL_MS;
  const res = await run(
    db,
    'UPDATE sessions SET oauth_reauth_at = NULL, oauth_reauth_provider = NULL WHERE id = ? AND oauth_reauth_at IS NOT NULL AND oauth_reauth_at >= ?',
    sessionId,
    cutoff,
  );
  return res.meta.changes > 0;
}

export async function findLinkedUserForLogin(
  db: D1Database,
  providerId: number,
  providerUserId: string,
): Promise<UserRow | null> {
  const row = await first<UserRow & { link_id: number }>(
    db,
    `SELECT u.*, a.id AS link_id
       FROM oauth_accounts a
       JOIN users u ON u.id = a.user_id
      WHERE a.provider_id = ? AND a.provider_user_id = ?`,
    providerId,
    providerUserId,
  );
  if (!row) return null;
  await run(db, 'UPDATE oauth_accounts SET last_used_at = ? WHERE id = ?', Date.now(), row.link_id);
  return row;
}
