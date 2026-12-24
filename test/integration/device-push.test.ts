// New-mail alerts on connected phones: the phone registers an Expo push token, and mail arriving in
// an inbox its user reads sends it an alert with no sender, subject or text.
import { beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, ORIGIN, setupInstance } from '../helpers/client';

const TOKEN = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';

async function phone(method: string, path: string, body: unknown, key: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(ORIGIN + path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('new-mail alerts on phones', () => {
  let admin: Client;
  let fake: ReturnType<typeof useFakeApis>;

  beforeEach(async () => {
    fake = useFakeApis();
    admin = new Client();
    await setupInstance(admin);
  });

  // Connects a phone to `who`'s account and returns its key.
  const connect = async (who: Client, name = 'Pixel 8') => {
    const p = await who.post('/api/account/devices/pairing');
    const code = new URL(p.url).searchParams.get('code');
    const ctx = createExecutionContext();
    const claim = await worker.fetch(new Request(`${ORIGIN}/api/devices/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name, platform: 'android' }) }), env, ctx);
    await waitOnExecutionContext(ctx);
    const { secret } = (await claim.json()) as { secret: string };
    await who.post(`/api/account/devices/pairing/${p.id}`, { allow: true });
    const ctx2 = createExecutionContext();
    const got = await worker.fetch(new Request(`${ORIGIN}/api/devices/pair/${p.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret }) }), env, ctx2);
    await waitOnExecutionContext(ctx2);
    return ((await got.json()) as { token: string }).token;
  };

  it('alerts the phone about mail in its inbox, without saying what the mail is', async () => {
    const key = await connect(admin);
    expect((await phone('POST', '/api/v1/device/push', { token: TOKEN }, key)).body).toEqual({ ok: true, enabled: true });

    await deliver(email({ subject: 'Secret plans', body: 'Meet at noon.' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(fake.state.expoPushes).toHaveLength(1);
    const alert = fake.state.expoPushes[0];
    expect(alert).toMatchObject({ to: TOKEN, title: 'New mail', body: 'To admin@example.com', data: { kind: 'mail', threadId: expect.any(Number), mailboxId: expect.any(Number) } });
    expect(JSON.stringify(alert)).not.toMatch(/Secret plans|Meet at noon|ann@sender/);

    // Turned off again: no more alerts.
    expect((await phone('POST', '/api/v1/device/push', { token: null }, key)).body).toEqual({ ok: true, enabled: false });
    await deliver(email({ subject: 'Second' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(fake.state.expoPushes).toHaveLength(1);
  });

  it("doesn't alert for spam, filtered-away or read mail, or other people's inboxes", async () => {
    const key = await connect(admin);
    await phone('POST', '/api/v1/device/push', { token: TOKEN }, key);
    const boxes = await admin.get('/api/admin/mailboxes');
    await admin.post('/api/admin/users', { name: 'Bob', role: 'member', newMailbox: { localPart: 'bob', domainId: boxes[0].domainId } });
    await admin.post(`/api/mailboxes/${boxes[0].id}/filters`, { name: 'Receipts', conditions: { subject: 'receipt' }, actions: { folder: 'archive' } });
    await admin.post(`/api/mailboxes/${boxes[0].id}/filters`, { name: 'Digests', conditions: { subject: 'digest' }, actions: { markRead: true } });

    await deliver(email({ subject: 'For Bob' }), { from: 'ann@sender.test', to: 'bob@example.com' });
    await deliver(email({ subject: 'Your receipt #42' }), { from: 'shop@store.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Weekly digest' }), { from: 'news@list.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Spoofed', from: 'boss@example.com', auth: 'mx.cloudflare.net; dmarc=fail header.from=example.com' }), { from: 'x@evil.test', to: 'admin@example.com' });
    expect(fake.state.expoPushes).toHaveLength(0);
  });

  it('forgets a token Expo says is gone, and keeps one phone to one alert', async () => {
    const first = await connect(admin, 'Old install');
    const second = await connect(admin, 'New install');
    await phone('POST', '/api/v1/device/push', { token: TOKEN }, first);
    // The same phone connected again registers the same token: the earlier key lets go of it.
    await phone('POST', '/api/v1/device/push', { token: TOKEN }, second);
    await deliver(email({}), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(fake.state.expoPushes).toHaveLength(1);

    fake.state.expoUnregistered.push(TOKEN);
    await deliver(email({}), { from: 'ann@sender.test', to: 'admin@example.com' });
    await deliver(email({}), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(fake.state.expoPushes).toHaveLength(2);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE push_token IS NOT NULL').first('n')).toBe(0);
  });

  it('takes tokens only from connected phones, and only real ones', async () => {
    const key = await connect(admin);
    expect((await phone('POST', '/api/v1/device/push', { token: 'not-a-token' }, key)).status).toBe(400);
    const script = await admin.post('/api/account/api-keys', { password: 'correct horse battery', name: 'Script', scopes: ['read'] });
    expect((await phone('POST', '/api/v1/device/push', { token: TOKEN }, script.key)).status).toBe(409);
  });
});
