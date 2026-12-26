// Calendar API routes (authenticated via requireUser).
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { currentUser } from '../auth/middleware';
import { badRequest } from '../lib/errors';
import { body, intParam } from '../lib/validate';
import {
  calendarCreateSchema,
  calendarEventCreateSchema,
  calendarEventPatchSchema,
  calendarPatchSchema,
  calendarShareCreateSchema,
  calendarSharePatchSchema,
} from '../../shared/schemas';
import { createCalendar, deleteCalendar, listCalendarsForUser, updateCalendar } from '../services/calendars';
import { createEvent, deleteEvent, listEventsForRange, updateEvent } from '../services/calendar-events';
import { addShare, listShares, removeShare, updateShare } from '../services/calendar-shares';

function parseTimeQuery(raw: string | undefined, name: string): number {
  if (!raw) throw badRequest(`Missing ${name} query parameter.`);
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && /^\d+$/.test(raw.trim())) return asNum;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw badRequest(`Invalid ${name} timestamp.`);
  return parsed;
}

export const calendar = new Hono<AppBindings>();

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

calendar.get('/events', async (c) => {
  const user = currentUser(c);
  const startMs = parseTimeQuery(c.req.query('start'), 'start');
  const endMs = parseTimeQuery(c.req.query('end'), 'end');
  const events = await listEventsForRange(c.env.DB, user.id, startMs, endMs);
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
});

calendar.delete('/events/:id', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  await deleteEvent(c.env.DB, user.id, id);
  return c.json({ ok: true });
});
