// JMAP blob download and upload endpoints (RFC 8620 Section 6).
// Uploads go to R2 (up to 20 MB) when attachments mode is on, or to D1 (up to 950 KB) in text-only
// mode using the `d1uploads/` prefix so JMAP attachments work on every OpenInbox install.
import { Buffer } from 'node:buffer';
import type { Context } from 'hono';
import type { AppBindings } from '../types';
import { RAW_D1_MAX_BYTES } from '../../shared/constants';
import { first } from '../db/db';
import { loadSettings } from '../db/settings';
import { assertWrites } from '../auth/api-key';
import { ROWS_PER_THREAD_ACTION } from '../auth/rate-limit';
import { currentUser } from '../auth/middleware';
import { currentJmapKey, problemResponse } from '../auth/jmap';
import { HttpError } from '../lib/errors';
import { contentDisposition } from '../mail/decode';
import { buildMime } from '../mail/mime';
import { parseJson } from '../lib/json';
import { attachmentBytes } from '../services/send';
import { r2Store, storeFor } from '../storage';
import { isMailboxAllowed, mailboxIdsSql, requireAccount } from './accounts';
import { JmapMethodError } from './types';

const MAX_R2_UPLOAD = 20 * 1024 * 1024;
const MAX_PENDING_UPLOADS_PER_USER = 50;
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

function safeMime(raw: string | undefined, fallback = 'application/octet-stream'): string {
  if (!raw) return fallback;
  const clean = raw.split(';')[0].trim().toLowerCase();
  return MIME_TYPE.test(clean) ? clean : fallback;
}

export async function readBodyWithLimit(req: Request, maxBytes: number): Promise<Uint8Array | 'too_large'> {
  const body = req.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return 'too_large';
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function downloadBlob(c: Context<AppBindings>): Promise<Response> {
  let account;
  try {
    account = await requireAccount(c, c.req.param('accountId'));
  } catch (e) {
    if (e instanceof JmapMethodError) return problemResponse(c, 404, e.message);
    throw e;
  }

  const blobId = c.req.param('blobId') ?? '';
  if (!blobId) return problemResponse(c, 404, 'Blob not found.');
  let name = '';
  const rawName = c.req.param('name');
  if (rawName) {
    try {
      name = decodeURIComponent(rawName);
    } catch {
      return problemResponse(c, 400, 'Invalid filename encoding.');
    }
  }
  const typeParam = c.req.query('type');
  const db = c.env.DB;
  const settings = await loadSettings(db);
  const boxIds = mailboxIdsSql(account);
  if (!boxIds.length) return problemResponse(c, 404, 'Blob not found.');

  let bytes: Uint8Array | null = null;
  let stream: ReadableStream<Uint8Array> | null = null;
  let storedType: string;
  let defaultName: string;

  if (blobId.startsWith('msg:')) {
    const id = Number(blobId.slice(4));
    if (!Number.isInteger(id) || id <= 0) return problemResponse(c, 404, 'Blob not found.');
    const row = await first<{
      mailbox_id: number;
      raw_key: string | null;
      raw_store: 'd1' | 'r2' | null;
      subject: string;
      from_addr: string;
      from_name: string;
      to_addrs: string;
      cc_addrs: string;
      message_id: string | null;
      in_reply_to: string | null;
      refs: string | null;
      sent_at: number;
    }>(
      db,
      'SELECT mailbox_id, raw_key, raw_store, subject, from_addr, from_name, to_addrs, cc_addrs, message_id, in_reply_to, refs, sent_at FROM messages WHERE id = ?',
      id,
    );
    if (!row || !isMailboxAllowed(account, row.mailbox_id)) return problemResponse(c, 404, 'Blob not found.');
    storedType = 'message/rfc822';
    defaultName = name || `${(row.subject || 'message').replace(/[^\w .-]+/g, '').trim().slice(0, 60) || 'message'}.eml`;
    if (row.raw_key && row.raw_store) {
      if (row.raw_store === 'r2') {
        const r2 = await r2Store(c.env, settings);
        stream = (await r2?.getStream(row.raw_key)) ?? null;
      } else {
        const store = await storeFor(c.env, settings, row.raw_store);
        bytes = (await store?.get(row.raw_key)) ?? null;
      }
    }
    if (!bytes && !stream) {
      const body = await first<{ text: string; html: string | null }>(db, 'SELECT text, html FROM message_bodies WHERE message_id = ?', id);
      const raw = buildMime({
        from: { name: row.from_name, address: row.from_addr },
        to: parseJson(row.to_addrs, []),
        cc: parseJson(row.cc_addrs, []),
        subject: row.subject,
        text: body?.text ?? '',
        html: body?.html ?? null,
        messageId: row.message_id ?? `${id}@openinbox.invalid`,
        inReplyTo: row.in_reply_to,
        references: (row.refs ?? '').split(' ').filter(Boolean),
        date: new Date(row.sent_at),
        headers: { 'X-OpenInbox-Reconstructed': 'yes' },
      });
      bytes = new Uint8Array(Buffer.from(raw, 'utf8'));
    }
  } else if (blobId.startsWith('att:')) {
    const id = Number(blobId.slice(4));
    if (!Number.isInteger(id) || id <= 0) return problemResponse(c, 404, 'Blob not found.');
    const att = await first<{ id: number; filename: string; content_type: string; stored: number; mailbox_id: number }>(
      db,
      'SELECT a.id, a.filename, a.content_type, a.stored, m.mailbox_id FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.id = ?',
      id,
    );
    if (!att || !isMailboxAllowed(account, att.mailbox_id) || !att.stored) return problemResponse(c, 404, 'Blob not found.');
    bytes = await attachmentBytes(c.env, settings, att.id);
    storedType = att.content_type;
    defaultName = name || att.filename || 'attachment';
  } else if (blobId.startsWith('part:')) {
    const parts = blobId.split(':');
    const id = Number(parts[1]);
    const kind = parts[2];
    if (!Number.isInteger(id) || id <= 0 || (kind !== 'text' && kind !== 'html')) return problemResponse(c, 404, 'Blob not found.');
    const m = await first<{ mailbox_id: number }>(db, 'SELECT mailbox_id FROM messages WHERE id = ?', id);
    if (!m || !isMailboxAllowed(account, m.mailbox_id)) return problemResponse(c, 404, 'Blob not found.');
    const body = await first<{ text: string; html: string | null }>(db, 'SELECT text, html FROM message_bodies WHERE message_id = ?', id);
    if (!body) return problemResponse(c, 404, 'Blob not found.');
    const content = kind === 'html' ? (body.html ?? '') : body.text;
    bytes = new Uint8Array(Buffer.from(content, 'utf8'));
    storedType = kind === 'html' ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    defaultName = name || `body.${kind === 'html' ? 'html' : 'txt'}`;
  } else if (blobId.startsWith('upl:')) {
    const id = blobId.slice(4);
    const user = currentUser(c);
    const key = currentJmapKey(c);
    const u = await first<{ storage_key: string; filename: string; content_type: string }>(
      db,
      `SELECT u.storage_key, u.filename, u.content_type
         FROM uploads u
         JOIN jmap_upload_scopes s ON s.upload_id = u.id
        WHERE u.id = ? AND u.user_id = ? AND s.password_id = ? AND s.account_id = ?`,
      id,
      user.id,
      key.id,
      account.id,
    );
    if (!u) return problemResponse(c, 404, 'Blob not found.');
    const kind = u.storage_key.startsWith('d1uploads/') ? 'd1' : 'r2';
    if (kind === 'r2') {
      const r2 = await r2Store(c.env, settings);
      stream = (await r2?.getStream(u.storage_key)) ?? null;
    } else {
      bytes = (await (await storeFor(c.env, settings, kind))?.get(u.storage_key)) ?? null;
    }
    storedType = u.content_type;
    defaultName = name || u.filename || 'upload';
  } else {
    return problemResponse(c, 404, 'Blob not found.');
  }

  if (!bytes && !stream) return problemResponse(c, 404, 'Blob data is no longer available.');
  const contentType = typeParam ? safeMime(typeParam, safeMime(storedType)) : storedType.includes(';') ? storedType : safeMime(storedType);
  return new Response(stream ?? bytes, {
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': contentDisposition('attachment', defaultName),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    },
  });
}

export async function uploadBlob(c: Context<AppBindings>): Promise<Response> {
  let account;
  try {
    account = await requireAccount(c, c.req.param('accountId'));
  } catch (e) {
    if (e instanceof JmapMethodError) return problemResponse(c, 404, e.message);
    throw e;
  }
  if (!account.canModify && !account.canSend) {
    return problemResponse(c, 403, 'This app password is read-only.');
  }

  const db = c.env.DB;
  const user = currentUser(c);
  const settings = await loadSettings(db);
  const r2 = settings.storageMode === 'r2' ? await r2Store(c.env, settings) : null;
  const maxBytes = r2 ? MAX_R2_UPLOAD : RAW_D1_MAX_BYTES;

  const contentLength = Number(c.req.header('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return problemResponse(c, 413, `File exceeds the maximum upload size (${r2 ? '20 MB' : `${Math.floor(RAW_D1_MAX_BYTES / 1000)} KB without R2`}).`, 'urn:ietf:params:jmap:error:limit');
  }

  const read = await readBodyWithLimit(c.req.raw, maxBytes);
  if (read === 'too_large') {
    return problemResponse(c, 413, `File exceeds the maximum upload size (${r2 ? '20 MB' : `${Math.floor(RAW_D1_MAX_BYTES / 1000)} KB without R2`}).`, 'urn:ietf:params:jmap:error:limit');
  }
  const bytes = read;
  if (!bytes.byteLength) return problemResponse(c, 400, 'Upload body is empty.');

  const pending = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM uploads WHERE user_id = ?', user.id);
  if ((pending?.n ?? 0) >= MAX_PENDING_UPLOADS_PER_USER) {
    return problemResponse(
      c,
      429,
      `Too many pending uploads (max ${MAX_PENDING_UPLOADS_PER_USER}). Attach or wait for old uploads to expire.`,
      'urn:ietf:params:jmap:error:limit',
    );
  }

  try {
    await assertWrites(c, ROWS_PER_THREAD_ACTION);
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) {
      const retryAfter = (e.details as { retryAfter?: number } | undefined)?.retryAfter;
      return problemResponse(
        c,
        429,
        e.message,
        'urn:ietf:params:jmap:error:limit',
        retryAfter ? { 'Retry-After': String(retryAfter) } : {},
      );
    }
    throw e;
  }

  const contentType = safeMime(c.req.header('content-type'));
  const id = crypto.randomUUID();
  const key = currentJmapKey(c);
  const storageKey = r2 ? `uploads/${id}` : `d1uploads/${id}`;
  const store = r2 ?? (await storeFor(c.env, settings, 'd1'));
  if (!store) return problemResponse(c, 500, 'Storage is unavailable.');

  await store.put(storageKey, bytes, contentType);
  await db.batch([
    db
      .prepare('INSERT INTO uploads (id, user_id, storage_key, filename, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, user.id, storageKey, 'upload', contentType, bytes.byteLength, Date.now()),
    db
      .prepare('INSERT INTO jmap_upload_scopes (upload_id, password_id, account_id) VALUES (?, ?, ?)')
      .bind(id, key.id, account.id),
  ]);

  return c.json(
    {
      accountId: account.id,
      blobId: `upl:${id}`,
      type: contentType,
      size: bytes.byteLength,
    },
    201,
  );
}
