// RFC 5545 iCalendar (.ics) serializer and parser.
// Pure TypeScript shared between Worker and tests.
import { safeTimeZone, wallClockToUtcMs } from './rrule';
import { containsHtmlMarkup, htmlToPlainText, sanitizeDescriptionHtml } from './html-sanitize';

const MS_DAY = 86_400_000;
const MS_HOUR = 3_600_000;
const encoder = new TextEncoder();

export interface IcsExportEvent {
  uid: string;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  exdates?: number[];
  recurrenceIdMs?: number | null;
  updatedAt?: number;
}

export interface ParsedIcsEvent {
  uid: string;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  exdates: number[];
  recurrenceIdMs?: number | null;
  organizer: { name: string | null; email: string } | null;
}

export interface ParsedIcsCalendar {
  calendarName: string | null;
  events: ParsedIcsEvent[];
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function unescapeIcsText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[++i];
      if (next === 'n' || next === 'N') out += '\n';
      else if (next === '\\' || next === ',' || next === ';') out += next;
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

// RFC 5545 line folding: max 75 UTF-8 octets per line, never splitting a multi-byte character.
export function foldIcsLine(line: string, maxOctets = 75): string {
  if (encoder.encode(line).byteLength <= maxOctets) return line;
  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = encoder.encode(ch).byteLength;
    const limit = parts.length === 0 ? maxOctets : maxOctets - 1; // continuation starts with a space byte
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(parts.length === 0 ? current : ` ${current}`);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    parts.push(parts.length === 0 ? current : ` ${current}`);
  }
  return parts.join('\r\n');
}

function formatUtcDateOnly(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

function formatUtcDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
}

export function serializeIcsCalendar(input: {
  name: string;
  description?: string;
  events: IcsExportEvent[];
  nowMs?: number;
  caldavObject?: boolean;
}): string {
  const dtstamp = formatUtcDateTime(input.nowMs ?? Date.now());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//OpenInbox//Calendar//EN',
    'CALSCALE:GREGORIAN',
  ];
  // RFC 4791 §4.1 forbids METHOD in CalDAV calendar object resources.
  if (!input.caldavObject) {
    lines.push('METHOD:PUBLISH');
    lines.push(`X-WR-CALNAME:${escapeIcsText(input.name)}`);
    if (input.description) {
      lines.push(`X-WR-CALDESC:${escapeIcsText(input.description)}`);
    }
  }

  for (const ev of input.events) {
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${escapeIcsText(ev.uid)}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    if (ev.updatedAt) {
      lines.push(`LAST-MODIFIED:${formatUtcDateTime(ev.updatedAt)}`);
    }
    if (ev.allDay) {
      const startDay = Date.UTC(new Date(ev.startAt).getUTCFullYear(), new Date(ev.startAt).getUTCMonth(), new Date(ev.startAt).getUTCDate());
      // RFC 5545 all-day DTEND is exclusive (at least start + 1 day).
      const rawEndDay = Date.UTC(new Date(ev.endAt).getUTCFullYear(), new Date(ev.endAt).getUTCMonth(), new Date(ev.endAt).getUTCDate());
      const endDay = rawEndDay > startDay ? rawEndDay : startDay + MS_DAY;
      lines.push(`DTSTART;VALUE=DATE:${formatUtcDateOnly(startDay)}`);
      lines.push(`DTEND;VALUE=DATE:${formatUtcDateOnly(endDay)}`);
    } else {
      lines.push(`DTSTART:${formatUtcDateTime(ev.startAt)}`);
      lines.push(`DTEND:${formatUtcDateTime(Math.max(ev.endAt, ev.startAt))}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.title)}`);
    if (ev.description) {
      if (containsHtmlMarkup(ev.description)) {
        lines.push(`DESCRIPTION:${escapeIcsText(htmlToPlainText(ev.description))}`);
        lines.push(`X-ALT-DESC;FMTTYPE=text/html:${escapeIcsText(sanitizeDescriptionHtml(ev.description))}`);
      } else {
        lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
      }
    }
    if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`);
    if (ev.recurrenceIdMs != null) {
      if (ev.allDay) {
        lines.push(`RECURRENCE-ID;VALUE=DATE:${formatUtcDateOnly(ev.recurrenceIdMs)}`);
      } else {
        lines.push(`RECURRENCE-ID:${formatUtcDateTime(ev.recurrenceIdMs)}`);
      }
    }
    if (ev.rrule) {
      const rule = ev.rrule.trim().replace(/^RRULE:/i, '');
      if (rule) lines.push(`RRULE:${rule}`);
    }
    if (ev.exdates && ev.exdates.length > 0) {
      const unique = [...new Set(ev.exdates)].sort((a, b) => a - b);
      if (ev.allDay) {
        lines.push(`EXDATE;VALUE=DATE:${unique.map(formatUtcDateOnly).join(',')}`);
      } else {
        lines.push(`EXDATE:${unique.map(formatUtcDateTime).join(',')}`);
      }
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.map((l) => foldIcsLine(l)).join('\r\n') + '\r\n';
}

// Common Windows timezone names emitted by Exchange/Outlook .ics feeds.
const WINDOWS_TZ_MAP: Record<string, string> = {
  'UTC': 'UTC',
  'GMT': 'UTC',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central European Standard Time': 'Europe/Warsaw',
  'Romance Standard Time': 'Europe/Paris',
  'FLE Standard Time': 'Europe/Helsinki',
  'GTB Standard Time': 'Europe/Athens',
  'Israel Standard Time': 'Asia/Jerusalem',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'India Standard Time': 'Asia/Kolkata',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'AUS Eastern Standard Time': 'Australia/Sydney',
};

function resolveTzid(tzid: string | undefined): string {
  if (!tzid) return 'UTC';
  const cleaned = tzid.replace(/^"|"$/g, '').trim();
  if (WINDOWS_TZ_MAP[cleaned]) return WINDOWS_TZ_MAP[cleaned];
  return safeTimeZone(cleaned);
}

interface IcsProp {
  name: string;
  params: Map<string, string>;
  value: string;
}

function parseContentLine(line: string): IcsProp | null {
  let colon = -1;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);

  const tokens: string[] = [];
  let cur = '';
  inQuotes = false;
  for (let i = 0; i < left.length; i++) {
    const ch = left[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ';' && !inQuotes) {
      tokens.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  tokens.push(cur);

  const name = tokens[0].trim().toUpperCase();
  const params = new Map<string, string>();
  for (const t of tokens.slice(1)) {
    const eq = t.indexOf('=');
    if (eq > 0) {
      params.set(t.slice(0, eq).trim().toUpperCase(), t.slice(eq + 1).trim());
    }
  }
  return { name, params, value };
}

function parseIcsDateValue(value: string, params: Map<string, string>): { ms: number; allDay: boolean; timezone: string } | null {
  const v = value.trim();
  const valueParam = params.get('VALUE')?.toUpperCase();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (dateOnly || valueParam === 'DATE') {
    const m = dateOnly ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (!m) return null;
    return {
      ms: Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])),
      allDay: true,
      timezone: 'UTC',
    };
  }

  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!dt) return null;
  const [, y, mo, d, hh, mm, ss, z] = dt;
  if (z === 'Z') {
    return {
      ms: Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm), Number(ss)),
      allDay: false,
      timezone: 'UTC',
    };
  }
  const tz = resolveTzid(params.get('TZID'));
  return {
    ms: wallClockToUtcMs(Number(y), Number(mo), Number(d), Number(hh), Number(mm), Number(ss), tz),
    allDay: false,
    timezone: tz,
  };
}

function parseDurationMs(raw: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(raw.trim());
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = Number(m[2] ?? 0);
  const days = Number(m[3] ?? 0);
  const hours = Number(m[4] ?? 0);
  const mins = Number(m[5] ?? 0);
  const secs = Number(m[6] ?? 0);
  const total = ((weeks * 7 + days) * 86_400 + hours * 3600 + mins * 60 + secs) * 1000;
  return total > 0 ? sign * total : null;
}

export function parseIcsCalendar(raw: string): ParsedIcsCalendar {
  const unfolded = raw.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  const stack: string[] = [];
  let calendarName: string | null = null;
  const events: ParsedIcsEvent[] = [];

  let cur: {
    uid: string;
    title: string;
    description: string;
    altHtmlDescription: string | null;
    location: string;
    dtstart: { ms: number; allDay: boolean; timezone: string } | null;
    dtend: { ms: number; allDay: boolean; timezone: string } | null;
    durationMs: number | null;
    rrule: string | null;
    exdates: number[];
    recurrenceIdMs: number | null;
    organizer: { name: string | null; email: string } | null;
    cancelled: boolean;
  } | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const prop = parseContentLine(line);
    if (!prop) continue;

    if (prop.name === 'BEGIN') {
      const comp = prop.value.trim().toUpperCase();
      stack.push(comp);
      if (comp === 'VEVENT' && stack.length === 2) {
        cur = {
          uid: '',
          title: '',
          description: '',
          altHtmlDescription: null,
          location: '',
          dtstart: null,
          dtend: null,
          durationMs: null,
          rrule: null,
          exdates: [],
          recurrenceIdMs: null,
          organizer: null,
          cancelled: false,
        };
      }
      continue;
    }

    if (prop.name === 'END') {
      const comp = prop.value.trim().toUpperCase();
      if (comp === 'VEVENT' && stack.length === 2 && cur) {
        if (!cur.cancelled && cur.dtstart) {
          const allDay = cur.dtstart.allDay;
          let endAt: number;
          if (cur.dtend) {
            endAt = allDay && cur.dtend.ms <= cur.dtstart.ms ? cur.dtstart.ms + MS_DAY : cur.dtend.ms;
          } else if (cur.durationMs !== null && cur.durationMs > 0) {
            endAt = cur.dtstart.ms + cur.durationMs;
          } else {
            endAt = cur.dtstart.ms + (allDay ? MS_DAY : MS_HOUR);
          }
          const description = cur.altHtmlDescription
            ? sanitizeDescriptionHtml(cur.altHtmlDescription)
            : containsHtmlMarkup(cur.description)
              ? sanitizeDescriptionHtml(cur.description)
              : cur.description;
          events.push({
            uid: cur.uid || `ics-${cur.dtstart.ms}-${events.length}`,
            title: cur.title || '(Untitled event)',
            description,
            location: cur.location,
            startAt: cur.dtstart.ms,
            endAt,
            allDay,
            timezone: cur.dtstart.timezone,
            rrule: cur.rrule,
            exdates: cur.exdates,
            recurrenceIdMs: cur.recurrenceIdMs,
            organizer: cur.organizer,
          });
        }
        cur = null;
      }
      if (stack.length > 0) stack.pop();
      continue;
    }

    // Calendar-level properties only (ignore nested VTIMEZONE/VEVENT/etc.).
    if (stack.length === 1 && stack[0] === 'VCALENDAR') {
      if (prop.name === 'X-WR-CALNAME') {
        calendarName = unescapeIcsText(prop.value).trim() || null;
      }
      continue;
    }

    // Only read properties directly inside VEVENT (ignore nested VALARM, etc.).
    if (stack.length === 2 && stack[1] === 'VEVENT' && cur) {
      switch (prop.name) {
        case 'UID':
          cur.uid = unescapeIcsText(prop.value).trim();
          break;
        case 'SUMMARY':
          cur.title = unescapeIcsText(prop.value).trim();
          break;
        case 'DESCRIPTION':
          cur.description = unescapeIcsText(prop.value);
          break;
        case 'X-ALT-DESC':
          if ((prop.params.get('FMTTYPE') ?? '').toLowerCase() === 'text/html') {
            cur.altHtmlDescription = unescapeIcsText(prop.value);
          }
          break;
        case 'LOCATION':
          cur.location = unescapeIcsText(prop.value).trim();
          break;
        case 'DTSTART':
          cur.dtstart = parseIcsDateValue(prop.value, prop.params);
          break;
        case 'DTEND':
          cur.dtend = parseIcsDateValue(prop.value, prop.params);
          break;
        case 'DURATION':
          cur.durationMs = parseDurationMs(prop.value);
          break;
        case 'RRULE':
          cur.rrule = prop.value.trim().replace(/^RRULE:/i, '') || null;
          break;
        case 'EXDATE':
          for (const part of prop.value.split(',')) {
            const parsed = parseIcsDateValue(part, prop.params);
            if (parsed) cur.exdates.push(parsed.ms);
          }
          break;
        case 'RECURRENCE-ID': {
          const parsed = parseIcsDateValue(prop.value, prop.params);
          if (parsed) cur.recurrenceIdMs = parsed.ms;
          break;
        }
        case 'ORGANIZER': {
          const rawEmail = prop.value.trim().replace(/^mailto:/i, '').trim();
          const rawCn = prop.params.get('CN')?.replace(/^"|"$/g, '').trim();
          const name = rawCn ? unescapeIcsText(rawCn).trim() || null : null;
          if (rawEmail || name) {
            cur.organizer = { name, email: rawEmail };
          }
          break;
        }
        case 'STATUS':
          if (prop.value.trim().toUpperCase() === 'CANCELLED') cur.cancelled = true;
          break;
      }
    }
  }

  // Add override RECURRENCE-IDs to matching master events' exdates so overridden occurrences never duplicate.
  const overridesByUid = new Map<string, number[]>();
  for (const ev of events) {
    if (ev.recurrenceIdMs != null) {
      const list = overridesByUid.get(ev.uid) ?? [];
      list.push(ev.recurrenceIdMs);
      overridesByUid.set(ev.uid, list);
    }
  }
  if (overridesByUid.size > 0) {
    for (const ev of events) {
      if (ev.recurrenceIdMs == null && ev.rrule) {
        const extra = overridesByUid.get(ev.uid);
        if (extra) ev.exdates = [...new Set([...ev.exdates, ...extra])];
      }
    }
  }

  return { calendarName, events };
}
