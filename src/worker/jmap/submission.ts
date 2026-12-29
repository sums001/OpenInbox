// JMAP Identity/* and EmailSubmission/* methods (RFC 8621 Sections 6 & 7).
// In unified mode, Identity/get exposes every sendable address across all included inboxes so
// clients get a full "Send As" From picker.
import type { Context } from 'hono';
import type { AppBindings } from '../types';
import { assertWrites } from '../auth/api-key';
import { rowsPerSend } from '../auth/rate-limit';
import { currentUser } from '../auth/middleware';
import { all, first, placeholders } from '../db/db';
import { parseJson } from '../lib/json';
import { htmlToText } from '../mail/html';
import type { Address } from '../mail/address';
import { cancelScheduled, sendDraft } from '../services/send';
import { chunkIds, isMailboxAllowed, mailboxIdsSql, requireAccount, type JmapAccount } from './accounts';
import { applyEmailPatch, destroyMessageById } from './email';
import {
  asNumber,
  asStringArray,
  isoDate,
  JmapMethodError,
  MAX_OBJECTS_IN_GET,
  MAX_OBJECTS_IN_SET,
  parseIsoDate,
  pickProperties,
  resolveCreationId,
  type Invocation,
  type JsonObject,
  type SetError,
} from './types';

interface IdentityRow {
  id: number;
  address: string;
  display_name: string | null;
  mailbox_id: number;
  mailbox_name: string;
  signature: string;
  is_primary: number;
}

async function listIdentities(db: D1Database, account: JmapAccount): Promise<JsonObject[]> {
  const sendableBoxes = account.mailboxes.filter((m) => m.canSend);
  const targetBoxes = sendableBoxes.length ? sendableBoxes : account.mailboxes;
  const ids = targetBoxes.map((m) => m.id);
  if (!ids.length) return [];

  const rows: IdentityRow[] = [];
  for (const chunk of chunkIds(ids, 80)) {
    rows.push(
      ...(await all<IdentityRow>(
        db,
        `SELECT a.id, a.address, a.display_name, a.mailbox_id, m.display_name AS mailbox_name, m.signature, a.is_primary
           FROM addresses a JOIN mailboxes m ON m.id = a.mailbox_id
          WHERE a.mailbox_id IN (${placeholders(chunk.length)})
          ORDER BY a.is_primary DESC, a.address`,
        ...chunk,
      )),
    );
  }
  rows.sort((a, b) => (b.is_primary - a.is_primary) || a.address.localeCompare(b.address));

  return rows.map((r) => ({
    id: String(r.id),
    name: r.display_name || r.mailbox_name || '',
    email: r.address,
    replyTo: null,
    bcc: null,
    textSignature: htmlToText(r.signature || ''),
    htmlSignature: r.signature || '',
    mayDelete: false,
  }));
}

export async function handleIdentityGet(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const reqIds = asStringArray(args.ids);
  if (reqIds !== null && reqIds.length > MAX_OBJECTS_IN_GET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_GET} ids may be requested at once.`);
  }
  const allIds = await listIdentities(c.env.DB, account);
  const properties = args.properties;
  if (reqIds === null) {
    return {
      accountId: account.id,
      state: account.state,
      list: allIds.map((i) => pickProperties(i, properties)),
      notFound: [],
    };
  }
  const byId = new Map(allIds.map((i) => [String(i.id), i]));
  const list: JsonObject[] = [];
  const notFound: string[] = [];
  for (const id of reqIds) {
    const item = byId.get(id);
    if (item) list.push(pickProperties(item, properties));
    else notFound.push(id);
  }
  return { accountId: account.id, state: account.state, list, notFound };
}

export async function handleIdentityChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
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

interface OutRow {
  id: number;
  thread_id: number;
  mailbox_id: number;
  status: string;
  from_addr: string;
  to_addrs: string;
  cc_addrs: string;
  bcc_addrs: string;
  sent_at: number;
  send_at: number | null;
}

function toSubmission(r: OutRow, identityId: string): JsonObject {
  const recipients = [
    ...parseJson<Address[]>(r.to_addrs, []),
    ...parseJson<Address[]>(r.cc_addrs, []),
    ...parseJson<Address[]>(r.bcc_addrs, []),
  ].map((a) => ({ email: a.address, parameters: null }));
  const delivered = r.status === 'delivered' || r.status === 'sent' ? 'yes' : r.status === 'bounced' || r.status === 'failed' ? 'no' : 'unknown';
  const deliveryStatus: Record<string, JsonObject> = {};
  if (r.status !== 'scheduled') {
    for (const rcpt of recipients) {
      deliveryStatus[rcpt.email] = { smtpReply: delivered === 'yes' ? '250 ok' : r.status, delivered, displayed: 'unknown' };
    }
  }
  return {
    id: `sub:${r.id}`,
    identityId,
    emailId: String(r.id),
    threadId: String(r.thread_id),
    envelope: {
      mailFrom: { email: r.from_addr, parameters: null },
      rcptTo: recipients,
    },
    sendAt: isoDate(r.send_at ?? r.sent_at),
    undoStatus: r.status === 'scheduled' ? 'pending' : 'final',
    deliveryStatus: r.status === 'scheduled' ? null : deliveryStatus,
    dsnBlobIds: [],
    mdnBlobIds: [],
  };
}

export async function handleSubmissionGet(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const boxIds = mailboxIdsSql(account);
  const reqIds = asStringArray(args.ids);
  if (reqIds !== null && reqIds.length > MAX_OBJECTS_IN_GET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_GET} ids may be requested at once.`);
  }
  if (!boxIds.length) return { accountId: account.id, state: account.state, list: [], notFound: reqIds ?? [] };

  const identities = await listIdentities(c.env.DB, account);
  const idByAddr = new Map(identities.map((i) => [String(i.email).toLowerCase(), String(i.id)]));

  const rows: OutRow[] = [];
  if (reqIds === null) {
    let total = 0;
    for (const bChunk of chunkIds(boxIds, 80)) {
      const cnt = await first<{ n: number }>(
        c.env.DB,
        `SELECT COUNT(*) AS n FROM messages WHERE mailbox_id IN (${placeholders(bChunk.length)}) AND direction = 'out' AND status != 'draft'`,
        ...bChunk,
      );
      total += cnt?.n ?? 0;
    }
    if (total > MAX_OBJECTS_IN_GET) {
      throw new JmapMethodError('requestTooLarge', `Too many submissions (${total}); pass explicit ids.`);
    }
    for (const bChunk of chunkIds(boxIds, 80)) {
      rows.push(
        ...(await all<OutRow>(
          c.env.DB,
          `SELECT id, thread_id, mailbox_id, status, from_addr, to_addrs, cc_addrs, bcc_addrs, sent_at, send_at
             FROM messages WHERE mailbox_id IN (${placeholders(bChunk.length)}) AND direction = 'out' AND status != 'draft'
            ORDER BY sent_at DESC, id DESC`,
          ...bChunk,
        )),
      );
    }
  } else {
    const numIds = reqIds.map((s) => (s.startsWith('sub:') ? Number(s.slice(4)) : Number(s))).filter((n) => Number.isInteger(n) && n > 0);
    for (const idChunk of chunkIds(numIds, 80)) {
      for (const bChunk of chunkIds(boxIds, 15)) {
        rows.push(
          ...(await all<OutRow>(
            c.env.DB,
            `SELECT id, thread_id, mailbox_id, status, from_addr, to_addrs, cc_addrs, bcc_addrs, sent_at, send_at
               FROM messages WHERE id IN (${placeholders(idChunk.length)}) AND mailbox_id IN (${placeholders(bChunk.length)})
                AND direction = 'out' AND status != 'draft'`,
            ...idChunk,
            ...bChunk,
          )),
        );
      }
    }
  }

  const byId = new Map(rows.map((r) => [`sub:${r.id}`, r]));
  const ordered = reqIds ? reqIds.map((id) => byId.get(id)).filter((x): x is OutRow => !!x) : rows;
  const notFound = reqIds ? reqIds.filter((id) => !byId.has(id)) : [];
  const list = ordered.map((r) => pickProperties(toSubmission(r, idByAddr.get(r.from_addr.toLowerCase()) ?? ''), args.properties));
  return { accountId: account.id, state: account.state, list, notFound };
}

export async function handleSubmissionChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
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

export async function handleSubmissionQuery(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const boxIds = mailboxIdsSql(account);
  if (!boxIds.length) {
    return { accountId: account.id, queryState: account.state, canCalculateChanges: false, position: 0, ids: [], ...(args.calculateTotal ? { total: 0 } : {}) };
  }
  if (boxIds.length > 80) {
    throw new JmapMethodError('requestTooLarge', 'Too many mailboxes in this account for a single query.');
  }
  const f = args.filter && typeof args.filter === 'object' ? (args.filter as JsonObject) : null;
  const where: string[] = ["direction = 'out'", "status != 'draft'"];
  const params: (string | number)[] = [...boxIds];
  if (f?.undoStatus === 'pending') where.push("status = 'scheduled'");
  else if (f?.undoStatus === 'final') where.push("status != 'scheduled'");
  if (typeof f?.before === 'string') {
    const ms = parseIsoDate(f.before);
    if (ms !== null) {
      params.push(ms);
      where.push('sent_at < ?');
    }
  }
  if (typeof f?.after === 'string') {
    const ms = parseIsoDate(f.after);
    if (ms !== null) {
      params.push(ms);
      where.push('sent_at >= ?');
    }
  }
  if (Array.isArray(f?.emailIds)) {
    const nums = (f.emailIds as unknown[]).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
    if (params.length + nums.length > 90) {
      throw new JmapMethodError('invalidArguments', 'Filter has too many conditions.');
    }
    if (!nums.length) where.push('1 = 0');
    else {
      params.push(...nums);
      where.push(`id IN (${placeholders(nums.length)})`);
    }
  }

  const limit = Math.min(Math.max(Math.floor(asNumber(args.limit, 50)), 1), 500);
  const pos = Math.max(Math.floor(asNumber(args.position, 0)), 0);
  const baseSql = `FROM messages WHERE mailbox_id IN (${placeholders(boxIds.length)}) AND ${where.join(' AND ')}`;

  const rows = await all<{ id: number }>(
    c.env.DB,
    `SELECT id ${baseSql} ORDER BY sent_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    pos,
  );
  let total: number | undefined;
  if (args.calculateTotal) {
    const cnt = await first<{ total: number }>(c.env.DB, `SELECT COUNT(*) AS total ${baseSql}`, ...params);
    total = cnt?.total ?? 0;
  }
  return {
    accountId: account.id,
    queryState: account.state,
    canCalculateChanges: false,
    position: pos,
    ids: rows.map((r) => `sub:${r.id}`),
    ...(args.calculateTotal ? { total: total ?? 0 } : {}),
  };
}

export async function handleSubmissionQueryChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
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

export async function handleSubmissionSet(
  c: Context<AppBindings>,
  args: JsonObject,
  createdIds: Record<string, string>,
  callId: string,
): Promise<{ response: JsonObject; extraResponses: Invocation[] }> {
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
  const hasMutations =
    (args.create && typeof args.create === 'object' && Object.keys(args.create as JsonObject).length > 0) ||
    (Array.isArray(args.destroy) && args.destroy.length > 0);
  if (hasMutations && !account.canSend) {
    throw new JmapMethodError('forbidden', 'This app password does not have permission to send mail.');
  }

  const db = c.env.DB;
  const user = currentUser(c);
  const oldState = account.state;
  const created: Record<string, JsonObject> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const touched = new Set<number>();

  const onSuccessUpdate =
    args.onSuccessUpdateEmail && typeof args.onSuccessUpdateEmail === 'object'
      ? (args.onSuccessUpdateEmail as Record<string, JsonObject>)
      : null;
  const onSuccessDestroy = Array.isArray(args.onSuccessDestroyEmail) ? (args.onSuccessDestroyEmail as string[]) : null;

  const implicitUpdated: Record<string, null> = {};
  const implicitNotUpdated: Record<string, SetError> = {};
  const implicitDestroyed: string[] = [];
  const implicitNotDestroyed: Record<string, SetError> = {};

  if (args.create && typeof args.create === 'object') {
    for (const [cid, raw] of Object.entries(args.create as Record<string, JsonObject>)) {
      if (!raw || typeof raw !== 'object') {
        notCreated[cid] = { type: 'invalidProperties', description: 'Invalid submission object.' };
        continue;
      }
      const rawEmailId = typeof raw.emailId === 'string' ? raw.emailId : '';
      const resolvedEmailId = resolveCreationId(rawEmailId, createdIds);
      const msgId = Number(resolvedEmailId);
      if (!Number.isInteger(msgId) || msgId <= 0) {
        notCreated[cid] = { type: 'invalidEmail', description: `Draft "${rawEmailId}" not found.` };
        continue;
      }

      const rawIdentityId = typeof raw.identityId === 'string' ? raw.identityId : '';
      const identId = Number(rawIdentityId);
      const ident = await first<{ id: number; address: string; mailbox_id: number }>(
        db,
        'SELECT id, address, mailbox_id FROM addresses WHERE id = ?',
        Number.isInteger(identId) ? identId : -1,
      );
      if (!ident || !isMailboxAllowed(account, ident.mailbox_id)) {
        notCreated[cid] = { type: 'invalidProperties', properties: ['identityId'], description: 'Identity not found.' };
        continue;
      }
      const mbInfo = account.mailboxes.find((m) => m.id === ident.mailbox_id);
      if (!mbInfo?.canSend) {
        notCreated[cid] = { type: 'forbidden', description: 'You cannot send from this mailbox.' };
        continue;
      }

      const draft = await first<{ id: number; mailbox_id: number; status: string; from_addr: string; to_addrs: string; cc_addrs: string; bcc_addrs: string }>(
        db,
        'SELECT id, mailbox_id, status, from_addr, to_addrs, cc_addrs, bcc_addrs FROM messages WHERE id = ?',
        msgId,
      );
      if (!draft || draft.status !== 'draft' || !isMailboxAllowed(account, draft.mailbox_id)) {
        notCreated[cid] = { type: 'invalidEmail', description: 'Draft not found or already sent.' };
        continue;
      }
      if (draft.mailbox_id !== ident.mailbox_id) {
        notCreated[cid] = { type: 'invalidProperties', properties: ['identityId'], description: 'Draft From address belongs to a different mailbox than the selected identity.' };
        continue;
      }

      const recipientCount =
        parseJson<Address[]>(draft.to_addrs, []).length +
        parseJson<Address[]>(draft.cc_addrs, []).length +
        parseJson<Address[]>(draft.bcc_addrs, []).length;
      if (!recipientCount) {
        notCreated[cid] = { type: 'noRecipients', description: 'Add at least one recipient.' };
        continue;
      }

      await assertWrites(c, rowsPerSend(recipientCount));
      const sendAtMs = parseIsoDate(raw.sendAt);
      try {
        const result = await sendDraft(c.env, user, msgId, sendAtMs);
        if (result.status === 'failed') {
          notCreated[cid] = { type: 'forbidden', description: result.error ?? 'Sending failed.' };
          continue;
        }
        const subId = `sub:${msgId}`;
        createdIds[cid] = subId;
        touched.add(draft.mailbox_id);
        const nowIso = isoDate(sendAtMs && sendAtMs > Date.now() ? sendAtMs : Date.now());
        created[cid] = {
          id: subId,
          sendAt: nowIso,
          undoStatus: result.status === 'scheduled' ? 'pending' : 'final',
        };

        // Handle RFC 8621 Section 7.5 onSuccessUpdateEmail / onSuccessDestroyEmail.
        const updatePatch = onSuccessUpdate?.[`#${cid}`] ?? onSuccessUpdate?.[subId];
        if (updatePatch && typeof updatePatch === 'object') {
          const patchRes = await applyEmailPatch(c, account, msgId, updatePatch, true);
          if (patchRes.error) implicitNotUpdated[String(msgId)] = patchRes.error;
          else implicitUpdated[String(msgId)] = null;
        }
        if (onSuccessDestroy && (onSuccessDestroy.includes(`#${cid}`) || onSuccessDestroy.includes(subId))) {
          const delRes = await destroyMessageById(c, account, msgId);
          if (delRes.error) implicitNotDestroyed[String(msgId)] = delRes.error;
          else implicitDestroyed.push(String(msgId));
        }
      } catch (e) {
        notCreated[cid] = { type: 'forbidden', description: e instanceof Error ? e.message : String(e) };
      }
    }
  }

  // Destroy (cancel scheduled send).
  if (Array.isArray(args.destroy)) {
    for (const rawId of args.destroy) {
      if (typeof rawId !== 'string') continue;
      const idStr = resolveCreationId(rawId, createdIds);
      const msgId = Number(idStr.startsWith('sub:') ? idStr.slice(4) : idStr);
      if (!Number.isInteger(msgId) || msgId <= 0) {
        notDestroyed[rawId] = { type: 'notFound' };
        continue;
      }
      const m = await first<{ mailbox_id: number; status: string }>(db, 'SELECT mailbox_id, status FROM messages WHERE id = ?', msgId);
      if (!m || !isMailboxAllowed(account, m.mailbox_id)) {
        notDestroyed[rawId] = { type: 'notFound' };
        continue;
      }
      if (m.status !== 'scheduled') {
        notDestroyed[rawId] = { type: 'cannotUnsend', description: 'Only scheduled messages that have not been sent yet can be cancelled.' };
        continue;
      }
      await cancelScheduled(c.env, user, msgId);
      touched.add(m.mailbox_id);
      destroyed.push(rawId);
    }
  }

  const newState = touched.size > 0 ? (await requireAccount(c, account.id)).state : oldState;
  const extraResponses: Invocation[] = [];
  if (
    Object.keys(implicitUpdated).length ||
    Object.keys(implicitNotUpdated).length ||
    implicitDestroyed.length ||
    Object.keys(implicitNotDestroyed).length
  ) {
    extraResponses.push([
      'Email/set',
      {
        accountId: account.id,
        oldState,
        newState,
        created: null,
        updated: Object.keys(implicitUpdated).length ? implicitUpdated : null,
        destroyed: implicitDestroyed.length ? implicitDestroyed : null,
        notCreated: null,
        notUpdated: Object.keys(implicitNotUpdated).length ? implicitNotUpdated : null,
        notDestroyed: Object.keys(implicitNotDestroyed).length ? implicitNotDestroyed : null,
      },
      callId,
    ]);
  }

  return {
    response: {
      accountId: account.id,
      oldState,
      newState,
      created: Object.keys(created).length ? created : null,
      updated: null,
      destroyed: destroyed.length ? destroyed : null,
      notCreated: Object.keys(notCreated).length ? notCreated : null,
      notUpdated: null,
      notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
    },
    extraResponses,
  };
}
