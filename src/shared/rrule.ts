// Pure TypeScript RFC 5545 RRULE parser, validator, and timezone-aware occurrence expander.
// Shared between the Worker (events API) and tests.

export type RruleFreq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export interface ByDayRule {
  weekday: number; // 0 = Sun ... 6 = Sat
  ordinal: number | null; // e.g. 1 for 1MO, -1 for -1FR, null for every matching weekday
}

export interface ParsedRrule {
  freq: RruleFreq;
  interval: number;
  count: number | null;
  untilMs: number | null;
  byDay: ByDayRule[];
  byMonthDay: number[];
  byMonth: number[]; // 1..12
}

export interface ExpandableEvent {
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
}

export interface ExpandedOccurrence {
  startAt: number;
  endAt: number;
}

const MS_DAY = 86_400_000;
const MAX_STEPS = 750;
const MAX_OCCURRENCES = 400;
const WEEKDAY_MAP: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const VALID_FREQS = new Set<RruleFreq>(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);

function parseCompactDate(raw: string): number | null {
  const s = raw.trim().toUpperCase();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    // RFC 5545 DATE UNTIL is inclusive through the end of that UTC day.
    return Date.UTC(Number(y), Number(m) - 1, Number(d), 23, 59, 59, 999);
  }
  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(s);
  if (dateTime) {
    const [, y, m, d, hh, mm, ss] = dateTime;
    return Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss), 0);
  }
  return null;
}

export function parseRrule(raw: string | null | undefined): ParsedRrule | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^RRULE:/i, '');
  if (!cleaned) return null;

  const kv = new Map<string, string>();
  for (const part of cleaned.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return null;
    const k = trimmed.slice(0, eq).trim().toUpperCase();
    const v = trimmed.slice(eq + 1).trim();
    if (!v) return null;
    kv.set(k, v);
  }

  const freq = kv.get('FREQ')?.toUpperCase() as RruleFreq | undefined;
  if (!freq || !VALID_FREQS.has(freq)) return null;

  let interval = 1;
  if (kv.has('INTERVAL')) {
    const n = Number(kv.get('INTERVAL'));
    if (!Number.isInteger(n) || n < 1 || n > 1000) return null;
    interval = n;
  }

  let count: number | null = null;
  if (kv.has('COUNT')) {
    const n = Number(kv.get('COUNT'));
    if (!Number.isInteger(n) || n < 1 || n > 10_000) return null;
    count = n;
  }

  let untilMs: number | null = null;
  if (kv.has('UNTIL')) {
    untilMs = parseCompactDate(kv.get('UNTIL')!);
    if (untilMs === null) return null;
  }

  const byDay: ByDayRule[] = [];
  if (kv.has('BYDAY')) {
    for (const token of kv.get('BYDAY')!.split(',')) {
      const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(token.trim());
      if (!m) return null;
      const ord = m[1] ? Number(m[1]) : null;
      if (ord !== null && (ord === 0 || Math.abs(ord) > 53)) return null;
      byDay.push({ weekday: WEEKDAY_MAP[m[2].toUpperCase()], ordinal: ord });
    }
  }

  const byMonthDay: number[] = [];
  if (kv.has('BYMONTHDAY')) {
    for (const token of kv.get('BYMONTHDAY')!.split(',')) {
      const n = Number(token.trim());
      if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 31) return null;
      byMonthDay.push(n);
    }
  }

  const byMonth: number[] = [];
  if (kv.has('BYMONTH')) {
    for (const token of kv.get('BYMONTH')!.split(',')) {
      const n = Number(token.trim());
      if (!Number.isInteger(n) || n < 1 || n > 12) return null;
      byMonth.push(n);
    }
  }

  return { freq, interval, count, untilMs, byDay, byMonthDay, byMonth };
}

export function isValidRrule(raw: string | null | undefined): boolean {
  if (raw == null || raw === '') return true;
  return parseRrule(raw) !== null;
}

export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

interface WallClock {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number;
  minute: number;
  second: number;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function getDtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export function utcMsToWallClock(ms: number, tz: string): WallClock {
  if (tz === 'UTC') {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
  const parts = getDtf(tz).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const rawHour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: get('minute'),
    second: get('second'),
  };
}

function tzOffsetMs(utcMs: number, tz: string): number {
  const wc = utcMsToWallClock(utcMs, tz);
  const asUtc = Date.UTC(wc.year, wc.month - 1, wc.day, wc.hour, wc.minute, wc.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

export function wallClockToUtcMs(year: number, month: number, day: number, hour: number, minute: number, second: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  if (tz === 'UTC') return guess;
  const off1 = tzOffsetMs(guess, tz);
  const candidate = guess - off1;
  const off2 = tzOffsetMs(candidate, tz);
  return guess - off2;
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function dayOfWeek(year: number, month1: number, day: number): number {
  return new Date(Date.UTC(year, month1 - 1, day)).getUTCDay();
}

function addDaysWall(y: number, m1: number, d: number, delta: number): { year: number; month: number; day: number } {
  const dt = new Date(Date.UTC(y, m1 - 1, d + delta));
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
}

function isExcluded(startAt: number, allDay: boolean, exdates?: Set<number>): boolean {
  if (!exdates || exdates.size === 0) return false;
  if (exdates.has(startAt)) return true;
  if (allDay) {
    const d = new Date(startAt);
    const utcMid = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return exdates.has(utcMid);
  }
  return false;
}

function monthDaysMatching(year: number, month1: number, rule: ParsedRrule): number[] {
  const dim = daysInMonth(year, month1);
  const days = new Set<number>();
  if (rule.byMonthDay.length > 0) {
    for (const md of rule.byMonthDay) {
      const target = md > 0 ? md : dim + 1 + md;
      if (target >= 1 && target <= dim) days.add(target);
    }
  }
  if (rule.byDay.length > 0) {
    for (const bd of rule.byDay) {
      const matches: number[] = [];
      for (let d = 1; d <= dim; d++) {
        if (dayOfWeek(year, month1, d) === bd.weekday) matches.push(d);
      }
      if (bd.ordinal === null) {
        for (const d of matches) days.add(d);
      } else if (bd.ordinal > 0) {
        const picked = matches[bd.ordinal - 1];
        if (picked !== undefined) days.add(picked);
      } else {
        const picked = matches[matches.length + bd.ordinal];
        if (picked !== undefined) days.add(picked);
      }
    }
  }
  return [...days].sort((a, b) => a - b);
}

// Expands a single event (non-recurring or recurring) into occurrences overlapping [rangeStartMs, rangeEndMs).
export function expandEventOccurrences(
  event: ExpandableEvent,
  rangeStartMs: number,
  rangeEndMs: number,
  exdates?: Set<number>,
): ExpandedOccurrence[] {
  const baseDuration = Math.max(event.endAt - event.startAt, event.allDay ? MS_DAY : 0);
  const effectiveEnd = (s: number) => (event.allDay ? s + Math.max(baseDuration, MS_DAY) : s + baseDuration);

  const rule = parseRrule(event.rrule);
  if (!rule) {
    const end = effectiveEnd(event.startAt);
    if (event.startAt < rangeEndMs && end > rangeStartMs && !isExcluded(event.startAt, event.allDay, exdates)) {
      return [{ startAt: event.startAt, endAt: end }];
    }
    return [];
  }

  const tz = event.allDay ? 'UTC' : safeTimeZone(event.timezone);
  const origin = utcMsToWallClock(event.startAt, tz);
  const results: ExpandedOccurrence[] = [];
  let emitted = 0;

  const pushIfValid = (candMs: number): boolean => {
    if (candMs < event.startAt) return true;
    if (rule.untilMs !== null && candMs > rule.untilMs) return false;
    if (rule.count !== null && emitted >= rule.count) return false;
    // RFC 5545: COUNT counts all instances generated by RRULE, including EXDATE-excluded slots.
    emitted += 1;
    if (isExcluded(candMs, event.allDay, exdates)) {
      if (rule.count !== null && emitted >= rule.count) return false;
      return candMs <= rangeEndMs;
    }
    const end = effectiveEnd(candMs);
    if (candMs < rangeEndMs && end > rangeStartMs) {
      results.push({ startAt: candMs, endAt: end });
      if (results.length >= MAX_OCCURRENCES) return false;
    }
    if (rule.count !== null && emitted >= rule.count) return false;
    return candMs <= rangeEndMs;
  };

  if (rule.freq === 'DAILY') {
    let step = 0;
    // Fast-forward unbounded rules near rangeStartMs.
    if (rule.count === null && event.startAt + baseDuration < rangeStartMs) {
      const daysBehind = Math.floor((rangeStartMs - (event.startAt + baseDuration)) / MS_DAY);
      step = Math.max(0, Math.floor(daysBehind / rule.interval) - 1);
    }
    for (let i = 0; i < MAX_STEPS; i++, step++) {
      const d = addDaysWall(origin.year, origin.month, origin.day, step * rule.interval);
      const ms = wallClockToUtcMs(d.year, d.month, d.day, origin.hour, origin.minute, origin.second, tz);
      if (ms > rangeEndMs || (rule.untilMs !== null && ms > rule.untilMs)) break;
      if (!pushIfValid(ms)) break;
    }
    return results;
  }

  if (rule.freq === 'WEEKLY') {
    const targetWeekdays =
      rule.byDay.length > 0
        ? [...new Set(rule.byDay.map((b) => b.weekday))].sort((a, b) => a - b)
        : [dayOfWeek(origin.year, origin.month, origin.day)];
    const originDow = dayOfWeek(origin.year, origin.month, origin.day);
    const weekStart = addDaysWall(origin.year, origin.month, origin.day, -originDow);

    let weekStep = 0;
    if (rule.count === null && event.startAt + baseDuration < rangeStartMs) {
      const weeksBehind = Math.floor((rangeStartMs - (event.startAt + baseDuration)) / (7 * MS_DAY));
      weekStep = Math.max(0, Math.floor(weeksBehind / rule.interval) - 1);
    }
    outer: for (let i = 0; i < MAX_STEPS; i++, weekStep++) {
      for (const wd of targetWeekdays) {
        const d = addDaysWall(weekStart.year, weekStart.month, weekStart.day, weekStep * rule.interval * 7 + wd);
        const ms = wallClockToUtcMs(d.year, d.month, d.day, origin.hour, origin.minute, origin.second, tz);
        if (ms > rangeEndMs || (rule.untilMs !== null && ms > rule.untilMs)) break outer;
        if (!pushIfValid(ms)) break outer;
      }
    }
    return results;
  }

  if (rule.freq === 'MONTHLY') {
    let monthOffset = 0;
    if (rule.count === null && event.startAt + baseDuration < rangeStartMs) {
      const approx = Math.floor((rangeStartMs - (event.startAt + baseDuration)) / (31 * MS_DAY));
      monthOffset = Math.max(0, Math.floor(approx / rule.interval) - 1);
    }
    outer: for (let i = 0; i < MAX_STEPS; i++, monthOffset++) {
      const totalMonths = origin.year * 12 + (origin.month - 1) + monthOffset * rule.interval;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      if (rule.byMonth.length > 0 && !rule.byMonth.includes(month)) continue;
      const candidateDays =
        rule.byDay.length > 0 || rule.byMonthDay.length > 0
          ? monthDaysMatching(year, month, rule)
          : origin.day <= daysInMonth(year, month)
            ? [origin.day]
            : [];
      for (const day of candidateDays) {
        const ms = wallClockToUtcMs(year, month, day, origin.hour, origin.minute, origin.second, tz);
        if (ms > rangeEndMs || (rule.untilMs !== null && ms > rule.untilMs)) break outer;
        if (!pushIfValid(ms)) break outer;
      }
      const endOfMonthMs = wallClockToUtcMs(year, month, daysInMonth(year, month), 23, 59, 59, tz);
      if (endOfMonthMs > rangeEndMs && candidateDays.length === 0) break;
    }
    return results;
  }

  // YEARLY
  let yearOffset = 0;
  if (rule.count === null && event.startAt + baseDuration < rangeStartMs) {
    const approx = Math.floor((rangeStartMs - (event.startAt + baseDuration)) / (366 * MS_DAY));
    yearOffset = Math.max(0, Math.floor(approx / rule.interval) - 1);
  }
  outer: for (let i = 0; i < MAX_STEPS; i++, yearOffset++) {
    const year = origin.year + yearOffset * rule.interval;
    const months = rule.byMonth.length > 0 ? [...new Set(rule.byMonth)].sort((a, b) => a - b) : [origin.month];
    for (const month of months) {
      const candidateDays =
        rule.byDay.length > 0 || rule.byMonthDay.length > 0
          ? monthDaysMatching(year, month, rule)
          : origin.day <= daysInMonth(year, month)
            ? [origin.day]
            : [];
      for (const day of candidateDays) {
        const ms = wallClockToUtcMs(year, month, day, origin.hour, origin.minute, origin.second, tz);
        if (ms > rangeEndMs || (rule.untilMs !== null && ms > rule.untilMs)) break outer;
        if (!pushIfValid(ms)) break outer;
      }
    }
    if (Date.UTC(year, 0, 1) > rangeEndMs + MS_DAY) break;
  }
  return results;
}

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ORDINAL_LABEL: Record<number, string> = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 5: '5th', [-1]: 'last' };

// Human-readable summary of an RFC 5545 RRULE string.
export function formatRruleSummary(raw: string | null | undefined): string {
  const rule = parseRrule(raw);
  if (!rule) return 'Does not repeat';

  let base: string;
  const days = rule.byDay;

  if (rule.freq === 'DAILY') {
    base = rule.interval === 1 ? 'Daily' : `Every ${rule.interval} days`;
  } else if (rule.freq === 'WEEKLY') {
    const daySet = new Set(days.map((d) => d.weekday));
    const isWeekdays = daySet.size === 5 && [1, 2, 3, 4, 5].every((d) => daySet.has(d));
    if (rule.interval === 1 && isWeekdays) {
      base = 'Every weekday (Mon–Fri)';
    } else {
      const prefix = rule.interval === 1 ? 'Weekly' : `Every ${rule.interval} weeks`;
      if (days.length > 0) {
        const ordered = [...daySet].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
        base = `${prefix} on ${ordered.map((d) => WEEKDAY_SHORT[d]).join(', ')}`;
      } else {
        base = prefix;
      }
    }
  } else if (rule.freq === 'MONTHLY') {
    const prefix = rule.interval === 1 ? 'Monthly' : `Every ${rule.interval} months`;
    if (days.length === 1 && days[0].ordinal !== null) {
      const ord = ORDINAL_LABEL[days[0].ordinal] ?? `${days[0].ordinal}th`;
      base = `${prefix} on the ${ord} ${WEEKDAY_FULL[days[0].weekday]}`;
    } else if (rule.byMonthDay.length > 0) {
      base = `${prefix} on day ${rule.byMonthDay.join(', ')}`;
    } else {
      base = prefix;
    }
  } else {
    base = rule.interval === 1 ? 'Annually' : `Every ${rule.interval} years`;
  }

  if (rule.untilMs !== null) {
    const d = new Date(rule.untilMs);
    const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    return `${base} until ${label}`;
  }
  if (rule.count !== null) {
    return `${base}, ${rule.count} ${rule.count === 1 ? 'time' : 'times'}`;
  }
  return base;
}
