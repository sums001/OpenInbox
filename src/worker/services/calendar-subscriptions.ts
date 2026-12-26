// External .ics feed subscriptions with SSRF-safe fetching, caching TTL, and graceful error handling.
import { all, first, run } from '../db/db';
import { badRequest, errorMessage, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { parseIcsCalendar, type ParsedIcsEvent } from '../../shared/ics';
import { expandEventOccurrences } from '../../shared/rrule';
import type { CalendarSubscriptionDto } from './calendars';
import type { EventOccurrenceDto } from './calendar-events';
import { fetchSafeIcs, validateSubscriptionUrl } from './ssrf';

export const SUBSCRIPTION_TTL_MS = 20 * 60 * 1000; // 20 minutes
export const MAX_SUBSCRIPTIONS_PER_USER = 10;

interface SubscriptionRow {
  id: number;
  user_id: number;
  name: string;
  url: string;
  color: string;
  is_visible: number;
  last_synced_at: number | null;
  last_error: string | null;
  cached_ics: string | null;
  created_at: number;
  updated_at: number;
}

function toDto(s: SubscriptionRow): CalendarSubscriptionDto {
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    color: s.color,
    isVisible: !!s.is_visible,
    lastSyncedAt: s.last_synced_at,
    lastError: s.last_error,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
  };
}

async function syncRow(db: D1Database, row: SubscriptionRow): Promise<SubscriptionRow> {
  const now = Date.now();
  try {
    const raw = await fetchSafeIcs(row.url);
    const parsed = parseIcsCalendar(raw);
    const cached = JSON.stringify(parsed.events);
    await run(
      db,
      'UPDATE calendar_subscriptions SET cached_ics = ?, last_synced_at = ?, last_error = NULL, updated_at = ? WHERE id = ?',
      cached,
      now,
      now,
      row.id,
    );
    return { ...row, cached_ics: cached, last_synced_at: now, last_error: null, updated_at: now };
  } catch (e) {
    const msg = errorMessage(e).slice(0, 300);
    // Preserve previous cached_ics so a transient outage never wipes already-cached events.
    await run(
      db,
      'UPDATE calendar_subscriptions SET last_synced_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
      now,
      msg,
      now,
      row.id,
    );
    return { ...row, last_synced_at: now, last_error: msg, updated_at: now };
  }
}

export async function createSubscription(
  db: D1Database,
  userId: number,
  input: { name: string; url: string; color: string },
): Promise<CalendarSubscriptionDto> {
  const validUrl = validateSubscriptionUrl(input.url).toString();
  const countRow = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM calendar_subscriptions WHERE user_id = ?', userId);
  if ((countRow?.n ?? 0) >= MAX_SUBSCRIPTIONS_PER_USER) {
    throw badRequest(`You can subscribe to at most ${MAX_SUBSCRIPTIONS_PER_USER} external .ics feeds.`);
  }
  const id = newId();
  const now = Date.now();
  await run(
    db,
    `INSERT INTO calendar_subscriptions (id, user_id, name, url, color, is_visible, last_synced_at, last_error, cached_ics, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?)`,
    id,
    userId,
    input.name,
    validUrl,
    input.color,
    now,
    now,
  );
  const row = (await first<SubscriptionRow>(db, 'SELECT * FROM calendar_subscriptions WHERE id = ?', id))!;
  const synced = await syncRow(db, row);
  return toDto(synced);
}

export async function updateSubscription(
  db: D1Database,
  userId: number,
  subId: number,
  patch: { name?: string; color?: string; isVisible?: boolean },
): Promise<CalendarSubscriptionDto> {
  const existing = await first<SubscriptionRow>(db, 'SELECT * FROM calendar_subscriptions WHERE id = ? AND user_id = ?', subId, userId);
  if (!existing) throw notFound('Subscription not found.');
  const now = Date.now();
  await run(
    db,
    'UPDATE calendar_subscriptions SET name = ?, color = ?, is_visible = ?, updated_at = ? WHERE id = ? AND user_id = ?',
    patch.name ?? existing.name,
    patch.color ?? existing.color,
    patch.isVisible !== undefined ? (patch.isVisible ? 1 : 0) : existing.is_visible,
    now,
    subId,
    userId,
  );
  return toDto((await first<SubscriptionRow>(db, 'SELECT * FROM calendar_subscriptions WHERE id = ?', subId))!);
}

export async function refreshSubscription(db: D1Database, userId: number, subId: number): Promise<CalendarSubscriptionDto> {
  const existing = await first<SubscriptionRow>(db, 'SELECT * FROM calendar_subscriptions WHERE id = ? AND user_id = ?', subId, userId);
  if (!existing) throw notFound('Subscription not found.');
  const synced = await syncRow(db, existing);
  return toDto(synced);
}

export async function deleteSubscription(db: D1Database, userId: number, subId: number): Promise<void> {
  const res = await run(db, 'DELETE FROM calendar_subscriptions WHERE id = ? AND user_id = ?', subId, userId);
  if (!res.meta.changes) throw notFound('Subscription not found.');
}

export async function listSubscriptionEventsForRange(
  db: D1Database,
  userId: number,
  startMs: number,
  endMs: number,
  executionCtx?: { waitUntil(promise: Promise<unknown>): void },
): Promise<EventOccurrenceDto[]> {
  const rows = await all<SubscriptionRow>(
    db,
    'SELECT * FROM calendar_subscriptions WHERE user_id = ? AND is_visible = 1 ORDER BY created_at ASC',
    userId,
  );
  if (rows.length === 0) return [];

  // Never block GET /api/calendar/events on external HTTP fetches. Serve cached events immediately
  // and refresh at most 1 oldest stale feed asynchronously via executionCtx.waitUntil().
  const now = Date.now();
  const oldestStale = rows
    .filter((r) => !r.last_synced_at || now - r.last_synced_at > SUBSCRIPTION_TTL_MS)
    .sort((a, b) => (a.last_synced_at ?? 0) - (b.last_synced_at ?? 0))[0];
  if (oldestStale && executionCtx) {
    executionCtx.waitUntil(syncRow(db, oldestStale).then(() => undefined, () => undefined));
  }

  const out: EventOccurrenceDto[] = [];
  for (const sub of rows) {
    const events = parseJson<ParsedIcsEvent[]>(sub.cached_ics ?? '[]', []);
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const exdates = ev.exdates?.length ? new Set(ev.exdates) : undefined;
      const expanded = expandEventOccurrences(
        { startAt: ev.startAt, endAt: ev.endAt, allDay: ev.allDay, timezone: ev.timezone, rrule: ev.rrule },
        startMs,
        endMs,
        exdates,
      );
      for (const occ of expanded) {
        out.push({
          id: `sub-${sub.id}-${i}-${occ.startAt}`,
          eventId: -(sub.id * 1000 + i + 1),
          calendarId: -sub.id,
          source: 'subscription',
          subscriptionId: sub.id,
          uid: ev.uid,
          title: ev.title,
          description: ev.description,
          location: ev.location,
          startAt: occ.startAt,
          endAt: occ.endAt,
          allDay: ev.allDay,
          timezone: ev.timezone,
          rrule: ev.rrule,
          calendarName: sub.name,
          calendarColor: sub.color,
          canEdit: false,
        });
      }
    }
  }
  return out;
}
