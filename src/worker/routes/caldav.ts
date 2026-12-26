// CalDAV (WebDAV for Calendars) server mounted at /api/v1/caldav.
// Authenticated via HTTP Basic Auth using user email + dedicated CalDAV app password (oical_…).
import { Hono, type MiddlewareHandler } from 'hono';
import type { AppBindings } from '../types';
import type { Role } from '../../shared/constants';
import { all, first, run } from '../db/db';
import { isSetupComplete, loadSettings } from '../db/settings';
import { sha256Hex } from '../lib/crypto';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { allowRequest, API_PER_USER } from '../auth/rate-limit';
import { MINUTE } from '../lib/time';
import { containsHtmlMarkup, sanitizeDescriptionHtml } from '../../shared/html-sanitize';
import { parseIcsCalendar, serializeIcsCalendar, type IcsExportEvent } from '../../shared/ics';
import { expandEventOccurrences, isValidRrule, safeTimeZone } from '../../shared/rrule';
import {
  CALDAV_BASE,
  CALDAV_WWW_AUTH,
  calendarCollectionResponseXml,
  calendarHomeResponseXml,
  DAV_HEADERS,
  escapeXml,
  eventItemResponseXml,
  extractProppatchUpdates,
  multistatusXml,
  notFoundResponseXml,
  parseCaldavReportXml,
  parsePropfindXml,
  principalCollectionResponseXml,
  principalResponseXml,
  principalSearchPropertySetXml,
  proppatchAckXml,
  serviceRootResponseXml,
  syncTokenUri,
  validSyncTokenErrorXml,
} from '../../shared/caldav-xml';
import { getCalendarAccess } from '../services/calendars';
import type { EventRow } from '../services/calendar-events';

const MAX_PUT_BYTES = 1 * 1024 * 1024; // 1 MB
const CALDAV_PASSWORD_PREFIX = 'oical_';
const CALDAV_METHODS = ['OPTIONS', 'PROPFIND', 'PROPPATCH', 'REPORT', 'GET', 'HEAD', 'PUT', 'DELETE', 'MKCOL', 'MKCALENDAR'] as const;

interface CaldavUser {
  userId: number;
  email: string;
  name: string;
  role: Role;
  calendarEnabled: boolean;
  caldavEnabled: boolean;
}

interface CaldavPasswordRow {
  id: string;
  user_id: number;
  last_used_at: string | null;
  email: string;
  name: string;
  role: Role;
  status: string;
  calendar_enabled: number | null;
  caldav_enabled: number;
}

type CaldavEnv = AppBindings & {
  Variables: AppBindings['Variables'] & {
    caldavUser: CaldavUser;
  };
};

export const caldav = new Hono<CaldavEnv>();

function xmlResponse(body: string, status = 207): Response {
  return new Response(body, {
    status,
    headers: {
      ...DAV_HEADERS,
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function unauthorizedResponse(): Response {
  return new Response('Authentication required.\n', {
    status: 401,
    headers: {
      ...DAV_HEADERS,
      'WWW-Authenticate': CALDAV_WWW_AUTH,
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}

function decodeBasicHeader(header: string | undefined): { email: string; secret: string } | null {
  if (!header) return null;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!m) return null;
  let decoded: string;
  try {
    const bin = atob(m[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  const sep = decoded.indexOf(':');
  if (sep <= 0) return null;
  const email = decoded.slice(0, sep).trim().toLowerCase();
  const secret = decoded.slice(sep + 1).trim();
  if (email.length < 3 || !secret) return null;
  return { email, secret };
}

async function authenticateCaldav(
  db: D1Database,
  authHeader: string | undefined,
  executionCtx: { waitUntil(promise: Promise<unknown>): void },
): Promise<{ user: CaldavUser | null; rateLimited?: number }> {
  const creds = decodeBasicHeader(authHeader);
  if (!creds || !creds.secret.startsWith(CALDAV_PASSWORD_PREFIX)) {
    return { user: null };
  }
  const row = await first<CaldavPasswordRow>(
    db,
    `SELECT p.id, p.user_id, p.last_used_at, u.email, u.name, u.role, u.status, u.calendar_enabled, u.caldav_enabled
       FROM caldav_passwords p
       JOIN users u ON u.id = p.user_id
      WHERE p.key_hash = ?`,
    await sha256Hex(creds.secret),
  );
  if (!row || row.status !== 'active' || row.email.trim().toLowerCase() !== creds.email) {
    return { user: null };
  }
  const wait = allowRequest(row.user_id);
  if (wait !== null) return { user: null, rateLimited: wait };

  const lastMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  const now = Date.now();
  if (!lastMs || Number.isNaN(lastMs) || now - lastMs > MINUTE) {
    executionCtx.waitUntil(
      db.prepare('UPDATE caldav_passwords SET last_used_at = ? WHERE id = ?').bind(new Date(now).toISOString(), row.id).run().catch(() => undefined),
    );
  }
  return {
    user: {
      userId: row.user_id,
      email: row.email,
      name: row.name,
      role: row.role,
      calendarEnabled: row.calendar_enabled === 1,
      caldavEnabled: row.caldav_enabled === 1,
    },
  };
}

function parseExdates(raw: string | null | undefined): number[] {
  const arr = parseJson<unknown[]>(raw ?? '[]', []);
  return Array.isArray(arr) ? arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : [];
}

function rowsToExportEvents(rows: EventRow[]): IcsExportEvent[] {
  return rows.map((r) => ({
    uid: r.uid,
    title: r.title,
    description: r.description,
    location: r.location,
    startAt: r.start_at,
    endAt: r.end_at,
    allDay: !!r.all_day,
    timezone: r.timezone,
    rrule: r.rrule,
    exdates: parseExdates(r.exdates),
    recurrenceIdMs: r.recurrence_instance_start,
    updatedAt: r.updated_at,
  }));
}

function eventEtag(calendarId: number, rows: EventRow[]): string {
  let maxUpdated = 0;
  for (const r of rows) {
    if (r.updated_at > maxUpdated) maxUpdated = r.updated_at;
  }
  return `"ev-${calendarId}-${maxUpdated}-${rows.length}"`;
}

function matchEtagHeader(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  return trimmed
    .split(',')
    .map((s) => s.trim().replace(/^W\//i, ''))
    .includes(etag);
}

function principalHrefOf(email: string): string {
  return `${CALDAV_BASE}/principals/${encodeURIComponent(email)}/`;
}

function calendarHomeHrefOf(email: string): string {
  return `${CALDAV_BASE}/calendars/${encodeURIComponent(email)}/`;
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

function sanitizeDesc(raw: string): string {
  return containsHtmlMarkup(raw) ? sanitizeDescriptionHtml(raw) : raw;
}

function eventGroupOverlapsRange(rows: EventRow[], startMs: number | null, endMs: number | null): boolean {
  if (startMs === null && endMs === null) return true;
  const rangeStart = startMs ?? -8_640_000_000_000_000;
  const rangeEnd = endMs ?? 8_640_000_000_000_000;
  for (const r of rows) {
    if (r.rrule) {
      const occs = expandEventOccurrences(
        { startAt: r.start_at, endAt: r.end_at, allDay: !!r.all_day, timezone: r.timezone, rrule: r.rrule },
        rangeStart,
        rangeEnd,
        new Set(parseExdates(r.exdates)),
      );
      if (occs.length > 0) return true;
    } else if (r.start_at < rangeEnd && r.end_at > rangeStart) {
      return true;
    }
  }
  return false;
}

function groupRowsByUid(rows: EventRow[]): Map<string, EventRow[]> {
  const map = new Map<string, EventRow[]>();
  for (const r of rows) {
    const list = map.get(r.uid) ?? [];
    list.push(r);
    map.set(r.uid, list);
  }
  return map;
}

function withTrailingSlash(p: string): string {
  return p.endsWith('/') ? p : `${p}/`;
}

function optionsOkResponse(): Response {
  return new Response(null, {
    status: 200,
    headers: { ...DAV_HEADERS, 'Content-Length': '0' },
  });
}

// Well-known discovery:
// - OPTIONS returns 200 + DAV headers (no auth).
// - GET/HEAD return 308 Permanent Redirect to /api/v1/caldav/.
// - PROPFIND/REPORT are handled directly (behind caldavGuard) so Apple CoreDAV never hits a
//   redirect that strips Authorization headers during its 401 -> retry handshake.
const wellKnownRedirect = async (c: { env: AppBindings['Bindings']; req: { method: string } }) => {
  if (!(await isSetupComplete(c.env.DB))) return new Response('Finish setup first.\n', { status: 409, headers: DAV_HEADERS });
  const settings = await loadSettings(c.env.DB);
  if (settings.calendarGlobalEnabled !== 1) return new Response('Calendar is disabled.\n', { status: 404, headers: DAV_HEADERS });
  if (c.req.method === 'OPTIONS') return optionsOkResponse();
  return new Response(null, {
    status: 308,
    headers: {
      ...DAV_HEADERS,
      Location: `${CALDAV_BASE}/`,
    },
  });
};
caldav.on(['OPTIONS', 'GET', 'HEAD'], '/.well-known/caldav', wellKnownRedirect);
caldav.on(['OPTIONS', 'GET', 'HEAD'], '/.well-known/caldav/', wellKnownRedirect);

// Global setup / kill-switch gate + Basic Auth middleware for CalDAV routes.
const caldavGuard: MiddlewareHandler<CaldavEnv> = async (c, next) => {
  if (!(await isSetupComplete(c.env.DB))) return new Response('Finish setup first.\n', { status: 409, headers: DAV_HEADERS });
  const settings = await loadSettings(c.env.DB);
  if (settings.calendarGlobalEnabled !== 1) return new Response('Calendar is disabled.\n', { status: 404, headers: DAV_HEADERS });

  if (c.req.method === 'OPTIONS') return optionsOkResponse();

  const { user, rateLimited } = await authenticateCaldav(c.env.DB, c.req.header('authorization'), c.executionCtx);
  if (rateLimited !== undefined) {
    return new Response(`Too many requests (limit ${API_PER_USER.max}/min).\n`, {
      status: 429,
      headers: { ...DAV_HEADERS, 'Retry-After': String(rateLimited) },
    });
  }
  if (!user) return unauthorizedResponse();
  if (!user.calendarEnabled) {
    return new Response('Enable Calendar in OpenInbox settings first.\n', { status: 403, headers: DAV_HEADERS });
  }
  if (!user.caldavEnabled) {
    return new Response('Enable CalDAV sync in Calendar settings first.\n', { status: 403, headers: DAV_HEADERS });
  }
  c.set('caldavUser', user);
  return next();
};

caldav.use('*', async (c, next) => {
  const p = new URL(c.req.url).pathname;
  const isWellKnown = p === '/.well-known/caldav' || p === '/.well-known/caldav/';
  if (isWellKnown && (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS')) {
    return next();
  }
  if (
    isWellKnown ||
    p === '/' ||
    p === '/principals' ||
    p.startsWith('/principals/') ||
    p === CALDAV_BASE ||
    p.startsWith(`${CALDAV_BASE}/`)
  ) {
    return caldavGuard(c, next);
  }
  return next();
});

// 1. Service root & discovery: /, /.well-known/caldav, /api/v1/caldav, and /api/v1/caldav/
const handleServiceRoot = async (c: {
  get: (k: 'caldavUser') => CaldavUser;
  req: { method: string; url: string; text: () => Promise<string> };
}) => {
  const user = c.get('caldavUser');
  const reqPath = new URL(c.req.url).pathname;
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    return new Response(c.req.method === 'HEAD' ? null : 'OpenInbox CalDAV endpoint\n', {
      status: 200,
      headers: { ...DAV_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  if (c.req.method === 'PROPFIND') {
    const reqXml = await c.req.text().catch(() => '');
    const propfind = parsePropfindXml(reqXml);
    return xmlResponse(
      multistatusXml([
        serviceRootResponseXml({
          href: reqPath,
          principalHref: principalHrefOf(user.email),
          calendarHomeHref: calendarHomeHrefOf(user.email),
          displayName: user.name || user.email,
          propfind,
        }),
      ]),
    );
  }
  if (c.req.method === 'REPORT') {
    const reqXml = await c.req.text().catch(() => '');
    const parsed = parseCaldavReportXml(reqXml);
    if (parsed.kind === 'principal-search-property-set') {
      return xmlResponse(principalSearchPropertySetXml(), 200);
    }
    if (parsed.kind === 'principal-property-search') {
      return xmlResponse(multistatusXml([]));
    }
    return xmlResponse(
      multistatusXml([
        serviceRootResponseXml({
          href: reqPath,
          principalHref: principalHrefOf(user.email),
          calendarHomeHref: calendarHomeHrefOf(user.email),
          displayName: user.name || user.email,
        }),
      ]),
    );
  }
  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
};

caldav.on(['OPTIONS', 'PROPFIND', 'REPORT'], '/', handleServiceRoot);
caldav.on(['PROPFIND', 'PROPPATCH', 'REPORT', 'PUT', 'DELETE', 'MKCOL', 'MKCALENDAR'], '/.well-known/caldav', handleServiceRoot);
caldav.on(['PROPFIND', 'PROPPATCH', 'REPORT', 'PUT', 'DELETE', 'MKCOL', 'MKCALENDAR'], '/.well-known/caldav/', handleServiceRoot);
caldav.on([...CALDAV_METHODS], CALDAV_BASE, handleServiceRoot);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/`, handleServiceRoot);

// 2. Principal collection root: /principals/ and /api/v1/caldav/principals/
const handlePrincipalsRoot = async (c: {
  get: (k: 'caldavUser') => CaldavUser;
  req: { method: string; url: string; text: () => Promise<string> };
}) => {
  const user = c.get('caldavUser');
  const selfHref = withTrailingSlash(new URL(c.req.url).pathname);
  if (c.req.method === 'PROPFIND') {
    const reqXml = await c.req.text().catch(() => '');
    const propfind = parsePropfindXml(reqXml);
    return xmlResponse(multistatusXml([principalCollectionResponseXml(principalHrefOf(user.email), selfHref, propfind)]));
  }
  if (c.req.method === 'REPORT') {
    const reqXml = await c.req.text().catch(() => '');
    const parsed = parseCaldavReportXml(reqXml);
    if (parsed.kind === 'principal-search-property-set') {
      return xmlResponse(principalSearchPropertySetXml(), 200);
    }
    if (parsed.kind === 'principal-property-search') {
      return xmlResponse(multistatusXml([]));
    }
    return xmlResponse(multistatusXml([principalCollectionResponseXml(principalHrefOf(user.email), selfHref)]));
  }
  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
};

caldav.on(['OPTIONS', 'PROPFIND', 'REPORT'], '/principals', handlePrincipalsRoot);
caldav.on(['OPTIONS', 'PROPFIND', 'REPORT'], '/principals/', handlePrincipalsRoot);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/principals`, handlePrincipalsRoot);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/principals/`, handlePrincipalsRoot);

// 3. Principal URL: /principals/:email/ and /api/v1/caldav/principals/:email/
const handlePrincipal = async (c: {
  get: (k: 'caldavUser') => CaldavUser;
  req: { method: string; url: string; param: (k: string) => string; text: () => Promise<string> };
}) => {
  const user = c.get('caldavUser');
  const paramEmail = safeDecode(c.req.param('email')).trim().toLowerCase();
  if (paramEmail !== user.email.trim().toLowerCase()) {
    return new Response('Forbidden\n', { status: 403, headers: DAV_HEADERS });
  }
  const selfHref = withTrailingSlash(new URL(c.req.url).pathname);
  const pHref = principalHrefOf(user.email);
  if (c.req.method === 'PROPPATCH') {
    const reqXml = await c.req.text().catch(() => '');
    return xmlResponse(proppatchAckXml(selfHref, reqXml));
  }
  if (c.req.method === 'PROPFIND') {
    const reqXml = await c.req.text().catch(() => '');
    const propfind = parsePropfindXml(reqXml);
    return xmlResponse(
      multistatusXml([
        principalResponseXml({
          href: selfHref,
          principalHref: pHref,
          calendarHomeHref: calendarHomeHrefOf(user.email),
          displayName: user.name || user.email,
          email: user.email,
          propfind,
        }),
      ]),
    );
  }
  if (c.req.method === 'REPORT') {
    const reqXml = await c.req.text().catch(() => '');
    const parsed = parseCaldavReportXml(reqXml);
    if (parsed.kind === 'principal-search-property-set') {
      return xmlResponse(principalSearchPropertySetXml(), 200);
    }
    if (parsed.kind === 'principal-property-search') {
      return xmlResponse(multistatusXml([]));
    }
    return xmlResponse(
      multistatusXml([
        principalResponseXml({
          href: selfHref,
          principalHref: pHref,
          calendarHomeHref: calendarHomeHrefOf(user.email),
          displayName: user.name || user.email,
          email: user.email,
        }),
      ]),
    );
  }
  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
};

caldav.on(['OPTIONS', 'PROPFIND', 'REPORT'], '/principals/:email', handlePrincipal);
caldav.on(['OPTIONS', 'PROPFIND', 'REPORT'], '/principals/:email/', handlePrincipal);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/principals/:email`, handlePrincipal);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/principals/:email/`, handlePrincipal);

// 4. Calendar home collection: /api/v1/caldav/calendars/:email/
interface CalListRow {
  id: number;
  name: string;
  description: string;
  color: string;
  owner_user_id: number;
  share_permission: 'read' | 'write' | null;
  share_color: string | null;
  updated_at: number;
  event_count: number;
  max_event_updated_at: number;
}

const handleCalendarHome = async (c: {
  env: AppBindings['Bindings'];
  get: (k: 'caldavUser') => CaldavUser;
  req: { method: string; url: string; param: (k: string) => string; header: (k: string) => string | undefined; text: () => Promise<string> };
}) => {
  const user = c.get('caldavUser');
  const paramEmail = safeDecode(c.req.param('email')).trim().toLowerCase();
  if (paramEmail !== user.email.trim().toLowerCase()) {
    return new Response('Forbidden\n', { status: 403, headers: DAV_HEADERS });
  }
  const homeHref = withTrailingSlash(new URL(c.req.url).pathname);
  if (c.req.method === 'PROPPATCH') {
    const reqXml = await c.req.text().catch(() => '');
    return xmlResponse(proppatchAckXml(homeHref, reqXml));
  }
  if (c.req.method !== 'PROPFIND' && c.req.method !== 'REPORT') {
    return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
  }
  const reqXml = await c.req.text().catch(() => '');
  const isReport = c.req.method === 'REPORT';
  const parsedReport = isReport ? parseCaldavReportXml(reqXml) : null;
  const propfind = isReport ? undefined : parsePropfindXml(reqXml);
  const depth = (c.req.header('depth') ?? '1').trim();
  const pHref = principalHrefOf(user.email);
  const rows = await all<CalListRow>(
    c.env.DB,
    `SELECT c.id, c.name, c.description, c.color, c.owner_user_id, c.updated_at,
            s.permission AS share_permission, s.color_override AS share_color,
            (SELECT COUNT(*) FROM calendar_events e WHERE e.calendar_id = c.id) AS event_count,
            (SELECT COALESCE(MAX(e.updated_at), 0) FROM calendar_events e WHERE e.calendar_id = c.id) AS max_event_updated_at
     FROM calendars c
     LEFT JOIN calendar_shares s ON s.calendar_id = c.id AND s.shared_with_user_id = ?
     WHERE c.owner_user_id = ? OR s.shared_with_user_id = ?
     ORDER BY (c.owner_user_id = ?) DESC, c.is_default DESC, c.created_at ASC`,
    user.userId,
    user.userId,
    user.userId,
    user.userId,
  );
  let homeMaxUpdated = 0;
  let homeEventCount = 0;
  for (const r of rows) {
    homeEventCount += Number(r.event_count ?? 0);
    homeMaxUpdated = Math.max(homeMaxUpdated, r.updated_at, Number(r.max_event_updated_at ?? 0));
  }
  const homeCtag = `home-${rows.length}-${homeEventCount}-${homeMaxUpdated}`;
  const homeToken = syncTokenUri(homeCtag);

  if (isReport && parsedReport?.kind === 'sync') {
    if (parsedReport.syncToken && parsedReport.syncToken === homeToken) {
      return xmlResponse(multistatusXml([], [`<d:sync-token>${escapeXml(homeToken)}</d:sync-token>`]));
    }
    const items = rows.map((r, idx) => {
      const isOwner = r.owner_user_id === user.userId;
      const canWrite = isOwner || r.share_permission === 'write';
      const color = isOwner ? r.color : (r.share_color || r.color);
      return calendarCollectionResponseXml({
        href: `${homeHref}${r.id}/`,
        principalHref: pHref,
        name: r.name,
        description: r.description,
        color,
        ctag: `cal-${r.id}-${r.updated_at}-${r.event_count}-${r.max_event_updated_at}`,
        canWrite,
        order: idx + 1,
      });
    });
    return xmlResponse(multistatusXml(items, [`<d:sync-token>${escapeXml(homeToken)}</d:sync-token>`]));
  }

  const responses: string[] = [
    calendarHomeResponseXml({
      href: homeHref,
      principalHref: pHref,
      displayName: user.name || user.email,
      ctag: homeCtag,
      propfind,
    }),
  ];

  if (depth !== '0') {
    rows.forEach((r, idx) => {
      const isOwner = r.owner_user_id === user.userId;
      const canWrite = isOwner || r.share_permission === 'write';
      const color = isOwner ? r.color : (r.share_color || r.color);
      responses.push(
        calendarCollectionResponseXml({
          href: `${homeHref}${r.id}/`,
          principalHref: pHref,
          name: r.name,
          description: r.description,
          color,
          ctag: `cal-${r.id}-${r.updated_at}-${r.event_count}-${r.max_event_updated_at}`,
          canWrite,
          order: idx + 1,
          propfind,
        }),
      );
    });
  }

  return xmlResponse(multistatusXml(responses));
};

caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/calendars/:email`, handleCalendarHome);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/calendars/:email/`, handleCalendarHome);

// 5. Calendar collection: /api/v1/caldav/calendars/:email/:calendarId/
const handleCalendarCollection = async (c: {
  env: AppBindings['Bindings'];
  get: (k: 'caldavUser') => CaldavUser;
  req: { method: string; url: string; param: (k: string) => string; header: (k: string) => string | undefined; text: () => Promise<string> };
}) => {
  const user = c.get('caldavUser');
  const paramEmail = safeDecode(c.req.param('email')).trim().toLowerCase();
  if (paramEmail !== user.email.trim().toLowerCase()) {
    return new Response('Forbidden\n', { status: 403, headers: DAV_HEADERS });
  }
  const calendarId = Number(c.req.param('calendarId'));
  if (!Number.isSafeInteger(calendarId) || calendarId <= 0) {
    return new Response('Calendar not found\n', { status: 404, headers: DAV_HEADERS });
  }

  let access: Awaited<ReturnType<typeof getCalendarAccess>>;
  try {
    access = await getCalendarAccess(c.env.DB, user.userId, calendarId);
  } catch {
    return new Response('Calendar not found\n', { status: 404, headers: DAV_HEADERS });
  }

  const { calendar: cal, role, shareColor } = access;
  const canWrite = role === 'owner' || role === 'write';
  const color = role === 'owner' ? cal.color : (shareColor || cal.color);
  const pHref = principalHrefOf(user.email);
  const calHref = withTrailingSlash(new URL(c.req.url).pathname);

  if (c.req.method === 'PROPPATCH') {
    const reqXml = await c.req.text().catch(() => '');
    const updates = extractProppatchUpdates(reqXml);
    if (role === 'owner' && (updates.displayName || updates.color)) {
      await run(
        c.env.DB,
        'UPDATE calendars SET name = COALESCE(?, name), color = COALESCE(?, color), updated_at = ? WHERE id = ? AND owner_user_id = ?',
        updates.displayName ?? null,
        updates.color ?? null,
        Date.now(),
        cal.id,
        user.userId,
      );
    } else if (role !== 'owner' && updates.color) {
      await run(
        c.env.DB,
        'UPDATE calendar_shares SET color_override = ? WHERE calendar_id = ? AND shared_with_user_id = ?',
        updates.color,
        cal.id,
        user.userId,
      );
    }
    return xmlResponse(proppatchAckXml(calHref, reqXml));
  }

  if (c.req.method === 'PROPFIND') {
    const depth = (c.req.header('depth') ?? '1').trim();
    const reqXml = await c.req.text().catch(() => '');
    const propfind = parsePropfindXml(reqXml);
    const wantsData = /<(?:[A-Za-z0-9_-]+:)?calendar-data\b/i.test(reqXml);
    const meta = await first<{ event_count: number; max_event_updated_at: number }>(
      c.env.DB,
      'SELECT COUNT(*) AS event_count, COALESCE(MAX(updated_at), 0) AS max_event_updated_at FROM calendar_events WHERE calendar_id = ?',
      cal.id,
    );
    const ctag = `cal-${cal.id}-${cal.updated_at}-${meta?.event_count ?? 0}-${meta?.max_event_updated_at ?? 0}`;
    const responses: string[] = [
      calendarCollectionResponseXml({
        href: calHref,
        principalHref: pHref,
        name: cal.name,
        description: cal.description,
        color,
        ctag,
        canWrite,
        propfind,
      }),
    ];

    if (depth !== '0') {
      const rows = await all<EventRow>(
        c.env.DB,
        'SELECT * FROM calendar_events WHERE calendar_id = ? ORDER BY start_at ASC',
        cal.id,
      );
      const byUid = groupRowsByUid(rows);
      for (const [uid, group] of byUid) {
        responses.push(
          eventItemResponseXml({
            href: `${calHref}${encodeURIComponent(uid)}.ics`,
            etag: eventEtag(cal.id, group),
            propfind,
            ...(wantsData
              ? {
                  calendarData: serializeIcsCalendar({
                    name: cal.name,
                    description: cal.description,
                    events: rowsToExportEvents(group),
                    caldavObject: true,
                  }),
                }
              : {}),
          }),
        );
      }
    }
    return xmlResponse(multistatusXml(responses));
  }

  if (c.req.method === 'REPORT') {
    const reqXml = await c.req.text().catch(() => '');
    const parsed = parseCaldavReportXml(reqXml);
    const rows = await all<EventRow>(
      c.env.DB,
      'SELECT * FROM calendar_events WHERE calendar_id = ? ORDER BY start_at ASC',
      cal.id,
    );
    const byUid = groupRowsByUid(rows);
    const responses: string[] = [];

    if (parsed.kind === 'multiget') {
      for (const rawHref of parsed.hrefs) {
        const cleanHref = rawHref.split('?')[0];
        const seg = cleanHref.slice(cleanHref.lastIndexOf('/') + 1);
        const uid = safeDecode(seg).replace(/\.ics$/i, '');
        const group = byUid.get(uid);
        if (!group) {
          responses.push(notFoundResponseXml(rawHref));
          continue;
        }
        responses.push(
          eventItemResponseXml({
            href: `${calHref}${encodeURIComponent(uid)}.ics`,
            etag: eventEtag(cal.id, group),
            ...(parsed.wantsCalendarData
              ? {
                  calendarData: serializeIcsCalendar({
                    name: cal.name,
                    description: cal.description,
                    events: rowsToExportEvents(group),
                    caldavObject: true,
                  }),
                }
              : {}),
          }),
        );
      }
      return xmlResponse(multistatusXml(responses));
    }

    let maxUpdated = 0;
    for (const r of rows) if (r.updated_at > maxUpdated) maxUpdated = r.updated_at;
    const ctag = `cal-${cal.id}-${cal.updated_at}-${rows.length}-${maxUpdated}`;
    const currentToken = syncTokenUri(ctag);

    if (parsed.kind === 'sync' && parsed.syncToken) {
      if (parsed.syncToken === currentToken) {
        return xmlResponse(multistatusXml([], [`<d:sync-token>${escapeXml(currentToken)}</d:sync-token>`]));
      }
      return xmlResponse(validSyncTokenErrorXml(), 403);
    }

    // calendar-query or initial sync-collection
    for (const [uid, group] of byUid) {
      if (parsed.kind === 'query' && parsed.timeRange && !eventGroupOverlapsRange(group, parsed.timeRange.startMs, parsed.timeRange.endMs)) {
        continue;
      }
      responses.push(
        eventItemResponseXml({
          href: `${calHref}${encodeURIComponent(uid)}.ics`,
          etag: eventEtag(cal.id, group),
          ...(parsed.wantsCalendarData && parsed.kind !== 'sync'
            ? {
                calendarData: serializeIcsCalendar({
                  name: cal.name,
                  description: cal.description,
                  events: rowsToExportEvents(group),
                  caldavObject: true,
                }),
              }
            : {}),
        }),
      );
    }
    const extra = parsed.kind === 'sync' ? [`<d:sync-token>${escapeXml(currentToken)}</d:sync-token>`] : [];
    return xmlResponse(multistatusXml(responses, extra));
  }

  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
};

caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/calendars/:email/:calendarId`, handleCalendarCollection);
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/calendars/:email/:calendarId/`, handleCalendarCollection);

// 6. Individual event resource: /api/v1/caldav/calendars/:email/:calendarId/:resource (.ics)
caldav.on([...CALDAV_METHODS], `${CALDAV_BASE}/calendars/:email/:calendarId/:resource`, async (c) => {
  const user = c.get('caldavUser');
  const paramEmail = safeDecode(c.req.param('email')).trim().toLowerCase();
  if (paramEmail !== user.email.trim().toLowerCase()) {
    return new Response('Forbidden\n', { status: 403, headers: DAV_HEADERS });
  }
  const calendarId = Number(c.req.param('calendarId'));
  if (!Number.isSafeInteger(calendarId) || calendarId <= 0) {
    return new Response('Calendar not found\n', { status: 404, headers: DAV_HEADERS });
  }
  const resource = safeDecode(c.req.param('resource'));
  if (!resource.toLowerCase().endsWith('.ics')) {
    return new Response('Not Found\n', { status: 404, headers: DAV_HEADERS });
  }
  const uid = resource.slice(0, -4).trim();
  if (!uid) {
    return new Response('Not Found\n', { status: 404, headers: DAV_HEADERS });
  }

  let access: Awaited<ReturnType<typeof getCalendarAccess>>;
  try {
    access = await getCalendarAccess(c.env.DB, user.userId, calendarId);
  } catch {
    return new Response('Calendar not found\n', { status: 404, headers: DAV_HEADERS });
  }
  const { calendar: cal, role } = access;
  const canWrite = role === 'owner' || role === 'write';

  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    const rows = await all<EventRow>(
      c.env.DB,
      'SELECT * FROM calendar_events WHERE calendar_id = ? AND uid = ? ORDER BY (recurrence_parent_id IS NULL) DESC, start_at ASC',
      cal.id,
      uid,
    );
    if (rows.length === 0) return new Response('Event not found\n', { status: 404, headers: DAV_HEADERS });
    const etag = eventEtag(cal.id, rows);
    if (matchEtagHeader(c.req.header('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers: { ...DAV_HEADERS, ETag: etag } });
    }
    const ics = serializeIcsCalendar({
      name: cal.name,
      description: cal.description,
      events: rowsToExportEvents(rows),
      caldavObject: true,
    });
    return new Response(c.req.method === 'HEAD' ? null : ics, {
      status: 200,
      headers: {
        ...DAV_HEADERS,
        'Content-Type': 'text/calendar; charset=utf-8',
        ETag: etag,
      },
    });
  }

  if (c.req.method === 'PUT') {
    if (!canWrite) return new Response('Forbidden: read-only calendar\n', { status: 403, headers: DAV_HEADERS });
    const raw = await c.req.text();
    if (raw.length > MAX_PUT_BYTES) {
      return new Response('Event payload exceeds 1 MB limit.\n', { status: 413, headers: DAV_HEADERS });
    }
    if (!/BEGIN:VCALENDAR/i.test(raw)) {
      return new Response('Invalid iCalendar payload.\n', { status: 400, headers: DAV_HEADERS });
    }
    const parsed = parseIcsCalendar(raw);
    if (parsed.events.length === 0) {
      return new Response('No VEVENT found in payload.\n', { status: 400, headers: DAV_HEADERS });
    }

    const existingRows = await all<EventRow>(
      c.env.DB,
      'SELECT * FROM calendar_events WHERE calendar_id = ? AND uid = ? ORDER BY (recurrence_parent_id IS NULL) DESC, start_at ASC',
      cal.id,
      uid,
    );
    const existed = existingRows.length > 0;
    const currentEtag = existed ? eventEtag(cal.id, existingRows) : null;

    if (existed && c.req.header('if-none-match')?.trim() === '*') {
      return new Response('Precondition Failed\n', { status: 412, headers: DAV_HEADERS });
    }
    const ifMatch = c.req.header('if-match');
    if (ifMatch && (!currentEtag || !matchEtagHeader(ifMatch, currentEtag))) {
      return new Response('Precondition Failed\n', { status: 412, headers: DAV_HEADERS });
    }

    const masterEvent = parsed.events.find((e) => e.recurrenceIdMs == null) ?? parsed.events[0];
    const overrideEvents = parsed.events.filter((e) => e !== masterEvent && e.recurrenceIdMs != null);
    const existingMaster = existingRows.find((r) => r.recurrence_parent_id === null);
    const masterId = existingMaster?.id ?? newId();
    const now = Date.now();
    const masterRrule = masterEvent.rrule && isValidRrule(masterEvent.rrule) ? masterEvent.rrule.trim().replace(/^RRULE:/i, '') : null;
    const masterExdates = JSON.stringify([...new Set(masterEvent.exdates)].sort((a, b) => a - b));
    const masterTz = masterEvent.allDay ? 'UTC' : safeTimeZone(masterEvent.timezone);

    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare(
          `INSERT INTO calendar_events (id, calendar_id, uid, title, description, location, start_at, end_at, all_day, timezone, rrule, exdates, recurrence_parent_id, recurrence_instance_start, created_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
           ON CONFLICT (calendar_id, uid) WHERE recurrence_parent_id IS NULL DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             location = excluded.location,
             start_at = excluded.start_at,
             end_at = excluded.end_at,
             all_day = excluded.all_day,
             timezone = excluded.timezone,
             rrule = excluded.rrule,
             exdates = excluded.exdates,
             updated_at = excluded.updated_at`,
        )
        .bind(
          masterId,
          cal.id,
          uid,
          masterEvent.title.slice(0, 200),
          sanitizeDesc(masterEvent.description).slice(0, 10_000),
          masterEvent.location.slice(0, 300),
          masterEvent.startAt,
          Math.max(masterEvent.endAt, masterEvent.startAt),
          masterEvent.allDay ? 1 : 0,
          masterTz,
          masterRrule,
          masterExdates,
          user.userId,
          now,
          now,
        ),
      c.env.DB.prepare('DELETE FROM calendar_events WHERE recurrence_parent_id = ?').bind(masterId),
    ];

    for (const ov of overrideEvents) {
      if (ov.recurrenceIdMs == null) continue;
      stmts.push(
        c.env.DB
          .prepare(
            `INSERT INTO calendar_events (id, calendar_id, uid, title, description, location, start_at, end_at, all_day, timezone, rrule, exdates, recurrence_parent_id, recurrence_instance_start, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?, ?, ?, ?)`,
          )
          .bind(
            newId(),
            cal.id,
            uid,
            ov.title.slice(0, 200),
            sanitizeDesc(ov.description).slice(0, 10_000),
            ov.location.slice(0, 300),
            ov.startAt,
            Math.max(ov.endAt, ov.startAt),
            ov.allDay ? 1 : 0,
            ov.allDay ? 'UTC' : safeTimeZone(ov.timezone),
            masterId,
            ov.recurrenceIdMs,
            user.userId,
            now,
            now,
          ),
      );
    }

    stmts.push(c.env.DB.prepare('UPDATE calendars SET updated_at = ? WHERE id = ?').bind(now, cal.id));
    await c.env.DB.batch(stmts);

    const savedRows = await all<EventRow>(c.env.DB, 'SELECT * FROM calendar_events WHERE calendar_id = ? AND uid = ?', cal.id, uid);
    const nextEtag = eventEtag(cal.id, savedRows);
    return new Response(null, {
      status: existed ? 204 : 201,
      headers: { ...DAV_HEADERS, ETag: nextEtag },
    });
  }

  if (c.req.method === 'DELETE') {
    if (!canWrite) return new Response('Forbidden: read-only calendar\n', { status: 403, headers: DAV_HEADERS });
    const res = await run(c.env.DB, 'DELETE FROM calendar_events WHERE calendar_id = ? AND uid = ?', cal.id, uid);
    if (!res.meta.changes) return new Response('Event not found\n', { status: 404, headers: DAV_HEADERS });
    await run(c.env.DB, 'UPDATE calendars SET updated_at = ? WHERE id = ?', Date.now(), cal.id);
    return new Response(null, { status: 204, headers: DAV_HEADERS });
  }

  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
});
