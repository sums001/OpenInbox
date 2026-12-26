// Lightweight, zero-DOM allowlist HTML sanitizer for calendar event descriptions.
// Shared between Cloudflare Worker, browser UI, and unit tests.

const ALLOWED_TAGS = new Set(['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'a']);
const VOID_TAGS = new Set(['br']);
const DROP_BLOCK_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math']);
const BLOCK_BREAK_TAGS = new Set(['div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'tr']);

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);?/g, (match, ent: string) => {
    const lower = ent.toLowerCase();
    if (lower in HTML_ENTITY_MAP) return HTML_ENTITY_MAP[lower];
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return match;
  });
}

// Validates and normalizes an <a href> value. Only https:, http:, and mailto: are allowed.
export function sanitizeHref(rawHref: string): string | null {
  const decoded = decodeHtmlEntities(rawHref).trim();
  // Strip ASCII control characters and whitespace that browsers ignore inside URL schemes (e.g. "java\tscript:").
  // eslint-disable-next-line no-control-regex
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!compact) return null;
  if (/^https?:\/\//i.test(compact)) {
    try {
      const url = new URL(decoded);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.toString();
    } catch {
      return null;
    }
    return null;
  }
  if (/^mailto:/i.test(compact)) {
    const addr = decoded.replace(/^mailto:/i, '').trim();
    if (!addr || /[<>"'\s]/.test(addr.split('?')[0])) return null;
    return `mailto:${addr}`;
  }
  return null;
}

export function containsHtmlMarkup(input: string): boolean {
  if (!input || !input.includes('<')) return false;
  return /<\/?(?:p|br|b|strong|i|em|u|ul|ol|li|a|div|span|h[1-6]|script|style|iframe|img|svg|blockquote|font|table|tr|td)\b[^>]*>/i.test(input);
}

const PLAIN_LINK_RE = /\b(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'])|(?<=^|\s)([\w.+-]+@[\w-]+\.[\w.-]+)/g;

function linkifyText(rawText: string): string {
  let out = '';
  let last = 0;
  for (const m of rawText.matchAll(PLAIN_LINK_RE)) {
    out += escapeHtmlText(rawText.slice(last, m.index));
    const [, url, email] = m;
    if (url) {
      const safe = sanitizeHref(url);
      out += safe
        ? `<a href="${escapeHtmlAttr(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtmlText(url)}</a>`
        : escapeHtmlText(url);
    } else if (email) {
      out += `<a href="mailto:${escapeHtmlAttr(email)}" target="_blank" rel="noopener noreferrer">${escapeHtmlText(email)}</a>`;
    }
    last = m.index + m[0].length;
  }
  return out + escapeHtmlText(rawText.slice(last));
}

function extractHrefAttr(rawAttrs: string): string | null {
  const re = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
  const m = re.exec(rawAttrs);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
}

// Strict allowlist sanitizer for HTML descriptions.
export function sanitizeDescriptionHtml(input: string): string {
  if (!input) return '';

  // Remove comments and entire dropped-element blocks first (repeat to guard against nested evasion).
  let cleaned = input.replace(/<!--[\s\S]*?-->/g, '');
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const tag of DROP_BLOCK_TAGS) {
      const blockRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
      const next = cleaned.replace(blockRe, () => {
        changed = true;
        return '';
      });
      cleaned = next;
    }
    if (!changed) break;
  }

  const out: string[] = [];
  const stack: { tag: string; emitted: boolean }[] = [];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)|</g;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(cleaned)) !== null) {
    const [full, slash, rawTag, rawAttrs, text] = m;
    if (text !== undefined) {
      out.push(escapeHtmlText(decodeHtmlEntities(text)));
      continue;
    }
    if (full === '<') {
      out.push('&lt;');
      continue;
    }

    const tag = rawTag.toLowerCase();
    const isClosing = slash === '/';

    if (DROP_BLOCK_TAGS.has(tag)) {
      continue;
    }

    if (!ALLOWED_TAGS.has(tag)) {
      if (isClosing && BLOCK_BREAK_TAGS.has(tag)) {
        out.push('<br>');
      }
      continue;
    }

    if (isClosing) {
      if (VOID_TAGS.has(tag)) continue;
      // Pop up to the matching opening tag to keep markup balanced.
      let found = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) {
          found = i;
          break;
        }
      }
      if (found === -1) continue;
      while (stack.length > found) {
        const popped = stack.pop()!;
        if (popped.emitted) out.push(`</${popped.tag}>`);
      }
      continue;
    }

    if (VOID_TAGS.has(tag)) {
      out.push('<br>');
      continue;
    }

    if (tag === 'a') {
      const hrefRaw = extractHrefAttr(rawAttrs ?? '');
      const safe = hrefRaw ? sanitizeHref(hrefRaw) : null;
      if (safe) {
        out.push(`<a href="${escapeHtmlAttr(safe)}" target="_blank" rel="noopener noreferrer">`);
        stack.push({ tag: 'a', emitted: true });
      } else {
        stack.push({ tag: 'a', emitted: false });
      }
      continue;
    }

    out.push(`<${tag}>`);
    stack.push({ tag, emitted: true });
  }

  // Close any unclosed open tags.
  while (stack.length > 0) {
    const popped = stack.pop()!;
    if (popped.emitted) out.push(`</${popped.tag}>`);
  }

  return out.join('').trim();
}

// Converts an event description (plain text or HTML) into safe, linkified HTML for rendering.
export function renderEventDescriptionHtml(input: string): string {
  if (!input) return '';
  if (!containsHtmlMarkup(input)) {
    return linkifyText(input).replace(/\r?\n/g, '<br>');
  }
  const sanitized = sanitizeDescriptionHtml(input);
  // Linkify bare URLs/emails in text nodes outside existing <a>...</a> elements.
  let anchorDepth = 0;
  return sanitized.replace(/(<a\b[^>]*>|<\/a>|<[^>]+>|[^<]+)/gi, (tok) => {
    if (/^<a\b/i.test(tok)) {
      anchorDepth += 1;
      return tok;
    }
    if (/^<\/a>/i.test(tok)) {
      anchorDepth = Math.max(0, anchorDepth - 1);
      return tok;
    }
    if (tok.startsWith('<')) return tok;
    if (anchorDepth > 0) return tok;
    return linkifyText(decodeHtmlEntities(tok));
  });
}

// Converts HTML description markup back to clean plain text (for .ics DESCRIPTION & Agenda previews).
export function htmlToPlainText(input: string): string {
  if (!input) return '';
  if (!containsHtmlMarkup(input)) return input.trim();
  const safe = sanitizeDescriptionHtml(input);
  return decodeHtmlEntities(
    safe
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|ul|ol)>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '• ')
      .replace(/<\/li>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
