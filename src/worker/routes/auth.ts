// Sign in (with optional TOTP), sign out, session info, and owner recovery with ENCRYPTION_KEY.
import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types';
import { body, intParam } from '../lib/validate';
import { loginSchema, oauthStartSchema, recoverSchema, totpSchema } from '../../shared/schemas';
import { isSetupComplete, loadSettings, saveSettings } from '../db/settings';
import { first, run } from '../db/db';
import { createSession, destroySession, ensureCsrfCookie } from '../auth/session';
import { accountKey, assertNotLimited, clearFailures, clientIpKey, KEY_CHECK_PER_IP, knownLogin, limitedError, limitedFor, LOGIN_PER_ACCOUNT, LOGIN_PER_IP, recordFailure, rememberLogin } from '../auth/rate-limit';
import { clientIp } from '../auth/middleware';
import { DUMMY_HASH, verifyPassword } from '../lib/password';
import { decrypt, safeEqual } from '../lib/crypto';
import { hashRecoveryCode, matchTotpStep } from '../lib/totp';
import { errorMessage, badRequest, HttpError, unauthorized } from '../lib/errors';
import { parseJson } from '../lib/json';
import { changePassword, invalidLogin, ownerUser, touchLogin, type UserRow } from '../services/users';
import {
  beginOAuthFlow,
  completeOAuthCallback,
  consumeOAuthInvite,
  consumeOAuthState,
  findLinkedUserForLogin,
  linkOAuthAccount,
  listPublicOAuthConfig,
  OAUTH_REAUTH_TTL_MS,
  validateOAuthInvite,
  validateOAuthInviteById,
} from '../services/oauth';
import { sanitizeRelativePath } from '../../shared/oauth';
import { audit } from '../services/audit';

export const auth = new Hono<AppBindings>();

function safeNextPath(next?: string | null): string {
  return sanitizeRelativePath(next, '/');
}

function appendQuery(path: string, key: string, value: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

async function completeLoginSession(c: Context<AppBindings>, user: UserRow, ip: string, details?: Record<string, unknown>) {
  await clearFailures(c.env.DB, accountKey('login', user.email));
  const mfa = !!user.totp_enabled;
  await createSession(c, user.id, mfa);
  if (!mfa) {
    await touchLogin(c.env.DB, user.id);
    await rememberLogin(c.env.DB, user.id, ip);
    await audit(c.env.DB, { userId: user.id, action: 'auth.login', details: details ?? null, ip });
  }
  return { mfaRequired: mfa, mustChangePassword: !!user.must_change_password };
}

auth.get('/session', async (c) => {
  ensureCsrfCookie(c);
  const setupComplete = await isSetupComplete(c.env.DB);
  const settings = await loadSettings(c.env.DB);
  const user = c.get('user');
  const session = c.get('session');
  const reauthValid = !!(session?.oauthReauthAt && Date.now() - session.oauthReauthAt < OAUTH_REAUTH_TTL_MS);
  return c.json({
    setupComplete,
    instanceName: settings.instanceName,
    logoUrl: settings.logoUrl,
    faviconUrl: settings.faviconUrl,
    version: __APP_VERSION__,
    storageMode: settings.storageMode,
    remoteImages: settings.remoteImages,
    oauthOnly: settings.oauthOnly === 'on',
    user: user && session ? { ...user, mfaPending: session.mfaPending, oauthReauthProvider: reauthValid ? (session.oauthReauthProvider ?? 'OAuth') : null } : null,
  });
});

auth.post('/login', async (c) => {
  if (c.get('settings').oauthOnly === 'on') {
    throw new HttpError(403, 'oauth_only', 'Password sign-in is disabled on this instance. Please sign in with OAuth.');
  }
  const { email, password } = await body(c, loginSchema);
  const ip = clientIp(c);
  await assertNotLimited(c.env.DB, clientIpKey('login', ip), LOGIN_PER_IP);
  const user = await first<UserRow>(c.env.DB, 'SELECT * FROM users WHERE email = ?', email.trim().toLowerCase());
  // The per-account limit stops one password being guessed from many addresses. Networks that
  // have completed a sign-in to the account before are exempt (they still have the per-IP limit),
  // or anyone who knows the address could keep its owner locked out with a few wrong passwords.
  // The lookup runs for unknown addresses too, so timing doesn't tell which accounts exist, and a
  // refusal counts against the per-IP limit.
  const accountWait = await limitedFor(c.env.DB, accountKey('login', email), LOGIN_PER_ACCOUNT);
  if (accountWait !== null && !(await knownLogin(c.env.DB, user?.id ?? 0, ip))) {
    await recordFailure(c.env.DB, clientIpKey('login', ip), LOGIN_PER_IP);
    throw limitedError(accountWait);
  }
  if (user && user.status === 'active' && user.oauth_only) {
    throw new HttpError(403, 'oauth_only', 'Password sign-in is disabled for this account. Please sign in with your linked OAuth account.');
  }
  const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !user.has_password || !ok || user.status !== 'active') {
    await recordFailure(c.env.DB, clientIpKey('login', ip), LOGIN_PER_IP);
    await recordFailure(c.env.DB, accountKey('login', email), LOGIN_PER_ACCOUNT);
    if (user && ok && user.status !== 'active') throw new HttpError(403, 'disabled', 'This account is disabled. Ask an admin.');
    throw invalidLogin();
  }
  const result = await completeLoginSession(c, user, ip);
  return c.json({ ok: true, ...result });
});

auth.get('/oauth/providers', async (c) => {
  return c.json(await listPublicOAuthConfig(c.env.DB, c.get('settings')));
});

auth.get('/oauth/invite/:token', async (c) => {
  await assertNotLimited(c.env.DB, clientIpKey('login', clientIp(c)), LOGIN_PER_IP);
  const invite = await validateOAuthInvite(c.env.DB, c.req.param('token'));
  const config = await listPublicOAuthConfig(c.env.DB, c.get('settings'));
  if (config.providers.length === 0) {
    throw badRequest('No OAuth providers are currently enabled. Ask an admin.', 'no_oauth_providers');
  }
  return c.json({
    username: invite.email,
    displayName: invite.name,
    expiresAt: invite.expiresAt,
    providers: config.providers,
  });
});

auth.post('/oauth/:providerId/start', async (c) => {
  const ip = clientIp(c);
  await assertNotLimited(c.env.DB, clientIpKey('login', ip), LOGIN_PER_IP);
  const input = await body(c, oauthStartSchema).catch(() => ({ next: undefined, inviteToken: undefined }));
  const nextPath = safeNextPath(input.next);
  if (input.inviteToken) {
    const invite = await validateOAuthInvite(c.env.DB, input.inviteToken);
    return c.json(
      await beginOAuthFlow(c.env.DB, intParam(c, 'providerId'), {
        intent: 'invite',
        userId: invite.userId,
        inviteId: invite.inviteId,
        reqUrl: c.req.url,
        nextPath,
      }),
    );
  }
  return c.json(
    await beginOAuthFlow(c.env.DB, intParam(c, 'providerId'), {
      intent: 'login',
      userId: null,
      reqUrl: c.req.url,
      nextPath,
    }),
  );
});

auth.get('/oauth/callback', async (c) => {
  const code = c.req.query('code') ?? '';
  const state = c.req.query('state') ?? '';
  const oauthError = c.req.query('error');
  const oauthErrorDesc = c.req.query('error_description');
  const redirectError = (path: string, message: string) =>
    c.redirect(appendQuery(path, 'oauth_error', message), 302);

  if (oauthError) {
    const stateRow = state ? await consumeOAuthState(c.env.DB, state) : null;
    const target =
      stateRow?.intent === 'link'
        ? '/settings/security'
        : stateRow?.intent === 'reauth'
          ? safeNextPath(stateRow.next_path || '/settings/api-keys')
          : '/login';
    const message = oauthError === 'access_denied' ? 'Sign-in was cancelled.' : oauthErrorDesc || 'OAuth authorization failed.';
    return redirectError(target, message);
  }

  if (!code || !state) {
    return redirectError('/login', 'Missing OAuth authorization response.');
  }

  let outcome;
  try {
    outcome = await completeOAuthCallback(c.env, code, state, c.req.url);
  } catch (e) {
    return redirectError('/login', errorMessage(e));
  }

  const { stateRow, provider, identity } = outcome;
  const ip = clientIp(c);

  if (stateRow.intent === 'link') {
    const user = c.get('user');
    const session = c.get('session');
    if (!user || !session || session.mfaPending || user.id !== stateRow.user_id || (stateRow.session_id && session.id !== stateRow.session_id)) {
      return redirectError('/login', 'Sign in first to finish linking your OAuth account.');
    }
    try {
      await linkOAuthAccount(c.env.DB, user.id, provider.id, identity);
      await audit(c.env.DB, {
        userId: user.id,
        action: 'account.oauth_linked',
        target: provider.name,
        details: { email: identity.email },
        ip,
      });
      return c.redirect('/settings/security?oauth_linked=1', 302);
    } catch (e) {
      return redirectError('/settings/security', errorMessage(e));
    }
  }

  if (stateRow.intent === 'reauth') {
    const returnTo = safeNextPath(stateRow.next_path || '/settings/api-keys');
    const user = c.get('user');
    const session = c.get('session');
    if (!user || !session || session.mfaPending || user.id !== stateRow.user_id || (stateRow.session_id && session.id !== stateRow.session_id)) {
      return redirectError('/login', 'Sign in first to verify your identity.');
    }
    const matched = await first<{ id: number }>(
      c.env.DB,
      'SELECT id FROM oauth_accounts WHERE user_id = ? AND provider_id = ? AND provider_user_id = ?',
      user.id,
      provider.id,
      identity.providerUserId,
    );
    if (!matched) {
      return redirectError(returnTo, `That ${provider.name} account does not match the one linked to your OpenInbox account.`);
    }
    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE sessions SET oauth_reauth_at = ?, oauth_reauth_provider = ? WHERE id = ?').bind(now, provider.name, session.id),
      c.env.DB.prepare('UPDATE oauth_accounts SET last_used_at = ? WHERE id = ?').bind(now, matched.id),
    ]);
    await audit(c.env.DB, { userId: user.id, action: 'account.oauth_reauthenticated', target: provider.name, ip });
    return c.redirect(appendQuery(returnTo, 'oauth_reauth', 'ok'), 302);
  }

  if (stateRow.intent === 'invite') {
    if (!stateRow.invite_id || !stateRow.user_id) {
      return redirectError('/login', 'This invite link is not valid.');
    }
    try {
      await validateOAuthInviteById(c.env.DB, stateRow.invite_id);
      const existing = await first<{ user_id: number }>(
        c.env.DB,
        'SELECT user_id FROM oauth_accounts WHERE provider_id = ? AND provider_user_id = ?',
        provider.id,
        identity.providerUserId,
      );
      if (existing && existing.user_id !== stateRow.user_id) {
        return redirectError(
          '/login',
          `This ${provider.name} account is already linked to another OpenInbox user.`,
        );
      }
      const invitedUser = await consumeOAuthInvite(c.env.DB, stateRow.invite_id);
      await linkOAuthAccount(c.env.DB, invitedUser.id, provider.id, identity);
      if (invitedUser.must_change_password) {
        await run(c.env.DB, 'UPDATE users SET must_change_password = 0 WHERE id = ?', invitedUser.id);
        invitedUser.must_change_password = 0;
      }
      await audit(c.env.DB, {
        userId: invitedUser.id,
        action: 'account.oauth_invite_accepted',
        target: provider.name,
        details: { email: identity.email },
        ip,
      });
      await completeLoginSession(c, invitedUser, ip, { method: 'oauth_invite', provider: provider.name });
      return c.redirect(safeNextPath(stateRow.next_path), 302);
    } catch (e) {
      return redirectError('/login', errorMessage(e));
    }
  }

  const linkedUser = await findLinkedUserForLogin(c.env.DB, provider.id, identity.providerUserId);
  if (!linkedUser) {
    return redirectError(
      '/login',
      `No OpenInbox account is linked to this ${provider.name} account. Sign in first and link it under Settings → Security.`,
    );
  }
  if (linkedUser.status !== 'active') {
    return redirectError('/login', 'This account is disabled. Ask an admin.');
  }

  await completeLoginSession(c, linkedUser, ip, { method: 'oauth', provider: provider.name });
  return c.redirect(safeNextPath(stateRow.next_path), 302);
});

auth.post('/2fa', async (c) => {
  const { code } = await body(c, totpSchema);
  const user = c.get('user');
  const session = c.get('session');
  if (!user || !session?.mfaPending) throw unauthorized();
  const ip = clientIp(c);
  await assertNotLimited(c.env.DB, accountKey('2fa', user.email), LOGIN_PER_ACCOUNT);
  const row = await first<UserRow>(c.env.DB, 'SELECT * FROM users WHERE id = ?', user.id);
  let ok = false;
  if (row?.totp_secret) {
    const step = await matchTotpStep(await decrypt(c.env, row.totp_secret), code);
    // Only a step later than the last accepted one; the conditional update also settles two
    // requests racing with the same code.
    if (step !== null) {
      const res = await c.env.DB.prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?').bind(step, user.id, step).run();
      ok = res.meta.changes > 0;
    }
  }
  if (!ok && row?.recovery_codes) {
    // A recovery code works once: the update only applies to the list as read, so of two
    // requests racing with codes, one wins and the other is refused (and can be tried again).
    const hashes = parseJson<string[]>(row.recovery_codes, []);
    const h = await hashRecoveryCode(code);
    if (hashes.includes(h)) {
      const used = await c.env.DB.prepare('UPDATE users SET recovery_codes = ? WHERE id = ? AND recovery_codes = ?')
        .bind(JSON.stringify(hashes.filter((x) => x !== h)), user.id, row.recovery_codes)
        .run();
      ok = used.meta.changes > 0;
    }
  }
  if (!ok) {
    await recordFailure(c.env.DB, accountKey('2fa', user.email), LOGIN_PER_ACCOUNT);
    throw new HttpError(401, 'invalid_code', 'That code is not valid. Try the current one from your app.');
  }
  await clearFailures(c.env.DB, accountKey('2fa', user.email));
  await c.env.DB.prepare('UPDATE sessions SET mfa_pending = 0 WHERE id = ?').bind(session.id).run();
  await touchLogin(c.env.DB, user.id);
  await rememberLogin(c.env.DB, user.id, ip);
  await audit(c.env.DB, { userId: user.id, action: 'auth.login', details: { mfa: true }, ip });
  return c.json({ ok: true });
});

auth.post('/logout', async (c) => {
  await destroySession(c);
  return c.json({ ok: true });
});

// The app's own inbox is unreachable when the owner is locked out, so the owner proves control
// of the deployment with ENCRYPTION_KEY instead of an emailed link.
auth.post('/recover', async (c) => {
  const { email, setupKey, newPassword } = await body(c, recoverSchema);
  const ip = clientIp(c);
  await assertNotLimited(c.env.DB, clientIpKey('recover', ip), KEY_CHECK_PER_IP);
  const owner = await ownerUser(c.env.DB);
  const keyOk = !!c.env.ENCRYPTION_KEY && (await safeEqual(setupKey.trim(), c.env.ENCRYPTION_KEY));
  if (!owner || !keyOk || owner.email !== email.trim().toLowerCase()) {
    await recordFailure(c.env.DB, clientIpKey('recover', ip), KEY_CHECK_PER_IP);
    throw new HttpError(403, 'recover_failed', 'The owner email or recovery key is wrong.');
  }
  await changePassword(c.env.DB, owner.id, newPassword);
  // So the owner can sign in at once, from wherever they are.
  await clearFailures(c.env.DB, accountKey('login', owner.email));
  await c.env.DB.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, recovery_codes = NULL, oauth_only = 0, status = ? WHERE id = ?').bind('active', owner.id).run();
  await saveSettings(c.env.DB, { oauthOnly: 'off' });
  // Recovery assumes the account may have been taken over: API keys made before it stop working.
  await c.env.DB.prepare('DELETE FROM api_keys WHERE user_id = ?').bind(owner.id).run();
  await audit(c.env.DB, { userId: owner.id, action: 'auth.owner_recovered', ip });
  return c.json({ ok: true });
});
