// Fixed-window attempt counters in D1, for login and other password or key checks.
import { tooMany } from '../lib/errors';

export interface Limit {
  max: number;
  windowMs: number;
}

export const LOGIN_PER_IP: Limit = { max: 20, windowMs: 15 * 60_000 };
export const LOGIN_PER_ACCOUNT: Limit = { max: 6, windowMs: 15 * 60_000 };
export const KEY_CHECK_PER_IP: Limit = { max: 6, windowMs: 15 * 60_000 };
// Wrong pairing codes from one address (a short code is 40 bits and lives 5 minutes).
export const PAIR_PER_IP: Limit = { max: 10, windowMs: 15 * 60_000 };
// Per user across all their API keys. Counted in memory (allowRequest), so a request that only
// reads writes nothing to D1.
export const API_PER_USER: Limit = { max: 60, windowMs: 60_000 };
// JMAP clients issue parallel sync and blob requests, so they get a higher per-minute allowance.
export const JMAP_PER_USER: Limit = { max: 120, windowMs: 60_000 };
// What one user's API keys may write to D1 in a day, in rows: 15% of the free plan's 100,000.
// Past those, D1 refuses every query until midnight UTC, and incoming mail isn't stored.
export const API_WRITES_PER_USER: Limit = { max: 15_000, windowMs: 24 * 3_600_000 };
// Measured rows per change, index updates included: moving a conversation to another folder
// writes 3, sending a message about 40 plus 2 for each recipient.
export const ROWS_PER_THREAD_ACTION = 3;
export const rowsPerSend = (recipients: number) => 40 + 2 * recipients;

export const clientIpKey = (scope: string, ip: string) => `${scope}:ip:${ip}`;
export const accountKey = (scope: string, email: string) => `${scope}:user:${email.toLowerCase()}`;

interface Row {
  count: number;
  window_start: number;
}

// Seconds until the key may try again, or null when it isn't limited.
export async function limitedFor(db: D1Database, key: string, limit: Limit): Promise<number | null> {
  const row = await db.prepare('SELECT count, window_start FROM auth_attempts WHERE key = ?').bind(key).first<Row>();
  const now = Date.now();
  if (row && now - row.window_start < limit.windowMs && row.count >= limit.max) return Math.ceil((row.window_start + limit.windowMs - now) / 1000);
  return null;
}

export function limitedError(retryAfter: number) {
  return tooMany(`Too many attempts. Try again in ${Math.ceil(retryAfter / 60)} minutes.`, retryAfter);
}

export async function assertNotLimited(db: D1Database, key: string, limit: Limit): Promise<void> {
  const retryAfter = await limitedFor(db, key, limit);
  if (retryAfter !== null) throw limitedError(retryAfter);
}

export async function recordFailure(db: D1Database, key: string, limit: Limit): Promise<void> {
  await addToWindow(db, key, limit, 1);
}

async function addToWindow(db: D1Database, key: string, limit: Limit, amount: number): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO auth_attempts (key, count, window_start) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN ? - window_start >= ? THEN excluded.count ELSE count + excluded.count END,
         window_start = CASE WHEN ? - window_start >= ? THEN ? ELSE window_start END`,
    )
    .bind(key, amount, now, now, limit.windowMs, now, limit.windowMs, now)
    .run();
}

// The network an address counts as for "signed in from here before": the IPv4 address itself, or
// the /64 of an IPv6 address, written out in full. Anything unrecognized stays as it is.
export function loginNetwork(ip: string): string | null {
  if (!ip || ip === 'unknown') return null;
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail, extra] = ip.split('::');
  if (extra !== undefined) return ip;
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return ip;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

export async function rememberLogin(db: D1Database, userId: number, ip: string): Promise<void> {
  const network = loginNetwork(ip);
  if (!network) return;
  await db
    .prepare('INSERT INTO known_logins (user_id, network, last_at) VALUES (?, ?, ?) ON CONFLICT (user_id, network) DO UPDATE SET last_at = excluded.last_at')
    .bind(userId, network, Date.now())
    .run();
}

export async function knownLogin(db: D1Database, userId: number, ip: string): Promise<boolean> {
  const network = loginNetwork(ip);
  if (!network) return false;
  return !!(await db.prepare('SELECT 1 AS hit FROM known_logins WHERE user_id = ? AND network = ?').bind(userId, network).first());
}

export async function clearFailures(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM auth_attempts WHERE key = ?').bind(key).run();
}

const requests = new Map<number, { count: number; start: number }>();
const jmapRequests = new Map<number, { count: number; start: number }>();

function checkWindow(map: Map<number, { count: number; start: number }>, limit: Limit, userId: number, now: number): number | null {
  const current = map.get(userId);
  if (!current || now - current.start >= limit.windowMs) {
    if (map.size >= 1000) for (const [id, r] of map) if (now - r.start >= limit.windowMs) map.delete(id);
    map.set(userId, { count: 1, start: now });
    return null;
  }
  if (current.count >= limit.max) return Math.max(1, Math.ceil((current.start + limit.windowMs - now) / 1000));
  current.count += 1;
  return null;
}

// Counts one API request of the user, or returns the seconds to wait when the minute is full. Each
// isolate keeps its own count, so a client that reaches several of them can get somewhat more
// through. That is fine here: this limit is about load, and spendWrites guards the D1 budget.
export function allowRequest(userId: number, now = Date.now()): number | null {
  return checkWindow(requests, API_PER_USER, userId, now);
}

export function allowJmapRequest(userId: number, now = Date.now()): number | null {
  return checkWindow(jmapRequests, JMAP_PER_USER, userId, now);
}

// Takes `rows` from the user's daily allowance of API writes, or returns the seconds to wait when
// they don't fit. Costs one write of its own, only for requests that change something; a refused
// one is a read, so hammering past the limit doesn't spend writes either.
export async function spendWrites(db: D1Database, userId: number, rows: number): Promise<number | null> {
  const key = `api:writes:${userId}`;
  const now = Date.now();
  const current = await db.prepare('SELECT count, window_start FROM auth_attempts WHERE key = ?').bind(key).first<Row>();
  if (current && now - current.window_start < API_WRITES_PER_USER.windowMs && current.count + rows > API_WRITES_PER_USER.max) {
    return Math.max(1, Math.ceil((current.window_start + API_WRITES_PER_USER.windowMs - now) / 1000));
  }
  await addToWindow(db, key, API_WRITES_PER_USER, rows);
  return null;
}
