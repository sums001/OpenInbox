import { beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { API_WRITES_PER_USER, ROWS_PER_THREAD_ACTION, rowsPerSend } from '../../src/worker/auth/rate-limit';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, ENCRYPTION_KEY, ORIGIN, setupInstance } from '../helpers/client';

// Calls the Inbox API like a script would: an API key, no cookies, no CSRF token.
async function call(key: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h = new Headers(headers);
  if (key) h.set('Authorization', `Bearer ${key}`);
  if (body !== undefined) h.set('Content-Type', 'application/json');
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('Inbox API', () => {
  let admin: Client;
  let fake: ReturnType<typeof useFakeApis>;
  beforeEach(async () => {
    fake = useFakeApis();
    admin = new Client();
    await setupInstance(admin);
    await admin.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });
  });

  const newKey = (scopes: string[], extra: Record<string, unknown> = {}) => admin.post('/api/account/api-keys', { password: 'correct horse battery', name: 'script', scopes, ...extra });

  it('sends, reads and polls mail with a key', async () => {
    const created = await newKey(['read', 'send']);
    expect(created.key).toMatch(/^oik_/);
    expect((await admin.get('/api/account/api-keys'))[0]).toMatchObject({ name: 'script', prefix: created.key.slice(0, 12) });
    expect((await admin.get('/api/account/api-keys'))[0].key).toBeUndefined();

    const me = await call(created.key, 'GET', '/api/v1/me');
    expect(me.body.user.email).toBe('admin@example.com');
    const boxes = await call(created.key, 'GET', '/api/v1/mailboxes');
    expect(boxes.body.mailboxes[0]).toMatchObject({ address: 'admin@example.com', canSend: true });

    const sent = await call(created.key, 'POST', '/api/v1/messages', { from: 'admin@example.com', to: ['lead@dest.test'], subject: 'Hello', text: 'Plain text body' });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ status: 'sent', replayed: false });
    const out = fake.state.resend.emails[0] as { to: string[]; text: string; html?: string };
    expect(out.to).toEqual(['lead@dest.test']);
    expect(out.text).toBe('Plain text body');
    // Tracking is off until an admin turns it on.
    expect(out.html ?? '').not.toContain('/api/t/');

    await deliver(email({ subject: 'Re: Hello', messageId: 'r1@dest.test' }), { from: 'lead@dest.test', to: 'admin@example.com' });
    const inbound = await call(created.key, 'GET', '/api/v1/messages?direction=in');
    expect(inbound.body.messages).toHaveLength(1);
    expect(inbound.body.messages[0]).toMatchObject({ subject: 'Re: Hello', folder: 'inbox', direction: 'in' });
    // Polling from the cursor returns nothing new.
    expect((await call(created.key, 'GET', `/api/v1/messages?direction=in&cursor=${inbound.body.nextCursor}`)).body.messages).toHaveLength(0);

    const detail = await call(created.key, 'GET', `/api/v1/messages/${inbound.body.messages[0].id}`);
    expect(detail.body).toMatchObject({ subject: 'Re: Hello', threadId: inbound.body.messages[0].threadId });
    expect(detail.body.text).toBeTypeOf('string');
    const thread = await call(created.key, 'GET', `/api/v1/threads/${detail.body.threadId}`);
    expect(thread.body.messages).toHaveLength(2);
    expect((await call(created.key, 'GET', '/api/v1/search?q=hello')).body.threads).toHaveLength(1);
    expect((await call(created.key, 'GET', '/api/v1/threads?view=sent')).body.threads).toHaveLength(1);
  });

  it('replays a send with the same Idempotency-Key', async () => {
    const { key } = await newKey(['send']);
    const msg = { from: 'admin@example.com', to: [{ name: 'Lead', address: 'lead@dest.test' }], subject: 'Once', html: '<p>Hi</p>' };
    const first = await call(key, 'POST', '/api/v1/messages', msg, { 'Idempotency-Key': 'order-42' });
    const again = await call(key, 'POST', '/api/v1/messages', msg, { 'Idempotency-Key': 'order-42' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, replayed: true });
    expect(fake.state.resend.emails).toHaveLength(1);
  });

  it('needs the password to create a key, and drops keys when the owner account is recovered', async () => {
    expect(await admin.status('POST', '/api/account/api-keys', { password: 'wrong password!', name: 'x', scopes: ['read'] })).toBe(400);
    const { key } = await newKey(['read']);
    expect((await call(key, 'GET', '/api/v1/me')).status).toBe(200);
    await admin.post('/api/auth/recover', { email: 'admin@example.com', setupKey: ENCRYPTION_KEY, newPassword: 'another long password' });
    expect((await call(key, 'GET', '/api/v1/me')).status).toBe(401);
  });

  it('can be called from a browser app on another site, keys only', async () => {
    const preflight = await worker.fetch(
      new Request(ORIGIN + '/api/v1/threads', { method: 'OPTIONS', headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } }),
      env,
      createExecutionContext(),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    // Errors carry the headers too, so the app can read them.
    const denied = await worker.fetch(new Request(ORIGIN + '/api/v1/me', { headers: { Origin: 'https://app.example', Authorization: 'Bearer oik_nope' } }), env, createExecutionContext());
    expect(denied.status).toBe(401);
    expect(denied.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect((await worker.fetch(new Request(ORIGIN + '/api/health'), env, createExecutionContext())).headers.get('Access-Control-Allow-Origin')).toBe('*');
    // The web app's own endpoints, which use the session cookie, stay same-origin.
    expect((await worker.fetch(new Request(ORIGIN + '/api/auth/session'), env, createExecutionContext())).headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('enforces scopes, mailbox limits and bad keys', async () => {
    expect((await call(null, 'GET', '/api/v1/me')).status).toBe(401);
    expect((await call('oik_notarealkeynotarealkey00', 'GET', '/api/v1/me')).status).toBe(401);
    // Cookies don't authenticate the API.
    expect(await admin.status('GET', '/api/v1/me')).toBe(401);

    const reader = await newKey(['read']);
    const send = { from: 'admin@example.com', to: ['x@dest.test'], subject: 'No', text: 'No' };
    expect((await call(reader.key, 'POST', '/api/v1/messages', send)).status).toBe(403);
    expect((await call(reader.key, 'POST', '/api/v1/threads/actions', { threadIds: [1], action: 'read' })).status).toBe(403);

    const boxes = await admin.get('/api/admin/mailboxes');
    const adminId = (await admin.get('/api/auth/session')).user.id;
    const other = await admin.post('/api/admin/mailboxes', { localPart: 'sales', domainId: boxes[0].domainId, members: [{ userId: adminId, canSend: true }] });
    const salesOnly = await newKey(['read', 'send'], { mailboxIds: [other.id] });
    expect((await call(salesOnly.key, 'GET', '/api/v1/mailboxes')).body.mailboxes.map((m: { address: string }) => m.address)).toEqual(['sales@example.com']);
    expect((await call(salesOnly.key, 'POST', '/api/v1/messages', send)).body.error.code).toBe('bad_from');

    await admin.del(`/api/account/api-keys/${reader.id}`);
    expect((await call(reader.key, 'GET', '/api/v1/me')).status).toBe(401);
    const expired = await newKey(['read'], { expiresInDays: 1 });
    await env.DB.prepare('UPDATE api_keys SET expires_at = 1 WHERE id = ?').bind(expired.id).run();
    expect((await call(expired.key, 'GET', '/api/v1/me')).status).toBe(401);
  });

  it('rate limits each user across their keys, without a write per request', async () => {
    const a = await newKey(['read']);
    const b = await newKey(['read']);
    for (let i = 0; i < 60; i++) expect((await call(i % 2 ? a.key : b.key, 'GET', '/api/v1/me')).status).toBe(200);
    const limited = await call(b.key, 'GET', '/api/v1/me');
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('rate_limited');
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_attempts WHERE key LIKE 'api:%'").first<{ n: number }>())!.n).toBe(0);
  });

  it('stops changes, but not reading, when the day\'s writes are used up', async () => {
    const { key } = await newKey(['read', 'send', 'modify']);
    await deliver(email({ subject: 'One', messageId: 'one@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    const threadIds = (await call(key, 'GET', '/api/v1/threads')).body.threads.map((t: { id: number }) => t.id);
    const star = () => call(key, 'POST', '/api/v1/threads/actions', { threadIds, action: 'star' });
    const send = () => call(key, 'POST', '/api/v1/messages', { from: 'admin@example.com', to: ['lead@dest.test'], subject: 'Hi', text: 'Hi' });
    const used = async () => (await env.DB.prepare("SELECT count FROM auth_attempts WHERE key LIKE 'api:writes:%'").first<{ count: number }>())!.count;
    expect((await star()).status).toBe(200);
    expect(await used()).toBe(ROWS_PER_THREAD_ACTION);
    expect((await send()).status).toBe(201);
    expect(await used()).toBe(ROWS_PER_THREAD_ACTION + rowsPerSend(1));

    // Room for one more conversation, not for a message.
    await env.DB.prepare("UPDATE auth_attempts SET count = ? WHERE key LIKE 'api:writes:%'").bind(API_WRITES_PER_USER.max - ROWS_PER_THREAD_ACTION).run();
    const refused = await send();
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('daily_limit');
    expect(fake.state.resend.emails).toHaveLength(1);
    expect((await star()).status).toBe(200);
    expect((await star()).status).toBe(429);
    expect(await used()).toBe(API_WRITES_PER_USER.max);
    expect((await call(key, 'GET', '/api/v1/threads')).status).toBe(200);

    // A day later it starts over.
    await env.DB.prepare("UPDATE auth_attempts SET window_start = window_start - ? WHERE key LIKE 'api:writes:%'").bind(API_WRITES_PER_USER.windowMs).run();
    expect((await star()).status).toBe(200);
    expect(await used()).toBe(ROWS_PER_THREAD_ACTION);
  });

  it('starts polling from a time, and leaves out mail from before the API', async () => {
    const { key } = await newKey(['read']);
    const subjects = async (query: string) => (await call(key, 'GET', `/api/v1/messages?${query}`)).body.messages.map((m: { subject: string }) => m.subject);
    await deliver(email({ subject: 'Before', messageId: 'before@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    await env.DB.prepare('UPDATE messages SET seq = NULL').run();
    await deliver(email({ subject: 'First', messageId: 'first@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Second', messageId: 'second@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    // Two messages in the same millisecond, or with the clock behind, still get growing numbers.
    const seqs = (await env.DB.prepare('SELECT seq FROM messages WHERE seq IS NOT NULL ORDER BY id').all<{ seq: number }>()).results.map((r) => r.seq);
    expect(seqs[1]).toBeGreaterThan(seqs[0]);
    expect(await subjects('limit=10')).toEqual(['First', 'Second']);
    expect(await subjects('since=0')).toEqual(['First', 'Second']);
    expect(await subjects(`since=${seqs[1]}`)).toEqual(['Second']);
    // A time in the future starts from now: what arrives next isn't skipped.
    const { nextCursor } = (await call(key, 'GET', `/api/v1/messages?since=${Date.now() + 3_600_000}`)).body;
    await deliver(email({ subject: 'Third', messageId: 'third@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    expect(await subjects(`cursor=${nextCursor}`)).toEqual(['Third']);
  });

  it('finishes a send that stopped before it was queued when the request is retried', async () => {
    const { key } = await newKey(['send']);
    const msg = { from: 'admin@example.com', to: ['lead@dest.test'], subject: 'Retry me', text: 'Hi' };
    const first = await call(key, 'POST', '/api/v1/messages', msg, { 'Idempotency-Key': 'k1' });
    // As if the first request had stopped right after saving: a draft, never queued.
    await env.DB.prepare("UPDATE messages SET status = 'draft' WHERE id = ?").bind(first.body.id).run();
    await env.DB.prepare('UPDATE api_idempotency SET queued = 0').run();
    fake.reset();
    const again = await call(key, 'POST', '/api/v1/messages', msg, { 'Idempotency-Key': 'k1' });
    expect(again.body).toMatchObject({ id: first.body.id, status: 'sent', replayed: true });
    expect(fake.state.resend.emails).toHaveLength(1);
  });

  it("doesn't send a cancelled scheduled message when the request is retried", async () => {
    const { key } = await newKey(['send']);
    const msg = { from: 'admin@example.com', to: ['lead@dest.test'], subject: 'Later', text: 'Hi', sendAt: Date.now() + 3_600_000 };
    const first = await call(key, 'POST', '/api/v1/messages', msg, { 'Idempotency-Key': 'k2' });
    expect(first.body.status).toBe('scheduled');
    expect((await call(key, 'POST', `/api/v1/messages/${first.body.id}/cancel`)).status).toBe(200);
    const again = await call(key, 'POST', '/api/v1/messages', { ...msg, sendAt: undefined }, { 'Idempotency-Key': 'k2' });
    expect(again.body).toMatchObject({ id: first.body.id, status: 'draft', replayed: true });
    expect(fake.state.resend.emails).toHaveLength(0);
  });

  it('polls in commit order, so out-of-order arrival times are not skipped, and lists sent drafts', async () => {
    const { key } = await newKey(['read', 'send']);
    const start = (await call(key, 'GET', `/api/v1/messages?since=${Date.now()}`)).body.nextCursor;
    await deliver(email({ subject: 'B', messageId: 'b@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    const firstPoll = await call(key, 'GET', `/api/v1/messages?cursor=${start}`);
    expect(firstPoll.body.messages.map((m: { subject: string }) => m.subject)).toEqual(['B']);
    // A delivery that started earlier but committed later: an older arrival time.
    await deliver(email({ subject: 'A', messageId: 'a@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    await env.DB.prepare("UPDATE messages SET created_at = created_at - 60000 WHERE subject = 'A'").run();
    // A draft saved in the web app before the cursor, sent after it.
    const boxes = await admin.get('/api/mailboxes');
    const draft = await admin.post('/api/drafts', { mailboxId: boxes[0].id, from: 'admin@example.com', to: [{ name: '', address: 'x@dest.test' }], subject: 'Draft', html: '<p>Hi</p>' });
    await env.DB.prepare('UPDATE messages SET created_at = 1 WHERE id = ?').bind(draft.id).run();
    await admin.post(`/api/drafts/${draft.id}/send`, {});
    const next = await call(key, 'GET', `/api/v1/messages?cursor=${firstPoll.body.nextCursor}`);
    expect(next.body.messages.map((m: { subject: string }) => m.subject)).toEqual(['A', 'Draft']);
    expect((await call(key, 'GET', `/api/v1/messages?cursor=${next.body.nextCursor}`)).body).toEqual({ messages: [], nextCursor: next.body.nextCursor });
    const one = await call(key, 'GET', `/api/v1/messages/${next.body.messages[0].id}`);
    expect(one.body).toMatchObject({ subject: 'A', folder: 'inbox', hasAttachments: false });
    expect(one.body.receivedAt).toBeTypeOf('number');
  });

  it('refuses attachments when attachment storage is off', async () => {
    const { key } = await newKey(['send']);
    const r = await call(key, 'POST', '/api/v1/messages', {
      from: 'admin@example.com',
      to: ['x@dest.test'],
      text: 'See attached',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: btoa('hello') }],
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('attachments_disabled');
  });
  it('tracks opens and clicks of sent mail when turned on, apart from machines', async () => {
    await admin.patch('/api/admin/settings', { tracking: 'on' });
    expect((await admin.get('/api/admin/settings')).tracking).toBe('on');
    const { key } = await newKey(['read', 'send']);
    const plain = await call(key, 'POST', '/api/v1/messages', { from: 'admin@example.com', to: ['lead@dest.test'], subject: 'Hi', text: 'Plain text' });
    // A plain-text message gets an HTML part with the pixel.
    expect((fake.state.resend.emails[0] as { html: string }).html).toContain(`${ORIGIN}/api/t/`);
    expect(plain.body.status).toBe('sent');
    const sent = await call(key, 'POST', '/api/v1/messages', {
      from: 'admin@example.com',
      to: ['lead@dest.test'],
      subject: 'Proposal',
      html: '<p>See <a href="https://site.test/p?a=1&amp;b=2">the proposal</a>.</p>',
    });
    const out = fake.state.resend.emails[1] as { html: string };
    const token = /\/api\/t\/([A-Za-z0-9_-]+)\.gif/.exec(out.html)![1];
    expect(out.html).toContain(`${ORIGIN}/api/t/${token}/0`);
    expect(out.html).not.toContain('site.test');

    const get = async (path: string, ua: string, method = 'GET') => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { 'User-Agent': ua }, redirect: 'manual' }), env, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const chrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    expect((await get(`/api/t/${token}.gif`, 'Mozilla/5.0')).headers.get('content-type')).toBe('image/gif');
    // A link scanner right after sending, then the reader later.
    expect((await get(`/api/t/${token}/0`, chrome, 'HEAD')).status).toBe(302);
    await env.DB.prepare('UPDATE tracked_messages SET sent_at = sent_at - 3600000').run();
    expect((await get(`/api/t/${token}.gif`, chrome)).status).toBe(200);
    const click = await get(`/api/t/${token}/0`, chrome);
    expect(click.status).toBe(302);
    expect(click.headers.get('location')).toBe('https://site.test/p?a=1&b=2');
    expect((await get(`/api/t/${token}/5`, chrome)).status).toBe(404);
    expect((await get('/api/t/unknownunknownunknown.gif', chrome)).status).toBe(200);
    // A capped message stops recording but still redirects.
    await env.DB.prepare('UPDATE tracked_messages SET events = 300').run();
    expect((await get(`/api/t/${token}/0`, chrome)).status).toBe(302);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM tracking_events').first<{ n: number }>())!.n).toBe(4);
    await env.DB.prepare('UPDATE tracked_messages SET events = 4').run();

    const { summary, events } = (await call(key, 'GET', `/api/v1/messages/${sent.body.id}/events`)).body;
    expect(summary).toMatchObject({ opened: 1, machineOpens: 1, clicked: 1, machineClicks: 1, links: [{ url: 'https://site.test/p?a=1&b=2', clicks: 1 }] });
    expect(events.map((e: { source: string }) => e.source).sort()).toEqual(['apple', 'human', 'human', 'scanner']);
    // The stored copy is what was written, and the thread shows the summary.
    const thread = await admin.get(`/api/threads/${sent.body.threadId}`);
    expect(thread.messages[0].html).toContain('https://site.test/p');
    expect(thread.messages[0].tracking).toMatchObject({ opened: 1, clicked: 1 });

    // Links in delivered mail keep working after the sender deletes the message.
    await env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(sent.body.id).run();
    const late = await get(`/api/t/${token}/0`, chrome);
    expect(late.status).toBe(302);
    expect(late.headers.get('location')).toBe('https://site.test/p?a=1&b=2');
    expect((await env.DB.prepare('SELECT message_id FROM tracked_messages WHERE token = ?').bind(token).first<{ message_id: number | null }>())!.message_id).toBeNull();
  });

  it("doesn't track system mail such as auto-replies", async () => {
    await admin.patch('/api/admin/settings', { tracking: 'on' });
    const boxes = await admin.get('/api/mailboxes');
    await admin.patch(`/api/mailboxes/${boxes[0].id}/settings`, { autoReply: { enabled: true, subject: 'Away', body: 'Back on Monday, see https://site.test' } });
    await deliver(email({ subject: 'Hello?', messageId: 'ar1@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    const out = fake.state.resend.emails as { subject: string; html?: string | null; text: string }[];
    expect(out).toHaveLength(1);
    expect(out[0].text).toContain('Back on Monday');
    expect(out[0].html ?? '').not.toContain('/api/t/');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM tracked_messages').first<{ n: number }>())!.n).toBe(0);
  });

  it('deletes for good only from Trash and Spam, and acts on a whole view', async () => {
    const { key } = await newKey(['read', 'modify']);
    for (let i = 0; i < 5; i++) await deliver(email({ subject: `Mail ${i}` }), { from: 'ann@sender.test', to: 'admin@example.com' });
    const list = async (view: string) => (await call(key, 'GET', `/api/v1/threads?view=${view}`)).body.threads as { id: number }[];
    const inbox = await list('inbox');
    expect(inbox).toHaveLength(5);

    // Still in the inbox: nothing is deleted.
    expect((await call(key, 'POST', '/api/v1/threads/actions', { threadIds: [inbox[0].id], action: 'delete' })).body).toEqual({ ok: true, count: 0 });
    expect(await list('inbox')).toHaveLength(5);
    expect((await call(key, 'POST', '/api/v1/threads/actions/view', { view: 'inbox', action: 'delete' })).status).toBe(400);

    // In Trash: gone for good.
    await call(key, 'POST', '/api/v1/threads/actions', { threadIds: [inbox[0].id], action: 'trash' });
    expect((await call(key, 'POST', '/api/v1/threads/actions', { threadIds: [inbox[0].id], action: 'delete' })).body).toEqual({ ok: true, count: 1 });
    expect((await call(key, 'GET', `/api/v1/threads/${inbox[0].id}`)).status).toBe(404);

    // Select all: every conversation in the view, then empty Trash.
    const moved = await call(key, 'POST', '/api/v1/threads/actions/view', { view: 'inbox', action: 'trash' });
    expect(moved.body).toEqual({ ok: true, count: 4, nextCursor: null });
    expect(await list('inbox')).toHaveLength(0);
    expect(await list('trash')).toHaveLength(4);
    expect((await call(key, 'POST', '/api/v1/threads/actions/view', { view: 'trash', action: 'delete' })).body).toMatchObject({ count: 4, nextCursor: null });
    expect(await list('trash')).toHaveLength(0);

    // A whole view counts toward the day's writes, and a refused batch changes nothing.
    const used = async () => (await env.DB.prepare("SELECT count FROM auth_attempts WHERE key LIKE 'api:writes:%'").first<{ count: number }>())!.count;
    expect(await used()).toBe(10 * ROWS_PER_THREAD_ACTION);
    for (let i = 0; i < 3; i++) await deliver(email({ subject: `More ${i}` }), { from: 'ann@sender.test', to: 'admin@example.com' });
    await env.DB.prepare("UPDATE auth_attempts SET count = ? WHERE key LIKE 'api:writes:%'").bind(API_WRITES_PER_USER.max - 2 * ROWS_PER_THREAD_ACTION).run();
    const refused = await call(key, 'POST', '/api/v1/threads/actions/view', { view: 'inbox', action: 'archive' });
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('daily_limit');
    expect(await list('inbox')).toHaveLength(3);

    const reader = await newKey(['read']);
    expect((await call(reader.key, 'POST', '/api/v1/threads/actions/view', { view: 'inbox', action: 'read' })).status).toBe(403);
  });
});
