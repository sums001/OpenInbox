// CalDAV (WebDAV for Calendars) server routes.
// Authenticated via HTTP Basic Auth using user email + existing OpenInbox API key.
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { all, first, run } from '../db/db';
import { isSetupComplete, loadSettings } from '../db/settings';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { verifyCaldavBasicAuth, type CaldavUser } from '../auth/api-key';
import { clientIp } from '../auth/middleware';
import { containsHtmlMarkup, sanitizeDescriptionHtml } from '../../shared/html-sanitize';
import { parseIcsCalendar, serializeIcsCalendar, type IcsExportEvent } from '../../shared/ics';
import { expandEventOccurrences, isValidRrule, safeTimeZone } from '../../shared/rrule';
import {
  CALDAV_WWW_AUTH,
  calendarCollectionResponseXml,
  calendarHomeResponseXml,
  DAV_HEADERS,
  eventItemResponseXml,
  multistatusXml,
  notFoundResponseXml,
  parseCaldavReportXml,
  principalResponseXml,
} from '../../shared/caldav-xml';
import { getCalendarAccess } from '../services/calendars';
import type { EventRow } from '../services/calendar-events';

const MAX_PUT_BYTES = 1 * 1024 * 1024; // 1 MB
const CALDAV_METHODS = ['OPTIONS', 'PROPFIND', 'REPORT', 'GET', 'HEAD', 'PUT', 'DELETE'] as const;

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
  return `/caldav/principals/${encodeURIComponent(email)}/`;
}

function calendarHomeHrefOf(email: string): string {
  return `/caldav/calendars/${encodeURIComponent(email)}/`;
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

// Well-known discovery redirect.
caldav.on([...CALDAV_METHODS], '/.well-known/caldav', () => {
  return new Response(null, {
    status: 301,
    headers: {
      ...DAV_HEADERS,
      Location: '/caldav/',
    },
  });
});
caldav.on([...CALDAV_METHODS], '/.well-known/caldav/', () => {
  return new Response(null, {
    status: 301,
    headers: {
      ...DAV_HEADERS,
      Location: '/caldav/',
    },
  });
});

// Global setup / kill-switch gate + Basic Auth middleware for all /caldav routes.
caldav.use('/caldav', async (c, next) => {
  if (!(await isSetupComplete(c.env.DB))) return c.text('Finish setup first.\n', 409);
  const settings = await loadSettings(c.env.DB);
  if (settings.calendarGlobalEnabled !== 1) return c.text('Calendar is disabled.\n', 404);

  if (c.req.method === 'OPTIONS') {
    const authHeader = c.req.header('authorization');
    if (authHeader) {
      const authUser = await verifyCaldavBasicAuth(c.env.DB, authHeader, c.executionCtx, clientIp(c));
      if (!authUser) return unauthorizedResponse();
      if (!authUser.calendarEnabled) return c.text('Enable Calendar first.\n', 403);
    }
    return new Response(null, { status: 204, headers: DAV_HEADERS });
  }

  const authUser = await verifyCaldavBasicAuth(c.env.DB, c.req.header('authorization'), c.executionCtx, clientIp(c));
  if (!authUser) return unauthorizedResponse();
  if (!authUser.calendarEnabled) return c.text('Enable Calendar in OpenInbox settings first.\n', 403);
  c.set('caldavUser', authUser);
  return next();
});
caldav.use('/caldav/*', async (c, next) => {
  if (!(await isSetupComplete(c.env.DB))) return c.text('Finish setup first.\n', 409);
  const settings = await loadSettings(c.env.DB);
  if (settings.calendarGlobalEnabled !== 1) return c.text('Calendar is disabled.\n', 404);

  if (c.req.method === 'OPTIONS') {
    const authHeader = c.req.header('authorization');
    if (authHeader) {
      const authUser = await verifyCaldavBasicAuth(c.env.DB, authHeader, c.executionCtx, clientIp(c));
      if (!authUser) return unauthorizedResponse();
      if (!authUser.calendarEnabled) return c.text('Enable Calendar first.\n', 403);
    }
    return new Response(null, { status: 204, headers: DAV_HEADERS });
  }

  const authUser = await verifyCaldavBasicAuth(c.env.DB, c.req.header('authorization'), c.executionCtx, clientIp(c));
  if (!authUser) return unauthorizedResponse();
  if (!authUser.calendarEnabled) return c.text('Enable Calendar in OpenInbox settings first.\n', 403);
  c.set('caldavUser', authUser);
  return next();
});

// 1. Root service & principal discovery: /caldav and /caldav/
const handleRoot = (c: { get: (k: 'caldavUser') => CaldavUser; req: { method: string } }) => {
  const user = c.get('caldavUser');
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    return new Response('OpenInbox CalDAV endpoint\n', {
      status: 200,
      headers: { ...DAV_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  if (c.req.method === 'PROPFIND') {
    return xmlResponse(
      multistatusXml([
        principalResponseXml({
          href: '/caldav/',
          principalHref: principalHrefOf(user.email),
          calendarHomeHref: calendarHomeHrefOf(user.email),
          displayName: user.name || user.email,
          email: user.email,
        }),
      ]),
    );
  }
  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
};

caldav.on([...CALDAV_METHODS], '/caldav', handleRoot);
caldav.on([...CALDAV_METHODS], '/caldav/', handleRoot);

// 2. Principal URL: /caldav/principals/:email/
const handlePrincipal = (c: { get: (k: 'caldavUser') => CaldavUser; req: { method: string; param: (k: string) => string } }) => {
  const user = c.get('caldavUser');
  const paramEmail = safeDecode(c.req.param('email')).trim().toLowerCase();
  if (paramEmail !== user.email.trim().toLowerCase()) {
    return new Response('Forbidden\n', { status: 403, headers: DAV_HEADERS });
  }
  if (c.req.method === 'PROPFIND') {
    const pHref = principalHrefOf(user.email);
    return xmlResponse(
      multistatusXml([
        principalResponseXml({
          href: pHref,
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

caldav.on([...CALDAV_METHODS], '/caldav/principals/:email', handlePrincipal);
caldav.on([...CALDAV_METHODS], '/caldav/principals/:email/', handlePrincipal);

// 3. Calendar home collection: /caldav/calendars/:email/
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
  req: { method: string; param: (k: string) => string; header: (k: string) => string | undefined };
}) => {
  const user = c.get('caldavUser');
  const paramEmail = safeDecode(c.req.param('email')).trim().toLowerCase();
  if (paramEmail !== user.email.trim().toLowerCase()) {
    return new Response('Forbidden\n', { status: 403, headers: DAV_HEADERS });
  }
  if (c.req.method !== 'PROPFIND') {
    return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
  }
  const depth = (c.req.header('depth') ?? '1').trim();
  const homeHref = calendarHomeHrefOf(user.email);
  const responses: string[] = [
    calendarHomeResponseXml({
      href: homeHref,
      principalHref: principalHrefOf(user.email),
      displayName: user.name || user.email,
    }),
  ];

  if (depth !== '0') {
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
    for (const r of rows) {
      const isOwner = r.owner_user_id === user.userId;
      const canWrite = isOwner || r.share_permission === 'write';
      const color = isOwner ? r.color : (r.share_color || r.color);
      responses.push(
        calendarCollectionResponseXml({
          href: `${homeHref}${r.id}/`,
          name: r.name,
          description: r.description,
          color,
          ctag: `cal-${r.id}-${r.updated_at}-${r.event_count}-${r.max_event_updated_at}`,
          canWrite,
        }),
      );
    }
  }

  return xmlResponse(multistatusXml(responses));
};

caldav.on([...CALDAV_METHODS], '/caldav/calendars/:email', handleCalendarHome);
caldav.on([...CALDAV_METHODS], '/caldav/calendars/:email/', handleCalendarHome);

// 4. Calendar collection: /caldav/calendars/:email/:calendarId/
const handleCalendarCollection = async (c: {
  env: AppBindings['Bindings'];
  get: (k: 'caldavUser') => CaldavUser;
  req: { method: string; param: (k: string) => string; header: (k: string) => string | undefined; text: () => Promise<string> };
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
  const homeHref = calendarHomeHrefOf(user.email);
  const calHref = `${homeHref}${cal.id}/`;

  if (c.req.method === 'PROPFIND') {
    const depth = (c.req.header('depth') ?? '1').trim();
    const reqXml = await c.req.text().catch(() => '');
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
        name: cal.name,
        description: cal.description,
        color,
        ctag,
        canWrite,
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
            ...(wantsData
              ? {
                  calendarData: serializeIcsCalendar({
                    name: cal.name,
                    description: cal.description,
                    events: rowsToExportEvents(group),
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
                  }),
                }
              : {}),
          }),
        );
      }
      return xmlResponse(multistatusXml(responses));
    }

    // Default / calendar-query
    for (const [uid, group] of byUid) {
      if (parsed.timeRange && !eventGroupOverlapsRange(group, parsed.timeRange.startMs, parsed.timeRange.endMs)) {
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
                }),
              }
            : {}),
        }),
      );
    }
    return xmlResponse(multistatusXml(responses));
  }

  return new Response('Method Not Allowed\n', { status: 405, headers: DAV_HEADERS });
};

caldav.on([...CALDAV_METHODS], '/caldav/calendars/:email/:calendarId', handleCalendarCollection);
caldav.on([...CALDAV_METHODS], '/caldav/calendars/:email/:calendarId/', handleCalendarCollection);

// 5. Individual event resource: /caldav/calendars/:email/:calendarId/:resource (.ics)
caldav.on([...CALDAV_METHODS], '/caldav/calendars/:email/:calendarId/:resource', async (c) => {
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
