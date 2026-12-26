// Zero-dependency CalDAV (WebDAV) XML builders, PROPFIND/PROPPATCH parser, and REPORT parser.
// Designed for Apple Calendar (macOS/iOS CoreDAV), Thunderbird, and DAVx⁵ on Cloudflare Workers Free Plan.

export const CALDAV_BASE = '/api/v1/caldav';

export const NS_DAV = 'DAV:';
export const NS_CALDAV = 'urn:ietf:params:xml:ns:caldav';
export const NS_CS = 'http://calendarserver.org/ns/';
export const NS_ICAL = 'http://apple.com/ns/ical/';

const ROOT_NS_PREFIX: Record<string, string> = {
  [NS_DAV]: 'd',
  [NS_CALDAV]: 'c',
  [NS_CS]: 'cs',
  [NS_ICAL]: 'ic',
};

export const DAV_HEADERS: Record<string, string> = {
  DAV: '1, 2, 3, calendar-access',
  Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCOL, MKCALENDAR',
  'MS-Author-Via': 'DAV',
};

export const CALDAV_WWW_AUTH = 'Basic realm="OpenInbox CalDAV"';

const WRITE_PRIVS =
  '<d:privilege><d:all/></d:privilege>' +
  '<d:privilege><d:read/></d:privilege>' +
  '<d:privilege><d:read-current-user-privilege-set/></d:privilege>' +
  '<d:privilege><c:read-free-busy/></d:privilege>' +
  '<d:privilege><d:write/></d:privilege>' +
  '<d:privilege><d:write-properties/></d:privilege>' +
  '<d:privilege><d:write-content/></d:privilege>' +
  '<d:privilege><d:bind/></d:privilege>' +
  '<d:privilege><d:unbind/></d:privilege>';

const READ_PRIVS =
  '<d:privilege><d:read/></d:privilege>' +
  '<d:privilege><d:read-current-user-privilege-set/></d:privilege>' +
  '<d:privilege><c:read-free-busy/></d:privilege>';

const LOCAL_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;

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

export interface QualifiedName {
  ns: string;
  local: string;
}

export interface ParsedPropfind {
  mode: 'allprop' | 'propname' | 'prop';
  props: QualifiedName[];
}

interface PropEntry {
  tag: string;
  full: string;
}

type PropMap = Record<string, PropEntry>;

function propKey(ns: string, local: string): string {
  return `${ns}#${local}`;
}

function splitQName(qname: string): { prefix: string; local: string } {
  const idx = qname.indexOf(':');
  if (idx === -1) return { prefix: '', local: qname };
  return { prefix: qname.slice(0, idx), local: qname.slice(idx + 1) };
}

function applyXmlns(attrs: string, parentScope: Map<string, string>): Map<string, string> {
  const scope = new Map(parentScope);
  const attrRe = /\bxmlns(?::([A-Za-z_][A-Za-z0-9._-]*))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrs)) !== null) {
    const prefix = m[1] ?? '';
    const uri = unescapeXml((m[2] ?? m[3] ?? '').trim());
    scope.set(prefix, uri);
  }
  return scope;
}

function resolveQName(qname: string, scope: Map<string, string>): QualifiedName {
  const { prefix, local } = splitQName(qname);
  return { ns: scope.get(prefix) ?? '', local };
}

/**
 * Lightweight namespace-aware XML tag scanner for PROPFIND and PROPPATCH bodies.
 * Handles inline xmlns declarations (e.g. Apple CoreDAV's `<B:calendar-home-set xmlns:B="..."/>`)
 * and nested scopes cleanly without external dependencies.
 */
function scanPropChildren(
  xml: string,
  containerCheck: (stack: QualifiedName[]) => boolean,
): { sawAllprop: boolean; sawPropname: boolean; props: QualifiedName[] } {
  const stripped = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');

  const tagRe = /<(\/?)([A-Za-z_][A-Za-z0-9._:-]*)((?:"[^"]*"|'[^']*'|[^<>"'/])*)(\/?)>/g;
  const nsStack: Map<string, string>[] = [new Map()];
  const elemStack: QualifiedName[] = [];
  const seen = new Set<string>();
  const props: QualifiedName[] = [];
  let sawAllprop = false;
  let sawPropname = false;

  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(stripped)) !== null) {
    const isClose = m[1] === '/';
    const rawName = m[2];
    const rawAttrs = m[3] ?? '';
    const isSelfClose = m[4] === '/';

    if (isClose) {
      if (elemStack.length > 0) elemStack.pop();
      if (nsStack.length > 1) nsStack.pop();
      continue;
    }

    const parentScope = nsStack[nsStack.length - 1];
    const scope = applyXmlns(rawAttrs, parentScope);
    const qn = resolveQName(rawName, scope);

    if (qn.ns === NS_DAV && qn.local === 'allprop' && elemStack.length === 1 && elemStack[0].ns === NS_DAV && elemStack[0].local === 'propfind') {
      sawAllprop = true;
    } else if (qn.ns === NS_DAV && qn.local === 'propname' && elemStack.length === 1 && elemStack[0].ns === NS_DAV && elemStack[0].local === 'propfind') {
      sawPropname = true;
    } else if (containerCheck(elemStack) && LOCAL_NAME_RE.test(qn.local)) {
      const key = propKey(qn.ns, qn.local);
      if (!seen.has(key)) {
        seen.add(key);
        props.push(qn);
      }
    }

    if (!isSelfClose) {
      elemStack.push(qn);
      nsStack.push(scope);
    }
  }

  return { sawAllprop, sawPropname, props };
}

export function parsePropfindXml(xml: string): ParsedPropfind {
  if (!xml || !xml.trim()) {
    return { mode: 'allprop', props: [] };
  }
  const { sawAllprop, sawPropname, props } = scanPropChildren(
    xml,
    (stack) =>
      stack.length === 2 &&
      stack[0].ns === NS_DAV &&
      stack[0].local === 'propfind' &&
      stack[1].ns === NS_DAV &&
      stack[1].local === 'prop',
  );
  if (sawPropname) return { mode: 'propname', props: [] };
  if (sawAllprop || props.length === 0) return { mode: 'allprop', props: [] };
  return { mode: 'prop', props };
}

function emptyTagForQName(qn: QualifiedName, nsCounter: { next: number }): string {
  const local = LOCAL_NAME_RE.test(qn.local) ? qn.local : 'unknown';
  const rootPrefix = ROOT_NS_PREFIX[qn.ns];
  if (rootPrefix) {
    return `<${rootPrefix}:${local}/>`;
  }
  if (!qn.ns) {
    return `<${local} xmlns=""/>`;
  }
  const prefix = `ns${nsCounter.next++}`;
  return `<${prefix}:${local} xmlns:${prefix}="${escapeXml(qn.ns)}"/>`;
}

export function buildPropstatResponseXml(
  href: string,
  available: PropMap,
  defaultKeys: string[],
  propfind?: ParsedPropfind,
): string {
  const mode = propfind?.mode ?? 'allprop';
  const propstats: string[] = [];

  if (mode === 'propname') {
    const tags = Object.values(available).map((e) => e.tag);
    propstats.push(
      `  <d:propstat>\n    <d:prop>\n${tags.map((t) => `      ${t}`).join('\n')}\n    </d:prop>\n    <d:status>HTTP/1.1 200 OK</d:status>\n  </d:propstat>`,
    );
  } else if (mode === 'prop' && propfind && propfind.props.length > 0) {
    const found: string[] = [];
    const missing: string[] = [];
    const nsCounter = { next: 1 };
    for (const qn of propfind.props) {
      const entry = available[propKey(qn.ns, qn.local)];
      if (entry) {
        found.push(entry.full);
      } else {
        missing.push(emptyTagForQName(qn, nsCounter));
      }
    }
    if (found.length > 0) {
      propstats.push(
        `  <d:propstat>\n    <d:prop>\n${found.map((f) => `      ${f}`).join('\n')}\n    </d:prop>\n    <d:status>HTTP/1.1 200 OK</d:status>\n  </d:propstat>`,
      );
    }
    if (missing.length > 0) {
      propstats.push(
        `  <d:propstat>\n    <d:prop>\n${missing.map((m) => `      ${m}`).join('\n')}\n    </d:prop>\n    <d:status>HTTP/1.1 404 Not Found</d:status>\n  </d:propstat>`,
      );
    }
  } else {
    const found = defaultKeys.map((k) => available[k]?.full).filter((v): v is string => Boolean(v));
    propstats.push(
      `  <d:propstat>\n    <d:prop>\n${found.map((f) => `      ${f}`).join('\n')}\n    </d:prop>\n    <d:status>HTTP/1.1 200 OK</d:status>\n  </d:propstat>`,
    );
  }

  return `<d:response>\n  <d:href>${escapeXml(href)}</d:href>\n${propstats.join('\n')}\n</d:response>`;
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

export function principalSearchPropertySetXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:principal-search-property-set xmlns:d="DAV:">',
    '  <d:principal-search-property>',
    '    <d:prop><d:displayname/></d:prop>',
    '    <d:description xml:lang="en">Display Name</d:description>',
    '  </d:principal-search-property>',
    '</d:principal-search-property-set>',
  ].join('\n');
}

export function validSyncTokenErrorXml(): string {
  return '<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>';
}

export function serviceRootResponseXml(opts: {
  href: string;
  principalHref: string;
  calendarHomeHref: string;
  displayName: string;
  propfind?: ParsedPropfind;
}): string {
  const available: PropMap = {
    [propKey(NS_DAV, 'resourcetype')]: { tag: '<d:resourcetype/>', full: '<d:resourcetype><d:collection/></d:resourcetype>' },
    [propKey(NS_DAV, 'displayname')]: { tag: '<d:displayname/>', full: `<d:displayname>${escapeXml(opts.displayName)}</d:displayname>` },
    [propKey(NS_DAV, 'current-user-principal')]: {
      tag: '<d:current-user-principal/>',
      full: `<d:current-user-principal><d:href>${escapeXml(opts.principalHref)}</d:href></d:current-user-principal>`,
    },
    [propKey(NS_DAV, 'principal-URL')]: {
      tag: '<d:principal-URL/>',
      full: `<d:principal-URL><d:href>${escapeXml(opts.principalHref)}</d:href></d:principal-URL>`,
    },
    [propKey(NS_DAV, 'principal-collection-set')]: {
      tag: '<d:principal-collection-set/>',
      full: `<d:principal-collection-set><d:href>${CALDAV_BASE}/principals/</d:href></d:principal-collection-set>`,
    },
    [propKey(NS_CALDAV, 'calendar-home-set')]: {
      tag: '<c:calendar-home-set/>',
      full: `<c:calendar-home-set><d:href>${escapeXml(opts.calendarHomeHref)}</d:href></c:calendar-home-set>`,
    },
    [propKey(NS_DAV, 'current-user-privilege-set')]: {
      tag: '<d:current-user-privilege-set/>',
      full: `<d:current-user-privilege-set>${READ_PRIVS}</d:current-user-privilege-set>`,
    },
    [propKey(NS_DAV, 'supported-report-set')]: {
      tag: '<d:supported-report-set/>',
      full: '<d:supported-report-set><d:supported-report><d:report><d:expand-property/></d:report></d:supported-report></d:supported-report-set>',
    },
  };
  const defaults = [
    propKey(NS_DAV, 'resourcetype'),
    propKey(NS_DAV, 'displayname'),
    propKey(NS_DAV, 'current-user-principal'),
    propKey(NS_DAV, 'principal-URL'),
    propKey(NS_DAV, 'principal-collection-set'),
    propKey(NS_CALDAV, 'calendar-home-set'),
    propKey(NS_DAV, 'current-user-privilege-set'),
  ];
  return buildPropstatResponseXml(opts.href, available, defaults, opts.propfind);
}

export function principalCollectionResponseXml(
  principalHref: string,
  href = `${CALDAV_BASE}/principals/`,
  propfind?: ParsedPropfind,
): string {
  const available: PropMap = {
    [propKey(NS_DAV, 'resourcetype')]: { tag: '<d:resourcetype/>', full: '<d:resourcetype><d:collection/></d:resourcetype>' },
    [propKey(NS_DAV, 'displayname')]: { tag: '<d:displayname/>', full: '<d:displayname>Principals</d:displayname>' },
    [propKey(NS_DAV, 'current-user-principal')]: {
      tag: '<d:current-user-principal/>',
      full: `<d:current-user-principal><d:href>${escapeXml(principalHref)}</d:href></d:current-user-principal>`,
    },
    [propKey(NS_DAV, 'principal-collection-set')]: {
      tag: '<d:principal-collection-set/>',
      full: `<d:principal-collection-set><d:href>${CALDAV_BASE}/principals/</d:href></d:principal-collection-set>`,
    },
    [propKey(NS_DAV, 'current-user-privilege-set')]: {
      tag: '<d:current-user-privilege-set/>',
      full: `<d:current-user-privilege-set>${READ_PRIVS}</d:current-user-privilege-set>`,
    },
  };
  const defaults = Object.keys(available);
  return buildPropstatResponseXml(href, available, defaults, propfind);
}

export function principalResponseXml(opts: {
  href: string;
  principalHref: string;
  calendarHomeHref: string;
  displayName: string;
  email: string;
  propfind?: ParsedPropfind;
}): string {
  const available: PropMap = {
    [propKey(NS_DAV, 'resourcetype')]: { tag: '<d:resourcetype/>', full: '<d:resourcetype><d:collection/><d:principal/></d:resourcetype>' },
    [propKey(NS_DAV, 'displayname')]: { tag: '<d:displayname/>', full: `<d:displayname>${escapeXml(opts.displayName)}</d:displayname>` },
    [propKey(NS_DAV, 'current-user-principal')]: {
      tag: '<d:current-user-principal/>',
      full: `<d:current-user-principal><d:href>${escapeXml(opts.principalHref)}</d:href></d:current-user-principal>`,
    },
    [propKey(NS_DAV, 'principal-URL')]: {
      tag: '<d:principal-URL/>',
      full: `<d:principal-URL><d:href>${escapeXml(opts.principalHref)}</d:href></d:principal-URL>`,
    },
    [propKey(NS_DAV, 'principal-collection-set')]: {
      tag: '<d:principal-collection-set/>',
      full: `<d:principal-collection-set><d:href>${CALDAV_BASE}/principals/</d:href></d:principal-collection-set>`,
    },
    [propKey(NS_DAV, 'owner')]: {
      tag: '<d:owner/>',
      full: `<d:owner><d:href>${escapeXml(opts.principalHref)}</d:href></d:owner>`,
    },
    [propKey(NS_CALDAV, 'calendar-home-set')]: {
      tag: '<c:calendar-home-set/>',
      full: `<c:calendar-home-set><d:href>${escapeXml(opts.calendarHomeHref)}</d:href></c:calendar-home-set>`,
    },
    [propKey(NS_CALDAV, 'calendar-user-address-set')]: {
      tag: '<c:calendar-user-address-set/>',
      full: `<c:calendar-user-address-set><d:href>mailto:${escapeXml(opts.email)}</d:href><d:href>${escapeXml(opts.principalHref)}</d:href></c:calendar-user-address-set>`,
    },
    [propKey(NS_CS, 'email-address-set')]: {
      tag: '<cs:email-address-set/>',
      full: `<cs:email-address-set><cs:email-address>${escapeXml(opts.email)}</cs:email-address></cs:email-address-set>`,
    },
    [propKey(NS_DAV, 'current-user-privilege-set')]: {
      tag: '<d:current-user-privilege-set/>',
      full: `<d:current-user-privilege-set>${WRITE_PRIVS}</d:current-user-privilege-set>`,
    },
    [propKey(NS_DAV, 'supported-report-set')]: {
      tag: '<d:supported-report-set/>',
      full:
        '<d:supported-report-set>' +
        '<d:supported-report><d:report><d:principal-property-search/></d:report></d:supported-report>' +
        '<d:supported-report><d:report><d:principal-search-property-set/></d:report></d:supported-report>' +
        '<d:supported-report><d:report><d:expand-property/></d:report></d:supported-report>' +
        '</d:supported-report-set>',
    },
  };
  const defaults = [
    propKey(NS_DAV, 'resourcetype'),
    propKey(NS_DAV, 'displayname'),
    propKey(NS_DAV, 'current-user-principal'),
    propKey(NS_DAV, 'principal-URL'),
    propKey(NS_DAV, 'principal-collection-set'),
    propKey(NS_CALDAV, 'calendar-home-set'),
    propKey(NS_CALDAV, 'calendar-user-address-set'),
    propKey(NS_CS, 'email-address-set'),
    propKey(NS_DAV, 'current-user-privilege-set'),
  ];
  return buildPropstatResponseXml(opts.href, available, defaults, opts.propfind);
}

export function calendarHomeResponseXml(opts: {
  href: string;
  principalHref: string;
  displayName: string;
  ctag?: string;
  propfind?: ParsedPropfind;
}): string {
  const ctag = opts.ctag ?? 'home-0';
  const available: PropMap = {
    [propKey(NS_DAV, 'resourcetype')]: { tag: '<d:resourcetype/>', full: '<d:resourcetype><d:collection/></d:resourcetype>' },
    [propKey(NS_DAV, 'displayname')]: { tag: '<d:displayname/>', full: `<d:displayname>${escapeXml(opts.displayName)}</d:displayname>` },
    [propKey(NS_DAV, 'current-user-principal')]: {
      tag: '<d:current-user-principal/>',
      full: `<d:current-user-principal><d:href>${escapeXml(opts.principalHref)}</d:href></d:current-user-principal>`,
    },
    [propKey(NS_DAV, 'principal-URL')]: {
      tag: '<d:principal-URL/>',
      full: `<d:principal-URL><d:href>${escapeXml(opts.principalHref)}</d:href></d:principal-URL>`,
    },
    [propKey(NS_DAV, 'owner')]: {
      tag: '<d:owner/>',
      full: `<d:owner><d:href>${escapeXml(opts.principalHref)}</d:href></d:owner>`,
    },
    [propKey(NS_CS, 'getctag')]: { tag: '<cs:getctag/>', full: `<cs:getctag>${escapeXml(ctag)}</cs:getctag>` },
    [propKey(NS_DAV, 'current-user-privilege-set')]: {
      tag: '<d:current-user-privilege-set/>',
      full: `<d:current-user-privilege-set>${WRITE_PRIVS}</d:current-user-privilege-set>`,
    },
    [propKey(NS_DAV, 'supported-report-set')]: {
      tag: '<d:supported-report-set/>',
      full:
        '<d:supported-report-set>' +
        '<d:supported-report><d:report><d:expand-property/></d:report></d:supported-report>' +
        '</d:supported-report-set>',
    },
  };
  const defaults = [
    propKey(NS_DAV, 'resourcetype'),
    propKey(NS_DAV, 'displayname'),
    propKey(NS_DAV, 'current-user-principal'),
    propKey(NS_DAV, 'owner'),
    propKey(NS_CS, 'getctag'),
    propKey(NS_DAV, 'current-user-privilege-set'),
  ];
  return buildPropstatResponseXml(opts.href, available, defaults, opts.propfind);
}

export function calendarCollectionResponseXml(opts: {
  href: string;
  principalHref: string;
  name: string;
  description: string;
  color: string;
  ctag: string;
  canWrite: boolean;
  order?: number;
  propfind?: ParsedPropfind;
}): string {
  const privs = opts.canWrite ? WRITE_PRIVS : READ_PRIVS;
  // Apple Calendar expects #RRGGBBAA or #RRGGBB.
  const color = /^#[0-9a-fA-F]{6}$/.test(opts.color) ? `${opts.color.toUpperCase()}FF` : '#4F46E5FF';
  const order = opts.order ?? 1;
  const available: PropMap = {
    [propKey(NS_DAV, 'resourcetype')]: { tag: '<d:resourcetype/>', full: '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>' },
    [propKey(NS_DAV, 'displayname')]: { tag: '<d:displayname/>', full: `<d:displayname>${escapeXml(opts.name)}</d:displayname>` },
    [propKey(NS_CALDAV, 'calendar-description')]: {
      tag: '<c:calendar-description/>',
      full: `<c:calendar-description>${escapeXml(opts.description)}</c:calendar-description>`,
    },
    [propKey(NS_ICAL, 'calendar-color')]: { tag: '<ic:calendar-color/>', full: `<ic:calendar-color>${escapeXml(color)}</ic:calendar-color>` },
    [propKey(NS_ICAL, 'calendar-order')]: { tag: '<ic:calendar-order/>', full: `<ic:calendar-order>${order}</ic:calendar-order>` },
    [propKey(NS_CS, 'getctag')]: { tag: '<cs:getctag/>', full: `<cs:getctag>${escapeXml(opts.ctag)}</cs:getctag>` },
    [propKey(NS_DAV, 'getetag')]: { tag: '<d:getetag/>', full: `<d:getetag>${escapeXml(`"${opts.ctag}"`)}</d:getetag>` },
    [propKey(NS_DAV, 'sync-token')]: { tag: '<d:sync-token/>', full: `<d:sync-token>${escapeXml(syncTokenUri(opts.ctag))}</d:sync-token>` },
    [propKey(NS_CALDAV, 'supported-calendar-component-set')]: {
      tag: '<c:supported-calendar-component-set/>',
      full: '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>',
    },
    [propKey(NS_CALDAV, 'supported-calendar-data')]: {
      tag: '<c:supported-calendar-data/>',
      full: '<c:supported-calendar-data><c:calendar-data content-type="text/calendar" version="2.0"/></c:supported-calendar-data>',
    },
    [propKey(NS_CALDAV, 'max-resource-size')]: {
      tag: '<c:max-resource-size/>',
      full: '<c:max-resource-size>1048576</c:max-resource-size>',
    },
    [propKey(NS_DAV, 'owner')]: {
      tag: '<d:owner/>',
      full: `<d:owner><d:href>${escapeXml(opts.principalHref)}</d:href></d:owner>`,
    },
    [propKey(NS_DAV, 'current-user-principal')]: {
      tag: '<d:current-user-principal/>',
      full: `<d:current-user-principal><d:href>${escapeXml(opts.principalHref)}</d:href></d:current-user-principal>`,
    },
    [propKey(NS_DAV, 'supported-report-set')]: {
      tag: '<d:supported-report-set/>',
      full:
        '<d:supported-report-set>' +
        '<d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>' +
        '<d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report>' +
        '<d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report>' +
        '</d:supported-report-set>',
    },
    [propKey(NS_DAV, 'current-user-privilege-set')]: {
      tag: '<d:current-user-privilege-set/>',
      full: `<d:current-user-privilege-set>${privs}</d:current-user-privilege-set>`,
    },
  };
  const defaults = [
    propKey(NS_DAV, 'resourcetype'),
    propKey(NS_DAV, 'displayname'),
    propKey(NS_CALDAV, 'calendar-description'),
    propKey(NS_ICAL, 'calendar-color'),
    propKey(NS_ICAL, 'calendar-order'),
    propKey(NS_CS, 'getctag'),
    propKey(NS_DAV, 'getetag'),
    propKey(NS_DAV, 'sync-token'),
    propKey(NS_CALDAV, 'supported-calendar-component-set'),
    propKey(NS_CALDAV, 'supported-calendar-data'),
    propKey(NS_CALDAV, 'max-resource-size'),
    propKey(NS_DAV, 'owner'),
    propKey(NS_DAV, 'current-user-principal'),
    propKey(NS_DAV, 'supported-report-set'),
    propKey(NS_DAV, 'current-user-privilege-set'),
  ];
  return buildPropstatResponseXml(opts.href, available, defaults, opts.propfind);
}

export function eventItemResponseXml(opts: {
  href: string;
  etag: string;
  calendarData?: string;
  propfind?: ParsedPropfind;
}): string {
  const available: PropMap = {
    [propKey(NS_DAV, 'resourcetype')]: { tag: '<d:resourcetype/>', full: '<d:resourcetype/>' },
    [propKey(NS_DAV, 'getetag')]: { tag: '<d:getetag/>', full: `<d:getetag>${escapeXml(opts.etag)}</d:getetag>` },
    [propKey(NS_DAV, 'getcontenttype')]: {
      tag: '<d:getcontenttype/>',
      full: '<d:getcontenttype>text/calendar; charset=utf-8; component=vevent</d:getcontenttype>',
    },
  };
  const defaults = [propKey(NS_DAV, 'getetag'), propKey(NS_DAV, 'getcontenttype')];
  if (opts.calendarData !== undefined) {
    available[propKey(NS_CALDAV, 'calendar-data')] = {
      tag: '<c:calendar-data/>',
      full: `<c:calendar-data>${escapeXml(opts.calendarData)}</c:calendar-data>`,
    };
    defaults.push(propKey(NS_CALDAV, 'calendar-data'));
  }
  return buildPropstatResponseXml(opts.href, available, defaults, opts.propfind);
}

export function proppatchAckXml(href: string, requestXml = ''): string {
  const { props } = requestXml
    ? scanPropChildren(
        requestXml,
        (stack) =>
          stack.length === 3 &&
          stack[0].ns === NS_DAV &&
          stack[0].local === 'propertyupdate' &&
          stack[1].ns === NS_DAV &&
          (stack[1].local === 'set' || stack[1].local === 'remove') &&
          stack[2].ns === NS_DAV &&
          stack[2].local === 'prop',
      )
    : { props: [] as QualifiedName[] };

  if (props.length === 0) {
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
  const nsCounter = { next: 1 };
  const tags = props.map((qn) => `      ${emptyTagForQName(qn, nsCounter)}`).join('\n');
  return multistatusXml([
    `<d:response>
  <d:href>${escapeXml(href)}</d:href>
  <d:propstat>
    <d:prop>
${tags}
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`,
  ]);
}

export interface ParsedCaldavReport {
  kind:
    | 'query'
    | 'multiget'
    | 'sync'
    | 'principal-search-property-set'
    | 'principal-property-search'
    | 'expand-property'
    | 'unknown';
  wantsCalendarData: boolean;
  hrefs: string[];
  syncToken: string | null;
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
  const isPrincipalSearchProps = !isMultiget && !isSync && !isQuery && /<(?:[A-Za-z0-9_-]+:)?principal-search-property-set\b/i.test(xml);
  const isPrincipalPropSearch =
    !isMultiget && !isSync && !isQuery && !isPrincipalSearchProps && /<(?:[A-Za-z0-9_-]+:)?principal-property-search\b/i.test(xml);
  const isExpandProp =
    !isMultiget &&
    !isSync &&
    !isQuery &&
    !isPrincipalSearchProps &&
    !isPrincipalPropSearch &&
    /<(?:[A-Za-z0-9_-]+:)?expand-property\b/i.test(xml);

  const kind: ParsedCaldavReport['kind'] = isMultiget
    ? 'multiget'
    : isSync
      ? 'sync'
      : isQuery
        ? 'query'
        : isPrincipalSearchProps
          ? 'principal-search-property-set'
          : isPrincipalPropSearch
            ? 'principal-property-search'
            : isExpandProp
              ? 'expand-property'
              : 'unknown';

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

  let syncToken: string | null = null;
  if (isSync) {
    const tokenRe = /<(?:[A-Za-z0-9_-]+:)?sync-token\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?sync-token>/i;
    const tm = tokenRe.exec(xml);
    if (tm) {
      const t = unescapeXml(tm[1].trim());
      if (t) syncToken = t;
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

  return { kind, wantsCalendarData, hrefs, syncToken, timeRange };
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
