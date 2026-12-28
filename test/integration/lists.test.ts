// Mailing lists: fan-out to member inboxes and verified outside addresses, posting policies,
// sender authentication, loops, and address bookkeeping.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, setupInstance } from '../helpers/client';

const PASS = (domain: string, from: string) => `dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}; spf=pass smtp.mailfrom=${from}`;

// Copies of list mail per mailbox address, from the database.
async function copies(subject: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT mb.address FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id WHERE m.subject = ? AND m.direction = 'in' ORDER BY mb.address`,
  )
    .bind(subject)
    .all<{ address: string }>();
  return results.map((r) => r.address);
}

describe('mailing lists', () => {
  let admin: Client;
  let fake: ReturnType<typeof useFakeApis>;
  let domainId: number;
  let adminBox: number;
  let teamBox: number;

  async function post(o: { from: string; subject: string; to?: string; auth?: string; extra?: string }) {
    const domain = o.from.split('@')[1];
    return deliver(email({ from: o.from, to: o.to ?? 'all@example.com', subject: o.subject, auth: o.auth ?? PASS(domain, o.from), extra: o.extra }), {
      from: o.from,
      to: o.to ?? 'all@example.com',
    });
  }

  beforeEach(async () => {
    fake = useFakeApis();
    admin = new Client();
    ({ domainId } = await setupInstance(admin));
    teamBox = (await admin.post('/api/admin/mailboxes', { localPart: 'team', domainId, displayName: 'Team', kind: 'shared', members: [] })).id;
    adminBox = (await admin.get('/api/admin/mailboxes')).find((m: { address: string }) => m.address === 'admin@example.com').id;
  });

  async function createAll(extra: Record<string, unknown> = {}) {
    return admin.post('/api/admin/lists', { localPart: 'all', domainId, name: 'Everyone', mailboxIds: [adminBox, teamBox], addresses: ['pat@outside.test'], ...extra });
  }

  it('creates a list, registers outside members with Cloudflare, and keeps addresses unique', async () => {
    const list = await createAll();
    expect(list.address).toBe('all@example.com');
    // Cloudflare sends Pat a verification email.
    expect(fake.state.destinations.map((d) => d.email)).toEqual(['pat@outside.test']);
    const [summary] = await admin.get('/api/admin/lists');
    expect(summary).toMatchObject({
      name: 'Everyone',
      postPolicy: 'members',
      mailboxes: [{ address: 'admin@example.com' }, { address: 'team@example.com' }],
      outside: [{ address: 'pat@outside.test', verified: false }],
    });

    // A list address can't be reused, and can't reuse a mailbox's.
    expect(await admin.status('POST', '/api/admin/mailboxes', { localPart: 'all', domainId, members: [] })).toBe(409);
    expect(await admin.status('POST', '/api/admin/lists', { localPart: 'team', domainId })).toBe(409);
    expect(await admin.status('POST', '/api/admin/lists', { localPart: 'all', domainId })).toBe(409);
    // Addresses on our own domains join as inboxes, not as forwards.
    const own = await admin.request('POST', '/api/admin/lists', { localPart: 'staff', domainId, addresses: ['team@example.com'] });
    expect(own.status).toBe(400);
    expect(await own.text()).toMatch(/add its inbox/);
  });

  it('copies posts into member inboxes and forwards to verified outside members, never back to the sender', async () => {
    await createAll();
    // Pat hasn't verified yet: only the inboxes get it, and the sender's own inbox doesn't.
    const first = await post({ from: 'admin@example.com', subject: 'Offsite plans' });
    expect(first.rejected).toBeNull();
    expect(first.forwarded).toEqual([]);
    expect(await copies('Offsite plans')).toEqual(['team@example.com']);
    const body = await env.DB.prepare(
      "SELECT b.headers, m.delivered_to FROM messages m JOIN message_bodies b ON b.message_id = m.id WHERE m.subject = 'Offsite plans'",
    ).first<{ headers: string; delivered_to: string }>();
    expect(body!.delivered_to).toBe('all@example.com');
    const headers = JSON.parse(body!.headers) as [string, string][];
    expect(headers.slice(0, 3)).toEqual([
      ['List-Id', '"Everyone" <all.example.com>'],
      ['List-Post', '<mailto:all@example.com>'],
      ['X-OpenInbox-List', 'all@example.com'],
    ]);

    // Pat clicks Cloudflare's link; the admin page picks the status up.
    fake.state.destinations[0].verified = new Date().toISOString();
    expect((await admin.get('/api/admin/lists'))[0].outside[0].verified).toBe(true);
    const second = await post({ from: 'admin@example.com', subject: 'Agenda' });
    expect(second.forwarded).toEqual(['pat@outside.test']);

    // Pat posts: both inboxes get it, Pat doesn't get their own post forwarded back.
    const fromPat = await post({ from: 'pat@outside.test', subject: 'Count me in' });
    expect(fromPat.rejected).toBeNull();
    expect(fromPat.forwarded).toEqual([]);
    expect(await copies('Count me in')).toEqual(['admin@example.com', 'team@example.com']);

    // Plus addressing reaches the list too.
    await post({ from: 'pat@outside.test', subject: 'Tagged', to: 'all+offsite@example.com' });
    expect(await copies('Tagged')).toEqual(['admin@example.com', 'team@example.com']);

    // The admin's inbox shows the list post as a normal conversation.
    const inbox = await admin.get('/api/threads?mailbox=all&view=inbox');
    expect(inbox.threads.map((t: { subject: string }) => t.subject)).toContain('Count me in');
  });

  it('enforces the posting policy and sender authentication', async () => {
    const { id } = await createAll();
    const outsider = await post({ from: 'ann@sender.test', subject: 'Hello all' });
    expect(outsider.rejected).toMatch(/Only members/);
    // A member address that fails authentication can't use membership.
    const spoofed = await post({ from: 'pat@outside.test', subject: 'Spoof', auth: 'dkim=none; dmarc=none; spf=none smtp.mailfrom=pat@outside.test' });
    expect(spoofed.rejected).toMatch(/verify/);

    await admin.patch(`/api/admin/lists/${id}`, { postPolicy: 'domain' });
    expect((await post({ from: 'ann@sender.test', subject: 'Hello again' })).rejected).toMatch(/domains/);

    await admin.patch(`/api/admin/lists/${id}`, { postPolicy: 'anyone' });
    expect((await post({ from: 'ann@sender.test', subject: 'Open list' })).rejected).toBeNull();
    expect(await copies('Open list')).toEqual(['admin@example.com', 'team@example.com']);
    // Even an open list refuses mail that fails DMARC: it would amplify forgeries.
    const forged = await post({ from: 'ann@sender.test', subject: 'Forged', auth: 'dkim=fail; dmarc=fail header.from=sender.test; spf=fail' });
    expect(forged.rejected).toMatch(/DMARC/);
    expect(await copies('Forged')).toEqual([]);
  });

  it('drops loops, automatic replies and bounces', async () => {
    await createAll({ postPolicy: 'anyone' });
    const loop = await post({ from: 'ann@sender.test', subject: 'Round and round', extra: 'X-OpenInbox-List: all@example.com' });
    expect(loop.rejected).toBeNull();
    expect(await copies('Round and round')).toEqual([]);
    const ooo = await post({ from: 'ann@sender.test', subject: 'Out of office', extra: 'Auto-Submitted: auto-replied' });
    expect(ooo.rejected).toBeNull();
    expect(await copies('Out of office')).toEqual([]);
    const bounce = await deliver(email({ subject: 'Undeliverable' }), { from: '', to: 'all@example.com' });
    expect(bounce.rejected).toMatch(/bounces/);
  });

  it('updates members, follows deleted inboxes, and stops receiving once deleted', async () => {
    const { id } = await createAll();
    await admin.patch(`/api/admin/lists/${id}`, { name: 'All staff', mailboxIds: [teamBox], addresses: [] });
    let [summary] = await admin.get('/api/admin/lists');
    expect(summary).toMatchObject({ name: 'All staff', mailboxes: [{ address: 'team@example.com' }], outside: [] });
    expect(await admin.status('PATCH', `/api/admin/lists/${id}`, { mailboxIds: [999999] })).toBe(400);

    await admin.del(`/api/admin/mailboxes/${teamBox}?confirm=team@example.com`);
    [summary] = await admin.get('/api/admin/lists');
    expect(summary.mailboxes).toEqual([]);

    await admin.del(`/api/admin/lists/${id}`);
    expect(await admin.get('/api/admin/lists')).toEqual([]);
    expect((await post({ from: 'admin@example.com', subject: 'Anyone there?' })).rejected).toMatch(/Unknown recipient/);
    const log = await admin.get('/api/admin/audit');
    expect(JSON.stringify(log)).toContain('list.deleted');
  });

  it('creates a list with no members yet', async () => {
    await admin.post('/api/admin/lists', { localPart: 'empty', domainId });
    expect((await admin.get('/api/admin/lists'))[0]).toMatchObject({ address: 'empty@example.com', mailboxes: [], outside: [] });
  });

  it('sends one webhook notification per post, not one per member', async () => {
    await createAll({ postPolicy: 'anyone', addresses: [] });
    await admin.post('/api/admin/notify-webhooks', { type: 'json', url: 'https://hooks.test/list', fields: ['subject'] });
    const fallback = vi.mocked(globalThis.fetch).getMockImplementation()!;
    const sent: unknown[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (!req.url.startsWith('https://hooks.test/')) return fallback(input, init);
      sent.push(await req.json());
      return new Response(null, { status: 204 });
    });
    await post({ from: 'ann@sender.test', subject: 'Once' });
    expect(await copies('Once')).toEqual(['admin@example.com', 'team@example.com']);
    expect(sent).toEqual([{ event: 'received', mailbox: 'all@example.com', subject: 'Once' }]);
  });

  it('keeps one original for all copies until the last copy is deleted', async () => {
    await createAll({ postPolicy: 'anyone', addresses: [] });
    const counted = async () => (await env.DB.prepare("SELECT value FROM counters WHERE key = 'raw_d1_bytes'").first<{ value: number }>())?.value ?? 0;
    const before = await counted();
    await post({ from: 'ann@sender.test', subject: 'Shared' });
    const { results: msgs } = await env.DB.prepare("SELECT id, thread_id, raw_key, size FROM messages WHERE subject = 'Shared' ORDER BY id").all<{ id: number; thread_id: number; raw_key: string; size: number }>();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].raw_key).toMatch(/^raw\/list\//);
    expect(msgs[1].raw_key).toBe(msgs[0].raw_key);
    expect((await counted()) - before).toBe(msgs[0].size);
    const kept = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_messages WHERE key = ?').bind(msgs[0].raw_key).first<{ n: number }>())!.n;

    // The same post arriving again must not take the original away from the copies already there.
    const { results: again } = await env.DB.prepare("SELECT message_id FROM messages WHERE subject = 'Shared' LIMIT 1").all<{ message_id: string }>();
    await deliver(email({ from: 'ann@sender.test', to: 'all@example.com', subject: 'Shared', auth: PASS('sender.test', 'ann@sender.test'), messageId: again[0].message_id.replace(/[<>]/g, '') }), {
      from: 'ann@sender.test',
      to: 'all@example.com',
    });
    expect(await copies('Shared')).toHaveLength(2);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_messages').first<{ n: number }>())!.n).toBe(1);

    await admin.post('/api/threads/actions', { threadIds: [msgs[0].thread_id], action: 'delete' });
    expect(await copies('Shared')).toHaveLength(1);
    expect(await kept()).toBe(1);
    await admin.del(`/api/admin/mailboxes/${teamBox}?confirm=team@example.com`);
    expect(await copies('Shared')).toEqual([]);
    expect(await kept()).toBe(0);
  });

  it('skips members who blocked the sender', async () => {
    await createAll({ postPolicy: 'anyone', addresses: [] });
    await env.DB.prepare("INSERT INTO blocked_senders (mailbox_id, pattern, created_at) VALUES (?, '@sender.test', 1)").bind(teamBox).run();
    await post({ from: 'ann@sender.test', subject: 'Blocked by one' });
    expect(await copies('Blocked by one')).toEqual(['admin@example.com']);
    await env.DB.prepare("INSERT INTO blocked_senders (mailbox_id, pattern, created_at) VALUES (NULL, 'ann@sender.test', 1)").run();
    await post({ from: 'ann@sender.test', subject: 'Blocked for all' });
    expect(await copies('Blocked for all')).toEqual([]);
  });

  it('shows verification for more than 100 outside members across lists', async () => {
    const outside = Array.from({ length: 101 }, (_, i) => `p${i}@outside.test`);
    await env.DB.batch(outside.map((a) => env.DB.prepare('INSERT INTO forward_destinations (address, verified_at, created_at) VALUES (?, 1, 1)').bind(a)));
    await createAll({ addresses: outside.slice(0, 50), mailboxIds: [] });
    await admin.post('/api/admin/lists', { localPart: 'other', domainId, addresses: outside.slice(50, 100) });
    await admin.post('/api/admin/lists', { localPart: 'third', domainId, addresses: outside.slice(100) });
    expect(await admin.status('POST', '/api/admin/lists', { localPart: 'toobig', domainId, addresses: outside.slice(0, 51) })).toBe(400);
    const lists = (await admin.get('/api/admin/lists')) as { outside: { verified: boolean }[] }[];
    const members = lists.flatMap((l) => l.outside);
    expect(members).toHaveLength(101);
    expect(members.every((m) => m.verified)).toBe(true);
  });
});
