// BIMI (Brand Indicators for Message Identification): a TXT record at default._bimi.<domain>
// points to a square SVG logo, which mail apps that support BIMI show next to mail from the
// domain once its DMARC policy is enforced. Gmail and Apple Mail also need a mark certificate
// (VMC or CMC) from a certificate authority, referenced by the same record.
//
// checkBimiSvg checks the main rules of the SVG Tiny Portable/Secure profile BIMI requires, so an
// admin learns about a rejected logo here rather than from its silent absence in the inbox. It
// is a validator, not a sanitizer: the logo is served with a sandboxing CSP, so nothing in it can
// run in the app's origin even if a check here misses something.

export const BIMI_MAX_SVG = 32 * 1024;
export const BIMI_MAX_CERTIFICATE = 64 * 1024;

const attrs = (tag: string) => new Map([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3]]));

export function checkBimiSvg(svg: string): string | null {
  if (new TextEncoder().encode(svg).length > BIMI_MAX_SVG) return 'The logo is larger than 32 KB, the size mail apps accept.';
  const s = svg.replace(/<!--[\s\S]*?-->/g, '');
  const root = /<svg\b[^>]*>/i.exec(s);
  if (!root) return 'This is not an SVG file.';
  if (s.slice(0, root.index).replace(/<\?xml[^>]*\?>/i, '').trim()) return 'Nothing but the XML declaration may come before the <svg> element (no DOCTYPE).';
  const a = attrs(root[0]);
  if (a.get('baseprofile') !== 'tiny-ps' || a.get('version') !== '1.2') {
    return 'BIMI needs the SVG Tiny PS profile: the <svg> element must have version="1.2" and baseProfile="tiny-ps". Export or convert the logo to SVG Tiny PS.';
  }
  if (a.has('x') || a.has('y')) return 'The <svg> element must not have x or y attributes.';
  const box = a.get('viewbox')?.trim().split(/[\s,]+/).map(Number);
  const [w, h] = box?.length === 4 ? [box[2], box[3]] : [parseFloat(a.get('width') ?? ''), parseFloat(a.get('height') ?? '')];
  if (!(w > 0 && h > 0)) return 'The logo needs a viewBox.';
  if (Math.abs(w - h) > 0.01 * w) return 'The logo must be square.';
  if (!/<title\b[^>]*>[^<]*\S[^<]*<\/title>/i.test(s)) return 'The logo needs a <title> with the brand name.';
  if (/<!ENTITY/i.test(s)) return 'The logo must not declare entities.';
  if (/<\s*(script|foreignObject|iframe|animate\w*|set)\b/i.test(s)) return 'The logo must not contain scripts or animation.';
  if (/\son[a-z]+\s*=/i.test(s)) return 'The logo must not contain event handlers.';
  if (/\s(?:xlink:)?href\s*=\s*["'](?!#)/i.test(s) || /url\(\s*["']?(?!#)/i.test(s)) return 'The logo must not refer to other files or images, only to its own elements.';
  return null;
}

export function checkCertificate(pem: string): string | null {
  if (pem.length > BIMI_MAX_CERTIFICATE) return 'The certificate file is larger than 64 KB.';
  const block = /-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----/g;
  if (!block.test(pem)) return 'The certificate must be a PEM file, starting with -----BEGIN CERTIFICATE-----.';
  if (pem.replace(block, '').trim()) return 'The PEM file may only hold certificates (the VMC or CMC and its chain).';
  return null;
}

// A DMARC policy record's tags, or null when it isn't one: v=DMARC1 must come first, and its
// value is case-sensitive (RFC 9989 section 4.8).
export function parseDmarc(record: string): Map<string, string> | null {
  const parts = record.split(';').map((part) => part.trim());
  if (!/^v\s*=\s*DMARC1$/.test(parts[0] ?? '')) return null;
  const tags = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const index = part.indexOf('=');
    if (index > 0) tags.set(part.slice(0, index).trim().toLowerCase(), part.slice(index + 1).trim());
  }
  return tags;
}

const POLICIES = new Set(['none', 'quarantine', 'reject']);
const ONE_LEVEL_LOWER: Record<string, string> = { reject: 'quarantine', quarantine: 'none', none: 'none' };

// BIMI logos are shown only for mail under an enforced DMARC policy: p=quarantine or p=reject, with
// subdomains not exempted by sp=none. A missing p= means none, and so does an invalid p=, sp= or np=
// (RFC 9989 section 4.10.1). Test mode (t=y) applies each policy one level lower (section 4.7).
// Receivers still on RFC 7489 sample by pct=.
export function dmarcEnforced(record: string | null): boolean {
  const tags = record ? parseDmarc(record) : null;
  if (!tags) return false;
  if (['p', 'sp', 'np'].some((name) => tags.has(name) && !POLICIES.has(tags.get(name)!.toLowerCase()))) return false;
  const policyOf = (name: string) => tags.get(name)?.toLowerCase();
  const testing = tags.get('t')?.toLowerCase() === 'y';
  const effective = (policy: string) => (testing ? ONE_LEVEL_LOWER[policy] : policy);
  const domainPolicy = policyOf('p') ?? 'none';
  const subdomainPolicy = policyOf('sp') ?? domainPolicy;
  return effective(domainPolicy) !== 'none' && effective(subdomainPolicy) !== 'none' && (tags.get('pct') ?? '100') === '100';
}

// Tags RFC 9989 removed (pct, rf, ri), and test mode, which would lower the enforced policy again.
const DROPPED_TAGS = new Set(['v', 'p', 'pct', 'rf', 'ri', 't']);

// The record with an enforced policy that keeps its other tags (reports, alignment): p=quarantine
// unless it already rejects, subdomains no longer exempted.
export function enforcedDmarc(record: string | null): string {
  const tags = (record ?? '')
    .split(';')
    .filter((t) => t.includes('='))
    .map((t) => {
      const i = t.indexOf('=');
      return [t.slice(0, i).trim().toLowerCase(), t.slice(i + 1).trim()] as const;
    })
    .filter(([name, value]) => name && value);
  const p = tags.find(([name]) => name === 'p')?.[1].toLowerCase() === 'reject' ? 'reject' : 'quarantine';
  const rest = tags.filter(([name, value]) => !DROPPED_TAGS.has(name) && !(name === 'sp' && value.toLowerCase() === 'none'));
  return ['v=DMARC1', `p=${p}`, ...rest.map(([name, value]) => `${name}=${value}`)].join('; ');
}

export function bimiRecord(logoUrl: string, certificateUrl: string | null): string {
  return certificateUrl ? `v=BIMI1; l=${logoUrl}; a=${certificateUrl}` : `v=BIMI1; l=${logoUrl}`;
}

export const isBimi = (content: string) => /^v=BIMI1\b/i.test(content.trim());
