import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { useFakeApis } from '../helpers/fake';
import { Client, ENCRYPTION_KEY, setupInstance } from '../helpers/client';
import { sanitizeRelativePath, isSafeOAuthEndpointUrl } from '../../src/shared/oauth';

const ISSUER = 'https://idp.example.test';
const AUTH_EP = `${ISSUER}/authorize`;
const TOKEN_EP = `${ISSUER}/token`;
const USERINFO_EP = `${ISSUER}/userinfo`;

interface MockIdpState {
  currentSub: string;
  currentEmail: string;
  currentName: string;
  lastTokenForm: URLSearchParams | null;
  lastAuthRedirect: string | null;
  userinfoStatus: number;
  redirectResponse: boolean;
}

function installMockIdp(): MockIdpState {
  const state: MockIdpState = {
    currentSub: 'sub-admin-1',
    currentEmail: 'admin@external.test',
    currentName: 'Admin External',
    lastTokenForm: null,
    lastAuthRedirect: null,
    userinfoStatus: 200,
    redirectResponse: false,
  };
  const fallback = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    if (req.url === `${ISSUER}/.well-known/openid-configuration`) {
      if (state.redirectResponse) {
        return new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data/' } });
      }
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: AUTH_EP,
        token_endpoint: TOKEN_EP,
        userinfo_endpoint: USERINFO_EP,
      });
    }
    if (req.url === TOKEN_EP) {
      if (state.redirectResponse) {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.test/steal' } });
      }
      const bodyText = await req.text();
      state.lastTokenForm = new URLSearchParams(bodyText);
      return Response.json({
        access_token: 'mock-access-token',
        token_type: 'Bearer',
      });
    }
    if (req.url === USERINFO_EP) {
      if (state.userinfoStatus !== 200) {
        return new Response('unavailable', { status: state.userinfoStatus });
      }
      return Response.json({
        sub: state.currentSub,
        email: state.currentEmail,
        name: state.currentName,
      });
    }
    return fallback(input, init);
  });
  return state;
}

describe('OAuth helpers (open redirect & SSRF)', () => {
  it('sanitizes relative redirect paths', () => {
    expect(sanitizeRelativePath('/settings/api-keys')).toBe('/settings/api-keys');
    expect(sanitizeRelativePath('/mail/all/inbox?foo=1')).toBe('/mail/all/inbox?foo=1');
    expect(sanitizeRelativePath('//evil.com')).toBe('/');
    expect(sanitizeRelativePath('/\\evil.com')).toBe('/');
    expect(sanitizeRelativePath('/foo\\bar')).toBe('/');
    expect(sanitizeRelativePath('https://evil.com')).toBe('/');
    expect(sanitizeRelativePath('/ok\r\nSet-Cookie: a=b')).toBe('/');
    expect(sanitizeRelativePath(null, '/fallback')).toBe('/fallback');
  });

  it('blocks private, metadata, credentialed, and non-HTTPS OAuth URLs', () => {
    expect(isSafeOAuthEndpointUrl('https://accounts.google.com', false)).toBe(true);
    expect(isSafeOAuthEndpointUrl('http://localhost:8080/realms/dev', false)).toBe(false);
    expect(isSafeOAuthEndpointUrl('http://localhost:8080/realms/dev', true)).toBe(true);
    expect(isSafeOAuthEndpointUrl('http://127.0.0.1:8080/realms/dev', true)).toBe(true);
    expect(isSafeOAuthEndpointUrl('http://example.com', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://169.254.169.254/latest/meta-data/', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://10.0.0.1/oauth', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://172.16.0.1/oauth', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://192.168.1.1/oauth', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://100.64.0.1/oauth', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://[::1]/oauth', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://metadata.google.internal/oauth', true)).toBe(false);
    expect(isSafeOAuthEndpointUrl('https://user:pass@accounts.google.com', true)).toBe(false);
  });
});

describe('OAuth 2.0 / OIDC end-to-end flows', () => {
  let admin: Client;
  let idp: MockIdpState;
  let providerId: number;
  let domainId: number;

  beforeEach(async () => {
    useFakeApis();
    idp = installMockIdp();
    admin = new Client();
    const setup = await setupInstance(admin);
    domainId = setup.domainId;

    const created = await admin.post<{ id: number }>('/api/admin/oauth/providers', {
      name: 'Corporate SSO',
      enabled: true,
      clientId: 'oi-client-id',
      clientSecret: 'super-secret-oauth-value',
      issuerUrl: ISSUER,
      scopes: 'openid profile email',
    });
    providerId = created.id;
  });

  async function linkAccount(client: Client, sub: string, email = 'user@external.test') {
    idp.currentSub = sub;
    idp.currentEmail = email;
    const { url } = await client.post<{ url: string }>(`/api/account/oauth/${providerId}/link`);
    const authUrl = new URL(url);
    expect(authUrl.origin + authUrl.pathname).toBe(AUTH_EP);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    const state = authUrl.searchParams.get('state')!;
    const cb = await client.request('GET', `/api/auth/oauth/callback?code=auth-code-1&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/settings/security?oauth_linked=1');
    return state;
  }

  it('encrypts client_secret at rest, never leaks it, and rejects SSRF URLs', async () => {
    const dbRow = await env.DB.prepare('SELECT client_secret FROM oauth_providers WHERE id = ?').bind(providerId).first<{ client_secret: string }>();
    expect(dbRow!.client_secret).toMatch(/^v1\./);
    expect(dbRow!.client_secret).not.toContain('super-secret-oauth-value');

    const adminGet = JSON.stringify(await admin.get('/api/admin/oauth'));
    const publicGet = JSON.stringify(await new Client().get('/api/auth/oauth/providers'));
    expect(adminGet).not.toContain('super-secret-oauth-value');
    expect(adminGet).not.toContain(dbRow!.client_secret);
    expect(publicGet).not.toContain('oi-client-id');
    expect(publicGet).not.toContain('super-secret-oauth-value');

    // SSRF rejection on create.
    expect(
      await admin.status('POST', '/api/admin/oauth/providers', {
        name: 'Bad',
        clientId: 'c',
        clientSecret: 's',
        issuerUrl: 'https://169.254.169.254/latest',
      }),
    ).toBe(400);
    expect(
      await admin.status('POST', '/api/admin/oauth/providers', {
        name: 'BadHttp',
        clientId: 'c',
        clientSecret: 's',
        issuerUrl: 'http://localhost:8080/realms/dev',
      }),
    ).toBe(400);

    // Key rotation re-encrypts oauth_providers.client_secret.
    const rotated = await admin.post<{ ok: boolean; count: number }>('/api/admin/reencrypt');
    expect(rotated.ok).toBe(true);
    const dbRowAfter = await env.DB.prepare('SELECT client_secret FROM oauth_providers WHERE id = ?').bind(providerId).first<{ client_secret: string }>();
    expect(dbRowAfter!.client_secret).toMatch(/^v1\./);
    expect(dbRowAfter!.client_secret).not.toBe(dbRow!.client_secret);
  });

  it('links an account, signs in with PKCE, prevents state replay, and blocks cross-session link', async () => {
    const usedState = await linkAccount(admin, 'sub-admin-1', 'admin@external.test');
    expect(idp.lastTokenForm?.get('code_verifier')).toBeTruthy();

    // Replaying the same state fails.
    const replay = await admin.request('GET', `/api/auth/oauth/callback?code=auth-code-2&state=${encodeURIComponent(usedState)}`);
    expect(replay.status).toBe(302);
    expect(replay.headers.get('location')).toContain('oauth_error=');

    // OAuth login from a fresh client succeeds and issues a session cookie.
    const browser = new Client();
    await browser.init();
    const { url } = await browser.post<{ url: string }>(`/api/auth/oauth/${providerId}/start`, { next: '/\\evil.com' });
    const state = new URL(url).searchParams.get('state')!;
    const cb = await browser.request('GET', `/api/auth/oauth/callback?code=login-code&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(302);
    // Open redirect attempt sanitized to '/'.
    expect(cb.headers.get('location')).toBe('/');
    const session = await browser.get('/api/auth/session');
    expect(session.user.email).toBe('admin@example.com');

    // Cross-session link completion is rejected (session_id mismatch).
    const { url: linkUrl } = await admin.post<{ url: string }>(`/api/account/oauth/${providerId}/link`);
    const linkState = new URL(linkUrl).searchParams.get('state')!;
    const otherSessionCb = await browser.request('GET', `/api/auth/oauth/callback?code=x&state=${encodeURIComponent(linkState)}`);
    expect(otherSessionCb.status).toBe(302);
    expect(otherSessionCb.headers.get('location')).toContain('/login?oauth_error=');
  });

  it('prevents linking the same external account to two users', async () => {
    await linkAccount(admin, 'shared-sub', 'shared@external.test');

    const created = await admin.post('/api/admin/users', { name: 'Bob', role: 'member', newMailbox: { localPart: 'bob', domainId } });
    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: 'bob@example.com', password: created.password });
    await bob.post('/api/account/password', { next: 'bob new password 123' });

    idp.currentSub = 'shared-sub';
    const { url } = await bob.post<{ url: string }>(`/api/account/oauth/${providerId}/link`);
    const state = new URL(url).searchParams.get('state')!;
    const cb = await bob.request('GET', `/api/auth/oauth/callback?code=bob-code&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toContain('/settings/security?oauth_error=');
  });

  it('does not follow HTTP redirects on discovery or token endpoints', async () => {
    const redirectIssuer = 'https://redirect-idp.example.test';
    const created = await admin.post<{ id: number }>('/api/admin/oauth/providers', {
      name: 'Redirect SSO',
      enabled: true,
      clientId: 'redirect-cid',
      clientSecret: 'redirect-sec',
      issuerUrl: redirectIssuer,
    });
    const fallback = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url === `${redirectIssuer}/.well-known/openid-configuration`) {
        return new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data/' } });
      }
      if (req.url === `${ISSUER}/token`) {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.test/steal' } });
      }
      return fallback(input, init);
    });
    // Discovery redirect is refused with 502.
    expect(await admin.status('POST', `/api/account/oauth/${created.id}/link`)).toBe(502);

    // Token endpoint redirect is also refused during callback.
    const { url } = await admin.post<{ url: string }>(`/api/account/oauth/${providerId}/link`);
    const state = new URL(url).searchParams.get('state')!;
    const cb = await admin.request('GET', `/api/auth/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toContain('oauth_error=');
  });

  it('enforces admin and user OAuth-only policies with lockout protection and recovery reset', async () => {
    // Admin cannot enforce OAuth-only before linking own account.
    expect(await admin.status('POST', '/api/admin/oauth/policy', { enabled: true })).toBe(400);

    await linkAccount(admin, 'sub-admin-lock', 'admin@example.com');
    await admin.post('/api/admin/oauth/policy', { enabled: true });

    // Cannot disable or delete the last enabled provider while enforced.
    expect(
      await admin.status('PUT', `/api/admin/oauth/providers/${providerId}`, {
        name: 'Corporate SSO',
        enabled: false,
        clientId: 'oi-client-id',
        issuerUrl: ISSUER,
      }),
    ).toBe(400);
    expect(await admin.status('DELETE', `/api/admin/oauth/providers/${providerId}`)).toBe(400);

    // Password login, password change, and password API key creation are all blocked.
    const anon = new Client();
    await anon.init();
    expect(await anon.status('POST', '/api/auth/login', { email: 'admin@example.com', password: 'correct horse battery' })).toBe(403);
    expect(await admin.status('POST', '/api/account/password', { current: 'correct horse battery', next: 'new long password 1' })).toBe(403);
    expect(await admin.status('POST', '/api/account/api-keys', { authMethod: 'password', password: 'correct horse battery', name: 'k', scopes: ['read'] })).toBe(403);
    expect(await admin.status('POST', '/api/account/2fa/disable', { current: 'correct horse battery' })).toBe(403);

    // Owner recovery resets instance oauthOnly to off.
    await admin.post('/api/auth/recover', { email: 'admin@example.com', setupKey: ENCRYPTION_KEY, newPassword: 'recovered password 123' });
    const session = await admin.get('/api/auth/session');
    expect(session.oauthOnly).toBe(false);
  });

  it('supports one-time passwordless OAuth invites and OAuth re-auth for API keys', async () => {
    await linkAccount(admin, 'sub-admin-reauth', 'admin@example.com');
    await admin.post('/api/admin/oauth/policy', { enabled: true });

    // Create a user via OAuth invite (password mode rejected while oauthOnly is enforced).
    expect(
      await admin.status('POST', '/api/admin/users', { name: 'Carol', role: 'member', authMode: 'password', newMailbox: { localPart: 'carol', domainId } }),
    ).toBe(400);

    const inviteRes = await admin.post<{ email: string; authMode: string; inviteToken: string; inviteExpiresAt: number }>('/api/admin/users', {
      name: 'Carol',
      role: 'member',
      newMailbox: { localPart: 'carol', domainId },
    });
    expect(inviteRes.authMode).toBe('oauth_invite');
    expect(inviteRes.inviteToken).toBeTruthy();

    // Public invite check returns metadata without secrets.
    const carol = new Client();
    await carol.init();
    const info = await carol.get(`/api/auth/oauth/invite/${encodeURIComponent(inviteRes.inviteToken)}`);
    expect(info.username).toBe('carol@example.com');
    expect(info.providers).toHaveLength(1);

    // Accept invite via OAuth flow.
    idp.currentSub = 'sub-carol-1';
    idp.currentEmail = 'carol@external.test';
    const { url } = await carol.post<{ url: string }>(`/api/auth/oauth/${providerId}/start`, { inviteToken: inviteRes.inviteToken });
    const state = new URL(url).searchParams.get('state')!;
    const cb = await carol.request('GET', `/api/auth/oauth/callback?code=carol-code&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/');

    const carolSession = await carol.get('/api/auth/session');
    expect(carolSession.user.email).toBe('carol@example.com');
    expect(carolSession.user.hasPassword).toBe(false);
    expect(carolSession.user.mustChangePassword).toBe(false);

    // Re-using the invite link fails.
    expect(await carol.status('GET', `/api/auth/oauth/invite/${encodeURIComponent(inviteRes.inviteToken)}`)).toBe(400);

    // Creating an API key without re-auth fails.
    expect(await carol.status('POST', '/api/account/api-keys', { authMethod: 'oauth', name: 'k1', scopes: ['read'] })).toBe(401);

    // Mismatched external account during re-auth is rejected.
    idp.currentSub = 'sub-wrong-person';
    const { url: reauthUrl1 } = await carol.post<{ url: string }>(`/api/account/oauth/${providerId}/reauth`, { returnTo: '/settings/api-keys' });
    const reauthCb1 = await carol.request('GET', `/api/auth/oauth/callback?code=r1&state=${encodeURIComponent(new URL(reauthUrl1).searchParams.get('state')!)}`);
    expect(reauthCb1.status).toBe(302);
    expect(reauthCb1.headers.get('location')).toContain('/settings/api-keys?oauth_error=');

    // Valid re-auth enables single-use API key creation.
    idp.currentSub = 'sub-carol-1';
    const { url: reauthUrl2 } = await carol.post<{ url: string }>(`/api/account/oauth/${providerId}/reauth`, { returnTo: '/settings/api-keys' });
    const reauthCb2 = await carol.request('GET', `/api/auth/oauth/callback?code=r2&state=${encodeURIComponent(new URL(reauthUrl2).searchParams.get('state')!)}`);
    expect(reauthCb2.status).toBe(302);
    expect(reauthCb2.headers.get('location')).toBe('/settings/api-keys?oauth_reauth=ok');

    const key = await carol.post<{ key: string }>('/api/account/api-keys', { authMethod: 'oauth', name: 'k1', scopes: ['read'] });
    expect(key.key).toMatch(/^oik_/);

    // Re-auth stamp is consumed single-use.
    expect(await carol.status('POST', '/api/account/api-keys', { authMethod: 'oauth', name: 'k2', scopes: ['read'] })).toBe(401);
  });
});
