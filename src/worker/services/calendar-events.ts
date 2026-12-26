// Calendar event CRUD and range querying with RFC 5545 recurrence expansion.
import { all, first, run } from '../db/db';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { expandEventOccurrences, isValidRrule, safeTimeZone } from '../../shared/rrule';
import { containsHtmlMarkup, sanitizeDescriptionHtml } from '../../shared/html-sanitize';
import { ensureDefaultCalendar } from './calendar-provision';
import { getCalendarAccess } from './calendars';
import { listSubscriptionEventsForRange } from './calendar-subscriptions';

const MAX_RANGE_MS = 400 * 86_400_000;

export interface EventRow {
  id: number;
  calendar_id: number;
  uid: string;
  title: string;
  description: string;
  location: string;
  start_at: number;
  end_at: number;
  all_day: number;
  timezone: string;
  rrule: string | null;
  created_by_user_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface EventOccurrenceDto {
  id: string;
  eventId: number;
  calendarId: number;
  source: 'calendar' | 'subscription';
  subscriptionId?: number;
  uid: string;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  calendarName: string;
  calendarColor: string;
  canEdit: boolean;
  organizerName?: string;
  organizerEmail?: string;
}

interface EventJoinRow extends EventRow {
  calendar_name: string;
  calendar_color: string;
  owner_user_id: number;
  owner_name: string;
  owner_email: string;
  share_permission: 'read' | 'write' | null;
  share_color: string | null;
}

export async function listEventsForRange(
  db: D1Database,
  userId: number,
  startMs: number,
  endMs: number,
): Promise<EventOccurrenceDto[]> {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw badRequest('Provide a valid start and end range with end after start.');
  }
  if (endMs - startMs > MAX_RANGE_MS) {
    throw badRequest('Date range cannot exceed 400 days.');
  }
  await ensureDefaultCalendar(db, userId);

  const rows = await all<EventJoinRow>(
    db,
    `SELECT e.*,
            c.name AS calendar_name,
            c.color AS calendar_color,
            c.owner_user_id,
            u.name AS owner_name,
            u.email AS owner_email,
            s.permission AS share_permission,
            s.color_override AS share_color
     FROM calendar_events e
     JOIN calendars c ON c.id = e.calendar_id
     JOIN users u ON u.id = c.owner_user_id
     LEFT JOIN calendar_shares s ON s.calendar_id = c.id AND s.shared_with_user_id = ?
     WHERE (
       (c.owner_user_id = ? AND c.is_visible = 1)
       OR (s.shared_with_user_id = ? AND s.is_visible = 1)
     )
     AND (
       (e.rrule IS NULL AND e.start_at < ? AND e.end_at > ?)
       OR (e.rrule IS NOT NULL AND e.start_at <= ?)
     )
     ORDER BY e.start_at ASC`,
    userId,
    userId,
    userId,
    endMs,
    startMs,
    endMs,
  );

  const out: EventOccurrenceDto[] = [];
  for (const row of rows) {
    const isOwner = row.owner_user_id === userId;
    const canEdit = isOwner || row.share_permission === 'write';
    const color = isOwner ? row.calendar_color : (row.share_color || row.calendar_color);
    const expanded = expandEventOccurrences(
      {
        startAt: row.start_at,
        endAt: row.end_at,
        allDay: !!row.all_day,
        timezone: row.timezone,
        rrule: row.rrule,
      },
      startMs,
      endMs,
    );
    for (const occ of expanded) {
      out.push({
        id: row.rrule ? `ev-${row.id}-${occ.startAt}` : `ev-${row.id}`,
        eventId: row.id,
        calendarId: row.calendar_id,
        source: 'calendar',
        uid: row.uid,
        title: row.title,
        description: row.description,
        location: row.location,
        startAt: occ.startAt,
        endAt: occ.endAt,
        allDay: !!row.all_day,
        timezone: row.timezone,
        rrule: row.rrule,
        calendarName: row.calendar_name,
        calendarColor: color,
        canEdit,
        organizerName: row.owner_name,
        organizerEmail: row.owner_email,
      });
    }
  }
  const subEvents = await listSubscriptionEventsForRange(db, userId, startMs, endMs);
  out.push(...subEvents);
  return out.sort((a, b) => a.startAt - b.startAt);
}

export interface CreateEventInput {
  calendarId: number;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
}

function normalizeRrule(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = raw.trim().replace(/^RRULE:/i, '');
  if (!cleaned) return null;
  if (!isValidRrule(cleaned)) {
    throw badRequest('Invalid recurrence rule (RRULE).');
  }
  return cleaned;
}

function sanitizeDescription(raw: string): string {
  return containsHtmlMarkup(raw) ? sanitizeDescriptionHtml(raw) : raw;
}

export async function createEvent(db: D1Database, userId: number, input: CreateEventInput): Promise<EventRow> {
  const { role } = await getCalendarAccess(db, userId, input.calendarId);
  if (role !== 'owner' && role !== 'write') {
    throw forbidden('You only have view access to this calendar.');
  }
  if (input.endAt < input.startAt) {
    throw badRequest('End time must be on or after the start time.');
  }
  const rrule = normalizeRrule(input.rrule);
  const tz = input.allDay ? 'UTC' : safeTimeZone(input.timezone);
  const description = sanitizeDescription(input.description);
  const id = newId();
  const uid = `${id}-${crypto.randomUUID().slice(0, 8)}@openinbox`;
  const now = Date.now();
  await run(
    db,
    `INSERT INTO calendar_events (id, calendar_id, uid, title, description, location, start_at, end_at, all_day, timezone, rrule, created_by_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.calendarId,
    uid,
    input.title,
    description,
    input.location,
    input.startAt,
    input.endAt,
    input.allDay ? 1 : 0,
    tz,
    rrule,
    userId,
    now,
    now,
  );
  return (await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', id))!;
}

export async function updateEvent(
  db: D1Database,
  userId: number,
  eventId: number,
  patch: Partial<CreateEventInput>,
): Promise<EventRow> {
  const existing = await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', eventId);
  if (!existing) throw notFound('Event not found.');

  const sourceAccess = await getCalendarAccess(db, userId, existing.calendar_id);
  if (sourceAccess.role !== 'owner' && sourceAccess.role !== 'write') {
    throw forbidden('You only have view access to this calendar.');
  }

  const targetCalendarId = patch.calendarId ?? existing.calendar_id;
  if (targetCalendarId !== existing.calendar_id) {
    const destAccess = await getCalendarAccess(db, userId, targetCalendarId);
    if (destAccess.role !== 'owner' && destAccess.role !== 'write') {
      throw forbidden('You do not have permission to move events to that calendar.');
    }
  }

  const startAt = patch.startAt ?? existing.start_at;
  const endAt = patch.endAt ?? existing.end_at;
  if (endAt < startAt) {
    throw badRequest('End time must be on or after the start time.');
  }

  const allDay = patch.allDay !== undefined ? patch.allDay : !!existing.all_day;
  const timezone = allDay ? 'UTC' : safeTimeZone(patch.timezone ?? existing.timezone);
  const rrule = patch.rrule !== undefined ? normalizeRrule(patch.rrule) : existing.rrule;
  const now = Date.now();

  await run(
    db,
    `UPDATE calendar_events
     SET calendar_id = ?, title = ?, description = ?, location = ?, start_at = ?, end_at = ?, all_day = ?, timezone = ?, rrule = ?, updated_at = ?
     WHERE id = ?`,
    targetCalendarId,
    patch.title ?? existing.title,
    patch.description !== undefined ? sanitizeDescription(patch.description) : existing.description,
    patch.location ?? existing.location,
    startAt,
    endAt,
    allDay ? 1 : 0,
    timezone,
    rrule,
    now,
    eventId,
  );
  return (await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', eventId))!;
}

export async function deleteEvent(db: D1Database, userId: number, eventId: number): Promise<void> {
  const existing = await first<EventRow>(db, 'SELECT id, calendar_id FROM calendar_events WHERE id = ?', eventId);
  if (!existing) throw notFound('Event not found.');
  const { role } = await getCalendarAccess(db, userId, existing.calendar_id);
  if (role !== 'owner' && role !== 'write') {
    throw forbidden('You only have view access to this calendar.');
  }
  await run(db, 'DELETE FROM calendar_events WHERE id = ?', eventId);
}
