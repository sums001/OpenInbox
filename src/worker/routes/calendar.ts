// Calendar API routes (authenticated via requireUser).
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { currentUser } from '../auth/middleware';
import { all, first, run } from '../db/db';
import { loadSettings } from '../db/settings';
import { randomToken, sha256Hex } from '../lib/crypto';
import { badRequest, forbidden, HttpError, notFound } from '../lib/errors';
import { verifyPassword } from '../lib/password';
import { body, intParam } from '../lib/validate';
import { clientIp } from '../auth/middleware';
import { audit } from '../services/audit';
import { serializeIcsCalendar } from '../../shared/ics';
import {
  caldavPasswordCreateSchema,
  caldavToggleSchema,
  calendarCreateSchema,
  calendarEventCreateSchema,
  calendarEventPatchSchema,
  calendarIcsTokenSchema,
  calendarImportIcsSchema,
  calendarPatchSchema,
  calendarPreferencesSchema,
  calendarShareCreateSchema,
  calendarSharePatchSchema,
  calendarSubscriptionCreateSchema,
  calendarSubscriptionPatchSchema,
} from '../../shared/schemas';
import { ensureDefaultCalendar } from '../services/calendar-provision';
import { createCalendar, deleteCalendar, getCalendarAccess, getCalendarDtoForUser, listCalendarsForUser, updateCalendar } from '../services/calendars';
import { createEvent, deleteEvent, importIcsIntoCalendar, listEventsForRange, updateEvent, type EventRow } from '../services/calendar-events';
import { addShare, listShares, removeShare, updateShare } from '../services/calendar-shares';
import { createSubscription, deleteSubscription, refreshSubscription, updateSubscription } from '../services/calendar-subscriptions';

function parseTimeQuery(raw: string | undefined, name: string): number {
  if (!raw) throw badRequest(`Missing ${name} query parameter.`);
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && /^\d+$/.test(raw.trim())) return asNum;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw badRequest(`Invalid ${name} timestamp.`);
  return parsed;
}

export const calendar = new Hono<AppBindings>();

// Public unauthenticated read-only .ics feed route (mounted before requireUser in app.ts).
export const calendarPublicIcs = new Hono<AppBindings>();

calendarPublicIcs.get('/:token', async (c) => {
  const settings = await loadSettings(c.env.DB);
  if (settings.calendarGlobalEnabled !== 1) throw notFound('Calendar feed not found.');
  const token = c.req.param('token').replace(/\.ics$/i, '');
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(token)) throw notFound('Calendar feed not found.');
  const cal = await first<{
    id: number;
    name: string;
    description: string;
    updated_at: number;
    event_count: number;
    max_event_updated_at: number;
  }>(
    c.env.DB,
    `SELECT c.id, c.name, c.description, c.updated_at,
            (SELECT COUNT(*) FROM calendar_events e WHERE e.calendar_id = c.id) AS event_count,
            (SELECT COALESCE(MAX(e.updated_at), 0) FROM calendar_events e WHERE e.calendar_id = c.id) AS max_event_updated_at
     FROM calendars c
     WHERE c.ics_share_token = ? AND c.ics_share_enabled = 1
     LIMIT 1`,
    token,
  );
  if (!cal) throw notFound('Calendar feed not found.');
  const etag = `"cal-${cal.id}-${cal.updated_at}-${cal.event_count}-${cal.max_event_updated_at}"`;
  const inm = c.req.header('if-none-match');
  if (
    inm &&
    (inm.trim() === '*' ||
      inm
        .split(',')
        .map((s) => s.trim().replace(/^W\//i, ''))
        .includes(etag))
  ) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'public, max-age=300',
      },
    });
  }
  const rows = await all<EventRow>(
    c.env.DB,
    'SELECT * FROM calendar_events WHERE calendar_id = ? ORDER BY start_at ASC',
    cal.id,
  );
  const ics = serializeIcsCalendar({
    name: cal.name,
    description: cal.description,
    events: rows.map((r) => ({
      uid: r.uid,
      title: r.title,
      description: r.description,
      location: r.location,
      startAt: r.start_at,
      endAt: r.end_at,
      allDay: !!r.all_day,
      timezone: r.timezone,
      rrule: r.rrule,
      exdates: (() => {
        try {
          const parsed = JSON.parse(r.exdates || '[]');
          return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === 'number') : [];
        } catch {
          return [];
        }
      })(),
      recurrenceIdMs: r.recurrence_instance_start,
      updatedAt: r.updated_at,
    })),
  });
  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="calendar.ics"',
      'Cache-Control': 'public, max-age=300',
      ETag: etag,
    },
  });
});

// Block all authenticated Calendar endpoints when the admin kill switch is active.
calendar.use('*', async (c, next) => {
  const settings = c.get('settings');
  if (settings.calendarGlobalEnabled !== 1) {
    throw forbidden('Calendar is disabled on this instance.');
  }
  await next();
});

// Opt-in / opt-out & regional preferences (allowed before calendarEnabled === true).
calendar.post('/enable', async (c) => {
  const user = currentUser(c);
  await run(c.env.DB, 'UPDATE users SET calendar_enabled = 1 WHERE id = ?', user.id);
  await ensureDefaultCalendar(c.env.DB, user.id);
  return c.json({ ok: true, calendarEnabled: true });
});

calendar.post('/disable', async (c) => {
  const user = currentUser(c);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM calendar_events WHERE calendar_id IN (SELECT id FROM calendars WHERE owner_user_id = ?)').bind(user.id),
    c.env.DB.prepare('DELETE FROM calendar_shares WHERE calendar_id IN (SELECT id FROM calendars WHERE owner_user_id = ?)').bind(user.id),
    c.env.DB.prepare('DELETE FROM calendar_shares WHERE shared_with_user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM calendar_subscriptions WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM calendars WHERE owner_user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM caldav_passwords WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('UPDATE users SET calendar_enabled = 0, caldav_enabled = 0 WHERE id = ?').bind(user.id),
  ]);
  return c.json({ ok: true, calendarEnabled: false });
});

calendar.patch('/preferences', async (c) => {
  const user = currentUser(c);
  const input = await body(c, calendarPreferencesSchema);
  const weekStart = input.weekStart ?? user.calendarWeekStart;
  const timeFormat = input.timeFormat ?? user.calendarTimeFormat;
  await run(c.env.DB, 'UPDATE users SET calendar_week_start = ?, calendar_time_format = ? WHERE id = ?', weekStart, timeFormat, user.id);
  return c.json({ weekStart, timeFormat });
});

// Require explicit user opt-in for all calendar data endpoints.
calendar.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (
    path.endsWith('/calendar/enable') ||
    path.endsWith('/calendar/disable') ||
    path.endsWith('/calendar/preferences')
  ) {
    await next();
    return;
  }
  const user = currentUser(c);
  if (user.calendarEnabled !== true) {
    throw new HttpError(403, 'calendar_not_enabled', 'Enable Calendar first.');
  }
  await next();
});

calendar.get('/calendars', async (c) => {
  const user = currentUser(c);
  return c.json(await listCalendarsForUser(c.env.DB, user.id));
});

calendar.post('/calendars', async (c) => {
  const user = currentUser(c);
  const input = await body(c, calendarCreateSchema);
  return c.json(await createCalendar(c.env.DB, user.id, input), 201);
});

calendar.patch('/calendars/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const patch = await body(c, calendarPatchSchema);
  return c.json(await updateCalendar(c.env.DB, user.id, id, patch));
});

calendar.delete('/calendars/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  await deleteCalendar(c.env.DB, user.id, id);
  return c.json({ ok: true });
});

// CalDAV opt-in toggle & dedicated app passwords (never expose secrets or hashes on GET).
const MAX_CALDAV_PASSWORDS = 20;

calendar.patch('/caldav', async (c) => {
  const user = currentUser(c);
  const { enabled } = await body(c, caldavToggleSchema);
  await run(c.env.DB, 'UPDATE users SET caldav_enabled = ? WHERE id = ?', enabled ? 1 : 0, user.id);
  return c.json({ ok: true, caldavEnabled: enabled });
});

calendar.get('/caldav/passwords', async (c) => {
  const user = currentUser(c);
  const rows = await all<{
    id: string;
    name: string;
    key_prefix: string;
    last_used_at: string | null;
    created_at: string;
  }>(
    c.env.DB,
    'SELECT id, name, key_prefix, last_used_at, created_at FROM caldav_passwords WHERE user_id = ? ORDER BY created_at DESC',
    user.id,
  );
  return c.json({
    passwords: rows.map((r) => ({
      id: r.id,
      name: r.name,
      keyPrefix: r.key_prefix,
      lastUsedAt: r.last_used_at,
      createdAt: r.created_at,
    })),
  });
});

calendar.post('/caldav/passwords', async (c) => {
  const user = currentUser(c);
  const input = await body(c, caldavPasswordCreateSchema);
  const row = await first<{ password_hash: string }>(c.env.DB, 'SELECT password_hash FROM users WHERE id = ?', user.id);
  if (!row || !(await verifyPassword(input.password, row.password_hash))) {
    throw new HttpError(403, 'wrong_password', 'Your current password is not correct.');
  }
  const count = await first<{ n: number }>(c.env.DB, 'SELECT COUNT(*) AS n FROM caldav_passwords WHERE user_id = ?', user.id);
  if ((count?.n ?? 0) >= MAX_CALDAV_PASSWORDS) {
    throw badRequest(`You can have at most ${MAX_CALDAV_PASSWORDS} CalDAV app passwords. Revoke one you no longer use.`);
  }
  const secret = `oical_${randomToken(24)}`;
  const keyPrefix = secret.slice(0, 12);
  const keyHash = await sha256Hex(secret);
  const id = randomToken(12);
  const createdAt = new Date().toISOString();
  await run(
    c.env.DB,
    'INSERT INTO caldav_passwords (id, user_id, name, key_prefix, key_hash, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    id,
    user.id,
    input.name,
    keyPrefix,
    keyHash,
    createdAt,
  );
  await audit(c.env.DB, {
    userId: user.id,
    action: 'calendar.caldav_password_created',
    target: keyPrefix,
    details: { name: input.name },
    ip: clientIp(c),
  });
  return c.json({ id, name: input.name, keyPrefix, lastUsedAt: null, createdAt, password: secret }, 201);
});

calendar.delete('/caldav/passwords/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id').trim();
  if (!id || id.length > 64) throw badRequest('Invalid app password id.');
  const existing = await first<{ key_prefix: string }>(
    c.env.DB,
    'SELECT key_prefix FROM caldav_passwords WHERE id = ? AND user_id = ?',
    id,
    user.id,
  );
  if (!existing) throw notFound('App password not found.');
  await run(c.env.DB, 'DELETE FROM caldav_passwords WHERE id = ? AND user_id = ?', id, user.id);
  await audit(c.env.DB, {
    userId: user.id,
    action: 'calendar.caldav_password_revoked',
    target: existing.key_prefix,
    ip: clientIp(c),
  });
  return c.json({ ok: true });
});

calendar.post('/calendars/:id/import', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const { ics } = await body(c, calendarImportIcsSchema);
  return c.json(await importIcsIntoCalendar(c.env.DB, user.id, id, ics));
});

calendar.get('/calendars/:id/export', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const { calendar: cal } = await getCalendarAccess(c.env.DB, user.id, id);
  const rows = await all<EventRow>(
    c.env.DB,
    'SELECT * FROM calendar_events WHERE calendar_id = ? ORDER BY start_at ASC',
    cal.id,
  );
  const ics = serializeIcsCalendar({
    name: cal.name,
    description: cal.description,
    events: rows.map((r) => ({
      uid: r.uid,
      title: r.title,
      description: r.description,
      location: r.location,
      startAt: r.start_at,
      endAt: r.end_at,
      allDay: !!r.all_day,
      timezone: r.timezone,
      rrule: r.rrule,
      exdates: (() => {
        try {
          const parsed = JSON.parse(r.exdates || '[]');
          return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === 'number') : [];
        } catch {
          return [];
        }
      })(),
      recurrenceIdMs: r.recurrence_instance_start,
      updatedAt: r.updated_at,
    })),
  });
  const slug = cal.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'calendar';
  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${slug}.ics"`,
    },
  });
});

calendar.get('/calendars/:id/shares', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  return c.json({ shares: await listShares(c.env.DB, user.id, id) });
});

calendar.post('/calendars/:id/shares', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const input = await body(c, calendarShareCreateSchema);
  return c.json(await addShare(c.env.DB, user.id, id, input), 201);
});

calendar.patch('/calendars/:id/shares', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const input = await body(c, calendarSharePatchSchema);
  return c.json(await updateShare(c.env.DB, user.id, id, input));
});

calendar.patch('/calendars/:id/shares/:shareId', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const shareId = intParam(c, 'shareId');
  const input = await body(c, calendarSharePatchSchema);
  return c.json(await updateShare(c.env.DB, user.id, id, { ...input, shareId }));
});

calendar.delete('/calendars/:id/shares', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const q = c.req.query('shareId');
  const shareId = q ? Number(q) : undefined;
  if (q && (!Number.isSafeInteger(shareId) || shareId! <= 0)) throw badRequest('Invalid shareId.');
  await removeShare(c.env.DB, user.id, id, shareId);
  return c.json({ ok: true });
});

calendar.delete('/calendars/:id/shares/:shareId', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const shareId = intParam(c, 'shareId');
  await removeShare(c.env.DB, user.id, id, shareId);
  return c.json({ ok: true });
});

calendar.post('/calendars/:id/ics', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const input = await body(c, calendarIcsTokenSchema);
  const { calendar: row, role } = await getCalendarAccess(c.env.DB, user.id, id);
  if (role !== 'owner') throw forbidden('Only the calendar owner can manage the .ics feed link.');
  const token = input.regenerate || (input.enabled && !row.ics_share_token) ? randomToken(32) : row.ics_share_token;
  await run(
    c.env.DB,
    'UPDATE calendars SET ics_share_enabled = ?, ics_share_token = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?',
    input.enabled ? 1 : 0,
    token,
    Date.now(),
    id,
    user.id,
  );
  return c.json(await getCalendarDtoForUser(c.env.DB, user.id, id));
});

calendar.post('/subscriptions', async (c) => {
  const user = currentUser(c);
  const input = await body(c, calendarSubscriptionCreateSchema);
  return c.json(await createSubscription(c.env.DB, user.id, input), 201);
});

calendar.patch('/subscriptions/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const patch = await body(c, calendarSubscriptionPatchSchema);
  return c.json(await updateSubscription(c.env.DB, user.id, id, patch));
});

calendar.post('/subscriptions/:id/refresh', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  return c.json(await refreshSubscription(c.env.DB, user.id, id));
});

calendar.delete('/subscriptions/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  await deleteSubscription(c.env.DB, user.id, id);
  return c.json({ ok: true });
});

calendar.get('/events', async (c) => {
  const user = currentUser(c);
  const startMs = parseTimeQuery(c.req.query('start'), 'start');
  const endMs = parseTimeQuery(c.req.query('end'), 'end');
  const events = await listEventsForRange(c.env.DB, user.id, startMs, endMs, c.executionCtx);
  return c.json({ events });
});

calendar.post('/events', async (c) => {
  const user = currentUser(c);
  const input = await body(c, calendarEventCreateSchema);
  const row = await createEvent(c.env.DB, user.id, input);
  return c.json(
    {
      id: row.id,
      calendarId: row.calendar_id,
      uid: row.uid,
      title: row.title,
      description: row.description,
      location: row.location,
      startAt: row.start_at,
      endAt: row.end_at,
      allDay: !!row.all_day,
      timezone: row.timezone,
      rrule: row.rrule,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    201,
  );
});

calendar.patch('/events/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const patch = await body(c, calendarEventPatchSchema);
  const row = await updateEvent(c.env.DB, user.id, id, patch);
  return c.json({
    id: row.id,
    calendarId: row.calendar_id,
    uid: row.uid,
    title: row.title,
    description: row.description,
    location: row.location,
    startAt: row.start_at,
    endAt: row.end_at,
    allDay: !!row.all_day,
    timezone: row.timezone,
    rrule: row.rrule,
    recurrenceParentId: row.recurrence_parent_id,
    instanceStartAt: row.recurrence_instance_start,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
});

calendar.delete('/events/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const scopeParam = c.req.query('scope');
  const scope = scopeParam === 'single' ? 'single' : 'all';
  const rawInst = c.req.query('instanceStartAt');
  const instanceStartAt = rawInst ? Number(rawInst) : undefined;
  await deleteEvent(c.env.DB, user.id, id, {
    scope,
    instanceStartAt: Number.isFinite(instanceStartAt) ? instanceStartAt : undefined,
  });
  return c.json({ ok: true });
});
