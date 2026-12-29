// JMAP app password auth: supports HTTP Basic (email or mailbox address + oij_… app password)
// and Bearer (oij_… app password). Main login passwords and regular oik_ API keys are never
// accepted on JMAP endpoints, and oij_ app passwords are never accepted on /api/v1/*.
import { Buffer } from 'node:buffer';
import type { Context, MiddlewareHandler } from 'hono';
import type { AppBindings, JmapKeyInfo } from '../types';
import { JMAP_PASSWORD_PREFIX, type ApiScope, type JmapMode, type Role } from '../../shared/constants';
import { first, placeholders } from '../db/db';
import { HttpError } from '../lib/errors';
import { parseJson } from '../lib/json';
import { randomToken, sha256Hex } from '../lib/crypto';
import { MINUTE } from '../lib/time';
import { accessibleMailboxes, type MailboxAccess } from './access';
import { allowJmapRequest, JMAP_PER_USER } from './rate-limit';
import { clientIp } from './middleware';

export async function newJmapPassword(): Promise<{ password: string; prefix: string; hash: string }> {
  const password = JMAP_PASSWORD_PREFIX + randomToken(24);
  return { password, prefix: password.slice(0, 12), hash: await sha256Hex(password) };
}

const JMAP_AUTH_FAIL_MAX = 20;
const JMAP_AUTH_FAIL_WINDOW_MS = 60_000;
const failedAuthByIp = new Map<string, { count: number; start: number }>();

export function resetJmapAuthFailures(): void {
  failedAuthByIp.clear();
}

function failedAuthWait(ip: string, now = Date.now()): number | null {
  const rec = failedAuthByIp.get(ip);
  if (!rec || now - rec.start >= JMAP_AUTH_FAIL_WINDOW_MS) return null;
  if (rec.count >= JMAP_AUTH_FAIL_MAX) {
    return Math.max(1, Math.ceil((rec.start + JMAP_AUTH_FAIL_WINDOW_MS - now) / 1000));
  }
  return null;
}

function recordFailedAuth(ip: string, now = Date.now()): void {
  const rec = failedAuthByIp.get(ip);
  if (!rec || now - rec.start >= JMAP_AUTH_FAIL_WINDOW_MS) {
    if (failedAuthByIp.size >= 1000) {
      for (const [k, v] of failedAuthByIp) {
        if (now - v.start >= JMAP_AUTH_FAIL_WINDOW_MS) failedAuthByIp.delete(k);
      }
    }
    failedAuthByIp.set(ip, { count: 1, start: now });
    return;
  }
  rec.count += 1;
}

export function problemResponse(
  _c: Context,
  status: number,
  detail: string,
  type = 'about:blank',
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/problem+json');
  return new Response(JSON.stringify({ type, status, detail }), { status, headers });
}

interface JmapKeyRow {
  id: number;
  key_name: string;
  user_id: number;
  scopes: string;
  mailbox_ids: string | null;
  mode: string;
  expires_at: number | null;
  last_used_at: number | null;
  email: string;
  name: string;
  role: Role;
  status: string;
  totp_enabled: number;
  preferences: string;
}

const SECRET_RE = new RegExp(`^${JMAP_PASSWORD_PREFIX}[A-Za-z0-9_-]{20,100}$`);

function parseAuthHeader(header: string): { scheme: 'bearer' | 'basic'; secret: string; username: string | null } | null {
  const trimmed = header.trim();
  const bearer = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (bearer) {
    if (!SECRET_RE.test(bearer[1])) return null;
    return { scheme: 'bearer', secret: bearer[1], username: null };
  }
  const basic = /^Basic\s+(\S+)$/i.exec(trimmed);
  if (basic) {
    let decoded: string;
    try {
      decoded = Buffer.from(basic[1], 'base64').toString('utf8');
    } catch {
      return null;
    }
    const colon = decoded.indexOf(':');
    if (colon <= 0) return null;
    const username = decoded.slice(0, colon).trim();
    const secret = decoded.slice(colon + 1);
    if (!username || !SECRET_RE.test(secret)) return null;
    return { scheme: 'basic', secret, username: username.toLowerCase() };
  }
  return null;
}

function unauthorized(c: Context): Response {
  return problemResponse(c, 401, 'Use a JMAP app password with HTTP Basic or Bearer auth. Create one in Settings > Devices.', 'about:blank', {
    'WWW-Authenticate': 'Basic realm="OpenInbox", charset="UTF-8"',
  });
}

export const jmapAuth: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (c.get('settings').jmap !== 'on') {
    return problemResponse(c, 404, 'JMAP is disabled on this server.');
  }
  const ip = clientIp(c);
  const authWait = failedAuthWait(ip);
  if (authWait !== null) {
    return problemResponse(
      c,
      429,
      'Too many failed authentication attempts. Try again shortly.',
      'urn:ietf:params:jmap:error:limit',
      { 'Retry-After': String(authWait) },
    );
  }
  const parsed = parseAuthHeader(c.req.header('authorization') ?? '');
  if (!parsed) {
    recordFailedAuth(ip);
    return unauthorized(c);
  }

  const db = c.env.DB;
  const row = await first<JmapKeyRow>(
    db,
    `SELECT k.id, k.name AS key_name, k.user_id, k.scopes, k.mailbox_ids, k.mode, k.expires_at, k.last_used_at,
            u.email, u.name, u.role, u.status, u.totp_enabled, u.preferences
       FROM jmap_passwords k JOIN users u ON u.id = k.user_id
      WHERE k.key_hash = ?`,
    await sha256Hex(parsed.secret),
  );
  const now = Date.now();
  if (!row || row.status !== 'active' || (row.expires_at !== null && row.expires_at <= now)) {
    recordFailedAuth(ip, now);
    return unauthorized(c);
  }

  const mailboxIds = parseJson<number[] | null>(row.mailbox_ids, null);
  let jmapLoginAddress: string | null = null;
  if (parsed.scheme === 'basic' && parsed.username) {
    const loginEmail = parsed.username;
    if (loginEmail === row.email.toLowerCase()) {
      jmapLoginAddress = loginEmail;
    } else {
      const addr = await first<{ mailbox_id: number }>(
        db,
        `SELECT a.mailbox_id FROM addresses a
           JOIN mailbox_members mm ON mm.mailbox_id = a.mailbox_id AND mm.user_id = ?
          WHERE a.address = ?${mailboxIds ? ` AND a.mailbox_id IN (${mailboxIds.length ? placeholders(mailboxIds.length) : 'NULL'})` : ''}`,
        row.user_id,
        loginEmail,
        ...(mailboxIds && mailboxIds.length ? mailboxIds : []),
      );
      if (!addr) {
        recordFailedAuth(ip, now);
        return unauthorized(c);
      }
      jmapLoginAddress = loginEmail;
    }
  }
  failedAuthByIp.delete(ip);

  const wait = allowJmapRequest(row.user_id);
  if (wait !== null) {
    return problemResponse(
      c,
      429,
      `Too many requests: JMAP may make ${JMAP_PER_USER.max} requests per minute.`,
      'urn:ietf:params:jmap:error:limit',
      { 'Retry-After': String(wait) },
    );
  }

  if (!row.last_used_at || now - row.last_used_at > MINUTE) {
    c.executionCtx.waitUntil(
      db.prepare('UPDATE jmap_passwords SET last_used_at = ?, last_used_ip = ? WHERE id = ?').bind(now, clientIp(c), row.id).run().catch(() => undefined),
    );
  }

  const jmapMode: JmapMode = row.mode === 'unified' ? 'unified' : 'separate';
  c.set('user', {
    id: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    mustChangePassword: false,
    totpEnabled: !!row.totp_enabled,
    preferences: parseJson(row.preferences, {}),
  });
  c.set('jmapKey', {
    id: row.id,
    name: row.key_name,
    scopes: parseJson<ApiScope[]>(row.scopes, []),
    mailboxIds,
    mode: jmapMode,
    loginAddress: jmapLoginAddress,
  });
  return next();
};

export function currentJmapKey(c: Context<AppBindings>): JmapKeyInfo {
  const key = c.get('jmapKey');
  if (!key) throw new HttpError(401, 'unauthorized', 'JMAP app password required.');
  return key;
}

export async function jmapKeyMailboxes(c: Context<AppBindings>): Promise<MailboxAccess[]> {
  const key = currentJmapKey(c);
  const access = await accessibleMailboxes(c.env.DB, c.get('user')!);
  return key.mailboxIds ? access.filter((a) => key.mailboxIds!.includes(a.mailboxId)) : access;
}
