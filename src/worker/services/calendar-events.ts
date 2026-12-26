// Calendar event CRUD and range querying with RFC 5545 recurrence expansion, EXDATE exclusions,
// and single-occurrence override rows.
import { all, first, run } from '../db/db';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { expandEventOccurrences, isValidRrule, safeTimeZone } from '../../shared/rrule';
import { containsHtmlMarkup, sanitizeDescriptionHtml } from '../../shared/html-sanitize';
import { parseIcsCalendar } from '../../shared/ics';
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
  exdates: string;
  recurrence_parent_id: number | null;
  recurrence_instance_start: number | null;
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
  instanceStartAt?: number;
  recurrenceParentId?: number | null;
  isRecurring?: boolean;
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

function sanitizeDescription(raw: string): string {
  return containsHtmlMarkup(raw) ? sanitizeDescriptionHtml(raw) : raw;
}

function parseExdates(raw: string | null | undefined): number[] {
  const arr = parseJson<unknown[]>(raw ?? '[]', []);
  return Array.isArray(arr) ? arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : [];
}

function appendExdate(raw: string | null | undefined, ts: number): string {
  const next = [...new Set([...parseExdates(raw), ts])].sort((a, b) => a - b);
  return JSON.stringify(next);
}

export async function listEventsForRange(
  db: D1Database,
  userId: number,
  startMs: number,
  endMs: number,
  executionCtx?: { waitUntil(promise: Promise<unknown>): void },
): Promise<EventOccurrenceDto[]> {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw badRequest('Provide a valid start and end range with end after start.');
  }
  if (endMs - startMs > MAX_RANGE_MS) {
    throw badRequest('Date range cannot exceed 400 days.');
  }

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
    const isOverride = row.recurrence_parent_id !== null;
    const isRecurring = !!row.rrule || isOverride;
    const exdates = row.rrule ? new Set(parseExdates(row.exdates)) : undefined;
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
      exdates,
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
        instanceStartAt: isOverride ? (row.recurrence_instance_start ?? row.start_at) : occ.startAt,
        recurrenceParentId: row.recurrence_parent_id,
        isRecurring,
        calendarName: row.calendar_name,
        calendarColor: color,
        canEdit,
        organizerName: row.owner_name,
        organizerEmail: row.owner_email,
      });
    }
  }
  const subEvents = await listSubscriptionEventsForRange(db, userId, startMs, endMs, executionCtx);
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

export interface UpdateEventInput extends Partial<CreateEventInput> {
  scope?: 'single' | 'all';
  instanceStartAt?: number;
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
    `INSERT INTO calendar_events (id, calendar_id, uid, title, description, location, start_at, end_at, all_day, timezone, rrule, exdates, recurrence_parent_id, recurrence_instance_start, created_by_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, NULL, ?, ?, ?)`,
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
  patch: UpdateEventInput,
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

  const scope = patch.scope ?? 'all';
  const now = Date.now();

  // Case 1: editing/dragging a single occurrence of a master recurring event -> EXDATE + override row.
  if (scope === 'single' && existing.rrule !== null && existing.recurrence_parent_id === null) {
    const instanceStart = patch.instanceStartAt ?? existing.start_at;
    const duration = Math.max(0, existing.end_at - existing.start_at);
    const startAt = patch.startAt ?? instanceStart;
    const endAt = patch.endAt ?? startAt + duration;
    if (endAt < startAt) {
      throw badRequest('End time must be on or after the start time.');
    }
    const allDay = patch.allDay !== undefined ? patch.allDay : !!existing.all_day;
    const timezone = allDay ? 'UTC' : safeTimeZone(patch.timezone ?? existing.timezone);
    const description = patch.description !== undefined ? sanitizeDescription(patch.description) : existing.description;
    const nextExdates = appendExdate(existing.exdates, instanceStart);
    const overrideId = newId();

    await db.batch([
      db.prepare('UPDATE calendar_events SET exdates = ?, updated_at = ? WHERE id = ?').bind(nextExdates, now, existing.id),
      db
        .prepare(
          `INSERT INTO calendar_events (id, calendar_id, uid, title, description, location, start_at, end_at, all_day, timezone, rrule, exdates, recurrence_parent_id, recurrence_instance_start, created_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?, ?, ?, ?)
           ON CONFLICT (recurrence_parent_id, recurrence_instance_start) WHERE recurrence_parent_id IS NOT NULL DO UPDATE SET
             calendar_id = excluded.calendar_id,
             title = excluded.title,
             description = excluded.description,
             location = excluded.location,
             start_at = excluded.start_at,
             end_at = excluded.end_at,
             all_day = excluded.all_day,
             timezone = excluded.timezone,
             updated_at = excluded.updated_at`,
        )
        .bind(
          overrideId,
          targetCalendarId,
          existing.uid,
          patch.title ?? existing.title,
          description,
          patch.location ?? existing.location,
          startAt,
          endAt,
          allDay ? 1 : 0,
          timezone,
          existing.id,
          instanceStart,
          userId,
          now,
          now,
        ),
    ]);
    return (await first<EventRow>(
      db,
      'SELECT * FROM calendar_events WHERE recurrence_parent_id = ? AND recurrence_instance_start = ?',
      existing.id,
      instanceStart,
    ))!;
  }

  // Case 2: editing an existing override row with scope='single' -> update that override directly.
  if (scope === 'single' && existing.recurrence_parent_id !== null) {
    const startAt = patch.startAt ?? existing.start_at;
    const endAt = patch.endAt ?? existing.end_at;
    if (endAt < startAt) {
      throw badRequest('End time must be on or after the start time.');
    }
    const allDay = patch.allDay !== undefined ? patch.allDay : !!existing.all_day;
    const timezone = allDay ? 'UTC' : safeTimeZone(patch.timezone ?? existing.timezone);
    await run(
      db,
      `UPDATE calendar_events
       SET calendar_id = ?, title = ?, description = ?, location = ?, start_at = ?, end_at = ?, all_day = ?, timezone = ?, updated_at = ?
       WHERE id = ?`,
      targetCalendarId,
      patch.title ?? existing.title,
      patch.description !== undefined ? sanitizeDescription(patch.description) : existing.description,
      patch.location ?? existing.location,
      startAt,
      endAt,
      allDay ? 1 : 0,
      timezone,
      now,
      existing.id,
    );
    return (await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', existing.id))!;
  }

  // Case 3: scope === 'all' (or non-recurring event). If invoked from an override row, resolve its master.
  const master =
    existing.recurrence_parent_id !== null
      ? ((await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', existing.recurrence_parent_id)) ?? existing)
      : existing;

  const startAt = patch.startAt ?? master.start_at;
  const endAt = patch.endAt ?? master.end_at;
  if (endAt < startAt) {
    throw badRequest('End time must be on or after the start time.');
  }

  const allDay = patch.allDay !== undefined ? patch.allDay : !!master.all_day;
  const timezone = allDay ? 'UTC' : safeTimeZone(patch.timezone ?? master.timezone);
  const rrule = patch.rrule !== undefined ? normalizeRrule(patch.rrule) : master.rrule;
  const scheduleChanged =
    (patch.startAt !== undefined && patch.startAt !== master.start_at) ||
    (patch.endAt !== undefined && patch.endAt !== master.end_at) ||
    (patch.allDay !== undefined && patch.allDay !== !!master.all_day) ||
    (patch.rrule !== undefined && rrule !== master.rrule);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE calendar_events
         SET calendar_id = ?, title = ?, description = ?, location = ?, start_at = ?, end_at = ?, all_day = ?, timezone = ?, rrule = ?, exdates = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        targetCalendarId,
        patch.title ?? master.title,
        patch.description !== undefined ? sanitizeDescription(patch.description) : master.description,
        patch.location ?? master.location,
        startAt,
        endAt,
        allDay ? 1 : 0,
        timezone,
        rrule,
        scheduleChanged ? '[]' : master.exdates,
        now,
        master.id,
      ),
  ];

  if (scheduleChanged) {
    stmts.push(db.prepare('DELETE FROM calendar_events WHERE recurrence_parent_id = ?').bind(master.id));
  } else if (targetCalendarId !== master.calendar_id) {
    stmts.push(db.prepare('UPDATE calendar_events SET calendar_id = ?, updated_at = ? WHERE recurrence_parent_id = ?').bind(targetCalendarId, now, master.id));
  }

  await db.batch(stmts);
  return (await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', master.id))!;
}

export async function deleteEvent(
  db: D1Database,
  userId: number,
  eventId: number,
  opts: { scope?: 'single' | 'all'; instanceStartAt?: number } = {},
): Promise<void> {
  const existing = await first<EventRow>(db, 'SELECT * FROM calendar_events WHERE id = ?', eventId);
  if (!existing) throw notFound('Event not found.');
  const { role } = await getCalendarAccess(db, userId, existing.calendar_id);
  if (role !== 'owner' && role !== 'write') {
    throw forbidden('You only have view access to this calendar.');
  }

  const scope = opts.scope ?? 'all';
  if (scope === 'single' && existing.rrule !== null && existing.recurrence_parent_id === null) {
    const instanceStart = opts.instanceStartAt ?? existing.start_at;
    const nextExdates = appendExdate(existing.exdates, instanceStart);
    await run(db, 'UPDATE calendar_events SET exdates = ?, updated_at = ? WHERE id = ?', nextExdates, Date.now(), existing.id);
    return;
  }

  if (scope === 'single' && existing.recurrence_parent_id !== null) {
    await run(db, 'DELETE FROM calendar_events WHERE id = ?', existing.id);
    return;
  }

  // Delete master (cascades child override rows via ON DELETE CASCADE).
  const targetId = existing.recurrence_parent_id ?? existing.id;
  await run(db, 'DELETE FROM calendar_events WHERE id = ?', targetId);
}

const IMPORT_CHUNK_SIZE = 45;
const MAX_IMPORT_EVENTS = 2500;

export async function importIcsIntoCalendar(
  db: D1Database,
  userId: number,
  calendarId: number,
  rawIcs: string,
): Promise<{ imported: number; updated: number; total: number }> {
  const { role } = await getCalendarAccess(db, userId, calendarId);
  if (role !== 'owner' && role !== 'write') {
    throw forbidden('You only have view access to this calendar.');
  }
  if (!/BEGIN:VCALENDAR/i.test(rawIcs)) {
    throw badRequest('File is not a valid iCalendar (.ics) file.');
  }
  const parsed = parseIcsCalendar(rawIcs);
  if (parsed.events.length === 0) {
    throw badRequest('No events found in this .ics file.');
  }
  if (parsed.events.length > MAX_IMPORT_EVENTS) {
    throw badRequest(`Cannot import more than ${MAX_IMPORT_EVENTS} events at once.`);
  }

  // Deduplicate entries inside the uploaded file itself.
  const mastersByUid = new Map<string, (typeof parsed.events)[number]>();
  const overridesByKey = new Map<string, (typeof parsed.events)[number]>();
  for (const ev of parsed.events) {
    if (ev.recurrenceIdMs != null) {
      overridesByKey.set(`${ev.uid}::${ev.recurrenceIdMs}`, ev);
    } else {
      mastersByUid.set(ev.uid, ev);
    }
  }

  const existingMasters = await all<{ id: number; uid: string }>(
    db,
    'SELECT id, uid FROM calendar_events WHERE calendar_id = ? AND recurrence_parent_id IS NULL',
    calendarId,
  );
  const existingUidToId = new Map(existingMasters.map((r) => [r.uid, r.id]));

  const now = Date.now();
  let imported = 0;
  let updated = 0;

  const masterStmts: D1PreparedStatement[] = [];
  const masterUidToId = new Map<string, number>(existingUidToId);
  for (const ev of mastersByUid.values()) {
    const existingId = existingUidToId.get(ev.uid);
    const id = existingId ?? newId();
    if (existingId !== undefined) updated += 1;
    else {
      imported += 1;
      masterUidToId.set(ev.uid, id);
    }
    const rrule = ev.rrule && isValidRrule(ev.rrule) ? ev.rrule.trim().replace(/^RRULE:/i, '') : null;
    const exdatesJson = JSON.stringify([...new Set(ev.exdates)].sort((a, b) => a - b));
    const description = sanitizeDescription(ev.description);
    const endAt = Math.max(ev.endAt, ev.startAt);
    const tz = ev.allDay ? 'UTC' : safeTimeZone(ev.timezone);
    masterStmts.push(
      db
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
        .bind(id, calendarId, ev.uid, ev.title.slice(0, 200), description.slice(0, 10_000), ev.location.slice(0, 300), ev.startAt, endAt, ev.allDay ? 1 : 0, tz, rrule, exdatesJson, userId, now, now),
    );
  }

  for (let i = 0; i < masterStmts.length; i += IMPORT_CHUNK_SIZE) {
    await db.batch(masterStmts.slice(i, i + IMPORT_CHUNK_SIZE));
  }

  // Upsert any RECURRENCE-ID overrides whose master exists in this calendar.
  const overrideStmts: D1PreparedStatement[] = [];
  for (const ov of overridesByKey.values()) {
    const parentId = masterUidToId.get(ov.uid);
    if (parentId === undefined || ov.recurrenceIdMs == null) continue;
    const description = sanitizeDescription(ov.description);
    const endAt = Math.max(ov.endAt, ov.startAt);
    const tz = ov.allDay ? 'UTC' : safeTimeZone(ov.timezone);
    overrideStmts.push(
      db
        .prepare(
          `INSERT INTO calendar_events (id, calendar_id, uid, title, description, location, start_at, end_at, all_day, timezone, rrule, exdates, recurrence_parent_id, recurrence_instance_start, created_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?, ?, ?, ?)
           ON CONFLICT (recurrence_parent_id, recurrence_instance_start) WHERE recurrence_parent_id IS NOT NULL DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             location = excluded.location,
             start_at = excluded.start_at,
             end_at = excluded.end_at,
             all_day = excluded.all_day,
             timezone = excluded.timezone,
             updated_at = excluded.updated_at`,
        )
        .bind(newId(), calendarId, ov.uid, ov.title.slice(0, 200), description.slice(0, 10_000), ov.location.slice(0, 300), ov.startAt, endAt, ov.allDay ? 1 : 0, tz, parentId, ov.recurrenceIdMs, userId, now, now),
    );
  }

  for (let i = 0; i < overrideStmts.length; i += IMPORT_CHUNK_SIZE) {
    await db.batch(overrideStmts.slice(i, i + IMPORT_CHUNK_SIZE));
  }

  await run(db, 'UPDATE calendars SET updated_at = ? WHERE id = ?', now, calendarId);
  return { imported, updated, total: imported + updated };
}
