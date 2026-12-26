// Inbox API keys: `Authorization: Bearer oik_…` on /api/v1. A key acts as its user, limited to its
// scopes and, optionally, to some of the user's mailboxes. Keys are 192 random bits, so a plain
// SHA-256 is enough to store them (no slow hash needed, unlike passwords).
import type { Context, MiddlewareHandler } from 'hono';
import type { ApiKeyInfo, AppBindings } from '../types';
import { API_KEY_PREFIX, type ApiScope, type Role } from '../../shared/constants';
import { first } from '../db/db';
import { parseJson } from '../lib/json';
import { randomToken, sha256Hex } from '../lib/crypto';
import { forbidden, HttpError, notFound } from '../lib/errors';
import { MINUTE } from '../lib/time';
import { accessibleMailboxes, type MailboxAccess } from './access';
import { allowRequest, API_PER_USER, spendWrites } from './rate-limit';
import { clientIp, currentUser } from './middleware';

export async function newApiKey(): Promise<{ key: string; prefix: string; hash: string }> {
  const key = API_KEY_PREFIX + randomToken(24);
  return { key, prefix: key.slice(0, 12), hash: await sha256Hex(key) };
}

interface KeyRow {
  id: number;
  kind: string;
  key_name: string;
  user_id: number;
  scopes: string;
  mailbox_ids: string | null;
  expires_at: number | null;
  last_used_at: number | null;
  email: string;
  name: string;
  role: Role;
  status: string;
  totp_enabled: number;
  preferences: string;
}

const KEY_RE = new RegExp(`^Bearer\\s+(${API_KEY_PREFIX}[A-Za-z0-9_-]{20,100})$`);

export const apiKeyAuth: MiddlewareHandler<AppBindings> = async (c, next) => {
  const m = KEY_RE.exec((c.req.header('authorization') ?? '').trim());
  if (!m) throw new HttpError(401, 'unauthorized', `Send an API key as "Authorization: Bearer ${API_KEY_PREFIX}…". Create one in Settings > API keys.`);
  const db = c.env.DB;
  const row = await first<KeyRow>(
    db,
    `SELECT k.id, k.kind, k.name AS key_name, k.user_id, k.scopes, k.mailbox_ids, k.expires_at, k.last_used_at, u.email, u.name, u.role, u.status, u.totp_enabled, u.preferences
       FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`,
    await sha256Hex(m[1]),
  );
  const now = Date.now();
  if (!row || row.status !== 'active' || (row.expires_at !== null && row.expires_at <= now)) {
    throw new HttpError(401, 'invalid_api_key', 'This API key is not valid. It may have been deleted or expired, or its user disabled.');
  }
  const wait = allowRequest(row.user_id);
  if (wait !== null) {
    throw new HttpError(429, 'rate_limited', `Too many requests: your API keys may make ${API_PER_USER.max} per minute together.`, { retryAfter: wait });
  }
  // Written at most once a minute, like session activity.
  if (!row.last_used_at || now - row.last_used_at > MINUTE) {
    c.executionCtx.waitUntil(
      db.prepare('UPDATE api_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ?').bind(now, clientIp(c), row.id).run().catch(() => undefined),
    );
  }
  c.set('user', {
    id: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    mustChangePassword: false,
    totpEnabled: !!row.totp_enabled,
    preferences: parseJson(row.preferences, {}),
    calendarEnabled: null,
    calendarWeekStart: 'monday',
    calendarTimeFormat: '24h',
  });
  c.set('apiKey', { id: row.id, kind: row.kind === 'device' ? 'device' : 'key', name: row.key_name, scopes: parseJson<ApiScope[]>(row.scopes, []), mailboxIds: parseJson<number[] | null>(row.mailbox_ids, null) });
  return next();
};

export function currentKey(c: Context<AppBindings>): ApiKeyInfo {
  const key = c.get('apiKey');
  if (!key) throw new HttpError(401, 'unauthorized', 'API key required.');
  return key;
}

// Before a change: takes its rows from the user's daily allowance of API writes.
export async function assertWrites(c: Context<AppBindings>, rows: number): Promise<void> {
  const wait = await spendWrites(c.env.DB, c.get('user')!.id, rows);
  if (wait !== null) {
    throw new HttpError(429, 'daily_limit', "Your API keys have made all the changes they may make in a day. Reading still works.", { retryAfter: wait });
  }
}

export function requireScope(scope: ApiScope): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    if (!currentKey(c).scopes.includes(scope)) throw forbidden(`This API key lacks the "${scope}" permission.`);
    return next();
  };
}

// The admin API for a phone with admin access (/api/v1/admin). The key needs the admin scope, and
// its user must be an admin right now: the role is read with the key on every request, so a
// demoted admin's phone loses it at once.
export const requireKeyAdmin: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (!currentKey(c).scopes.includes('admin')) {
    throw forbidden('This key has no admin access. An admin can give it to a phone while allowing it to connect, in OpenInbox: Settings > Devices.');
  }
  const { role } = currentUser(c);
  if (role !== 'admin' && role !== 'owner') throw forbidden('Only admins can do this, and this key belongs to an account that is no longer an admin.');
  return next();
};

// Admin routes that set, replace or reveal the server's credentials answer only the signed-in web
// app, never a key: a lost phone with admin access must not give them away.
export function assertWebApp(c: Context<AppBindings>): void {
  if (c.get('apiKey')) throw new HttpError(403, 'web_only', "Do this in OpenInbox on the web: it changes the server's credentials.");
}

export const webOnly: MiddlewareHandler<AppBindings> = async (c, next) => {
  assertWebApp(c);
  return next();
};

// The user's mailboxes, narrowed to the ones the key is limited to.
export async function keyMailboxes(c: Context<AppBindings>): Promise<MailboxAccess[]> {
  const key = currentKey(c);
  const access = await accessibleMailboxes(c.env.DB, c.get('user')!);
  return key.mailboxIds ? access.filter((a) => key.mailboxIds!.includes(a.mailboxId)) : access;
}

export function assertKeyMailbox(c: Context<AppBindings>, mailboxId: number): void {
  const ids = currentKey(c).mailboxIds;
  if (ids && !ids.includes(mailboxId)) throw notFound('Mailbox not found.');
}

export interface CaldavUser {
  userId: number;
  email: string;
  name: string;
  role: Role;
  calendarEnabled: boolean;
}

interface CaldavKeyRow {
  id: number;
  user_id: number;
  expires_at: number | null;
  last_used_at: number | null;
  email: string;
  name: string;
  role: Role;
  status: string;
  calendar_enabled: number | null;
}

// HTTP Basic Auth for CalDAV using `email:apiKey` verified against existing api_keys.
export async function verifyCaldavBasicAuth(
  db: D1Database,
  authHeader: string | undefined,
  executionCtx: { waitUntil(promise: Promise<unknown>): void },
  ip: string | null,
): Promise<CaldavUser | null> {
  if (!authHeader) return null;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authHeader.trim());
  if (!m) return null;
  let decoded: string;
  try {
    decoded = atob(m[1]);
  } catch {
    return null;
  }
  const sep = decoded.indexOf(':');
  if (sep <= 0) return null;
  const email = decoded.slice(0, sep).trim().toLowerCase();
  const rawKey = decoded.slice(sep + 1).trim();
  if (email.length < 3 || !rawKey.startsWith(API_KEY_PREFIX) || rawKey.length < 20 || rawKey.length > 120) {
    return null;
  }
  const row = await first<CaldavKeyRow>(
    db,
    `SELECT k.id, k.user_id, k.expires_at, k.last_used_at, u.email, u.name, u.role, u.status, u.calendar_enabled
       FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`,
    await sha256Hex(rawKey),
  );
  const now = Date.now();
  if (
    !row ||
    row.status !== 'active' ||
    (row.expires_at !== null && row.expires_at <= now) ||
    row.email.trim().toLowerCase() !== email
  ) {
    return null;
  }
  const wait = allowRequest(row.user_id);
  if (wait !== null) {
    throw new HttpError(429, 'rate_limited', `Too many requests: your API keys may make ${API_PER_USER.max} per minute together.`, { retryAfter: wait });
  }
  if (!row.last_used_at || now - row.last_used_at > MINUTE) {
    executionCtx.waitUntil(
      db.prepare('UPDATE api_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ?').bind(now, ip, row.id).run().catch(() => undefined),
    );
  }
  return {
    userId: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    calendarEnabled: row.calendar_enabled === 1,
  };
}
