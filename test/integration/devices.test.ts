// Connecting a phone by QR code: the web app shows a code, the phone claims it, the person allows
// it in the web app, and the phone collects a key of its own, once.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { useFakeApis } from '../helpers/fake';
import { Client, ORIGIN, setupInstance } from '../helpers/client';

// The phone: no cookie, no Origin, no CSRF token.
async function phone(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h = new Headers(headers);
  if (body !== undefined) h.set('Content-Type', 'application/json');
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('connecting a phone', () => {
  let admin: Client;
  beforeEach(async () => {
    useFakeApis();
    admin = new Client();
    await setupInstance(admin);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const start = async () => {
    const p = await admin.post('/api/account/devices/pairing');
    const url = new URL(p.url);
    return { ...p, code: url.searchParams.get('code')!, server: url.searchParams.get('server')! };
  };

  it('pairs by QR code once the person allows it, and hands over the key once', async () => {
    const p = await start();
    expect(p.url).toMatch(/^openinbox:\/\/pair\?v=1&/);
    expect(p.server).toBe(ORIGIN);
    expect(p.shortCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const claim = await phone('POST', '/api/devices/pair', { code: p.code, name: 'Pixel 8', platform: 'android' });
    expect(claim.status).toBe(200);
    expect(claim.body).toEqual({ id: p.id, secret: expect.any(String), expiresAt: expect.any(Number) });
    // The phone learns nothing about the account before it is allowed; the code works once.
    expect(JSON.stringify(claim.body)).not.toContain('admin@example.com');
    expect((await phone('POST', '/api/devices/pair', { code: p.code, name: 'Other', platform: 'ios' })).status).toBe(404);

    expect(await admin.get(`/api/account/devices/pairing/${p.id}`)).toMatchObject({ status: 'claimed', deviceName: 'Pixel 8', platform: 'android' });
    expect((await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret })).body).toMatchObject({ status: 'waiting' });
    expect((await phone('POST', `/api/devices/pair/${p.id}`, { secret: 'x'.repeat(43) })).status).toBe(404);

    const decided = await admin.post(`/api/account/devices/pairing/${p.id}`, { allow: true });
    expect(decided).toMatchObject({ deviceId: expect.any(Number), name: 'Pixel 8' });
    const got = await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret });
    expect(got.body).toMatchObject({ status: 'approved', token: expect.stringMatching(/^oik_/), user: { email: 'admin@example.com' } });
    expect((await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret })).status).toBe(404);

    // The key works on the Inbox API, shows under Devices (not API keys), and removing it revokes it.
    const auth = { Authorization: `Bearer ${got.body.token}` };
    expect((await phone('GET', '/api/v1/me', undefined, auth)).body.user.email).toBe('admin@example.com');
    const devices = await admin.get('/api/account/devices');
    expect(devices).toEqual([{ id: decided.deviceId, name: 'Pixel 8', platform: 'android', admin: false, createdAt: expect.any(Number), lastUsedAt: expect.any(Number), lastUsedIp: expect.anything() }]);
    expect(await admin.get('/api/account/api-keys')).toEqual([]);
    expect(await admin.status('DELETE', `/api/account/api-keys/${decided.deviceId}`)).toBe(404);
    await admin.del(`/api/account/devices/${decided.deviceId}`);
    expect((await phone('GET', '/api/v1/me', undefined, auth)).status).toBe(401);
  });

  it('lets the phone disconnect itself, but not an API key made by hand', async () => {
    const p = await start();
    const claim = await phone('POST', '/api/devices/pair', { code: p.code, name: 'Pixel 8', platform: 'android' });
    await admin.post(`/api/account/devices/pairing/${p.id}`, { allow: true });
    const { token } = (await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret })).body;
    const auth = { Authorization: `Bearer ${token}` };
    expect((await phone('GET', '/api/v1/me', undefined, auth)).body.key.kind).toBe('device');
    expect((await phone('POST', '/api/v1/device/disconnect', undefined, auth)).body).toEqual({ ok: true });
    expect((await phone('GET', '/api/v1/me', undefined, auth)).status).toBe(401);
    expect(await admin.get('/api/account/devices')).toEqual([]);

    const { key } = await admin.post('/api/account/api-keys', { password: 'correct horse battery', name: 'Script', scopes: ['read'] });
    const scriptAuth = { Authorization: `Bearer ${key}` };
    expect((await phone('GET', '/api/v1/me', undefined, scriptAuth)).body.key.kind).toBe('key');
    expect((await phone('POST', '/api/v1/device/disconnect', undefined, scriptAuth)).status).toBe(409);
    expect((await phone('GET', '/api/v1/me', undefined, scriptAuth)).status).toBe(200);
  });

  it('takes the short code typed by hand, and tells the phone when it is denied', async () => {
    const p = await start();
    const typed = p.shortCode.toLowerCase().replace('-', ' ');
    const claim = await phone('POST', '/api/devices/pair', { shortCode: typed, name: 'iPhone', platform: 'ios' });
    expect(claim.status).toBe(200);
    await admin.post(`/api/account/devices/pairing/${p.id}`, { allow: false });
    expect((await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret })).body).toEqual({ status: 'denied' });
    expect(await admin.get('/api/account/devices')).toEqual([]);
  });

  it('expires after 5 minutes, and a new code replaces the one before', async () => {
    const first = await start();
    const second = await start();
    expect((await phone('POST', '/api/devices/pair', { code: first.code, name: 'Old', platform: 'android' })).status).toBe(404);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    expect((await phone('POST', '/api/devices/pair', { code: second.code, name: 'Late', platform: 'android' })).status).toBe(404);
    expect((await admin.get(`/api/account/devices/pairing/${second.id}`)).status).toBe('expired');
  });

  it('limits wrong codes per address, and only a signed-in user can start one', async () => {
    for (let i = 0; i < 10; i++) expect((await phone('POST', '/api/devices/pair', { shortCode: 'AAAA-AAAA', name: 'x', platform: 'android' })).status).toBe(404);
    expect((await phone('POST', '/api/devices/pair', { shortCode: 'AAAA-AAAA', name: 'x', platform: 'android' })).status).toBe(429);
    // Starting one needs the signed-in web app (cookie and CSRF token); a phone can't start its own.
    expect((await phone('POST', '/api/account/devices/pairing')).status).toBe(403);
    expect(await new Client().status('GET', '/api/account/devices')).toBe(401);
  });

  it('lets the app built for the web call the pairing endpoints, and only those', async () => {
    const preflight = await worker.fetch(
      new Request(ORIGIN + '/api/devices/pair', { method: 'OPTIONS', headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } }),
      env,
      createExecutionContext(),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const poll = await worker.fetch(new Request(ORIGIN + '/api/devices/pair/1', { method: 'OPTIONS', headers: { Origin: 'https://app.example' } }), env, createExecutionContext());
    expect(poll.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const account = await worker.fetch(new Request(ORIGIN + '/api/account/devices', { headers: { Origin: 'https://app.example' } }), env, createExecutionContext());
    expect(account.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

// Connects a phone for `client`, with or without admin access; returns its key as headers.
async function connectPhone(client: Client, admin = false) {
  const p = await client.post('/api/account/devices/pairing');
  const code = new URL(p.url).searchParams.get('code')!;
  const claim = await phone('POST', '/api/devices/pair', { code, name: 'Pixel 8', platform: 'android' });
  const { deviceId } = await client.post(`/api/account/devices/pairing/${p.id}`, { allow: true, admin });
  const { token } = (await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret })).body;
  return { deviceId, auth: { Authorization: `Bearer ${token}` } };
}

// A user the owner created, signed in on the web with the generated password changed.
async function signIn(created: { email: string; password: string }) {
  const c = new Client();
  await c.init();
  await c.post('/api/auth/login', { email: created.email, password: created.password });
  await c.post('/api/account/password', { next: 'a brand new password 1' });
  return c;
}

describe('admin access for a phone', () => {
  let owner: Client;
  let domainId: number;
  beforeEach(async () => {
    useFakeApis();
    owner = new Client();
    ({ domainId } = await setupInstance(owner));
  });

  it("gives an admin's phone the admin API, and lists it as an admin phone", async () => {
    const { deviceId, auth } = await connectPhone(owner, true);
    const me = (await phone('GET', '/api/v1/me', undefined, auth)).body;
    expect(me.user).toMatchObject({ email: 'admin@example.com', role: 'owner' });
    expect(me.key.scopes).toEqual(['read', 'send', 'modify', 'admin']);

    const users = await phone('GET', '/api/v1/admin/users', undefined, auth);
    expect(users.status).toBe(200);
    expect(users.body.map((u: { email: string }) => u.email)).toEqual(['admin@example.com']);
    const overview = await phone('GET', '/api/v1/admin/overview', undefined, auth);
    expect(overview.status).toBe(200);
    expect(overview.body.counts.users).toBe(1);
    // It changes things too, without the web app's cookie and CSRF token.
    expect((await phone('PATCH', '/api/v1/admin/settings', { instanceName: 'Pocket Mail' }, auth)).status).toBe(200);
    expect((await owner.get('/api/admin/settings')).instanceName).toBe('Pocket Mail');

    expect(await owner.get('/api/account/devices')).toEqual([expect.objectContaining({ id: deviceId, admin: true })]);
    const audit = await owner.get('/api/admin/audit');
    expect(audit.find((a: { action: string }) => a.action === 'account.device_connected')).toMatchObject({ target: 'Pixel 8', details: { admin: true } });
  });

  it('refuses the admin API to a phone without admin access, to keys made by hand and to cookies', async () => {
    const { deviceId, auth } = await connectPhone(owner);
    expect((await phone('GET', '/api/v1/me', undefined, auth)).body.key.scopes).toEqual(['read', 'send', 'modify']);
    const refused = await phone('GET', '/api/v1/admin/users', undefined, auth);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/no admin access/);
    expect(await owner.get('/api/account/devices')).toEqual([expect.objectContaining({ id: deviceId, admin: false })]);

    expect(await owner.status('POST', '/api/account/api-keys', { password: 'correct horse battery', name: 'Script', scopes: ['read', 'admin'] })).toBe(400);
    const { key } = await owner.post('/api/account/api-keys', { password: 'correct horse battery', name: 'Script', scopes: ['read', 'send', 'modify'] });
    expect((await phone('GET', '/api/v1/admin/users', undefined, { Authorization: `Bearer ${key}` })).status).toBe(403);
    expect(await owner.status('GET', '/api/v1/admin/users')).toBe(401);
  });

  it('lets only admins give it', async () => {
    const created = await owner.post('/api/admin/users', { name: 'Bob', role: 'member', newMailbox: { localPart: 'bob', domainId } });
    const bob = await signIn(created);
    const p = await bob.post('/api/account/devices/pairing');
    const claim = await phone('POST', '/api/devices/pair', { code: new URL(p.url).searchParams.get('code'), name: 'Bob phone', platform: 'ios' });
    expect(await bob.status('POST', `/api/account/devices/pairing/${p.id}`, { allow: true, admin: true })).toBe(403);
    // The phone still waits, and can be allowed without it.
    await bob.post(`/api/account/devices/pairing/${p.id}`, { allow: true });
    const { token } = (await phone('POST', `/api/devices/pair/${p.id}`, { secret: claim.body.secret })).body;
    const auth = { Authorization: `Bearer ${token}` };
    expect((await phone('GET', '/api/v1/me', undefined, auth)).body.user.role).toBe('member');
    expect((await phone('GET', '/api/v1/admin/users', undefined, auth)).status).toBe(403);
  });

  it("takes it away from a demoted admin's phone at once", async () => {
    const created = await owner.post('/api/admin/users', { name: 'Carol', role: 'admin', newMailbox: { localPart: 'carol', domainId } });
    const carol = await signIn(created);
    const { auth } = await connectPhone(carol, true);
    expect((await phone('GET', '/api/v1/admin/users', undefined, auth)).status).toBe(200);

    await owner.patch(`/api/admin/users/${created.id}`, { role: 'member' });
    const refused = await phone('GET', '/api/v1/admin/users', undefined, auth);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/no longer an admin/);
    expect((await phone('GET', '/api/v1/me', undefined, auth)).body.user.role).toBe('member');
    // Mail keeps working.
    expect((await phone('GET', '/api/v1/mailboxes', undefined, auth)).status).toBe(200);
  });

  it('keeps routes that change credentials on the web', async () => {
    const { auth } = await connectPhone(owner, true);
    const { id } = await owner.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });
    const webOnly: [string, string, unknown?][] = [
      ['POST', '/cloudflare/token', { token: 'x'.repeat(40) }],
      ['POST', '/storage/r2', { bucket: 'mail', accessKeyId: 'a'.repeat(20), secretAccessKey: 's'.repeat(40) }],
      ['POST', '/storage/r2/token', { bucket: 'mail' }],
      ['POST', '/reencrypt'],
      ['POST', '/providers', { type: 'brevo', config: { apiKey: 'xkeysib-0123456789' } }],
      ['PATCH', `/providers/${id}`, { config: { apiKey: 're_other_key_456' } }],
      ['POST', `/providers/${id}/webhook`],
      ['POST', `/providers/${id}/webhook-secret`, { secret: 'whsec_0123456789' }],
    ];
    for (const [method, path, body] of webOnly) {
      const r = await phone(method, `/api/v1/admin${path}`, body, auth);
      expect({ path, status: r.status, code: r.body.error.code }).toEqual({ path, status: 403, code: 'web_only' });
      expect(r.body.error.message).toMatch(/on the web/);
    }

    // The rest of a provider, and a Cloudflare provider (no key), may change from the phone.
    expect((await phone('PATCH', `/api/v1/admin/providers/${id}`, { dailyLimit: 50 }, auth)).status).toBe(200);
    expect((await phone('POST', '/api/v1/admin/providers', { type: 'cloudflare', config: {} }, auth)).status).toBe(200);
    // Reading shows keys masked only.
    const providers = await phone('GET', '/api/v1/admin/providers', undefined, auth);
    expect(providers.body.find((p: { id: number }) => p.id === id).dailyLimit).toBe(50);
    expect(JSON.stringify(providers.body)).not.toContain('re_test_key_123');
    // The web app still can.
    expect(await owner.post(`/api/admin/providers/${id}/webhook-secret`, { secret: 'whsec_0123456789' })).toEqual({ ok: true });
  });

  it('can be removed from a phone, which keeps its mail', async () => {
    const { deviceId, auth } = await connectPhone(owner, true);
    expect(await owner.status('PATCH', `/api/account/devices/${deviceId}`, { admin: true })).toBe(400);
    expect(await owner.patch(`/api/account/devices/${deviceId}`, { admin: false })).toEqual({ ok: true });
    expect(await owner.get('/api/account/devices')).toEqual([expect.objectContaining({ id: deviceId, admin: false })]);
    expect((await phone('GET', '/api/v1/me', undefined, auth)).body.key.scopes).toEqual(['read', 'send', 'modify']);
    expect((await phone('GET', '/api/v1/admin/users', undefined, auth)).status).toBe(403);
    expect((await phone('GET', '/api/v1/mailboxes', undefined, auth)).status).toBe(200);
    expect((await owner.get('/api/admin/audit')).find((a: { action: string }) => a.action === 'account.device_admin_removed')).toMatchObject({ target: 'Pixel 8' });
    expect(await owner.status('PATCH', '/api/account/devices/999999', { admin: false })).toBe(404);
  });

  it('lets the app built for the web change things through the admin API', async () => {
    const { auth } = await connectPhone(owner, true);
    const preflight = await worker.fetch(
      new Request(ORIGIN + '/api/v1/admin/users/2', {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'authorization, content-type' },
      }),
      env,
      createExecutionContext(),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preflight.headers.get('Access-Control-Allow-Methods')?.split(/,\s*/)).toEqual(expect.arrayContaining(['PATCH', 'PUT', 'DELETE']));
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(ORIGIN + '/api/v1/admin/settings', { method: 'PATCH', headers: { ...auth, Origin: 'https://app.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceName: 'From the app' }) }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});
