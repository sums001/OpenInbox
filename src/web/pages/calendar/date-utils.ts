import type { CalendarOccurrence, CalendarView, RecurrenceEndType, RecurrenceFreq } from './types';

export type WeekStart = 'monday' | 'sunday';
export type TimeFormat = '24h' | '12h';

export const MS_MINUTE = 60_000;
export const MS_HOUR = 3_600_000;
export const MS_DAY = 86_400_000;

export const pad2 = (n: number) => String(n).padStart(2, '0');

export function toLocalDateInput(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function toLocalTimeInput(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function toUtcDateInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

// Parses YYYY-MM-DD into UTC midnight epoch ms.
export function parseDateInputUtc(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

// Parses YYYY-MM-DD and HH:mm into local wall-clock Date.
export function parseLocalDateTime(dateStr: string, timeStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0);
}

// Converts a local calendar day to a UTC midnight key "YYYY-MM-DD".
export function localDayKey(d: Date): string {
  return toLocalDateInput(d);
}

export function startOfDayLocal(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

export function endOfDayLocal(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

export function addDaysLocal(d: Date, days: number): Date {
  const n = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  return n;
}

export function isSameDayLocal(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function isTodayLocal(d: Date): boolean {
  return isSameDayLocal(d, new Date());
}

// Week start helper (Monday or Sunday).
export function startOfWeekLocal(d: Date, weekStart: WeekStart = 'monday'): Date {
  const s = startOfDayLocal(d);
  const diff = weekStart === 'monday' ? (s.getDay() + 6) % 7 : s.getDay();
  s.setDate(s.getDate() - diff);
  return s;
}

export function getWeekDays(anchor: Date, weekStart: WeekStart = 'monday'): Date[] {
  const start = startOfWeekLocal(anchor, weekStart);
  return Array.from({ length: 7 }, (_, i) => addDaysLocal(start, i));
}

export function getWeekdayLabels(weekStart: WeekStart = 'monday', style: 'short' | 'narrow' = 'short'): string[] {
  if (style === 'narrow') {
    return weekStart === 'monday' ? ['M', 'T', 'W', 'T', 'F', 'S', 'S'] : ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  }
  return weekStart === 'monday'
    ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
}

// Always returns 42 days (6 rows x 7 cols) starting on the first day of the week containing day 1.
export function getMonthGridDays(anchor: Date, weekStart: WeekStart = 'monday'): Date[] {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const start = startOfWeekLocal(first, weekStart);
  return Array.from({ length: 42 }, (_, i) => addDaysLocal(start, i));
}

export function addPeriod(view: CalendarView, anchor: Date, delta: number): Date {
  const d = new Date(anchor.getTime());
  if (view === 'month') {
    const targetDay = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + delta);
    const maxDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(targetDay, maxDay));
    return d;
  }
  if (view === 'week') return addDaysLocal(d, delta * 7);
  if (view === 'day') return addDaysLocal(d, delta);
  // Agenda jumps by 14 days.
  return addDaysLocal(d, delta * 14);
}

// Returns the [startMs, endMs] window to query for the active view (padded slightly for all-day UTC boundaries).
export function viewDateRange(view: CalendarView, anchor: Date, weekStart: WeekStart = 'monday'): { startMs: number; endMs: number } {
  if (view === 'month') {
    const days = getMonthGridDays(anchor, weekStart);
    return {
      startMs: startOfDayLocal(days[0]).getTime() - MS_DAY,
      endMs: endOfDayLocal(days[days.length - 1]).getTime() + MS_DAY,
    };
  }
  if (view === 'week') {
    const days = getWeekDays(anchor, weekStart);
    return {
      startMs: startOfDayLocal(days[0]).getTime() - MS_DAY,
      endMs: endOfDayLocal(days[6]).getTime() + MS_DAY,
    };
  }
  if (view === 'day') {
    return {
      startMs: startOfDayLocal(anchor).getTime() - MS_DAY,
      endMs: endOfDayLocal(anchor).getTime() + MS_DAY,
    };
  }
  // Agenda shows a rolling 30-day window starting from anchor.
  const start = startOfDayLocal(anchor);
  return {
    startMs: start.getTime() - MS_DAY,
    endMs: endOfDayLocal(addDaysLocal(start, 30)).getTime() + MS_DAY,
  };
}

export function formatToolbarTitle(view: CalendarView, anchor: Date, weekStart: WeekStart = 'monday'): string {
  if (view === 'month') {
    return anchor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  if (view === 'week') {
    const days = getWeekDays(anchor, weekStart);
    const first = days[0];
    const last = days[6];
    if (first.getFullYear() !== last.getFullYear()) {
      return `${first.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} – ${last.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
    }
    if (first.getMonth() !== last.getMonth()) {
      return `${first.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${last.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
    }
    return `${first.toLocaleDateString(undefined, { month: 'long' })} ${first.getDate()}–${last.getDate()}, ${last.getFullYear()}`;
  }
  if (view === 'day') {
    return anchor.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }
  const end = addDaysLocal(anchor, 30);
  if (anchor.getFullYear() !== end.getFullYear()) {
    return `${anchor.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  }
  return `${anchor.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

export function formatHourLabel(hour: number, timeFormat: TimeFormat = '24h'): string {
  if (timeFormat === '24h') return `${pad2(hour)}:00`;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const period = hour < 12 ? 'AM' : 'PM';
  return `${h12} ${period}`;
}

export function formatShortTime(ms: number, timeFormat: TimeFormat = '24h'): string {
  const d = new Date(ms);
  if (timeFormat === '24h') return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12: true });
}

export function formatTimeRange(startAt: number, endAt: number, allDay: boolean, timeFormat: TimeFormat = '24h'): string {
  if (allDay) {
    const startUtc = new Date(startAt);
    const endInclusiveUtc = new Date(Math.max(startAt, endAt - MS_DAY));
    const sameDay =
      startUtc.getUTCFullYear() === endInclusiveUtc.getUTCFullYear() &&
      startUtc.getUTCMonth() === endInclusiveUtc.getUTCMonth() &&
      startUtc.getUTCDate() === endInclusiveUtc.getUTCDate();
    const fmt = (d: Date) =>
      d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    return sameDay ? `${fmt(startUtc)} · All day` : `${fmt(startUtc)} – ${fmt(endInclusiveUtc)} · All day`;
  }
  const start = new Date(startAt);
  const end = new Date(endAt);
  const sameDay = isSameDayLocal(start, end);
  if (sameDay) {
    return `${start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${formatShortTime(startAt, timeFormat)} – ${formatShortTime(endAt, timeFormat)}`;
  }
  return `${start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${formatShortTime(startAt, timeFormat)} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${formatShortTime(endAt, timeFormat)}`;
}

// Determines whether an occurrence intersects a given local calendar day.
// All-day events are anchored to UTC calendar dates so they never shift across viewer timezones.
export function eventOccursOnDay(ev: CalendarOccurrence, day: Date): boolean {
  if (ev.allDay) {
    const dayUtcStart = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
    const dayUtcEnd = dayUtcStart + MS_DAY;
    const effectiveEnd = ev.endAt > ev.startAt ? ev.endAt : ev.startAt + MS_DAY;
    return ev.startAt < dayUtcEnd && effectiveEnd > dayUtcStart;
  }
  const dStart = startOfDayLocal(day).getTime();
  const dEnd = dStart + MS_DAY;
  const effectiveEnd = ev.endAt > ev.startAt ? ev.endAt : ev.startAt + MS_MINUTE;
  return ev.startAt < dEnd && effectiveEnd > dStart;
}

export function eventsForDay(events: CalendarOccurrence[], day: Date): CalendarOccurrence[] {
  return events
    .filter((e) => eventOccursOnDay(e, day))
    .sort((a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      if (a.startAt !== b.startAt) return a.startAt - b.startAt;
      return a.title.localeCompare(b.title);
    });
}

// Layout engine for overlapping timed events in Week and Day views.
export interface LaidOutEvent {
  event: CalendarOccurrence;
  topPct: number;
  heightPct: number;
  col: number;
  totalCols: number;
}

export function layoutTimedEvents(events: CalendarOccurrence[], day: Date): LaidOutEvent[] {
  const dayStart = startOfDayLocal(day).getTime();
  const dayEnd = dayStart + MS_DAY;
  const items = events
    .filter((e) => !e.allDay && eventOccursOnDay(e, day))
    .map((e) => {
      const clampedStart = Math.max(e.startAt, dayStart);
      const rawEnd = Math.max(e.endAt, e.startAt + 15 * MS_MINUTE);
      const clampedEnd = Math.min(rawEnd, dayEnd);
      return {
        event: e,
        start: clampedStart,
        end: Math.max(clampedEnd, clampedStart + 15 * MS_MINUTE),
      };
    })
    .sort((a, b) => a.start - b.start || b.end - a.end);

  if (items.length === 0) return [];

  // Partition into connected overlapping groups.
  const groups: (typeof items)[] = [];
  let current: typeof items = [];
  let groupEnd = -1;
  for (const item of items) {
    if (current.length === 0 || item.start < groupEnd) {
      current.push(item);
      groupEnd = Math.max(groupEnd, item.end);
    } else {
      groups.push(current);
      current = [item];
      groupEnd = item.end;
    }
  }
  if (current.length) groups.push(current);

  const out: LaidOutEvent[] = [];
  for (const group of groups) {
    const colEnds: number[] = [];
    const assigned: { item: (typeof items)[number]; col: number }[] = [];
    for (const item of group) {
      let col = colEnds.findIndex((end) => end <= item.start);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(item.end);
      } else {
        colEnds[col] = item.end;
      }
      assigned.push({ item, col });
    }
    const totalCols = Math.max(1, colEnds.length);
    for (const { item, col } of assigned) {
      const topPct = ((item.start - dayStart) / MS_DAY) * 100;
      const heightPct = Math.max(((item.end - item.start) / MS_DAY) * 100, (20 / (24 * 60)) * 100);
      out.push({ event: item.event, topPct, heightPct, col, totalCols });
    }
  }
  return out;
}

export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const BASE_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Dublin',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Europe/Madrid',
  'Europe/Rome',
  'Europe/Helsinki',
  'Europe/Athens',
  'Europe/Kyiv',
  'Asia/Jerusalem',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland',
];

export function commonTimezones(): string[] {
  const local = localTimezone();
  return BASE_TIMEZONES.includes(local) ? BASE_TIMEZONES : [local, ...BASE_TIMEZONES];
}

// RRULE helpers for the Event modal.
export function buildRruleString(opts: {
  freq: RecurrenceFreq;
  endType: RecurrenceEndType;
  untilDate?: string;
  count?: number;
}): string | null {
  if (opts.freq === 'NONE') return null;
  const parts = [`FREQ=${opts.freq}`];
  if (opts.endType === 'until' && opts.untilDate) {
    const compact = opts.untilDate.replaceAll('-', '');
    parts.push(`UNTIL=${compact}T235959Z`);
  } else if (opts.endType === 'count' && opts.count && opts.count > 0) {
    parts.push(`COUNT=${Math.min(Math.max(Math.round(opts.count), 1), 999)}`);
  }
  return parts.join(';');
}

export function parseRruleToForm(rrule: string | null): {
  freq: RecurrenceFreq;
  endType: RecurrenceEndType;
  untilDate: string;
  count: number;
} {
  if (!rrule) return { freq: 'NONE', endType: 'never', untilDate: '', count: 10 };
  const map = new Map<string, string>();
  for (const part of rrule.replace(/^RRULE:/i, '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map.set(part.slice(0, idx).trim().toUpperCase(), part.slice(idx + 1).trim());
  }
  const rawFreq = map.get('FREQ')?.toUpperCase() ?? 'NONE';
  const freq: RecurrenceFreq =
    rawFreq === 'DAILY' || rawFreq === 'WEEKLY' || rawFreq === 'MONTHLY' || rawFreq === 'YEARLY' ? rawFreq : 'NONE';
  const until = map.get('UNTIL');
  const count = Number(map.get('COUNT'));
  if (until && /^\d{8}/.test(until)) {
    return {
      freq,
      endType: 'until',
      untilDate: `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`,
      count: 10,
    };
  }
  if (Number.isFinite(count) && count > 0) {
    return { freq, endType: 'count', untilDate: '', count: Math.round(count) };
  }
  return { freq, endType: 'never', untilDate: '', count: 10 };
}

export function describeRrule(rrule: string | null): string | null {
  if (!rrule) return null;
  const parsed = parseRruleToForm(rrule);
  if (parsed.freq === 'NONE') return null;
  const map = new Map<string, string>();
  for (const part of rrule.replace(/^RRULE:/i, '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map.set(part.slice(0, idx).trim().toUpperCase(), part.slice(idx + 1).trim());
  }
  const interval = Math.max(1, Number(map.get('INTERVAL') ?? 1) || 1);
  const unitMap: Record<Exclude<RecurrenceFreq, 'NONE'>, [string, string]> = {
    DAILY: ['daily', 'days'],
    WEEKLY: ['weekly', 'weeks'],
    MONTHLY: ['monthly', 'months'],
    YEARLY: ['yearly', 'years'],
  };
  const [single, plural] = unitMap[parsed.freq];
  let text = interval === 1 ? `Repeats ${single}` : `Every ${interval} ${plural}`;
  if (parsed.endType === 'until' && parsed.untilDate) {
    const d = new Date(parseDateInputUtc(parsed.untilDate));
    text += ` until ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`;
  } else if (parsed.endType === 'count') {
    text += `, ${parsed.count} time${parsed.count === 1 ? '' : 's'}`;
  }
  return text;
}
