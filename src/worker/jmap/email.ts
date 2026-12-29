// JMAP Email/* methods (RFC 8621 Section 4): get, changes, query, queryChanges, set, import.
import { Buffer } from 'node:buffer';
import type { Context } from 'hono';
import type { AppBindings } from '../types';
import { assertWrites } from '../auth/api-key';
import { currentJmapKey } from '../auth/jmap';
import { ROWS_PER_THREAD_ACTION } from '../auth/rate-limit';
import { all, first, placeholders, run } from '../db/db';
import { loadSettings } from '../db/settings';
import { currentUser } from '../auth/middleware';
import { parseJson } from '../lib/json';
import { normalizeAddress, type Address } from '../mail/address';
import { htmlToText } from '../mail/html';
import { bumpState } from '../services/mailboxes';
import { ingest } from '../services/inbound';
import { deleteDraft, saveDraft } from '../services/send';
import { deleteBlobs } from '../services/threads';
import { storeFor } from '../storage';
import { chunkIds, isMailboxAllowed, isMultiInboxUnified, mailboxIdsSql, requireAccount, type JmapAccount } from './accounts';
import { INBOX_ROOT_ID, SYSTEM_MAILBOX_IDS } from './mailbox';
import {
  applyPatch,
  asNumber,
  asStringArray,
  isoDate,
  JmapMethodError,
  MAX_OBJECTS_IN_GET,
  MAX_OBJECTS_IN_SET,
  parseIsoDate,
  pickProperties,
  resolveCreationId,
  type JsonObject,
  type SetError,
} from './types';

interface MsgRow {
  id: number;
  thread_id: number;
  mailbox_id: number;
  folder: string;
  starred: number;
  last_sent_at: number | null;
  direction: 'in' | 'out';
  status: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  from_addr: string;
  from_name: string;
  to_addrs: string;
  cc_addrs: string;
  bcc_addrs: string;
  reply_to: string | null;
  subject: string;
  snippet: string;
  sent_at: number;
  created_at: number;
  is_read: number;
  has_attachments: number;
  size: number;
}

interface BodyRow {
  message_id: number;
  text: string;
  html: string | null;
  headers: string;
}

interface AttRow {
  id: number;
  message_id: number;
  filename: string;
  content_type: string;
  size: number;
  content_id: string | null;
  inline: number;
}

export function folderMailboxId(m: { status: string; direction: string; folder: string }): string {
  if (m.status === 'draft') return 'mb:drafts';
  if (m.folder === 'trash') return 'mb:trash';
  if (m.folder === 'spam') return 'mb:junk';
  if (m.direction === 'out') return 'mb:sent';
  if (m.folder === 'inbox') return 'mb:inbox';
  return 'mb:archive';
}

export function buildMailboxIds(
  m: { status: string; direction: string; folder: string; mailbox_id: number },
  labelIds: number[],
  multi: boolean,
): Record<string, boolean> {
  const out: Record<string, boolean> = { [folderMailboxId(m)]: true };
  if (multi) out[`inb:${m.mailbox_id}`] = true;
  for (const id of labelIds) out[`lbl:${id}`] = true;
  return out;
}

export function buildKeywords(m: { is_read: number; starred: number; status: string; direction: string; last_sent_at: number | null; sent_at: number }): Record<string, boolean> {
  const kw: Record<string, boolean> = {};
  if (m.is_read) kw.$seen = true;
  if (m.starred) kw.$flagged = true;
  if (m.status === 'draft') kw.$draft = true;
  if (m.direction === 'in' && m.last_sent_at !== null && m.last_sent_at >= m.sent_at) kw.$answered = true;
  return kw;
}

function jmapAddresses(list: Address[]): JsonObject[] | null {
  if (!list.length) return null;
  return list.map((a) => ({ name: a.name || null, email: a.address }));
}

function truncateUtf8(str: string, maxBytes: number): { value: string; isTruncated: boolean } {
  const buf = Buffer.from(str, 'utf8');
  if (buf.byteLength <= maxBytes) return { value: str, isTruncated: false };
  let end = maxBytes;
  // Walk back over UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { value: buf.subarray(0, end).toString('utf8'), isTruncated: true };
}

function parseHeaderProp(prop: string): { name: string; form: string; all: boolean } | null {
  if (!prop.startsWith('header:')) return null;
  const parts = prop.split(':');
  const name = parts[1];
  if (!name) return null;
  let form = 'asRaw';
  let allValues = false;
  for (let i = 2; i < parts.length; i++) {
    if (parts[i] === 'all') allValues = true;
    else if (parts[i]) form = parts[i];
  }
  return { name, form, all: allValues };
}

function splitAddressHeader(header: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (escaped) {
      cur += ch;
      escaped = false;
    } else if (ch === '\\' && inQuotes) {
      cur += ch;
      escaped = true;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
    } else if (ch === ',' && !inQuotes) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function unquoteDisplayName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1') || null;
  }
  return trimmed;
}

function formatHeaderValue(value: string, form: string): unknown {
  if (form === 'asText') return value.trim();
  if (form === 'asDate') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? isoDate(ms) : null;
  }
  if (form === 'asMessageIds') {
    const matches = value.match(/<[^>]+>/g);
    if (matches) return matches.map((s) => s.slice(1, -1));
    const trimmed = value.trim();
    return trimmed ? trimmed.split(/\s+/) : null;
  }
  if (form === 'asAddresses') {
    return splitAddressHeader(value).map((part) => {
      const m = /^(.*?)<([^>]+)>$/.exec(part);
      if (m) return { name: unquoteDisplayName(m[1]), email: m[2].trim() };
      return { name: null, email: part };
    });
  }
  if (form === 'asURLs') {
    const urls = value.match(/<[^>]+>/g);
    return urls ? urls.map((u) => u.slice(1, -1)) : value.trim() ? [value.trim()] : null;
  }
  return value;
}

const BODY_PROPS = new Set(['bodyStructure', 'textBody', 'htmlBody', 'attachments', 'bodyValues', 'headers']);

function needsBodies(properties: unknown, fetchText: boolean, fetchHtml: boolean, fetchAll: boolean): boolean {
  if (fetchText || fetchHtml || fetchAll) return true;
  if (!Array.isArray(properties)) return true;
  return properties.some((p) => typeof p === 'string' && (BODY_PROPS.has(p) || p.startsWith('header:')));
}

function needsAttachments(properties: unknown): boolean {
  if (!Array.isArray(properties)) return true;
  return properties.some((p) => typeof p === 'string' && (p === 'bodyStructure' || p === 'attachments'));
}

export async function handleEmailGet(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const boxIds = mailboxIdsSql(account);
  const reqIds = asStringArray(args.ids);
  if (reqIds !== null && reqIds.length > MAX_OBJECTS_IN_GET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_GET} ids may be requested at once.`);
  }
  const properties = args.properties;
  const fetchText = args.fetchTextBodyValues === true;
  const fetchHtml = args.fetchHTMLBodyValues === true;
  const fetchAll = args.fetchAllBodyValues === true;
  const maxBodyBytes = typeof args.maxBodyValueBytes === 'number' && args.maxBodyValueBytes > 0 ? args.maxBodyValueBytes : 0;

  if (!boxIds.length) return { accountId: account.id, state: account.state, list: [], notFound: reqIds ?? [] };

  const selectCols = `m.id, m.thread_id, m.mailbox_id, t.folder, t.starred, t.last_sent_at, m.direction, m.status,
                      m.message_id, m.in_reply_to, m.refs, m.from_addr, m.from_name, m.to_addrs, m.cc_addrs, m.bcc_addrs,
                      m.reply_to, m.subject, m.snippet, m.sent_at, m.created_at, m.is_read, m.has_attachments, m.size`;

  const rows: MsgRow[] = [];
  if (reqIds === null) {
    let total = 0;
    for (const bChunk of chunkIds(boxIds, 80)) {
      const cnt = await first<{ n: number }>(
        c.env.DB,
        `SELECT COUNT(*) AS n FROM messages WHERE mailbox_id IN (${placeholders(bChunk.length)})`,
        ...bChunk,
      );
      total += cnt?.n ?? 0;
    }
    if (total > MAX_OBJECTS_IN_GET) {
      throw new JmapMethodError('requestTooLarge', `Too many emails (${total}); pass explicit ids.`);
    }
    for (const bChunk of chunkIds(boxIds, 80)) {
      rows.push(
        ...(await all<MsgRow>(
          c.env.DB,
          `SELECT ${selectCols} FROM messages m JOIN threads t ON t.id = m.thread_id
            WHERE m.mailbox_id IN (${placeholders(bChunk.length)})
            ORDER BY m.created_at DESC, m.id DESC`,
          ...bChunk,
        )),
      );
    }
  } else {
    const numIds = [...new Set(reqIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))];
    for (const idChunk of chunkIds(numIds, 80)) {
      for (const bChunk of chunkIds(boxIds, 15)) {
        rows.push(
          ...(await all<MsgRow>(
            c.env.DB,
            `SELECT ${selectCols} FROM messages m JOIN threads t ON t.id = m.thread_id
              WHERE m.id IN (${placeholders(idChunk.length)}) AND m.mailbox_id IN (${placeholders(bChunk.length)})`,
            ...idChunk,
            ...bChunk,
          )),
        );
      }
    }
  }

  const foundIds = rows.map((r) => r.id);
  const threadIds = [...new Set(rows.map((r) => r.thread_id))];
  const loadBody = needsBodies(properties, fetchText, fetchHtml, fetchAll);
  const loadAtts = needsAttachments(properties);

  const labelsByThread = new Map<number, number[]>();
  const bodyByMsg = new Map<number, BodyRow>();
  const attsByMsg = new Map<number, AttRow[]>();

  await Promise.all([
    (async () => {
      for (const chunk of chunkIds(threadIds, 90)) {
        const lRows = await all<{ thread_id: number; label_id: number }>(
          c.env.DB,
          `SELECT thread_id, label_id FROM thread_labels WHERE thread_id IN (${placeholders(chunk.length)})`,
          ...chunk,
        );
        for (const l of lRows) {
          const arr = labelsByThread.get(l.thread_id) ?? [];
          arr.push(l.label_id);
          labelsByThread.set(l.thread_id, arr);
        }
      }
    })(),
    loadBody
      ? (async () => {
          for (const chunk of chunkIds(foundIds, 90)) {
            const bRows = await all<BodyRow>(
              c.env.DB,
              `SELECT message_id, text, html, headers FROM message_bodies WHERE message_id IN (${placeholders(chunk.length)})`,
              ...chunk,
            );
            for (const b of bRows) bodyByMsg.set(b.message_id, b);
          }
        })()
      : Promise.resolve(),
    loadAtts
      ? (async () => {
          for (const chunk of chunkIds(foundIds, 90)) {
            const aRows = await all<AttRow>(
              c.env.DB,
              `SELECT id, message_id, filename, content_type, size, content_id, inline FROM attachments WHERE message_id IN (${placeholders(chunk.length)}) ORDER BY id`,
              ...chunk,
            );
            for (const a of aRows) {
              const arr = attsByMsg.get(a.message_id) ?? [];
              arr.push(a);
              attsByMsg.set(a.message_id, arr);
            }
          }
        })()
      : Promise.resolve(),
  ]);

  const multi = isMultiInboxUnified(account);
  const bodyValueProps = Array.isArray(args.bodyProperties) ? args.bodyProperties : null;
  const headerProps = Array.isArray(properties)
    ? properties.filter((p): p is string => typeof p === 'string' && p.startsWith('header:'))
    : [];

  const rowMap = new Map(rows.map((r) => [String(r.id), r]));
  const ordered = reqIds ? reqIds.map((id) => rowMap.get(id)).filter((x): x is MsgRow => !!x) : rows;
  const notFound = reqIds ? reqIds.filter((id) => !rowMap.has(id)) : [];

  const list = ordered.map((m) => {
    const b = bodyByMsg.get(m.id);
    const atts = attsByMsg.get(m.id) ?? [];
    const labelIds = labelsByThread.get(m.thread_id) ?? [];

    const textPart: JsonObject = {
      partId: 'text',
      blobId: `part:${m.id}:text`,
      size: b ? Buffer.byteLength(b.text, 'utf8') : 0,
      name: null,
      type: 'text/plain',
      charset: 'utf-8',
      disposition: null,
      cid: null,
      language: null,
      location: null,
    };
    const htmlPart: JsonObject | null = b?.html
      ? {
          partId: 'html',
          blobId: `part:${m.id}:html`,
          size: Buffer.byteLength(b.html, 'utf8'),
          name: null,
          type: 'text/html',
          charset: 'utf-8',
          disposition: null,
          cid: null,
          language: null,
          location: null,
        }
      : null;

    const textBody = b && (b.text || !htmlPart) ? [textPart] : [];
    const htmlBody = htmlPart ? [htmlPart] : [];
    const attachmentParts = atts.map<JsonObject>((a) => ({
      partId: `att:${a.id}`,
      blobId: `att:${a.id}`,
      size: a.size,
      name: a.filename || null,
      type: a.content_type || 'application/octet-stream',
      charset: null,
      disposition: a.inline ? 'inline' : 'attachment',
      cid: a.content_id || null,
      language: null,
      location: null,
    }));

    const bodyParts = [...textBody, ...htmlBody];
    let bodyStructure: JsonObject;
    if (attachmentParts.length) {
      const contentNode: JsonObject =
        bodyParts.length === 1
          ? bodyParts[0]
          : { partId: null, blobId: null, type: 'multipart/alternative', subParts: bodyParts };
      bodyStructure = { partId: null, blobId: null, type: 'multipart/mixed', subParts: [contentNode, ...attachmentParts] };
    } else if (bodyParts.length === 1) {
      bodyStructure = bodyParts[0];
    } else {
      bodyStructure = { partId: null, blobId: null, type: 'multipart/alternative', subParts: bodyParts };
    }

    const bodyValues: Record<string, JsonObject> = {};
    if (b) {
      let bodyBudget = 4 * 1024 * 1024;
      const addVal = (partId: string, raw: string) => {
        const cap = maxBodyBytes > 0 ? Math.min(maxBodyBytes, Math.max(0, bodyBudget)) : Math.max(0, bodyBudget);
        const res = truncateUtf8(raw, cap);
        bodyBudget -= Buffer.byteLength(res.value, 'utf8');
        bodyValues[partId] = { value: res.value, isEncodingProblem: false, isTruncated: res.isTruncated };
      };
      if ((fetchText || fetchAll) && textBody.length) addVal('text', b.text);
      if ((fetchHtml || fetchAll) && htmlPart && b.html) addVal('html', b.html);
    }

    const rawHeaders = b ? parseJson<[string, string][]>(b.headers, []) : [];
    const headers = rawHeaders.map(([name, value]) => ({ name, value }));

    const replyToParsed = parseJson<Address | Address[] | null>(m.reply_to, null);
    const replyToList: Address[] = !replyToParsed ? [] : Array.isArray(replyToParsed) ? replyToParsed : [replyToParsed];

    const full: JsonObject = {
      id: String(m.id),
      blobId: `msg:${m.id}`,
      threadId: String(m.thread_id),
      mailboxIds: buildMailboxIds(m, labelIds, multi),
      keywords: buildKeywords(m),
      size: m.size,
      receivedAt: isoDate(m.created_at),
      sentAt: isoDate(m.sent_at),
      messageId: m.message_id ? [m.message_id] : null,
      inReplyTo: m.in_reply_to ? [m.in_reply_to] : null,
      references: m.refs ? m.refs.split(' ').filter(Boolean) : null,
      sender: null,
      from: m.from_addr ? [{ name: m.from_name || null, email: m.from_addr }] : null,
      to: jmapAddresses(parseJson<Address[]>(m.to_addrs, [])),
      cc: jmapAddresses(parseJson<Address[]>(m.cc_addrs, [])),
      bcc: m.direction === 'out' ? jmapAddresses(parseJson<Address[]>(m.bcc_addrs, [])) : null,
      replyTo: jmapAddresses(replyToList),
      subject: m.subject,
      hasAttachment: !!m.has_attachments,
      preview: m.snippet,
      bodyStructure,
      textBody: bodyValueProps ? textBody.map((p) => pickProperties(p, bodyValueProps)) : textBody,
      htmlBody: bodyValueProps ? htmlBody.map((p) => pickProperties(p, bodyValueProps)) : htmlBody,
      attachments: bodyValueProps ? attachmentParts.map((p) => pickProperties(p, bodyValueProps)) : attachmentParts,
      bodyValues,
      headers,
    };

    for (const hp of headerProps) {
      const parsed = parseHeaderProp(hp);
      if (!parsed) continue;
      const lower = parsed.name.toLowerCase();
      let vals = headers.filter((h) => h.name.toLowerCase() === lower).map((h) => h.value);
      // Fall back to structured columns for core headers when raw headers weren't saved (e.g. drafts/outbound).
      if (!vals.length) {
        if (lower === 'subject' && m.subject) vals = [m.subject];
        else if (lower === 'message-id' && m.message_id) vals = [`<${m.message_id}>`];
        else if (lower === 'from' && m.from_addr) vals = [m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr];
      }
      if (parsed.all) full[hp] = vals.map((v) => formatHeaderValue(v, parsed.form));
      else full[hp] = vals.length ? formatHeaderValue(vals[vals.length - 1], parsed.form) : null;
    }

    return pickProperties(full, properties);
  });

  return { accountId: account.id, state: account.state, list, notFound };
}

export async function handleEmailChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  if (typeof args.sinceState !== 'string') {
    throw new JmapMethodError('invalidArguments', 'sinceState must be a string.');
  }
  if (args.sinceState === account.state) {
    return {
      accountId: account.id,
      oldState: account.state,
      newState: account.state,
      hasMoreChanges: false,
      created: [],
      updated: [],
      destroyed: [],
    };
  }
  throw new JmapMethodError('cannotCalculateChanges');
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .replace(/["'()*^:~]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t));
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t}"*`).join(' ');
}

const MAX_FILTER_DEPTH = 8;
const MAX_FILTER_NODES = 50;
const MAX_QUERY_PARAMS = 90;
const MAX_ANCHOR_SCAN = 2000;

function compileEmailFilter(
  filter: unknown,
  account: JmapAccount,
  params: (string | number)[],
  boxParamCount: number,
  state = { nodes: 0 },
  depth = 0,
): string {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return '1 = 1';
  if (depth > MAX_FILTER_DEPTH) throw new JmapMethodError('invalidArguments', 'Filter is too deeply nested.');
  state.nodes += 1;
  if (state.nodes > MAX_FILTER_NODES) throw new JmapMethodError('invalidArguments', 'Filter has too many conditions.');
  if (boxParamCount + params.length > MAX_QUERY_PARAMS) {
    throw new JmapMethodError('invalidArguments', 'Filter has too many conditions.');
  }
  const f = filter as JsonObject;

  if (Array.isArray(f.conditions)) {
    const op = f.operator === 'OR' ? 'OR' : f.operator === 'NOT' ? 'NOT' : 'AND';
    if (!f.conditions.length) return op === 'OR' ? '1 = 0' : op === 'NOT' ? '1 = 1' : '1 = 1';
    const sub = f.conditions.map((cond) => `(${compileEmailFilter(cond, account, params, boxParamCount, state, depth + 1)})`);
    if (op === 'NOT') return `NOT (${sub.join(' OR ')})`;
    return `(${sub.join(` ${op} `)})`;
  }

  const parts: string[] = [];

  const mailboxClause = (mbId: string): string => {
    if (mbId === 'mb:drafts') return "m.status = 'draft'";
    if (mbId === 'mb:trash') return "(m.status != 'draft' AND t.folder = 'trash')";
    if (mbId === 'mb:junk') return "(m.status != 'draft' AND t.folder = 'spam')";
    if (mbId === 'mb:sent') return "(m.status != 'draft' AND t.folder NOT IN ('trash', 'spam') AND m.direction = 'out')";
    if (mbId === 'mb:inbox') return "(m.status != 'draft' AND t.folder = 'inbox' AND m.direction = 'in')";
    if (mbId === 'mb:archive') return "(m.status != 'draft' AND t.folder = 'archive' AND m.direction = 'in')";
    if (mbId.startsWith('lbl:')) {
      const lid = Number(mbId.slice(4));
      if (!Number.isInteger(lid) || lid <= 0) return '1 = 0';
      params.push(lid);
      return 'EXISTS (SELECT 1 FROM thread_labels tl WHERE tl.thread_id = m.thread_id AND tl.label_id = ?)';
    }
    if (mbId.startsWith('inb:') && mbId !== INBOX_ROOT_ID) {
      const bid = Number(mbId.slice(4));
      if (!isMailboxAllowed(account, bid)) return '1 = 0';
      params.push(bid);
      return 'm.mailbox_id = ?';
    }
    return '1 = 0';
  };

  if (typeof f.inMailbox === 'string') {
    parts.push(mailboxClause(f.inMailbox));
  }
  if (Array.isArray(f.inMailboxOtherThan)) {
    for (const mbId of f.inMailboxOtherThan) {
      if (typeof mbId === 'string') parts.push(`NOT (${mailboxClause(mbId)})`);
    }
  }
  if (typeof f.before === 'string') {
    const ms = parseIsoDate(f.before);
    if (ms !== null) {
      params.push(ms);
      parts.push('m.created_at < ?');
    }
  }
  if (typeof f.after === 'string') {
    const ms = parseIsoDate(f.after);
    if (ms !== null) {
      params.push(ms);
      parts.push('m.created_at >= ?');
    }
  }
  if (typeof f.minSize === 'number') {
    params.push(f.minSize);
    parts.push('m.size >= ?');
  }
  if (typeof f.maxSize === 'number') {
    params.push(f.maxSize);
    parts.push('m.size <= ?');
  }
  const keywordClause = (kw: string, has: boolean): string => {
    let expr = '1 = 0';
    if (kw === '$seen') expr = 'm.is_read = 1';
    else if (kw === '$flagged') expr = 't.starred = 1';
    else if (kw === '$draft') expr = "m.status = 'draft'";
    else if (kw === '$answered') expr = "(m.direction = 'in' AND t.last_sent_at IS NOT NULL AND t.last_sent_at >= m.sent_at)";
    return has ? expr : `NOT (${expr})`;
  };
  if (typeof f.hasKeyword === 'string') parts.push(keywordClause(f.hasKeyword, true));
  if (typeof f.notKeyword === 'string') parts.push(keywordClause(f.notKeyword, false));

  const threadKeywordClause = (kw: string, mode: 'all' | 'some' | 'none'): string => {
    if (kw === '$flagged') return mode === 'none' ? 't.starred = 0' : 't.starred = 1';
    if (kw === '$seen') {
      if (mode === 'all') return 't.unread_count = 0';
      if (mode === 'some') return 'EXISTS (SELECT 1 FROM messages mx WHERE mx.thread_id = m.thread_id AND mx.is_read = 1)';
      return 'NOT EXISTS (SELECT 1 FROM messages mx WHERE mx.thread_id = m.thread_id AND mx.is_read = 1)';
    }
    if (kw === '$draft') {
      if (mode === 'some') return 't.draft_count > 0';
      if (mode === 'none') return 't.draft_count = 0';
      return "NOT EXISTS (SELECT 1 FROM messages mx WHERE mx.thread_id = m.thread_id AND mx.status != 'draft')";
    }
    return '1 = 1';
  };
  if (typeof f.allInThreadHaveKeyword === 'string') parts.push(threadKeywordClause(f.allInThreadHaveKeyword, 'all'));
  if (typeof f.someInThreadHaveKeyword === 'string') parts.push(threadKeywordClause(f.someInThreadHaveKeyword, 'some'));
  if (typeof f.noneInThreadHaveKeyword === 'string') parts.push(threadKeywordClause(f.noneInThreadHaveKeyword, 'none'));

  if (typeof f.hasAttachment === 'boolean') {
    parts.push(f.hasAttachment ? 'm.has_attachments = 1' : 'm.has_attachments = 0');
  }
  if (typeof f.text === 'string' && f.text.trim()) {
    const fts = buildFtsQuery(f.text);
    if (fts) {
      params.push(fts);
      parts.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
    } else {
      const like = `%${f.text.trim()}%`;
      params.push(like, like, like);
      parts.push('(m.subject LIKE ? OR m.from_addr LIKE ? OR m.snippet LIKE ?)');
    }
  }
  if (typeof f.body === 'string' && f.body.trim()) {
    const fts = buildFtsQuery(f.body);
    if (fts) {
      params.push(fts);
      parts.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
    } else {
      params.push(`%${f.body.trim()}%`);
      parts.push('m.snippet LIKE ?');
    }
  }
  if (typeof f.from === 'string' && f.from.trim()) {
    const like = `%${f.from.trim()}%`;
    params.push(like, like);
    parts.push('(m.from_addr LIKE ? OR m.from_name LIKE ?)');
  }
  if (typeof f.to === 'string' && f.to.trim()) {
    params.push(`%${f.to.trim()}%`);
    parts.push('m.to_addrs LIKE ?');
  }
  if (typeof f.cc === 'string' && f.cc.trim()) {
    params.push(`%${f.cc.trim()}%`);
    parts.push('m.cc_addrs LIKE ?');
  }
  if (typeof f.bcc === 'string' && f.bcc.trim()) {
    params.push(`%${f.bcc.trim()}%`);
    parts.push('m.bcc_addrs LIKE ?');
  }
  if (typeof f.subject === 'string' && f.subject.trim()) {
    params.push(`%${f.subject.trim()}%`);
    parts.push('m.subject LIKE ?');
  }
  if (Array.isArray(f.header) && f.header.length >= 1 && typeof f.header[0] === 'string') {
    const hName = f.header[0].toLowerCase();
    const hVal = typeof f.header[1] === 'string' ? `%${f.header[1]}%` : '%';
    if (hName === 'subject') {
      params.push(hVal);
      parts.push('m.subject LIKE ?');
    } else if (hName === 'from') {
      params.push(hVal, hVal);
      parts.push('(m.from_addr LIKE ? OR m.from_name LIKE ?)');
    } else if (hName === 'to') {
      params.push(hVal);
      parts.push('m.to_addrs LIKE ?');
    } else if (hName === 'message-id') {
      params.push(hVal);
      parts.push('m.message_id LIKE ?');
    }
  }

  if (boxParamCount + params.length > MAX_QUERY_PARAMS) {
    throw new JmapMethodError('invalidArguments', 'Filter has too many conditions.');
  }
  return parts.length ? parts.join(' AND ') : '1 = 1';
}

function buildOrderBy(sort: unknown): string {
  const specs = Array.isArray(sort) && sort.length ? (sort as JsonObject[]) : [{ property: 'receivedAt', isAscending: false }];
  const clauses: string[] = [];
  for (const s of specs) {
    const dir = s.isAscending === true ? 'ASC' : 'DESC';
    const prop = String(s.property ?? '');
    if (prop === 'receivedAt') clauses.push(`m.created_at ${dir}`);
    else if (prop === 'sentAt') clauses.push(`m.sent_at ${dir}`);
    else if (prop === 'size') clauses.push(`m.size ${dir}`);
    else if (prop === 'from') clauses.push(`m.from_addr COLLATE NOCASE ${dir}`);
    else if (prop === 'to') clauses.push(`COALESCE(json_extract(m.to_addrs, '$[0].address'), '') COLLATE NOCASE ${dir}`);
    else if (prop === 'subject') clauses.push(`m.subject COLLATE NOCASE ${dir}`);
    else if (prop === 'hasKeyword') {
      const kw = String(s.keyword ?? '');
      if (kw === '$seen') clauses.push(`m.is_read ${dir}`);
      else if (kw === '$flagged') clauses.push(`t.starred ${dir}`);
      else if (kw === '$draft') clauses.push(`(m.status = 'draft') ${dir}`);
    } else if (prop === 'allInThreadHaveKeyword') {
      const kw = String(s.keyword ?? '');
      if (kw === '$flagged') clauses.push(`t.starred ${dir}`);
      else if (kw === '$seen') clauses.push(`(t.unread_count = 0) ${dir}`);
    }
  }
  clauses.push('m.id DESC');
  return clauses.join(', ');
}

export async function handleEmailQuery(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const boxIds = mailboxIdsSql(account);
  if (!boxIds.length) {
    return {
      accountId: account.id,
      queryState: account.state,
      canCalculateChanges: false,
      position: 0,
      ids: [],
      ...(args.calculateTotal ? { total: 0 } : {}),
    };
  }

  if (boxIds.length > 80) {
    throw new JmapMethodError('requestTooLarge', 'Too many mailboxes in this account for a single query.');
  }
  const filterParams: (string | number)[] = [];
  const where = compileEmailFilter(args.filter, account, filterParams, boxIds.length);
  const orderBy = buildOrderBy(args.sort);
  const collapse = args.collapseThreads === true;
  const limit = Math.min(Math.max(Math.floor(asNumber(args.limit, 50)), 1), 500);
  let position = Math.max(Math.floor(asNumber(args.position, 0)), 0);
  const hasAnchor = typeof args.anchor === 'string';
  const baseSql = `FROM messages m JOIN threads t ON t.id = m.thread_id
                   WHERE m.mailbox_id IN (${placeholders(boxIds.length)}) AND (${where})`;
  const baseParams: (string | number)[] = [...boxIds, ...filterParams];

  let ids: string[];
  let total: number | undefined;

  if (hasAnchor) {
    const rows = await all<{ id: number; thread_id: number }>(
      c.env.DB,
      `SELECT m.id, m.thread_id ${baseSql} ORDER BY ${orderBy} LIMIT ?`,
      ...baseParams,
      MAX_ANCHOR_SCAN,
    );
    let matchedIds: string[];
    if (collapse) {
      const seenThreads = new Set<number>();
      matchedIds = [];
      for (const r of rows) {
        if (seenThreads.has(r.thread_id)) continue;
        seenThreads.add(r.thread_id);
        matchedIds.push(String(r.id));
      }
    } else {
      matchedIds = rows.map((r) => String(r.id));
    }
    const idx = matchedIds.indexOf(args.anchor as string);
    if (idx === -1) throw new JmapMethodError('anchorNotFound', `Anchor "${args.anchor}" not found in query results.`);
    const offset = Math.floor(asNumber(args.anchorOffset, 0));
    const rawPos = idx + offset;
    const effectiveLimit = rawPos < 0 ? Math.max(0, limit + rawPos) : limit;
    position = Math.max(0, rawPos);
    ids = matchedIds.slice(position, position + effectiveLimit);
    if (args.calculateTotal) total = matchedIds.length;
  } else if (collapse) {
    const rows = await all<{ id: number }>(
      c.env.DB,
      `WITH ranked AS (
         SELECT m.id, ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY ${orderBy}) AS rn,
                ROW_NUMBER() OVER (ORDER BY ${orderBy}) AS ord
           ${baseSql}
       )
       SELECT id FROM ranked WHERE rn = 1 ORDER BY ord LIMIT ? OFFSET ?`,
      ...baseParams,
      limit,
      position,
    );
    ids = rows.map((r) => String(r.id));
    if (args.calculateTotal) {
      const cnt = await first<{ total: number }>(c.env.DB, `SELECT COUNT(DISTINCT m.thread_id) AS total ${baseSql}`, ...baseParams);
      total = cnt?.total ?? 0;
    }
  } else {
    const rows = await all<{ id: number }>(
      c.env.DB,
      `SELECT m.id ${baseSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      ...baseParams,
      limit,
      position,
    );
    ids = rows.map((r) => String(r.id));
    if (args.calculateTotal) {
      const cnt = await first<{ total: number }>(c.env.DB, `SELECT COUNT(*) AS total ${baseSql}`, ...baseParams);
      total = cnt?.total ?? 0;
    }
  }

  return {
    accountId: account.id,
    queryState: account.state,
    canCalculateChanges: false,
    position,
    ids,
    ...(args.calculateTotal ? { total: total ?? 0 } : {}),
  };
}

export async function handleEmailQueryChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  if (typeof args.sinceQueryState !== 'string') {
    throw new JmapMethodError('invalidArguments', 'sinceQueryState must be a string.');
  }
  if (args.sinceQueryState === account.state) {
    return {
      accountId: account.id,
      oldQueryState: account.state,
      newQueryState: account.state,
      removed: [],
      added: [],
    };
  }
  throw new JmapMethodError('cannotCalculateChanges');
}

function extractBodyContent(raw: JsonObject, listKey: 'textBody' | 'htmlBody'): string {
  const bodyValues = raw.bodyValues && typeof raw.bodyValues === 'object' ? (raw.bodyValues as Record<string, JsonObject>) : null;
  const parts = Array.isArray(raw[listKey]) ? (raw[listKey] as JsonObject[]) : [];
  if (!bodyValues) return '';
  if (parts.length) {
    const chunks: string[] = [];
    for (const p of parts) {
      const pid = typeof p.partId === 'string' ? p.partId : '';
      const val = pid && bodyValues[pid]?.value;
      if (typeof val === 'string') chunks.push(val);
    }
    return chunks.join('\n');
  }
  return '';
}

function parseCreateAddresses(raw: unknown): Address[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const o = item as JsonObject;
      const email = typeof o.email === 'string' ? o.email.trim() : '';
      if (!email) return null;
      return { name: typeof o.name === 'string' ? o.name : '', address: email };
    })
    .filter((x): x is Address => !!x);
}

// Shared helper to apply mailboxIds + keywords patch to an existing message (used by Email/set and
// EmailSubmission/set onSuccessUpdateEmail).
export async function applyEmailPatch(
  c: Context<AppBindings>,
  account: JmapAccount,
  msgId: number,
  rawPatch: JsonObject,
  ignoreDraftTransition = false,
): Promise<{ error?: SetError; touchedMailbox?: number }> {
  const db = c.env.DB;
  const row = await first<{
    id: number;
    thread_id: number;
    mailbox_id: number;
    folder: string;
    starred: number;
    last_sent_at: number | null;
    direction: 'in' | 'out';
    status: string;
    is_read: number;
    sent_at: number;
  }>(
    db,
    `SELECT m.id, m.thread_id, m.mailbox_id, t.folder, t.starred, t.last_sent_at, m.direction, m.status, m.is_read, m.sent_at
       FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE m.id = ?`,
    msgId,
  );
  if (!row || !isMailboxAllowed(account, row.mailbox_id)) {
    return { error: { type: 'notFound' } };
  }

  const currentLabels = (
    await all<{ label_id: number }>(db, 'SELECT label_id FROM thread_labels WHERE thread_id = ?', row.thread_id)
  ).map((l) => l.label_id);
  const multi = isMultiInboxUnified(account);
  const currentMailboxIds = buildMailboxIds(row, currentLabels, multi);
  const currentKeywords = buildKeywords(row);

  // Reject updates to immutable top-level properties (only mailboxIds and keywords are mutable).
  const mutableRoots = new Set(['mailboxIds', 'keywords']);
  for (const rawKey of Object.keys(rawPatch)) {
    const root = rawKey.includes('/') ? rawKey.slice(0, rawKey.indexOf('/')) : rawKey;
    if (!mutableRoots.has(root)) {
      return {
        error: {
          type: 'invalidProperties',
          properties: [root],
          description: `Property "${root}" cannot be updated.`,
        },
      };
    }
  }

  // Strip draft->sent transitions when called from onSuccessUpdateEmail (sendDraft already did them).
  // For full replacement objects, merge remaining keys onto current state so existing labels and
  // thread folder are never wiped when replying in an Inbox thread.
  const patch: JsonObject = { ...rawPatch };
  if (ignoreDraftTransition) {
    delete patch['keywords/$draft'];
    delete patch['mailboxIds/mb:drafts'];
    delete patch['mailboxIds/mb:sent'];
    if (patch.keywords && typeof patch.keywords === 'object' && !Array.isArray(patch.keywords)) {
      const kw = { ...(patch.keywords as JsonObject) };
      delete kw.$draft;
      if (Object.keys(kw).length === 0) delete patch.keywords;
      else patch.keywords = { ...currentKeywords, ...kw };
    }
    if (patch.mailboxIds && typeof patch.mailboxIds === 'object' && !Array.isArray(patch.mailboxIds)) {
      const mb = { ...(patch.mailboxIds as JsonObject) };
      delete mb['mb:drafts'];
      delete mb['mb:sent'];
      if (Object.keys(mb).length === 0) delete patch.mailboxIds;
      else patch.mailboxIds = { ...currentMailboxIds, ...mb };
    }
  }

  const merged = applyPatch({ mailboxIds: currentMailboxIds, keywords: currentKeywords }, patch);
  const nextMailboxIds = (merged.mailboxIds ?? currentMailboxIds) as Record<string, unknown>;
  const nextKeywords = (merged.keywords ?? currentKeywords) as Record<string, unknown>;

  const stmts: D1PreparedStatement[] = [];
  const now = Date.now();

  // $seen (per message, recompute threads.unread_count).
  const nextSeen = !!nextKeywords.$seen;
  if (nextSeen !== !!row.is_read) {
    stmts.push(
      db.prepare('UPDATE messages SET is_read = ? WHERE id = ?').bind(nextSeen ? 1 : 0, row.id),
      db
        .prepare(
          "UPDATE threads SET unread_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND is_read = 0 AND direction = 'in'), updated_at = ? WHERE id = ?",
        )
        .bind(row.thread_id, now, row.thread_id),
    );
  }

  // $flagged (thread starred).
  const nextFlagged = !!nextKeywords.$flagged;
  if (nextFlagged !== !!row.starred) {
    stmts.push(db.prepare('UPDATE threads SET starred = ?, updated_at = ? WHERE id = ?').bind(nextFlagged ? 1 : 0, now, row.thread_id));
  }

  // System folder change: prefer any newly added physical folder over the prior folder so moving
  // Trash -> Inbox via `mailboxIds/mb:inbox: true` works even if `mb:trash` is not cleared first.
  const physicalFolders: [string, string][] = [
    ['mb:inbox', 'inbox'],
    ['mb:archive', 'archive'],
    ['mb:junk', 'spam'],
    ['mb:trash', 'trash'],
  ];
  let nextFolder: string | null = null;
  for (const [mbKey, folderName] of physicalFolders) {
    if (nextMailboxIds[mbKey] && !currentMailboxIds[mbKey]) {
      nextFolder = folderName;
      break;
    }
  }
  if (!nextFolder) {
    if (nextMailboxIds['mb:trash']) nextFolder = 'trash';
    else if (nextMailboxIds['mb:junk']) nextFolder = 'spam';
    else if (nextMailboxIds['mb:inbox']) nextFolder = 'inbox';
    else if (nextMailboxIds['mb:archive']) nextFolder = 'archive';
    else if (row.folder === 'inbox' && currentMailboxIds['mb:inbox'] && !nextMailboxIds['mb:inbox'] && row.status !== 'draft') nextFolder = 'archive';
  }

  if (nextFolder && nextFolder !== row.folder) {
    stmts.push(db.prepare('UPDATE threads SET folder = ?, snoozed_until = NULL, updated_at = ? WHERE id = ?').bind(nextFolder, now, row.thread_id));
  }

  // Label diffs.
  const nextLabelIds = new Set<number>();
  for (const [k, v] of Object.entries(nextMailboxIds)) {
    if (!v || !k.startsWith('lbl:')) continue;
    const lid = Number(k.slice(4));
    if (Number.isInteger(lid) && lid > 0) nextLabelIds.add(lid);
  }
  const prevSet = new Set(currentLabels);
  for (const lid of nextLabelIds) {
    if (prevSet.has(lid)) continue;
    const label = await first<{ mailbox_id: number }>(db, 'SELECT mailbox_id FROM labels WHERE id = ?', lid);
    if (!label || label.mailbox_id !== row.mailbox_id) {
      return { error: { type: 'invalidProperties', properties: ['mailboxIds'], description: `Label "lbl:${lid}" does not belong to this mailbox.` } };
    }
    stmts.push(db.prepare('INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?, ?)').bind(row.thread_id, lid));
  }
  for (const lid of prevSet) {
    if (!nextLabelIds.has(lid)) {
      stmts.push(db.prepare('DELETE FROM thread_labels WHERE thread_id = ? AND label_id = ?').bind(row.thread_id, lid));
    }
  }

  if (stmts.length) {
    stmts.push(bumpState(db, row.mailbox_id));
    await db.batch(stmts);
    return { touchedMailbox: row.mailbox_id };
  }
  return {};
}

export async function destroyMessageById(c: Context<AppBindings>, account: JmapAccount, msgId: number): Promise<{ error?: SetError; touchedMailbox?: number }> {
  const db = c.env.DB;
  const user = currentUser(c);
  const row = await first<{
    id: number;
    thread_id: number;
    mailbox_id: number;
    status: string;
    raw_key: string | null;
    raw_store: 'd1' | 'r2' | null;
  }>(db, 'SELECT id, thread_id, mailbox_id, status, raw_key, raw_store FROM messages WHERE id = ?', msgId);
  if (!row || !isMailboxAllowed(account, row.mailbox_id)) return { error: { type: 'notFound' } };

  if (row.status === 'draft') {
    await deleteDraft(c.env, user, row.id);
    return { touchedMailbox: row.mailbox_id };
  }

  const uploads = await all<{ upload_key: string }>(
    db,
    "SELECT upload_key FROM attachments WHERE message_id = ? AND (upload_key LIKE 'uploads/%' OR upload_key LIKE 'd1uploads/%')",
    row.id,
  );
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM messages WHERE id = ?').bind(row.id),
    db
      .prepare(
        `UPDATE threads SET
           message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND status != 'draft'),
           unread_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND is_read = 0 AND direction = 'in'),
           draft_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND status = 'draft'),
           updated_at = ?
         WHERE id = ?`,
      )
      .bind(row.thread_id, row.thread_id, row.thread_id, now, row.thread_id),
    db.prepare('DELETE FROM threads WHERE id = ? AND message_count = 0 AND draft_count = 0').bind(row.thread_id),
    bumpState(db, row.mailbox_id),
  ]);
  const raws = row.raw_key && row.raw_store ? [{ raw_key: row.raw_key, raw_store: row.raw_store }] : [];
  await deleteBlobs(c.env, await loadSettings(db), raws, uploads.map((u) => u.upload_key));
  return { touchedMailbox: row.mailbox_id };
}

export async function handleEmailSet(c: Context<AppBindings>, args: JsonObject, createdIds: Record<string, string>): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  if (typeof args.ifInState === 'string' && args.ifInState !== account.state) {
    throw new JmapMethodError('stateMismatch');
  }
  const totalChanges =
    (args.create && typeof args.create === 'object' ? Object.keys(args.create as JsonObject).length : 0) +
    (args.update && typeof args.update === 'object' ? Object.keys(args.update as JsonObject).length : 0) +
    (Array.isArray(args.destroy) ? args.destroy.length : 0);
  if (totalChanges > MAX_OBJECTS_IN_SET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_SET} objects may be modified in a single call.`);
  }
  const hasMutations = totalChanges > 0;
  if (hasMutations && !account.canModify) {
    throw new JmapMethodError('accountReadOnly', 'This app password is read-only.');
  }

  const db = c.env.DB;
  const user = currentUser(c);
  const oldState = account.state;
  const created: Record<string, JsonObject> = {};
  const updated: Record<string, JsonObject | null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const touched = new Set<number>();

  // Create drafts.
  if (args.create && typeof args.create === 'object') {
    for (const [cid, raw] of Object.entries(args.create as Record<string, JsonObject>)) {
      if (!raw || typeof raw !== 'object') {
        notCreated[cid] = { type: 'invalidProperties', description: 'Invalid email object.' };
        continue;
      }
      const fromList = parseCreateAddresses(raw.from);
      const fromAddr = fromList[0]?.address;
      let targetMailboxId = account.primaryMailboxId;
      let resolvedFrom = fromAddr ?? account.mailboxes.find((m) => m.id === targetMailboxId)?.address ?? '';

      if (fromAddr) {
        const boxIds = mailboxIdsSql(account);
        const match = await first<{ mailbox_id: number; address: string }>(
          db,
          `SELECT mailbox_id, address FROM addresses WHERE address = ? AND mailbox_id IN (${placeholders(boxIds.length)})`,
          normalizeAddress(fromAddr),
          ...boxIds,
        );
        if (!match) {
          notCreated[cid] = { type: 'invalidProperties', properties: ['from'], description: `${fromAddr} is not an address in this account.` };
          continue;
        }
        targetMailboxId = match.mailbox_id;
        resolvedFrom = match.address;
      }

      const targetBox = account.mailboxes.find((m) => m.id === targetMailboxId);
      if (!targetBox?.canSend) {
        notCreated[cid] = { type: 'forbidden', description: 'You cannot create drafts in a read-only mailbox.' };
        continue;
      }

      const text = extractBodyContent(raw, 'textBody');
      const html = extractBodyContent(raw, 'htmlBody');
      const rawAtts = Array.isArray(raw.attachments) ? (raw.attachments as JsonObject[]) : [];
      const uploadIds: string[] = [];
      const attachmentIds: number[] = [];
      const key = currentJmapKey(c);
      let missingBlob = false;
      for (const a of rawAtts) {
        const bid = typeof a.blobId === 'string' ? a.blobId : '';
        if (bid.startsWith('upl:')) {
          const uploadId = bid.slice(4);
          const owned = await first<{ id: string }>(
            db,
            `SELECT u.id
               FROM uploads u
               JOIN jmap_upload_scopes s ON s.upload_id = u.id
              WHERE u.id = ? AND u.user_id = ? AND s.password_id = ? AND s.account_id = ?`,
            uploadId,
            user.id,
            key.id,
            account.id,
          );
          if (!owned) {
            missingBlob = true;
            break;
          }
          uploadIds.push(uploadId);
        } else if (bid.startsWith('att:')) {
          const aid = Number(bid.slice(4));
          if (Number.isInteger(aid) && aid > 0) attachmentIds.push(aid);
        }
      }
      if (missingBlob) {
        notCreated[cid] = { type: 'blobNotFound', description: 'Attachment blob not found in this account.' };
        continue;
      }

      let replyToMessageId: number | null = null;
      if (Array.isArray(raw.inReplyTo) && typeof raw.inReplyTo[0] === 'string') {
        const cleanMid = raw.inReplyTo[0].replace(/[<>]/g, '').trim();
        const parent = await first<{ id: number }>(
          db,
          'SELECT id FROM messages WHERE mailbox_id = ? AND message_id = ? LIMIT 1',
          targetMailboxId,
          cleanMid,
        );
        if (parent) replyToMessageId = parent.id;
      }

      await assertWrites(c, ROWS_PER_THREAD_ACTION * 2);
      try {
        const draft = await saveDraft(c.env, user, {
          mailboxId: targetMailboxId,
          from: resolvedFrom,
          to: parseCreateAddresses(raw.to),
          cc: parseCreateAddresses(raw.cc),
          bcc: parseCreateAddresses(raw.bcc),
          subject: typeof raw.subject === 'string' ? raw.subject : '',
          html: html || '',
          text: text || htmlToText(html || ''),
          replyToMessageId,
          uploadIds,
          attachmentIds,
        });

        // Apply optional initial $flagged / labels.
        const kw = raw.keywords && typeof raw.keywords === 'object' ? (raw.keywords as JsonObject) : null;
        const mb = raw.mailboxIds && typeof raw.mailboxIds === 'object' ? (raw.mailboxIds as JsonObject) : null;
        if (kw?.$flagged) {
          await run(db, 'UPDATE threads SET starred = 1 WHERE id = ?', draft.threadId);
        }
        if (mb) {
          for (const [k, v] of Object.entries(mb)) {
            if (!v || !k.startsWith('lbl:')) continue;
            const lid = Number(k.slice(4));
            const l = await first<{ mailbox_id: number }>(db, 'SELECT mailbox_id FROM labels WHERE id = ?', lid);
            if (l && l.mailbox_id === targetMailboxId) {
              await run(db, 'INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?, ?)', draft.threadId, lid);
            }
          }
        }

        const msgRow = await first<{ size: number }>(db, 'SELECT size FROM messages WHERE id = ?', draft.id);
        const idStr = String(draft.id);
        createdIds[cid] = idStr;
        touched.add(targetMailboxId);
        created[cid] = {
          id: idStr,
          blobId: `msg:${draft.id}`,
          threadId: String(draft.threadId),
          size: msgRow?.size ?? 0,
        };
      } catch (e) {
        notCreated[cid] = { type: 'invalidProperties', description: e instanceof Error ? e.message : String(e) };
      }
    }
  }

  // Update keywords / mailboxIds.
  if (args.update && typeof args.update === 'object') {
    for (const [rawId, patch] of Object.entries(args.update as Record<string, JsonObject>)) {
      const idStr = resolveCreationId(rawId, createdIds);
      const msgId = Number(idStr);
      if (!Number.isInteger(msgId) || msgId <= 0) {
        notUpdated[rawId] = { type: 'notFound' };
        continue;
      }
      await assertWrites(c, ROWS_PER_THREAD_ACTION);
      const res = await applyEmailPatch(c, account, msgId, patch ?? {});
      if (res.error) notUpdated[rawId] = res.error;
      else {
        if (res.touchedMailbox !== undefined) touched.add(res.touchedMailbox);
        updated[rawId] = null;
      }
    }
  }

  // Destroy emails.
  if (Array.isArray(args.destroy)) {
    for (const rawId of args.destroy) {
      if (typeof rawId !== 'string') continue;
      const idStr = resolveCreationId(rawId, createdIds);
      const msgId = Number(idStr);
      if (!Number.isInteger(msgId) || msgId <= 0) {
        notDestroyed[rawId] = { type: 'notFound' };
        continue;
      }
      await assertWrites(c, ROWS_PER_THREAD_ACTION);
      const res = await destroyMessageById(c, account, msgId);
      if (res.error) notDestroyed[rawId] = res.error;
      else {
        if (res.touchedMailbox !== undefined) touched.add(res.touchedMailbox);
        destroyed.push(rawId);
      }
    }
  }

  const newState = touched.size > 0 ? (await requireAccount(c, account.id)).state : oldState;
  return {
    accountId: account.id,
    oldState,
    newState,
    created: Object.keys(created).length ? created : null,
    updated: Object.keys(updated).length ? updated : null,
    destroyed: destroyed.length ? destroyed : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
    notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
    notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
  };
}

export async function handleEmailImport(c: Context<AppBindings>, args: JsonObject, createdIds: Record<string, string>): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  if (typeof args.ifInState === 'string' && args.ifInState !== account.state) {
    throw new JmapMethodError('stateMismatch');
  }
  if (!account.canModify) throw new JmapMethodError('accountReadOnly', 'This app password is read-only.');

  const db = c.env.DB;
  const user = currentUser(c);
  const settings = await loadSettings(db);
  const oldState = account.state;
  const created: Record<string, JsonObject> = {};
  const notCreated: Record<string, SetError> = {};
  const touched = new Set<number>();

  const emails = args.emails && typeof args.emails === 'object' ? (args.emails as Record<string, JsonObject>) : {};
  if (Object.keys(emails).length > MAX_OBJECTS_IN_SET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_SET} emails may be imported in a single call.`);
  }
  for (const [cid, spec] of Object.entries(emails)) {
    const blobId = typeof spec.blobId === 'string' ? spec.blobId : '';
    if (!blobId.startsWith('upl:')) {
      notCreated[cid] = { type: 'notFound', description: 'blobId must refer to an uploaded blob.' };
      continue;
    }
    const uploadId = blobId.slice(4);
    const key = currentJmapKey(c);
    const u = await first<{ storage_key: string }>(
      db,
      `SELECT u.storage_key
         FROM uploads u
         JOIN jmap_upload_scopes s ON s.upload_id = u.id
        WHERE u.id = ? AND u.user_id = ? AND s.password_id = ? AND s.account_id = ?`,
      uploadId,
      user.id,
      key.id,
      account.id,
    );
    if (!u) {
      notCreated[cid] = { type: 'notFound', description: 'Uploaded blob not found.' };
      continue;
    }
    const storeKind = u.storage_key.startsWith('d1uploads/') ? 'd1' : 'r2';
    const store = await storeFor(c.env, settings, storeKind);
    const bytes = await store?.get(u.storage_key);
    if (!bytes) {
      notCreated[cid] = { type: 'notFound', description: 'Uploaded blob data is no longer available.' };
      continue;
    }

    const mbMap = spec.mailboxIds && typeof spec.mailboxIds === 'object' ? (spec.mailboxIds as Record<string, unknown>) : {};
    let targetMailboxId = account.primaryMailboxId;
    for (const [k, v] of Object.entries(mbMap)) {
      if (!v || !k.startsWith('inb:') || k === INBOX_ROOT_ID) continue;
      const bid = Number(k.slice(4));
      if (isMailboxAllowed(account, bid)) {
        targetMailboxId = bid;
        break;
      }
    }
    const box = account.mailboxes.find((m) => m.id === targetMailboxId)!;
    const folderOverride: 'inbox' | 'archive' | 'trash' | 'spam' = mbMap['mb:inbox']
      ? 'inbox'
      : mbMap['mb:junk']
        ? 'spam'
        : mbMap['mb:trash']
          ? 'trash'
          : 'archive';

    const kw = spec.keywords && typeof spec.keywords === 'object' ? (spec.keywords as Record<string, unknown>) : {};
    await assertWrites(c, ROWS_PER_THREAD_ACTION * 3);

    const res = await ingest({ env: c.env, settings }, bytes, {
      rcpt: box.address,
      envelopeFrom: '',
      recipient: { mailboxId: targetMailboxId, address: box.address, via: 'exact' },
      folderOverride,
      markRead: !!kw.$seen,
    });

    if (!res.messageId || !res.threadId) {
      notCreated[cid] = { type: 'invalidEmail', description: `Message could not be imported (${res.status}).` };
      continue;
    }

    const stmts: D1PreparedStatement[] = [];
    if (kw.$flagged) stmts.push(db.prepare('UPDATE threads SET starred = 1 WHERE id = ?').bind(res.threadId));
    for (const [k, v] of Object.entries(mbMap)) {
      if (!v || !k.startsWith('lbl:') || SYSTEM_MAILBOX_IDS.has(k)) continue;
      const lid = Number(k.slice(4));
      const label = await first<{ mailbox_id: number }>(db, 'SELECT mailbox_id FROM labels WHERE id = ?', lid);
      if (label && label.mailbox_id === targetMailboxId) {
        stmts.push(db.prepare('INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?, ?)').bind(res.threadId, lid));
      }
    }
    if (stmts.length) {
      stmts.push(bumpState(db, targetMailboxId));
      await db.batch(stmts);
    }

    await store?.delete([u.storage_key]).catch(() => undefined);
    await run(db, 'DELETE FROM uploads WHERE id = ?', uploadId);

    const idStr = String(res.messageId);
    createdIds[cid] = idStr;
    touched.add(targetMailboxId);
    created[cid] = {
      id: idStr,
      blobId: `msg:${res.messageId}`,
      threadId: String(res.threadId),
      size: bytes.byteLength,
    };
  }

  const newState = touched.size > 0 ? (await requireAccount(c, account.id)).state : oldState;
  return {
    accountId: account.id,
    oldState,
    newState,
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
  };
}
