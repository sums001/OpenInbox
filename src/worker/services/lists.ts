// Mailing lists: one address (like all@) that sends each message on to every member.
//
// A post is checked once (loops, automatic mail, SPF/DMARC, the list's posting policy), marked with
// List-Id, List-Post and X-OpenInbox-List headers, and then:
//   - OpenInbox mailbox members get their own copy through the normal ingest (threads, filters, their
//     own forwarding; auto-replies skip it because it carries List-Id), and
//   - outside members get the original forwarded by Email Routing, once Cloudflare has verified
//     their address. Replies go to the original sender, as with any forwarded mail.
// The sender never gets their own post back.
import type { Env } from '../env';
import type { AppSettings } from '../db/settings';
import { LIST_MAX_MEMBERS, type ListPostPolicy } from '../../shared/constants';
import { all, first, placeholders, run } from '../db/db';
import { scan, type ScanResult } from '../mail/scan';
import { domainOf, normalizeAddress, stripPlusTag } from '../mail/address';
import { authSpamReason, parseAuthResults } from '../mail/auth-results';
import { badRequest, notFound } from '../lib/errors';
import { log, logError } from '../lib/log';
import { logInbound } from './stats';
import { ingest, readParsed, storeRaw } from './inbound';
import { activeStore, SHARED_RAW_PREFIX } from '../storage';
import { deleteBlobs } from './threads';
import { assertAddressFree, validateNewAddress } from './mailboxes';
import { addForwardDestination, forwardDestinations } from './forwarding';

export interface ListRow {
  id: number;
  domain_id: number;
  address: string;
  name: string;
  post_policy: ListPostPolicy;
  created_at: number;
}

interface MemberRow {
  mailbox_id: number | null;
  address: string | null;
}

// The list an address belongs to, also for plus addressing (all+anything@).
export async function findList(db: D1Database, rcpt: string): Promise<ListRow | null> {
  const address = normalizeAddress(rcpt);
  const base = stripPlusTag(address);
  return first<ListRow>(db, 'SELECT * FROM lists WHERE address IN (?, ?) LIMIT 1', address, base ?? address);
}

// Inbound -------------------------------------------------------------------------------------------

function listIdHeader(list: ListRow): string {
  // The phrase is admin-entered: keep it to plain printable ASCII so the header stays one line.
  const phrase = list.name.replace(/[^\x20-\x7e]|["\\]/g, '').trim();
  const label = list.address.replace('@', '.');
  return phrase ? `"${phrase}" <${label}>` : `<${label}>`;
}

export async function handleListPost(
  c: { env: Env; settings: AppSettings },
  message: ForwardableEmailMessage,
  ctx: ExecutionContext,
  list: ListRow,
  envelopeFrom: string,
): Promise<void> {
  const db = c.env.DB;
  const size = message.rawSize;
  const outcome = async (status: 'rejected' | 'duplicate', reason: string, subject?: string) => {
    if (status === 'rejected') message.setReject(reason);
    await logInbound(db, { from: envelopeFrom, to: list.address, subject, size, status, reason }, status === 'rejected');
    log('list.not_posted', { list: list.address, status, reason });
  };
  // Bounces and other null-sender mail would only multiply.
  if (!envelopeFrom) return outcome('rejected', `${list.address} does not accept bounces.`);

  const original = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const marks = new TextEncoder().encode(`List-Id: ${listIdHeader(list)}\r\nList-Post: <mailto:${list.address}>\r\nX-OpenInbox-List: ${list.address}\r\n`);
  const bytes = new Uint8Array(marks.byteLength + original.byteLength);
  bytes.set(marks);
  bytes.set(original, marks.byteLength);
  let s: ScanResult;
  try {
    s = scan(bytes);
  } catch (e) {
    logError('list.scan_failed', e, { list: list.address });
    return outcome('rejected', 'This message could not be read.');
  }
  const p = readParsed(s, envelopeFrom);
  // Our own mark is one; a second means the post came back around (a member forwarding to the list).
  const seen = s.headerList.filter(([n, v]) => n.toLowerCase() === 'x-openinbox-list' && normalizeAddress(v.trim()) === list.address).length;
  if (seen > 1) return outcome('duplicate', 'list loop', p.subject);
  if (p.isAutoSubmitted) return outcome('duplicate', 'automatic reply to a list', p.subject);

  const auth = parseAuthResults(s.headerList);
  const spam = authSpamReason(auth);
  if (spam) return outcome('rejected', `Message rejected: ${spam}.`, p.subject);
  const sender = normalizeAddress(p.from.address);
  const verified = auth.dmarc === 'pass' || (auth.spf === 'pass' && domainOf(envelopeFrom) === domainOf(sender));

  const members = await all<MemberRow>(db, 'SELECT mailbox_id, address FROM list_members WHERE list_id = ?', list.id);
  const mailboxIds = members.filter((m) => m.mailbox_id !== null).map((m) => m.mailbox_id!);
  const outside = members.filter((m) => m.address !== null).map((m) => m.address!);
  const owned = mailboxIds.length
    ? await all<{ address: string; mailbox_id: number }>(db, `SELECT address, mailbox_id FROM addresses WHERE mailbox_id IN (${placeholders(mailboxIds.length)})`, ...mailboxIds)
    : [];

  if (list.post_policy !== 'anyone') {
    if (!verified) return outcome('rejected', `${list.address} only accepts mail it can verify came from the sender (SPF or DMARC).`, p.subject);
    if (list.post_policy === 'members' && !owned.some((a) => a.address === sender) && !outside.includes(sender)) {
      return outcome('rejected', `Only members of ${list.address} can post to it.`, p.subject);
    }
    if (list.post_policy === 'domain' && !(await first(db, 'SELECT id FROM domains WHERE name = ?', domainOf(sender)))) {
      return outcome('rejected', `Only senders on this organization's domains can post to ${list.address}.`, p.subject);
    }
  }
  // The sender's own mailbox (when we know it's really them) gets no copy of their own post.
  const own = verified ? new Set(owned.filter((a) => a.address === sender).map((a) => a.mailbox_id)) : new Set<number>();

  const blocks = await all<{ mailbox_id: number | null }>(db, 'SELECT mailbox_id FROM blocked_senders WHERE pattern IN (?, ?)', sender, `@${domainOf(sender)}`);
  const blocked = new Set(blocks.map((b) => b.mailbox_id));
  const receiving = blocked.has(null) ? [] : mailboxIds.filter((id) => !own.has(id) && !blocked.has(id));

  // One kept original for all copies: one per member would use up the free plan's 50 outside
  // requests per invocation on R2, and the database's 500 MB on D1.
  const rawKey = `${SHARED_RAW_PREFIX}${crypto.randomUUID()}.eml`;
  let rawStore: 'd1' | 'r2' | null = null;
  if (receiving.length) {
    try {
      rawStore = await storeRaw(await activeStore(c.env, c.settings), rawKey, bytes);
    } catch (e) {
      logError('list.raw_store_failed', e, { list: list.address });
    }
  }
  let delivered = 0;
  for (const mailboxId of receiving) {
    try {
      const r = await ingest(c, bytes, {
        rcpt: list.address,
        envelopeFrom,
        recipient: { mailboxId, address: list.address, via: 'list' },
        message,
        ctx,
        scanned: s,
        repeat: delivered > 0,
        existingRaw: rawStore ? { key: rawKey, store: rawStore } : undefined,
      });
      if (r.status === 'delivered' || r.status === 'spam') delivered++;
    } catch (e) {
      // One member's failure must not stop the others (or make Email Routing retry the whole post).
      logError('list.member_failed', e, { list: list.address, mailboxId });
    }
  }
  if (rawStore && !delivered) await deleteBlobs(c.env, c.settings, [{ raw_key: rawKey, raw_store: rawStore }]);
  const forwardTo = outside.filter((a) => !(verified && a === sender));
  const ready = forwardTo.length
    ? (await all<{ address: string }>(db, `SELECT address FROM forward_destinations WHERE verified_at IS NOT NULL AND address IN (${placeholders(forwardTo.length)})`, ...forwardTo)).map((d) => d.address)
    : [];
  for (const address of ready) {
    try {
      await message.forward(address, new Headers({ 'X-OpenInbox-List': list.address }));
      delivered++;
    } catch (e) {
      logError('list.forward_failed', e, { list: list.address, to: address });
    }
  }
  log('list.posted', { list: list.address, mailboxes: mailboxIds.length, forwarded: ready.length, waitingForVerification: forwardTo.length - ready.length, delivered });
  if (!mailboxIds.length) await logInbound(db, { from: envelopeFrom, to: list.address, subject: p.subject, size, status: 'delivered', reason: `list: forwarded to ${ready.length}` });
}

// Admin ---------------------------------------------------------------------------------------------

export interface ListInput {
  name?: string;
  postPolicy?: ListPostPolicy;
  mailboxIds?: number[];
  addresses?: string[];
}

async function checkMembers(db: D1Database, listAddress: string, mailboxIds: number[], addresses: string[]): Promise<{ mailboxIds: number[]; addresses: string[] }> {
  const ids = [...new Set(mailboxIds)];
  const outside = [...new Set(addresses.map(normalizeAddress))];
  if (ids.length + outside.length > LIST_MAX_MEMBERS) throw badRequest(`A list can have up to ${LIST_MAX_MEMBERS} members.`);
  if (ids.length) {
    const found = await all<{ id: number }>(db, `SELECT id FROM mailboxes WHERE id IN (${placeholders(ids.length)})`, ...ids);
    if (found.length !== ids.length) throw badRequest('One of those inboxes no longer exists.');
  }
  if (outside.length) {
    if (outside.includes(listAddress)) throw badRequest('A list cannot be a member of itself.');
    const local = await all<{ name: string }>(db, `SELECT name FROM domains WHERE name IN (${placeholders(outside.length)})`, ...outside.map(domainOf));
    if (local.length) {
      throw badRequest(`${outside.find((a) => domainOf(a) === local[0].name)} is on one of your own domains: add its inbox as a member instead.`);
    }
  }
  return { mailboxIds: ids, addresses: outside };
}

// Outside members need a verified Email Routing destination; registering one makes Cloudflare send
// the verification email. Done before any list rows change, so a Cloudflare error changes nothing.
async function registerOutside(env: Env, settings: AppSettings, addresses: string[]): Promise<void> {
  if (!addresses.length) return;
  const known = new Set((await all<{ address: string }>(env.DB, 'SELECT address FROM forward_destinations')).map((d) => d.address));
  for (const a of addresses) if (!known.has(a)) await addForwardDestination(env, settings, a);
}

function memberStatements(db: D1Database, listId: number, m: { mailboxIds: number[]; addresses: string[] }, now: number): D1PreparedStatement[] {
  return [
    ...m.mailboxIds.map((id) => db.prepare('INSERT INTO list_members (list_id, mailbox_id, created_at) VALUES (?, ?, ?)').bind(listId, id, now)),
    ...m.addresses.map((a) => db.prepare('INSERT INTO list_members (list_id, address, created_at) VALUES (?, ?, ?)').bind(listId, a, now)),
  ];
}

export async function createList(env: Env, settings: AppSettings, input: Required<ListInput> & { localPart: string; domainId: number }): Promise<{ id: number; address: string }> {
  const db = env.DB;
  const domain = await first<{ id: number; name: string }>(db, 'SELECT id, name FROM domains WHERE id = ?', input.domainId);
  if (!domain) throw notFound('Domain not found.');
  const address = validateNewAddress(input.localPart, domain.name);
  await assertAddressFree(db, address);
  const members = await checkMembers(db, address, input.mailboxIds, input.addresses);
  await registerOutside(env, settings, members.addresses);
  const now = Date.now();
  const row = await first<{ id: number }>(
    db,
    'INSERT INTO lists (domain_id, address, name, post_policy, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
    domain.id,
    address,
    input.name,
    input.postPolicy,
    now,
  );
  const stmts = memberStatements(db, row!.id, members, now);
  if (stmts.length) await db.batch(stmts); // D1 refuses an empty batch
  return { id: row!.id, address };
}

export async function getList(db: D1Database, id: number): Promise<ListRow> {
  const row = await first<ListRow>(db, 'SELECT * FROM lists WHERE id = ?', id);
  if (!row) throw notFound('List not found.');
  return row;
}

export async function updateList(env: Env, settings: AppSettings, id: number, input: ListInput): Promise<void> {
  const db = env.DB;
  const list = await getList(db, id);
  const stmts: D1PreparedStatement[] = [
    db.prepare('UPDATE lists SET name = ?, post_policy = ? WHERE id = ?').bind(input.name ?? list.name, input.postPolicy ?? list.post_policy, id),
  ];
  if (input.mailboxIds || input.addresses) {
    const current = await all<MemberRow>(db, 'SELECT mailbox_id, address FROM list_members WHERE list_id = ?', id);
    const members = await checkMembers(
      db,
      list.address,
      input.mailboxIds ?? current.filter((m) => m.mailbox_id !== null).map((m) => m.mailbox_id!),
      input.addresses ?? current.filter((m) => m.address !== null).map((m) => m.address!),
    );
    await registerOutside(env, settings, members.addresses);
    stmts.push(db.prepare('DELETE FROM list_members WHERE list_id = ?').bind(id), ...memberStatements(db, id, members, Date.now()));
  }
  await db.batch(stmts);
}

export async function deleteList(db: D1Database, id: number): Promise<ListRow> {
  const list = await getList(db, id);
  await run(db, 'DELETE FROM lists WHERE id = ?', id);
  return list;
}

export interface ListSummary {
  id: number;
  address: string;
  name: string;
  postPolicy: ListPostPolicy;
  mailboxes: { id: number; address: string; displayName: string }[];
  outside: { address: string; verified: boolean }[];
}

export async function listLists(env: Env, settings: AppSettings): Promise<ListSummary[]> {
  const db = env.DB;
  const [lists, members] = await Promise.all([
    all<ListRow>(db, 'SELECT * FROM lists ORDER BY address'),
    all<MemberRow & { list_id: number; mailbox_address: string | null; display_name: string | null }>(
      db,
      `SELECT lm.list_id, lm.mailbox_id, lm.address, m.address AS mailbox_address, m.display_name
         FROM list_members lm LEFT JOIN mailboxes m ON m.id = lm.mailbox_id ORDER BY COALESCE(m.address, lm.address)`,
    ),
  ]);
  const destinations = members.some((m) => m.address) ? await forwardDestinations(env, settings, 'pending') : [];
  const verified = new Set(destinations.filter((d) => d.verified).map((d) => d.address));
  return lists.map((l) => ({
    id: l.id,
    address: l.address,
    name: l.name,
    postPolicy: l.post_policy,
    mailboxes: members
      .filter((m) => m.list_id === l.id && m.mailbox_id !== null)
      .map((m) => ({ id: m.mailbox_id!, address: m.mailbox_address ?? '', displayName: m.display_name ?? '' })),
    outside: members.filter((m) => m.list_id === l.id && m.address !== null).map((m) => ({ address: m.address!, verified: verified.has(m.address!) })),
  }));
}
