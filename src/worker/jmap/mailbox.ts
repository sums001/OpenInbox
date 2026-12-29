// JMAP Mailbox/* methods (RFC 8621 Section 2): standard role folders, custom OpenInbox labels
// (full create/rename/delete), and per-inbox folders under "Inboxes" in multi-inbox unified mode.
import type { Context } from 'hono';
import type { AppBindings } from '../types';
import { assertWrites } from '../auth/api-key';
import { ROWS_PER_THREAD_ACTION } from '../auth/rate-limit';
import { all, first, placeholders } from '../db/db';
import { newId } from '../lib/ids';
import { bumpState } from '../services/mailboxes';
import { chunkIds, isMailboxAllowed, isMultiInboxUnified, mailboxIdsSql, requireAccount, type JmapAccount } from './accounts';
import {
  applyPatch,
  asStringArray,
  JmapMethodError,
  MAX_OBJECTS_IN_GET,
  MAX_OBJECTS_IN_SET,
  pickProperties,
  type JsonObject,
  type SetError,
} from './types';

export const SYSTEM_MAILBOXES = [
  { id: 'mb:inbox', name: 'Inbox', role: 'inbox', sortOrder: 10 },
  { id: 'mb:drafts', name: 'Drafts', role: 'drafts', sortOrder: 20 },
  { id: 'mb:sent', name: 'Sent', role: 'sent', sortOrder: 30 },
  { id: 'mb:archive', name: 'Archive', role: 'archive', sortOrder: 40 },
  { id: 'mb:junk', name: 'Spam', role: 'junk', sortOrder: 50 },
  { id: 'mb:trash', name: 'Trash', role: 'trash', sortOrder: 60 },
] as const;

export const SYSTEM_MAILBOX_IDS = new Set<string>(SYSTEM_MAILBOXES.map((m) => m.id));
export const INBOX_ROOT_ID = 'inb:root';

interface JmapMailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
  totalEmails: number;
  unreadEmails: number;
  totalThreads: number;
  unreadThreads: number;
  myRights: {
    mayReadItems: boolean;
    mayAddItems: boolean;
    mayRemoveItems: boolean;
    maySetKeywords: boolean;
    mayCreateChild: boolean;
    mayRename: boolean;
    mayDelete: boolean;
    maySubmit: boolean;
  };
  isSubscribed: boolean;
}

async function listAccountMailboxes(db: D1Database, account: JmapAccount): Promise<JmapMailbox[]> {
  const ids = mailboxIdsSql(account);
  if (!ids.length) return [];
  const multi = isMultiInboxUnified(account);
  const canModify = account.canModify;
  const canSend = account.canSend;

  // Counters computed per system folder, per label, and (in unified multi-inbox mode) per inbox.
  const folderCounts = new Map<string, { te: number; ue: number; tt: number; ut: number }>();
  const addCount = (key: string, te: number, ue: number, tt: number, ut: number) => {
    const prev = folderCounts.get(key) ?? { te: 0, ue: 0, tt: 0, ut: 0 };
    folderCounts.set(key, { te: prev.te + te, ue: prev.ue + ue, tt: prev.tt + tt, ut: prev.ut + ut });
  };

  for (const chunk of chunkIds(ids)) {
    const ph = placeholders(chunk.length);
    const [msgRows, threadRows, labelRows, labelThreadRows, inbRows, inbThreadRows] = await Promise.all([
      all<{ bucket: string; total: number; unread: number }>(
        db,
        `SELECT CASE
                  WHEN m.status = 'draft' THEN 'mb:drafts'
                  WHEN t.folder = 'trash' THEN 'mb:trash'
                  WHEN t.folder = 'spam' THEN 'mb:junk'
                  WHEN m.direction = 'out' THEN 'mb:sent'
                  WHEN t.folder = 'inbox' THEN 'mb:inbox'
                  ELSE 'mb:archive'
                END AS bucket,
                COUNT(*) AS total,
                SUM(CASE WHEN m.is_read = 0 AND m.status != 'draft' THEN 1 ELSE 0 END) AS unread
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.mailbox_id IN (${ph})
          GROUP BY bucket`,
        ...chunk,
      ),
      all<{ bucket: string; total: number; unread: number }>(
        db,
        `SELECT CASE
                  WHEN t.folder = 'trash' THEN 'mb:trash'
                  WHEN t.folder = 'spam' THEN 'mb:junk'
                  WHEN t.folder = 'inbox' AND t.message_count > 0 THEN 'mb:inbox'
                  WHEN t.folder = 'archive' AND t.message_count > 0 THEN 'mb:archive'
                  ELSE ''
                END AS bucket,
                COUNT(*) AS total,
                SUM(CASE WHEN t.unread_count > 0 THEN 1 ELSE 0 END) AS unread
           FROM threads t
          WHERE t.mailbox_id IN (${ph})
          GROUP BY bucket`,
        ...chunk,
      ),
      all<{ label_id: number; total: number; unread: number }>(
        db,
        `SELECT tl.label_id, COUNT(*) AS total,
                SUM(CASE WHEN m.is_read = 0 AND m.status != 'draft' THEN 1 ELSE 0 END) AS unread
           FROM thread_labels tl JOIN messages m ON m.thread_id = tl.thread_id
          WHERE m.mailbox_id IN (${ph})
          GROUP BY tl.label_id`,
        ...chunk,
      ),
      all<{ label_id: number; total: number; unread: number }>(
        db,
        `SELECT tl.label_id, COUNT(*) AS total,
                SUM(CASE WHEN t.unread_count > 0 THEN 1 ELSE 0 END) AS unread
           FROM thread_labels tl JOIN threads t ON t.id = tl.thread_id
          WHERE t.mailbox_id IN (${ph})
          GROUP BY tl.label_id`,
        ...chunk,
      ),
      multi
        ? all<{ mailbox_id: number; total: number; unread: number }>(
            db,
            `SELECT mailbox_id, COUNT(*) AS total,
                    SUM(CASE WHEN is_read = 0 AND status != 'draft' THEN 1 ELSE 0 END) AS unread
               FROM messages WHERE mailbox_id IN (${ph}) GROUP BY mailbox_id`,
            ...chunk,
          )
        : Promise.resolve([]),
      multi
        ? all<{ mailbox_id: number; total: number; unread: number }>(
            db,
            `SELECT mailbox_id, COUNT(*) AS total,
                    SUM(CASE WHEN unread_count > 0 THEN 1 ELSE 0 END) AS unread
               FROM threads WHERE mailbox_id IN (${ph}) GROUP BY mailbox_id`,
            ...chunk,
          )
        : Promise.resolve([]),
    ]);

    for (const r of msgRows) addCount(r.bucket, r.total, r.unread ?? 0, 0, 0);
    for (const r of threadRows) if (r.bucket) addCount(r.bucket, 0, 0, r.total, r.unread ?? 0);

    // Sent & Drafts thread counts.
    const [sentT, draftT] = await Promise.all([
      first<{ total: number; unread: number }>(
        db,
        `SELECT COUNT(*) AS total, SUM(CASE WHEN unread_count > 0 THEN 1 ELSE 0 END) AS unread
           FROM threads WHERE mailbox_id IN (${ph}) AND last_sent_at IS NOT NULL AND folder NOT IN ('trash', 'spam')`,
        ...chunk,
      ),
      first<{ total: number }>(
        db,
        `SELECT COUNT(*) AS total FROM threads WHERE mailbox_id IN (${ph}) AND draft_count > 0`,
        ...chunk,
      ),
    ]);
    addCount('mb:sent', 0, 0, sentT?.total ?? 0, sentT?.unread ?? 0);
    addCount('mb:drafts', 0, 0, draftT?.total ?? 0, 0);

    for (const r of labelRows) addCount(`lbl:${r.label_id}`, r.total, r.unread ?? 0, 0, 0);
    for (const r of labelThreadRows) addCount(`lbl:${r.label_id}`, 0, 0, r.total, r.unread ?? 0);
    for (const r of inbRows) addCount(`inb:${r.mailbox_id}`, r.total, r.unread ?? 0, 0, 0);
    for (const r of inbThreadRows) addCount(`inb:${r.mailbox_id}`, 0, 0, r.total, r.unread ?? 0);
  }

  const out: JmapMailbox[] = [];

  for (const sys of SYSTEM_MAILBOXES) {
    const c = folderCounts.get(sys.id) ?? { te: 0, ue: 0, tt: 0, ut: 0 };
    out.push({
      id: sys.id,
      name: sys.name,
      parentId: null,
      role: sys.role,
      sortOrder: sys.sortOrder,
      totalEmails: c.te,
      unreadEmails: c.ue,
      totalThreads: c.tt,
      unreadThreads: c.ut,
      myRights: {
        mayReadItems: true,
        mayAddItems: canModify && sys.id !== 'mb:sent',
        mayRemoveItems: canModify && sys.id !== 'mb:sent',
        maySetKeywords: canModify,
        mayCreateChild: canModify && sys.id === 'mb:inbox' && !multi,
        mayRename: false,
        mayDelete: false,
        maySubmit: canSend,
      },
      isSubscribed: true,
    });
  }

  if (multi) {
    out.push({
      id: INBOX_ROOT_ID,
      name: 'Inboxes',
      parentId: null,
      role: null,
      sortOrder: 70,
      totalEmails: 0,
      unreadEmails: 0,
      totalThreads: 0,
      unreadThreads: 0,
      myRights: {
        mayReadItems: true,
        mayAddItems: false,
        mayRemoveItems: false,
        maySetKeywords: false,
        mayCreateChild: false,
        mayRename: false,
        mayDelete: false,
        maySubmit: false,
      },
      isSubscribed: true,
    });
    account.mailboxes.forEach((mb, idx) => {
      const c = folderCounts.get(`inb:${mb.id}`) ?? { te: 0, ue: 0, tt: 0, ut: 0 };
      out.push({
        id: `inb:${mb.id}`,
        name: mb.address,
        parentId: INBOX_ROOT_ID,
        role: null,
        sortOrder: 71 + idx,
        totalEmails: c.te,
        unreadEmails: c.ue,
        totalThreads: c.tt,
        unreadThreads: c.ut,
        myRights: {
          mayReadItems: true,
          mayAddItems: false,
          mayRemoveItems: false,
          maySetKeywords: canModify,
          mayCreateChild: canModify,
          mayRename: false,
          mayDelete: false,
          maySubmit: canSend && mb.canSend,
        },
        isSubscribed: true,
      });
    });
  }

  const labelRows: { id: number; mailbox_id: number; name: string }[] = [];
  for (const chunk of chunkIds(ids)) {
    labelRows.push(
      ...(await all<{ id: number; mailbox_id: number; name: string }>(
        db,
        `SELECT id, mailbox_id, name FROM labels WHERE mailbox_id IN (${placeholders(chunk.length)}) ORDER BY name`,
        ...chunk,
      )),
    );
  }
  labelRows.sort((a, b) => a.name.localeCompare(b.name));

  for (const l of labelRows) {
    const key = `lbl:${l.id}`;
    const c = folderCounts.get(key) ?? { te: 0, ue: 0, tt: 0, ut: 0 };
    out.push({
      id: key,
      name: l.name,
      parentId: multi ? `inb:${l.mailbox_id}` : null,
      role: null,
      sortOrder: 100,
      totalEmails: c.te,
      unreadEmails: c.ue,
      totalThreads: c.tt,
      unreadThreads: c.ut,
      myRights: {
        mayReadItems: true,
        mayAddItems: canModify,
        mayRemoveItems: canModify,
        maySetKeywords: canModify,
        mayCreateChild: false,
        mayRename: canModify,
        mayDelete: canModify,
        maySubmit: false,
      },
      isSubscribed: true,
    });
  }

  return out;
}

export async function handleMailboxGet(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const reqIds = asStringArray(args.ids);
  if (reqIds !== null && reqIds.length > MAX_OBJECTS_IN_GET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_GET} ids may be requested at once.`);
  }
  const allBoxes = await listAccountMailboxes(c.env.DB, account);
  const properties = args.properties;
  if (reqIds === null) {
    return {
      accountId: account.id,
      state: account.state,
      list: allBoxes.map((b) => pickProperties(b as unknown as JsonObject, properties)),
      notFound: [],
    };
  }
  const byId = new Map(allBoxes.map((b) => [b.id, b]));
  const list: JsonObject[] = [];
  const notFound: string[] = [];
  for (const id of reqIds) {
    const box = byId.get(id);
    if (box) list.push(pickProperties(box as unknown as JsonObject, properties));
    else notFound.push(id);
  }
  return { accountId: account.id, state: account.state, list, notFound };
}

export async function handleMailboxChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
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
      updatedProperties: null,
    };
  }
  throw new JmapMethodError('cannotCalculateChanges');
}

const MAX_FILTER_DEPTH = 8;
const MAX_FILTER_NODES = 50;

function matchMailboxFilter(m: JmapMailbox, filter: unknown, state = { nodes: 0 }, depth = 0): boolean {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return true;
  if (depth > MAX_FILTER_DEPTH) throw new JmapMethodError('invalidArguments', 'Filter is too deeply nested.');
  state.nodes += 1;
  if (state.nodes > MAX_FILTER_NODES) throw new JmapMethodError('invalidArguments', 'Filter has too many conditions.');
  const f = filter as JsonObject;
  if (Array.isArray(f.conditions)) {
    const op = f.operator === 'OR' ? 'OR' : f.operator === 'NOT' ? 'NOT' : 'AND';
    if (op === 'OR') return f.conditions.some((sub) => matchMailboxFilter(m, sub, state, depth + 1));
    if (op === 'NOT') return !f.conditions.some((sub) => matchMailboxFilter(m, sub, state, depth + 1));
    return f.conditions.every((sub) => matchMailboxFilter(m, sub, state, depth + 1));
  }
  if ('parentId' in f && m.parentId !== f.parentId) return false;
  if (typeof f.name === 'string' && !m.name.toLowerCase().includes(f.name.toLowerCase())) return false;
  if ('role' in f && m.role !== f.role) return false;
  if (typeof f.hasAnyRole === 'boolean' && (m.role !== null) !== f.hasAnyRole) return false;
  if (typeof f.isSubscribed === 'boolean' && m.isSubscribed !== f.isSubscribed) return false;
  return true;
}

export async function handleMailboxQuery(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  let boxes = (await listAccountMailboxes(c.env.DB, account)).filter((m) => matchMailboxFilter(m, args.filter));

  const sort = Array.isArray(args.sort) ? (args.sort as JsonObject[]) : [{ property: 'sortOrder', isAscending: true }, { property: 'name', isAscending: true }];
  boxes = boxes.sort((a, b) => {
    for (const s of sort) {
      const prop = String(s.property ?? '');
      const dir = s.isAscending === false ? -1 : 1;
      if (prop === 'sortOrder') {
        if (a.sortOrder !== b.sortOrder) return (a.sortOrder - b.sortOrder) * dir;
      } else if (prop === 'name') {
        const cmp = a.name.localeCompare(b.name);
        if (cmp !== 0) return cmp * dir;
      }
    }
    return a.id.localeCompare(b.id);
  });

  const total = boxes.length;
  const pos = typeof args.position === 'number' && args.position >= 0 ? args.position : 0;
  const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 500) : total;
  const page = boxes.slice(pos, pos + limit);

  return {
    accountId: account.id,
    queryState: account.state,
    canCalculateChanges: false,
    position: pos,
    ids: page.map((b) => b.id),
    ...(args.calculateTotal ? { total } : {}),
  };
}

export async function handleMailboxQueryChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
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

export async function handleMailboxSet(c: Context<AppBindings>, args: JsonObject, createdIds: Record<string, string>): Promise<JsonObject> {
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
  const oldState = account.state;
  const created: Record<string, JsonObject> = {};
  const updated: Record<string, JsonObject | null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const touched = new Set<number>();

  // Create custom labels.
  if (args.create && typeof args.create === 'object') {
    for (const [cid, raw] of Object.entries(args.create as Record<string, JsonObject>)) {
      if (!raw || typeof raw !== 'object') {
        notCreated[cid] = { type: 'invalidProperties', description: 'Invalid mailbox object.' };
        continue;
      }
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!name || name.length > 60) {
        notCreated[cid] = { type: 'invalidProperties', properties: ['name'], description: 'Name must be 1 to 60 characters.' };
        continue;
      }
      if (raw.role !== undefined && raw.role !== null) {
        notCreated[cid] = { type: 'invalidProperties', properties: ['role'], description: 'Custom mailboxes cannot have a system role.' };
        continue;
      }
      let targetMailboxId = account.primaryMailboxId;
      if (typeof raw.parentId === 'string' && raw.parentId.startsWith('inb:') && raw.parentId !== INBOX_ROOT_ID) {
        const parsed = Number(raw.parentId.slice(4));
        if (!isMailboxAllowed(account, parsed)) {
          notCreated[cid] = { type: 'invalidProperties', properties: ['parentId'], description: 'Parent inbox not found.' };
          continue;
        }
        targetMailboxId = parsed;
      } else if (raw.parentId !== undefined && raw.parentId !== null && raw.parentId !== 'mb:inbox') {
        notCreated[cid] = { type: 'invalidProperties', properties: ['parentId'], description: 'Nested labels are not supported.' };
        continue;
      }
      await assertWrites(c, ROWS_PER_THREAD_ACTION);
      const id = newId();
      try {
        await db.batch([
          db.prepare('INSERT INTO labels (id, mailbox_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, targetMailboxId, name, 'slate', Date.now()),
          bumpState(db, targetMailboxId),
        ]);
        const jmapId = `lbl:${id}`;
        createdIds[cid] = jmapId;
        touched.add(targetMailboxId);
        created[cid] = { id: jmapId, role: null, sortOrder: 100 };
      } catch {
        notCreated[cid] = { type: 'invalidProperties', properties: ['name'], description: `A label named "${name}" already exists.` };
      }
    }
  }

  // Update (rename) custom labels.
  if (args.update && typeof args.update === 'object') {
    for (const [id, patch] of Object.entries(args.update as Record<string, JsonObject>)) {
      if (SYSTEM_MAILBOX_IDS.has(id) || id === INBOX_ROOT_ID || id.startsWith('inb:')) {
        notUpdated[id] = { type: 'forbidden', description: 'System and inbox folders cannot be modified.' };
        continue;
      }
      if (!id.startsWith('lbl:')) {
        notUpdated[id] = { type: 'notFound' };
        continue;
      }
      const labelId = Number(id.slice(4));
      const existing = await first<{ id: number; mailbox_id: number; name: string }>(db, 'SELECT id, mailbox_id, name FROM labels WHERE id = ?', labelId);
      if (!existing || !isMailboxAllowed(account, existing.mailbox_id)) {
        notUpdated[id] = { type: 'notFound' };
        continue;
      }
      const merged = applyPatch({ name: existing.name, isSubscribed: true }, patch);
      const nextName = typeof merged.name === 'string' ? merged.name.trim() : existing.name;
      if (!nextName || nextName.length > 60) {
        notUpdated[id] = { type: 'invalidProperties', properties: ['name'], description: 'Name must be 1 to 60 characters.' };
        continue;
      }
      if (nextName !== existing.name) {
        await assertWrites(c, ROWS_PER_THREAD_ACTION);
        try {
          await db.batch([
            db.prepare('UPDATE labels SET name = ? WHERE id = ?').bind(nextName, labelId),
            bumpState(db, existing.mailbox_id),
          ]);
          touched.add(existing.mailbox_id);
        } catch {
          notUpdated[id] = { type: 'invalidProperties', properties: ['name'], description: `A label named "${nextName}" already exists.` };
          continue;
        }
      }
      updated[id] = null;
    }
  }

  // Destroy custom labels.
  const removeEmails = args.onDestroyRemoveEmails === true;
  if (Array.isArray(args.destroy)) {
    for (const rawId of args.destroy) {
      if (typeof rawId !== 'string') continue;
      if (SYSTEM_MAILBOX_IDS.has(rawId) || rawId === INBOX_ROOT_ID || rawId.startsWith('inb:')) {
        notDestroyed[rawId] = { type: 'forbidden', description: 'System and inbox folders cannot be deleted.' };
        continue;
      }
      if (!rawId.startsWith('lbl:')) {
        notDestroyed[rawId] = { type: 'notFound' };
        continue;
      }
      const labelId = Number(rawId.slice(4));
      const existing = await first<{ id: number; mailbox_id: number }>(db, 'SELECT id, mailbox_id FROM labels WHERE id = ?', labelId);
      if (!existing || !isMailboxAllowed(account, existing.mailbox_id)) {
        notDestroyed[rawId] = { type: 'notFound' };
        continue;
      }
      if (!removeEmails) {
        const used = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM thread_labels WHERE label_id = ?', labelId);
        if ((used?.n ?? 0) > 0) {
          notDestroyed[rawId] = { type: 'mailboxHasEmail', description: 'This label is still applied to messages.' };
          continue;
        }
      }
      await assertWrites(c, ROWS_PER_THREAD_ACTION);
      await db.batch([
        db.prepare('DELETE FROM labels WHERE id = ?').bind(labelId),
        bumpState(db, existing.mailbox_id),
      ]);
      touched.add(existing.mailbox_id);
      destroyed.push(rawId);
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
