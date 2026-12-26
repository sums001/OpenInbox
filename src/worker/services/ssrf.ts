// SSRF protection for outbound external .ics subscription fetches.
import { badRequest } from '../lib/errors';
import { readLimited } from './sender-logos';

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 5_000;
export const MAX_ICS_BYTES = 1 * 1024 * 1024; // 1 MB

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'metadata']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function parseIpv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o < 0 || o > 255)) return null;
  return octets;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

// Parses an IPv6 literal (without brackets) into 8 x 16-bit groups.
function parseIpv6(rawHost: string): number[] | null {
  if (!rawHost.includes(':')) return null;
  let host = rawHost;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const g1 = ((v4[0] << 8) | v4[1]).toString(16);
    const g2 = ((v4[2] << 8) | v4[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${g1}:${g2}`;
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right];
  if (groups.length !== 8) return null;
  const parsed = groups.map((g) => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return NaN;
    return parseInt(g, 16);
  });
  return parsed.some((n) => Number.isNaN(n)) ? null : parsed;
}

function isBlockedIpv6(g: number[]): boolean {
  const allZero = g.every((x) => x === 0);
  if (allZero) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 (documentation)

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0);
  // NAT64 well-known prefix (64:ff9b::/96)
  const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (isV4Mapped || isNat64) {
    const octets = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff];
    return isBlockedIpv4(octets);
  }
  return false;
}

// Validates that a URL is safe for server-side fetching (public http/https only, no private/loopback/link-local hosts).
export function validateSubscriptionUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw badRequest('Enter a valid .ics URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw badRequest('Subscription URLs must start with https:// or http://.');
  }
  if (url.username || url.password) {
    throw badRequest('Subscription URLs must not contain embedded credentials.');
  }

  let host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) throw badRequest('Enter a valid .ics URL.');

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw badRequest('Private or local network URLs are not allowed.');
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) {
    if (isBlockedIpv4(ipv4)) throw badRequest('Private or local IP addresses are not allowed.');
    return url;
  }

  const ipv6 = parseIpv6(host);
  if (ipv6) {
    if (isBlockedIpv6(ipv6)) throw badRequest('Private or local IP addresses are not allowed.');
    return url;
  }

  if (!host.includes('.')) {
    throw badRequest('Private or single-label hostnames are not allowed.');
  }
  return url;
}

// Fetches an external .ics feed safely: validates every redirect hop against SSRF rules,
// enforces timeout, caps body size at 1 MB, and checks for VCALENDAR marker.
export async function fetchSafeIcs(rawUrl: string): Promise<string> {
  let current = validateSubscriptionUrl(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
        'User-Agent': 'OpenInbox-Calendar/1.0',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`Redirect (${res.status}) missing Location header.`);
      if (hop === MAX_REDIRECTS) throw new Error('Too many redirects while fetching .ics feed.');
      current = validateSubscriptionUrl(new URL(location, current).toString());
      continue;
    }

    if (!res.ok) {
      throw new Error(`Feed returned HTTP ${res.status}.`);
    }

    const body = await readLimited(res, MAX_ICS_BYTES);
    if (body === null) {
      throw new Error('Feed exceeds the 1 MB size limit.');
    }
    if (!/BEGIN:VCALENDAR/i.test(body)) {
      throw new Error('URL did not return a valid iCalendar (.ics) feed.');
    }
    return body;
  }

  throw new Error('Failed to fetch .ics feed.');
}
