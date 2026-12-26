import { describe, expect, it } from 'vitest';
import { escapeIcsText, foldIcsLine, parseIcsCalendar, serializeIcsCalendar } from '../../src/shared/ics';
import { htmlToPlainText, renderEventDescriptionHtml, sanitizeDescriptionHtml } from '../../src/shared/html-sanitize';
import { expandEventOccurrences, formatRruleSummary, isValidRrule } from '../../src/shared/rrule';
import { validateSubscriptionUrl } from '../../src/worker/services/ssrf';
import {
  calendarCollectionResponseXml,
  escapeXml,
  multistatusXml,
  parseCaldavReportXml,
  principalResponseXml,
} from '../../src/shared/caldav-xml';

describe('ICS serializer & parser', () => {
  it('serializes valid VCALENDAR/VEVENT with CRLF, escaping, and round-trips cleanly', () => {
    const startAt = Date.UTC(2026, 4, 15, 14, 30, 0);
    const endAt = Date.UTC(2026, 4, 15, 15, 45, 0);
    const ics = serializeIcsCalendar({
      name: 'Work, Team; Alpha\\Beta',
      description: 'Line 1\nLine 2',
      events: [
        {
          uid: 'ev-1@openinbox',
          title: 'Sync, Q2; Review\\Plan',
          description: 'Agenda:\n1. Metrics, OKRs\n2. Roadmap; dates',
          location: 'Room A, Floor 3; Building \\1',
          startAt,
          endAt,
          allDay: false,
          timezone: 'UTC',
          rrule: 'FREQ=WEEKLY;INTERVAL=2',
          updatedAt: startAt,
        },
      ],
      nowMs: startAt,
    });

    expect(ics).toContain('\r\n');
    expect(ics).not.toMatch(/[^\r]\n/);
    expect(ics).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics).toContain('VERSION:2.0\r\n');
    expect(ics).toContain('SUMMARY:Sync\\, Q2\\; Review\\\\Plan\r\n');
    expect(ics).toContain('END:VCALENDAR\r\n');

    const parsed = parseIcsCalendar(ics);
    expect(parsed.calendarName).toBe('Work, Team; Alpha\\Beta');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({
      uid: 'ev-1@openinbox',
      title: 'Sync, Q2; Review\\Plan',
      description: 'Agenda:\n1. Metrics, OKRs\n2. Roadmap; dates',
      location: 'Room A, Floor 3; Building \\1',
      startAt,
      endAt,
      allDay: false,
      rrule: 'FREQ=WEEKLY;INTERVAL=2',
    });
  });

  it('folds UTF-8 multi-byte lines at 75 octets without splitting characters', () => {
    const emojiTitle = 'SUMMARY:' + '🚀🎉✨こんにちは世界'.repeat(10);
    const folded = foldIcsLine(emojiTitle, 75);
    const lines = folded.split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
    const enc = new TextEncoder();
    for (const line of lines) {
      expect(enc.encode(line).byteLength).toBeLessThanOrEqual(75);
      expect(line).not.toContain('\uFFFD');
    }
    const unfolded = folded.replace(/\r\n /g, '');
    expect(unfolded).toBe(emojiTitle);
    expect(escapeIcsText('a;b,c\\d\ne')).toBe('a\\;b\\,c\\\\d\\ne');
  });

  it('handles all-day events with exclusive DTEND and multi-day spans', () => {
    const startAt = Date.UTC(2026, 6, 1);
    const endAt = Date.UTC(2026, 6, 4); // 3-day all-day event (Jul 1, 2, 3)
    const ics = serializeIcsCalendar({
      name: 'Trips',
      events: [
        {
          uid: 'trip-1@openinbox',
          title: 'Summer Retreat',
          description: '',
          location: 'Lake',
          startAt,
          endAt,
          allDay: true,
          timezone: 'UTC',
          rrule: null,
        },
        {
          uid: 'one-day@openinbox',
          title: 'Zero-duration fallback',
          description: '',
          location: '',
          startAt,
          endAt: startAt,
          allDay: true,
          timezone: 'UTC',
          rrule: null,
        },
      ],
    });

    expect(ics).toContain('DTSTART;VALUE=DATE:20260701\r\n');
    expect(ics).toContain('DTEND;VALUE=DATE:20260704\r\n');
    expect(ics).toContain('DTEND;VALUE=DATE:20260702\r\n');

    const parsed = parseIcsCalendar(ics);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0]).toMatchObject({ allDay: true, startAt, endAt });
    expect(parsed.events[1]).toMatchObject({ allDay: true, startAt, endAt: startAt + 86_400_000 });
  });

  it('parses TZID, DURATION, ignores nested VALARM fields, skips CANCELLED, and keeps EXDATE', () => {
    const raw = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Mixed Feed',
      'BEGIN:VEVENT',
      'UID:tz-1@test',
      'DTSTART;TZID=America/New_York:20260115T090000',
      'DURATION:PT1H30M',
      'SUMMARY:Morning Standup',
      'DESCRIPTION:Real event description',
      'RRULE:FREQ=DAILY;COUNT=5',
      'EXDATE;TZID=America/New_York:20260117T090000',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'SUMMARY:Alarm Summary Must Be Ignored',
      'DESCRIPTION:Alarm Description Must Be Ignored',
      'TRIGGER:-PT15M',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:cancelled-1@test',
      'DTSTART:20260120T120000Z',
      'DTEND:20260120T130000Z',
      'STATUS:CANCELLED',
      'SUMMARY:Should Not Appear',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:berlin-1@test',
      'DTSTART;TZID=Europe/Berlin:20260710T100000',
      'DTEND;TZID=Europe/Berlin:20260710T110000',
      'SUMMARY:Berlin Summer Meeting',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcsCalendar(raw);
    expect(parsed.calendarName).toBe('Mixed Feed');
    expect(parsed.events).toHaveLength(2);

    const standup = parsed.events[0];
    expect(standup.title).toBe('Morning Standup');
    expect(standup.description).toBe('Real event description');
    // 2026-01-15 09:00 EST (UTC-5) = 14:00Z
    expect(standup.startAt).toBe(Date.UTC(2026, 0, 15, 14, 0, 0));
    expect(standup.endAt).toBe(Date.UTC(2026, 0, 15, 15, 30, 0));
    expect(standup.exdates).toEqual([Date.UTC(2026, 0, 17, 14, 0, 0)]);

    const berlin = parsed.events[1];
    // 2026-07-10 10:00 CEST (UTC+2) = 08:00Z
    expect(berlin.startAt).toBe(Date.UTC(2026, 6, 10, 8, 0, 0));
    expect(berlin.endAt).toBe(Date.UTC(2026, 6, 10, 9, 0, 0));
  });
});

describe('RRULE validation and expansion', () => {
  it('validates RRULE strings', () => {
    expect(isValidRrule(null)).toBe(true);
    expect(isValidRrule('FREQ=WEEKLY;BYDAY=MO,WE,FR')).toBe(true);
    expect(isValidRrule('FREQ=MONTHLY;BYDAY=-1FR;COUNT=6')).toBe(true);
    expect(isValidRrule('FREQ=YEARLY;UNTIL=20301231T235959Z')).toBe(true);
    expect(isValidRrule('FREQ=MINUTELY')).toBe(false);
    expect(isValidRrule('FREQ=DAILY;INTERVAL=0')).toBe(false);
    expect(isValidRrule('NOT_AN_RRULE')).toBe(false);
  });

  it('expands DAILY, WEEKLY BYDAY, MONTHLY, YEARLY, COUNT, UNTIL, and EXDATE', () => {
    const start = Date.UTC(2026, 0, 5, 10, 0, 0); // Monday Jan 5 2026
    const end = start + 3_600_000;

    // Daily with EXDATE and COUNT (RFC 5545: COUNT includes EXDATE-excluded instances)
    const daily = expandEventOccurrences(
      { startAt: start, endAt: end, allDay: false, timezone: 'UTC', rrule: 'FREQ=DAILY;COUNT=3' },
      Date.UTC(2026, 0, 1),
      Date.UTC(2026, 0, 20),
      new Set([Date.UTC(2026, 0, 6, 10, 0, 0)]),
    );
    expect(daily.map((o) => new Date(o.startAt).getUTCDate())).toEqual([5, 7]);

    // Weekly MO,WE,FR with UNTIL
    const weekly = expandEventOccurrences(
      { startAt: start, endAt: end, allDay: false, timezone: 'UTC', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260114T235959Z' },
      Date.UTC(2026, 0, 1),
      Date.UTC(2026, 0, 31),
    );
    expect(weekly.map((o) => new Date(o.startAt).getUTCDate())).toEqual([5, 7, 9, 12, 14]);

    // Monthly last Friday
    const monthly = expandEventOccurrences(
      { startAt: Date.UTC(2026, 0, 1), endAt: Date.UTC(2026, 0, 2), allDay: true, timezone: 'UTC', rrule: 'FREQ=MONTHLY;BYDAY=-1FR;COUNT=3' },
      Date.UTC(2026, 0, 1),
      Date.UTC(2026, 5, 1),
    );
    expect(monthly.map((o) => new Date(o.startAt).toISOString().slice(0, 10))).toEqual(['2026-01-30', '2026-02-27', '2026-03-27']);

    // Yearly
    const yearly = expandEventOccurrences(
      { startAt: Date.UTC(2026, 3, 10), endAt: Date.UTC(2026, 3, 11), allDay: true, timezone: 'UTC', rrule: 'FREQ=YEARLY' },
      Date.UTC(2028, 0, 1),
      Date.UTC(2030, 0, 1),
    );
    expect(yearly.map((o) => new Date(o.startAt).toISOString().slice(0, 10))).toEqual(['2028-04-10', '2029-04-10']);
  });
});

describe('SSRF subscription URL validator', () => {
  it('allows public http/https URLs', () => {
    expect(validateSubscriptionUrl('https://calendar.google.com/calendar/ical/test/basic.ics').hostname).toBe('calendar.google.com');
    expect(validateSubscriptionUrl('http://ical.example.org/holidays.ics').protocol).toBe('http:');
  });

  it('blocks non-http protocols, credentials, local hostnames, and single-label hosts', () => {
    const blocked = [
      'file:///etc/passwd',
      'ftp://example.com/cal.ics',
      'javascript:alert(1)',
      'data:text/calendar,BEGIN:VCALENDAR',
      'https://user:pass@example.com/cal.ics',
      'http://localhost/cal.ics',
      'https://sub.localhost/cal.ics',
      'http://nas.local/cal.ics',
      'http://internal.internal/cal.ics',
      'http://router.home.arpa/cal.ics',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://intranet/cal.ics',
    ];
    for (const url of blocked) {
      expect(() => validateSubscriptionUrl(url), `should block ${url}`).toThrow();
    }
  });

  it('blocks private, loopback, link-local, hex/integer IPv4, and private/mapped IPv6 addresses', () => {
    const blocked = [
      'http://127.0.0.1/cal.ics',
      'http://10.0.0.1/cal.ics',
      'http://172.16.0.1/cal.ics',
      'http://172.31.255.255/cal.ics',
      'http://192.168.1.1/cal.ics',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/cal.ics',
      'http://0.0.0.0/cal.ics',
      'http://0x7f000001/cal.ics',
      'http://2130706433/cal.ics',
      'http://[::1]/cal.ics',
      'http://[::]/cal.ics',
      'http://[fe80::1]/cal.ics',
      'http://[fc00::1]/cal.ics',
      'http://[fd00::1]/cal.ics',
      'http://[::ffff:127.0.0.1]/cal.ics',
      'http://[::ffff:169.254.169.254]/cal.ics',
    ];
    for (const url of blocked) {
      expect(() => validateSubscriptionUrl(url), `should block ${url}`).toThrow();
    }
  });
});

describe('Event description HTML sanitizer & ICS HTML descriptions', () => {
  it('allows Google Calendar formatting tags and forces safe target/rel on links', () => {
    const input = '<p><b>Agenda</b> <i>notes</i> <u>today</u></p><ul><li><a href="https://meet.example.com/abc" onclick="alert(1)">Join</a></li><li><a href="mailto:team@example.com">Email</a></li></ul>';
    const out = sanitizeDescriptionHtml(input);
    expect(out).toBe(
      '<p><b>Agenda</b> <i>notes</i> <u>today</u></p><ul><li><a href="https://meet.example.com/abc" target="_blank" rel="noopener noreferrer">Join</a></li><li><a href="mailto:team@example.com" target="_blank" rel="noopener noreferrer">Email</a></li></ul>',
    );
  });

  it('strips scripts, styles, iframes, event handlers, and javascript:/encoded URLs', () => {
    const dirty = [
      '<p>Hello</p>',
      '<script>alert("xss")</script>',
      '<style>body{display:none}</style>',
      '<iframe src="https://evil.test"></iframe>',
      '<img src=x onerror="alert(1)">',
      '<a href="javascript:alert(1)">Bad1</a>',
      '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)">Bad2</a>',
      '<a href="data:text/html,<script>alert(1)</script>">Bad3</a>',
      '<b onclick="evil()">Unclosed',
    ].join('');
    const out = sanitizeDescriptionHtml(dirty);
    expect(out).not.toMatch(/<script|<style|<iframe|<img|onerror|onclick|javascript:|data:/i);
    expect(out).toContain('<p>Hello</p>');
    expect(out).toContain('Bad1');
    expect(out).toContain('Bad2');
    expect(out).toContain('<b>Unclosed</b>');
  });

  it('auto-linkifies plain text and preserves newlines', () => {
    const out = renderEventDescriptionHtml('Line 1\nVisit https://openinbox.example/docs or mail a@b.test');
    expect(out).toContain('Line 1<br>');
    expect(out).toContain('<a href="https://openinbox.example/docs" target="_blank" rel="noopener noreferrer">https://openinbox.example/docs</a>');
    expect(out).toContain('<a href="mailto:a@b.test" target="_blank" rel="noopener noreferrer">a@b.test</a>');
  });

  it('exports plain-text DESCRIPTION + X-ALT-DESC and imports HTML descriptions safely', () => {
    const html = '<p><b>Team</b> sync at <a href="https://meet.example/1">Meet</a></p><ul><li>Item 1</li><li>Item 2</li></ul>';
    const ics = serializeIcsCalendar({
      name: 'Rich Cal',
      events: [
        {
          uid: 'rich-1@test',
          title: 'Rich Event',
          description: html,
          location: '',
          startAt: Date.UTC(2026, 4, 1, 10, 0, 0),
          endAt: Date.UTC(2026, 4, 1, 11, 0, 0),
          allDay: false,
          timezone: 'UTC',
          rrule: null,
        },
      ],
    });
    expect(ics).toContain('DESCRIPTION:');
    expect(ics).toContain('X-ALT-DESC;FMTTYPE=text/html:');
    expect(htmlToPlainText(html)).toContain('• Item 1');

    const parsed = parseIcsCalendar(ics);
    expect(parsed.events[0].description).toContain('<b>Team</b>');
    expect(parsed.events[0].description).toContain('target="_blank" rel="noopener noreferrer"');

    // Google Calendar style HTML directly inside DESCRIPTION with XSS attempt
    const googleStyle = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:gcal-1@test',
      'DTSTART:20260502T100000Z',
      'DTEND:20260502T110000Z',
      'SUMMARY:GCal Invite',
      'DESCRIPTION:<b>Join</b><br><script>alert(1)</script><a href="https://example.com">Link</a>',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const gParsed = parseIcsCalendar(googleStyle);
    expect(gParsed.events[0].description).toBe('<b>Join</b><br><a href="https://example.com/" target="_blank" rel="noopener noreferrer">Link</a>');
  });
});

describe('Custom RRULE summaries and ICS EXDATE/RECURRENCE-ID', () => {
  it('formats complex RRULE strings cleanly', () => {
    expect(formatRruleSummary(null)).toBe('Does not repeat');
    expect(formatRruleSummary('FREQ=DAILY')).toBe('Daily');
    expect(formatRruleSummary('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')).toBe('Every weekday (Mon–Fri)');
    expect(formatRruleSummary('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=10')).toBe('Every 2 weeks on Mon, Wed, Fri, 10 times');
    expect(formatRruleSummary('FREQ=MONTHLY;BYDAY=-1FR')).toBe('Monthly on the last Friday');
    expect(formatRruleSummary('FREQ=MONTHLY;BYMONTHDAY=15;UNTIL=20261231T235959Z')).toBe('Monthly on day 15 until Dec 31, 2026');
    expect(formatRruleSummary('FREQ=YEARLY;INTERVAL=2')).toBe('Every 2 years');
  });

  it('serializes and parses EXDATE and RECURRENCE-ID overrides without duplicating slots', () => {
    const start = Date.UTC(2026, 4, 4, 9, 0, 0);
    const end = Date.UTC(2026, 4, 4, 10, 0, 0);
    const ex1 = Date.UTC(2026, 4, 11, 9, 0, 0);
    const overrideStart = Date.UTC(2026, 4, 11, 14, 0, 0);
    const overrideEnd = Date.UTC(2026, 4, 11, 15, 0, 0);

    const ics = serializeIcsCalendar({
      name: 'Overrides',
      events: [
        {
          uid: 'series-1@test',
          title: 'Team Sync',
          description: '',
          location: '',
          startAt: start,
          endAt: end,
          allDay: false,
          timezone: 'UTC',
          rrule: 'FREQ=WEEKLY;COUNT=3',
          exdates: [ex1],
        },
        {
          uid: 'series-1@test',
          title: 'Team Sync (Moved)',
          description: '',
          location: 'Room B',
          startAt: overrideStart,
          endAt: overrideEnd,
          allDay: false,
          timezone: 'UTC',
          rrule: null,
          recurrenceIdMs: ex1,
        },
      ],
    });
    expect(ics).toContain('EXDATE:20260511T090000Z');
    expect(ics).toContain('RECURRENCE-ID:20260511T090000Z');

    const parsed = parseIcsCalendar(ics);
    const master = parsed.events.find((e) => e.rrule !== null)!;
    const override = parsed.events.find((e) => e.recurrenceIdMs != null)!;
    expect(master.exdates).toContain(ex1);
    expect(override.title).toBe('Team Sync (Moved)');
  });

  it('parses ORGANIZER CN and mailto address for Mail .ics invites', () => {
    const invite = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:invite-1@example.com',
      'DTSTART:20260601T140000Z',
      'DTEND:20260601T150000Z',
      'SUMMARY:Design Review',
      'LOCATION:Zoom Room 4',
      'ORGANIZER;CN="Alice Smith":mailto:alice@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const parsed = parseIcsCalendar(invite);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].organizer).toEqual({ name: 'Alice Smith', email: 'alice@example.com' });

    const bare = invite.replace('ORGANIZER;CN="Alice Smith":mailto:alice@example.com', 'ORGANIZER:MAILTO:host@example.org');
    expect(parseIcsCalendar(bare).events[0].organizer).toEqual({ name: null, email: 'host@example.org' });
  });

  it('fast-forwards 10-year-old daily rule and caps extreme ranges at 400 occurrences', () => {
    const tenYearsAgo = Date.UTC(2016, 0, 1, 9, 0, 0);
    const weekStart = Date.UTC(2026, 4, 1, 0, 0, 0);
    const weekEnd = Date.UTC(2026, 4, 8, 0, 0, 0);
    const occs = expandEventOccurrences(
      { startAt: tenYearsAgo, endAt: tenYearsAgo + 3_600_000, allDay: false, timezone: 'UTC', rrule: 'FREQ=DAILY' },
      weekStart,
      weekEnd,
    );
    expect(occs).toHaveLength(7);
    expect(occs[0].startAt).toBe(Date.UTC(2026, 4, 1, 9, 0, 0));

    const huge = expandEventOccurrences(
      { startAt: Date.UTC(2026, 0, 1, 9, 0, 0), endAt: Date.UTC(2026, 0, 1, 10, 0, 0), allDay: false, timezone: 'UTC', rrule: 'FREQ=DAILY' },
      Date.UTC(2026, 0, 1),
      Date.UTC(2028, 0, 1),
    );
    expect(huge).toHaveLength(400);
  });
});

describe('CalDAV XML helpers', () => {
  it('escapes XML special characters safely in multistatus output', () => {
    expect(escapeXml(`a & b < c > d "e" 'f'`)).toBe('a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;');
    const xml = multistatusXml([`<d:response><d:displayname>${escapeXml('Team & <Ops>')}</d:displayname></d:response>`]);
    expect(xml).toContain('xmlns:d="DAV:"');
    expect(xml).toContain('xmlns:c="urn:ietf:params:xml:ns:caldav"');
    expect(xml).toContain('Team &amp; &lt;Ops&gt;');
  });

  it('builds Apple Calendar-compatible principal and collection XML with sync tokens', () => {
    const pXml = principalResponseXml({
      href: '/api/v1/caldav/principals/alice%40example.com/',
      principalHref: '/api/v1/caldav/principals/alice%40example.com/',
      calendarHomeHref: '/api/v1/caldav/calendars/alice%40example.com/',
      displayName: 'Alice & Co',
      email: 'alice@example.com',
    });
    expect(pXml).toContain('<c:calendar-user-address-set>');
    expect(pXml).toContain('<d:href>mailto:alice@example.com</d:href>');
    expect(pXml).toContain('<d:current-user-privilege-set>');
    expect(pXml).toContain('<d:displayname>Alice &amp; Co</d:displayname>');

    const cXml = calendarCollectionResponseXml({
      href: '/api/v1/caldav/calendars/alice%40example.com/1/',
      principalHref: '/api/v1/caldav/principals/alice%40example.com/',
      name: 'Personal',
      description: '',
      color: '#4f46e5',
      ctag: 'cal-1-100-2-200',
      canWrite: true,
    });
    expect(cXml).toContain('<ic:calendar-color>#4F46E5FF</ic:calendar-color>');
    expect(cXml).toContain('<cs:getctag>cal-1-100-2-200</cs:getctag>');
    expect(cXml).toContain('<d:sync-token>http://openinbox.local/ns/sync/cal-1-100-2-200</d:sync-token>');
    expect(cXml).toContain('<c:comp name="VEVENT"/>');
  });

  it('parses calendar-multiget, calendar-query, and sync-collection REPORT XML', () => {
    const multiget = `<?xml version="1.0" encoding="utf-8"?>
      <C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
        <D:prop><D:getetag/><C:calendar-data/></D:prop>
        <D:href>/api/v1/caldav/calendars/a%40example.com/1/ev-1.ics</D:href>
        <D:href>/api/v1/caldav/calendars/a%40example.com/1/ev-2.ics</D:href>
      </C:calendar-multiget>`;
    const mg = parseCaldavReportXml(multiget);
    expect(mg.kind).toBe('multiget');
    expect(mg.wantsCalendarData).toBe(true);
    expect(mg.hrefs).toEqual([
      '/api/v1/caldav/calendars/a%40example.com/1/ev-1.ics',
      '/api/v1/caldav/calendars/a%40example.com/1/ev-2.ics',
    ]);

    const query = `<?xml version="1.0" encoding="utf-8"?>
      <c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
        <d:prop><d:getetag/><c:calendar-data/></d:prop>
        <c:filter>
          <c:comp-filter name="VCALENDAR">
            <c:comp-filter name="VEVENT">
              <c:time-range start="20260601T000000Z" end="20260630T235959Z"/>
            </c:comp-filter>
          </c:comp-filter>
        </c:filter>
      </c:calendar-query>`;
    const q = parseCaldavReportXml(query);
    expect(q.kind).toBe('query');
    expect(q.wantsCalendarData).toBe(true);
    expect(q.timeRange).toEqual({
      startMs: Date.UTC(2026, 5, 1, 0, 0, 0),
      endMs: Date.UTC(2026, 5, 30, 23, 59, 59),
    });

    const sync = `<?xml version="1.0" encoding="utf-8"?>
      <d:sync-collection xmlns:d="DAV:">
        <d:sync-token/>
        <d:sync-level>1</d:sync-level>
        <d:prop><d:getetag/></d:prop>
      </d:sync-collection>`;
    expect(parseCaldavReportXml(sync).kind).toBe('sync');
  });
});
