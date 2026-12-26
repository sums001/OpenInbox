// Zero-dependency CalDAV (WebDAV) XML builders and REPORT parser.
// Designed for Apple Calendar (macOS/iOS), Thunderbird, and DAVx⁵ on Cloudflare Workers Free Plan.

export const CALDAV_BASE = '/api/v1/caldav';

export const DAV_HEADERS: Record<string, string> = {
  DAV: '1, 2, 3, calendar-access',
  Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCOL',
  'MS-Author-Via': 'DAV',
};

export const CALDAV_WWW_AUTH = 'Basic realm="OpenInbox CalDAV"';

const WRITE_PRIVS =
  '<d:privilege><d:read/></d:privilege>' +
  '<d:privilege><d:read-current-user-privilege-set/></d:privilege>' +
  '<d:privilege><d:write/></d:privilege>' +
  '<d:privilege><d:write-properties/></d:privilege>' +
  '<d:privilege><d:write-content/></d:privilege>' +
  '<d:privilege><d:bind/></d:privilege>' +
  '<d:privilege><d:unbind/></d:privilege>';

const READ_PRIVS =
  '<d:privilege><d:read/></d:privilege>' +
  '<d:privilege><d:read-current-user-privilege-set/></d:privilege>';

export function syncTokenUri(ctag: string): string {
  return `http://openinbox.local/ns/sync/${ctag}`;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function multistatusXml(responses: string[], extraChildren: string[] = []): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:multistatus xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/">',
    ...responses,
    ...extraChildren,
    '</d:multistatus>',
  ].join('\n');
}

export function notFoundResponseXml(href: string): string {
  return `<d:response>
  <d:href>${escapeXml(href)}</d:href>
  <d:status>HTTP/1.1 404 Not Found</d:status>
</d:response>`;
}

export function principalCollectionResponseXml(principalHref: string): string {
  return `<d:response>
  <d:href>${CALDAV_BASE}/principals/</d:href>
  <d:propstat>
    <d:prop>
      <d:resourcetype><d:collection/></d:resourcetype>
      <d:displayname>Principals</d:displayname>
      <d:current-user-principal><d:href>${escapeXml(principalHref)}</d:href></d:current-user-principal>
      <d:current-user-privilege-set>${READ_PRIVS}</d:current-user-privilege-set>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

export function principalResponseXml(opts: {
  href: string;
  principalHref: string;
  calendarHomeHref: string;
  displayName: string;
  email: string;
}): string {
  return `<d:response>
  <d:href>${escapeXml(opts.href)}</d:href>
  <d:propstat>
    <d:prop>
      <d:resourcetype><d:collection/><d:principal/></d:resourcetype>
      <d:displayname>${escapeXml(opts.displayName)}</d:displayname>
      <d:current-user-principal><d:href>${escapeXml(opts.principalHref)}</d:href></d:current-user-principal>
      <d:principal-URL><d:href>${escapeXml(opts.principalHref)}</d:href></d:principal-URL>
      <d:principal-collection-set><d:href>${CALDAV_BASE}/principals/</d:href></d:principal-collection-set>
      <c:calendar-home-set><d:href>${escapeXml(opts.calendarHomeHref)}</d:href></c:calendar-home-set>
      <c:calendar-user-address-set>
        <d:href>mailto:${escapeXml(opts.email)}</d:href>
        <d:href>${escapeXml(opts.principalHref)}</d:href>
      </c:calendar-user-address-set>
      <d:current-user-privilege-set>${WRITE_PRIVS}</d:current-user-privilege-set>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

export function calendarHomeResponseXml(opts: {
  href: string;
  principalHref: string;
  displayName: string;
  ctag?: string;
}): string {
  const ctag = opts.ctag ?? 'home-0';
  return `<d:response>
  <d:href>${escapeXml(opts.href)}</d:href>
  <d:propstat>
    <d:prop>
      <d:resourcetype><d:collection/></d:resourcetype>
      <d:displayname>${escapeXml(opts.displayName)}</d:displayname>
      <d:current-user-principal><d:href>${escapeXml(opts.principalHref)}</d:href></d:current-user-principal>
      <d:owner><d:href>${escapeXml(opts.principalHref)}</d:href></d:owner>
      <cs:getctag>${escapeXml(ctag)}</cs:getctag>
      <d:sync-token>${escapeXml(syncTokenUri(ctag))}</d:sync-token>
      <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
      <d:current-user-privilege-set>${WRITE_PRIVS}</d:current-user-privilege-set>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

export function calendarCollectionResponseXml(opts: {
  href: string;
  principalHref: string;
  name: string;
  description: string;
  color: string;
  ctag: string;
  canWrite: boolean;
}): string {
  const privs = opts.canWrite ? WRITE_PRIVS : READ_PRIVS;
  // Apple Calendar expects #RRGGBBAA or #RRGGBB.
  const color = /^#[0-9a-fA-F]{6}$/.test(opts.color) ? `${opts.color.toUpperCase()}FF` : '#4F46E5FF';
  return `<d:response>
  <d:href>${escapeXml(opts.href)}</d:href>
  <d:propstat>
    <d:prop>
      <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
      <d:displayname>${escapeXml(opts.name)}</d:displayname>
      <c:calendar-description>${escapeXml(opts.description)}</c:calendar-description>
      <ic:calendar-color>${escapeXml(color)}</ic:calendar-color>
      <cs:getctag>${escapeXml(opts.ctag)}</cs:getctag>
      <d:getetag>${escapeXml(`"${opts.ctag}"`)}</d:getetag>
      <d:sync-token>${escapeXml(syncTokenUri(opts.ctag))}</d:sync-token>
      <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
      <d:owner><d:href>${escapeXml(opts.principalHref)}</d:href></d:owner>
      <d:supported-report-set>
        <d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>
        <d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report>
        <d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report>
      </d:supported-report-set>
      <d:current-user-privilege-set>${privs}</d:current-user-privilege-set>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

export function eventItemResponseXml(opts: {
  href: string;
  etag: string;
  calendarData?: string;
}): string {
  const dataEl = opts.calendarData !== undefined ? `\n      <c:calendar-data>${escapeXml(opts.calendarData)}</c:calendar-data>` : '';
  return `<d:response>
  <d:href>${escapeXml(opts.href)}</d:href>
  <d:propstat>
    <d:prop>
      <d:getetag>${escapeXml(opts.etag)}</d:getetag>
      <d:getcontenttype>text/calendar; charset=utf-8; component=vevent</d:getcontenttype>${dataEl}
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

export function proppatchAckXml(href: string): string {
  return multistatusXml([
    `<d:response>
  <d:href>${escapeXml(href)}</d:href>
  <d:propstat>
    <d:prop/>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`,
  ]);
}

export interface ParsedCaldavReport {
  kind: 'query' | 'multiget' | 'sync' | 'unknown';
  wantsCalendarData: boolean;
  hrefs: string[];
  timeRange: { startMs: number | null; endMs: number | null } | null;
}

function parseCaldavTimestamp(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(s);
  if (dt) {
    return Date.UTC(Number(dt[1]), Number(dt[2]) - 1, Number(dt[3]), Number(dt[4]), Number(dt[5]), Number(dt[6]));
  }
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (d) {
    return Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  }
  return null;
}

export function parseCaldavReportXml(xml: string): ParsedCaldavReport {
  const isMultiget = /<(?:[A-Za-z0-9_-]+:)?calendar-multiget\b/i.test(xml);
  const isSync = !isMultiget && /<(?:[A-Za-z0-9_-]+:)?sync-collection\b/i.test(xml);
  const isQuery = !isMultiget && !isSync && /<(?:[A-Za-z0-9_-]+:)?calendar-query\b/i.test(xml);
  const kind: ParsedCaldavReport['kind'] = isMultiget ? 'multiget' : isSync ? 'sync' : isQuery ? 'query' : 'unknown';

  const hasPropFilter = /<(?:[A-Za-z0-9_-]+:)?prop\b/i.test(xml);
  const wantsCalendarData = !hasPropFilter || /<(?:[A-Za-z0-9_-]+:)?calendar-data\b/i.test(xml);

  const hrefs: string[] = [];
  if (isMultiget) {
    const hrefRe = /<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/gi;
    let m: RegExpExecArray | null;
    while ((m = hrefRe.exec(xml)) !== null) {
      const h = unescapeXml(m[1].trim());
      if (h) hrefs.push(h);
    }
  }

  let timeRange: ParsedCaldavReport['timeRange'] = null;
  if (isQuery) {
    const trRe = /<(?:[A-Za-z0-9_-]+:)?time-range\b([^>]*)\/?>/i;
    const tr = trRe.exec(xml);
    if (tr) {
      const attrs = tr[1];
      const startMatch = /\bstart\s*=\s*["']([^"']+)["']/i.exec(attrs);
      const endMatch = /\bend\s*=\s*["']([^"']+)["']/i.exec(attrs);
      const startMs = parseCaldavTimestamp(startMatch?.[1]);
      const endMs = parseCaldavTimestamp(endMatch?.[1]);
      if (startMs !== null || endMs !== null) {
        timeRange = { startMs, endMs };
      }
    }
  }

  return { kind, wantsCalendarData, hrefs, timeRange };
}

export function extractProppatchUpdates(xml: string): { displayName?: string; color?: string } {
  const out: { displayName?: string; color?: string } = {};
  const nameMatch = /<(?:[A-Za-z0-9_-]+:)?displayname\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?displayname>/i.exec(xml);
  if (nameMatch) {
    const val = unescapeXml(nameMatch[1].trim()).slice(0, 80);
    if (val) out.displayName = val;
  }
  const colorMatch = /<(?:[A-Za-z0-9_-]+:)?calendar-color\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?calendar-color>/i.exec(xml);
  if (colorMatch) {
    const raw = colorMatch[1].trim();
    const hex = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(raw);
    if (hex) out.color = `#${hex[1].toLowerCase()}`;
  }
  return out;
}
