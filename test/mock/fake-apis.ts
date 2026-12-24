// In-memory fakes of the Cloudflare, Resend, Brevo, Mailjet and GitHub APIs (plus public DNS over
// HTTPS and a host for senders' logos), shared by the unit
// tests (through a fetch spy), the end-to-end tests and local development (test/mock/server.ts).
// Only erasable TypeScript syntax, so Node can run it directly.

export interface FakeRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
  proxied?: boolean;
  ttl?: number;
}

export interface FakeRule {
  id: string;
  name: string;
  enabled: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
}

export interface FakeState {
  tokens: string[];
  // Paths the token lacks the permission for: Cloudflare answers 403, code 10000.
  denied: RegExp[];
  accounts: { id: string; name: string }[];
  subdomain: string;
  scripts: Record<string, { d1: string; secrets?: Record<string, string> }>;
  // Workers uploaded through the API (OpenInbox's relay), by "<account id>/<name>".
  uploads: Record<string, { source: string; metadata: { main_module: string; bindings: { type: string; name: string; text?: string }[] } }>;
  // account: the id of the account the zone is in; the first account when absent.
  zones: { id: string; name: string; status: string; account?: string }[];
  dns: Record<string, FakeRecord[]>;
  routing: Record<string, { enabled: boolean; status: string }>;
  catchAll: Record<string, FakeRule>;
  rules: Record<string, FakeRule[]>;
  destinations: { id: string; email: string; verified: string | null }[];
  customDomains: { id: string; hostname: string; service: string; zone_id: string }[];
  r2Enabled: boolean;
  buckets: string[];
  // R2's S3 API: the access key ids it accepts (the fake token's id), and the objects by
  // "<bucket>/<key>".
  s3Keys: string[];
  s3Objects: Record<string, string>;
  resend: {
    domains: { id: string; name: string; status: string; records: Record<string, unknown>[] }[];
    emails: Record<string, unknown>[];
    failNext: number;
    // GET /emails/:id fails with a 500 this many times.
    failGet: number;
    webhooks: string[];
    webhookEvents: Record<string, string[]>;
  };
  brevo: { domains: Record<string, { id: number; authenticated: boolean }>; emails: Record<string, unknown>[]; credits: number };
  mailjet: { dns: Record<string, { id: number }>; emails: Record<string, unknown>[] };
  cfSending: { entitled: boolean; failNext: number; emails: Record<string, unknown>[] };
  release: { tag_name: string; html_url: string; body: string } | null;
  // Public DNS (cloudflare-dns.com): TXT records by name. Files served at https://logos.test/<path>.
  publicTxt: Record<string, string[]>;
  // Names whose lookup answers SERVFAIL.
  publicTxtFailing: string[];
  logos: Record<string, string>;
  // Web Push services (FCM, Mozilla, Apple, Windows): every push received, and a status to answer
  // per endpoint path (default 201), e.g. 410 for a subscription the browser has dropped.
  push: { received: FakePush[]; status: Record<string, number> };
  requests: { method: string; url: string; body?: unknown }[];
  // Expo's push service: the alerts it was sent, and tokens it reports as no longer registered.
  expoPushes: { to: string; title?: string; body?: string; data?: Record<string, unknown> }[];
  expoUnregistered: string[];
  seq: number;
}

export function createFakeState(): FakeState {
  return {
    tokens: ['test-cf-token', 'dev-token', 'valid-token-0123456789abcdef'],
    denied: [],
    accounts: [{ id: 'acc_test', name: 'Test Account' }],
    subdomain: 'tester',
    scripts: { openinbox: { d1: 'db_test' } },
    uploads: {},
    zones: [
      { id: 'zone_example', name: 'example.com', status: 'active' },
      { id: 'zone_gmail', name: 'workspace.dev', status: 'active' },
    ],
    dns: {
      zone_example: [{ id: 'r1', type: 'A', name: 'example.com', content: '192.0.2.1' }],
      zone_gmail: [
        { id: 'r2', type: 'MX', name: 'workspace.dev', content: 'aspmx.l.google.com', priority: 1 },
        { id: 'r3', type: 'TXT', name: 'workspace.dev', content: '"v=spf1 include:_spf.google.com ~all"' },
      ],
    },
    routing: {},
    catchAll: {},
    rules: {},
    destinations: [],
    customDomains: [],
    r2Enabled: false,
    buckets: [],
    s3Keys: ['tok'],
    s3Objects: {},
    resend: { domains: [], emails: [], failNext: 0, failGet: 0, webhooks: [], webhookEvents: {} },
    brevo: { domains: {}, emails: [], credits: 300 },
    mailjet: { dns: {}, emails: [] },
    cfSending: { entitled: true, failNext: 0, emails: [] },
    release: { tag_name: 'v1.0.0', html_url: 'https://github.com/example/openinbox/releases/tag/v1.0.0', body: 'First release.' },
    publicTxt: {},
    publicTxtFailing: [],
    logos: {},
    push: { received: [], status: {} },
    requests: [],
    expoPushes: [],
    expoUnregistered: [],
    seq: 1,
  };
}

export interface FakePush {
  endpoint: string;
  headers: Record<string, string>;
  body: string; // base64url of the encrypted aes128gcm body
}

// The push services browsers subscribe with. Tests use real hostnames so they keep passing when
// the Worker only sends to known push services.
export const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'wns2-par02p.notify.windows.com'];

function base64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, info?: Record<string, unknown>) => json({ success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);

function page<T>(items: T[], url: URL) {
  const per = Number(url.searchParams.get('per_page') ?? 50);
  const p = Number(url.searchParams.get('page') ?? 1);
  const slice = items.slice((p - 1) * per, p * per);
  return ok(slice, { page: p, per_page: per, count: slice.length, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / per)) });
}

const unq = (s: string) => (s.startsWith('"') ? [...s.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join('') : s);

function id(state: FakeState, prefix: string): string {
  return `${prefix}_${state.seq++}`;
}

async function readBody(req: Request): Promise<any> {
  if ((req.headers.get('content-type') ?? '').startsWith('multipart/form-data')) {
    const out: Record<string, string> = {};
    for (const [k, v] of await req.formData()) out[k] = typeof v === 'string' ? v : await v.text();
    return out;
  }
  const text = await req.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Returns null when the request is not for a faked service.
export async function handleFake(state: FakeState, req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  let service: string;
  let path = url.pathname;
  if (url.hostname === 'cloudflare-dns.com' && path === '/dns-query') {
    state.requests.push({ method: req.method, url: `doh${url.search}` });
    const name = url.searchParams.get('name') ?? '';
    if (state.publicTxtFailing.includes(name)) return json({ Status: 2 });
    const txt = state.publicTxt[name] ?? [];
    return json({ Status: txt.length ? 0 : 3, Answer: txt.map((data) => ({ name, type: 16, TTL: 300, data: `"${data}"` })) });
  }
  if (PUSH_HOSTS.includes(url.hostname)) {
    state.requests.push({ method: req.method, url: `push${path}` });
    const headers = Object.fromEntries([...req.headers].map(([k, v]) => [k.toLowerCase(), v]));
    state.push.received.push({ endpoint: url.href, headers, body: base64Url(new Uint8Array(await req.arrayBuffer())) });
    const status = state.push.status[path] ?? 201;
    return new Response(status >= 400 ? 'push service error' : null, { status });
  }
  if (url.hostname === 'logos.test') {
    state.requests.push({ method: req.method, url: `logos${path}` });
    return path in state.logos ? new Response(state.logos[path], { headers: { 'Content-Type': 'image/svg+xml' } }) : new Response('Not found', { status: 404 });
  }
  const r2 = /^([a-z0-9_]+)\.r2\.cloudflarestorage\.com$/.exec(url.hostname);
  if (r2) return s3(state, req, r2[1], path);
  const hostMap: Record<string, string> = { 'cf.test': 'cf', 'resend.test': 'resend', 'brevo.test': 'brevo', 'mailjet.test': 'mailjet', 'github.test': 'github', 'expo.test': 'expo' };
  if (hostMap[url.hostname]) {
    service = hostMap[url.hostname];
    path = path.replace(/^\/client\/v4/, '').replace(/^\/v3(?=\/)/, service === 'brevo' ? '' : '/v3');
  } else {
    const m = /^\/(cf|resend|brevo|mailjet|github|expo)(\/.*)?$/.exec(path);
    if (!m) return null;
    service = m[1];
    path = m[2] ?? '/';
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  state.requests.push({ method: req.method, url: `${service}${path}${url.search}`, body });
  if (service === 'cf') return cloudflare(state, req, url, path, body);
  if (service === 'resend') return resend(state, req, path, body);
  if (service === 'brevo') return brevo(state, req, path, body);
  if (service === 'mailjet') return mailjet(state, req, path, body);
  if (service === 'expo' && path === '/--/api/v2/push/send') {
    const sent = (Array.isArray(body) ? body : [body]) as FakeState['expoPushes'];
    state.expoPushes.push(...sent);
    return json({
      data: sent.map((m) =>
        state.expoUnregistered.includes(m.to) ? { status: 'error', message: 'The recipient device is not registered.', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: `ticket-${m.to}` },
      ),
    });
  }
  if (service === 'github') return state.release && /\/releases\/latest$/.test(path) ? json(state.release) : json({ message: 'Not Found' }, 404);
  return null;
}

// R2's S3 API, checking only the access key id of the signature.
async function s3(state: FakeState, req: Request, account: string, path: string): Promise<Response> {
  const akid = /Credential=([^/]+)\//.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
  state.requests.push({ method: req.method, url: `r2/${account}${path}`, body: { akid } });
  if (!state.s3Keys.includes(akid)) return new Response('<Error><Code>InvalidAccessKeyId</Code></Error>', { status: 403 });
  const [, bucket, ...rest] = path.split('/');
  if (!state.buckets.includes(bucket)) return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 });
  const id = `${bucket}/${decodeURIComponent(rest.join('/'))}`;
  if (req.method === 'PUT') {
    state.s3Objects[id] = await req.text();
    return new Response('', { status: 200 });
  }
  if (req.method === 'DELETE') {
    delete state.s3Objects[id];
    return new Response(null, { status: 204 });
  }
  return id in state.s3Objects ? new Response(state.s3Objects[id]) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
}

function cloudflare(state: FakeState, req: Request, url: URL, path: string, body: any): Response {
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!state.tokens.includes(token)) return fail(401, 1000, 'Invalid API Token');
  if (state.denied.some((d) => d.test(path))) return fail(403, 10000, 'Authentication error');
  const m = req.method;
  let r: RegExpExecArray | null;

  if (path === '/user/tokens/verify' || /^\/accounts\/[^/]+\/tokens\/verify$/.test(path)) return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page(state.accounts, url);
  if ((r = /^\/accounts\/([^/]+)$/.exec(path))) {
    const a = state.accounts.find((x) => x.id === r![1]);
    return a ? ok(a) : fail(404, 7003, 'Could not route');
  }
  if (/^\/accounts\/[^/]+\/workers\/subdomain$/.test(path)) return ok({ subdomain: state.subdomain });
  if (/^\/accounts\/[^/]+\/workers\/scripts$/.test(path)) return ok(Object.keys(state.scripts).map((s) => ({ id: s })));
  if ((r = /^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/secrets$/.exec(path)) && m === 'PUT') {
    const s = state.scripts[r[1]];
    if (!s) return fail(404, 10007, 'workers.api.error.script_not_found');
    (s.secrets ??= {})[body.name] = body.text;
    return ok({ name: body.name, type: body.type });
  }
  if ((r = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)$/.exec(path)) && (m === 'PUT' || m === 'DELETE')) {
    const key = `${r[1]}/${r[2]}`;
    if (m === 'DELETE') {
      if (!state.uploads[key]) return fail(404, 10007, 'workers.api.error.script_not_found');
      delete state.uploads[key];
      return ok(null);
    }
    const metadata = JSON.parse(body.metadata);
    if (!body[metadata.main_module]) return fail(400, 10021, 'No such module: main_module');
    state.uploads[key] = { source: body[metadata.main_module], metadata };
    return ok({ id: r[2] });
  }
  if ((r = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/settings$/.exec(path)) && state.uploads[`${r[1]}/${r[2]}`]) {
    // Like Cloudflare, secrets are listed without their value.
    const bindings = state.uploads[`${r[1]}/${r[2]}`].metadata.bindings.map((b) => (b.type === 'secret_text' ? { type: b.type, name: b.name } : b));
    return ok({ bindings });
  }
  if ((r = /^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/settings$/.exec(path))) {
    const s = state.scripts[r[1]];
    return s ? ok({ bindings: [{ type: 'd1', name: 'DB', id: s.d1 }] }) : fail(404, 10007, 'workers.api.error.script_not_found');
  }
  if (/^\/accounts\/[^/]+\/workers\/domains$/.test(path)) {
    if (m === 'PUT') {
      const d = { id: id(state, 'wd'), hostname: body.hostname, service: body.service, zone_id: body.zone_id };
      state.customDomains = state.customDomains.filter((x) => x.hostname !== d.hostname);
      state.customDomains.push(d);
      const zoneRecs = (state.dns[body.zone_id] ??= []);
      zoneRecs.push({ id: id(state, 'rec'), type: 'AAAA', name: body.hostname, content: '100::', proxied: true });
      return ok(d);
    }
    const host = url.searchParams.get('hostname');
    const service = url.searchParams.get('service');
    return ok(state.customDomains.filter((d) => (!host || d.hostname === host) && (!service || d.service === service)));
  }
  if ((r = /^\/accounts\/[^/]+\/workers\/domains\/([^/]+)$/.exec(path)) && m === 'DELETE') {
    state.customDomains = state.customDomains.filter((d) => d.id !== r![1]);
    return new Response('', { status: 200 });
  }
  if (/^\/accounts\/[^/]+\/email\/sending\/suppressions$/.test(path)) {
    if (!state.cfSending.entitled) return fail(403, 10105, 'email.sending.error.authentication.not_entitled');
    return ok([]);
  }
  if ((r = /^\/accounts\/[^/]+\/email\/sending\/send$/.exec(path)) && m === 'POST') {
    if (!state.cfSending.entitled) return fail(403, 10105, 'email.sending.error.authentication.not_entitled');
    // Cloudflare checks the request shape before sending anything, which is what validate() relies on.
    if (!body?.to || !body?.from || !body?.subject) return fail(400, 10001, 'email.sending.error.invalid_request_schema');
    if (state.cfSending.failNext > 0) {
      state.cfSending.failNext--;
      return fail(500, 10002, 'email.sending.error.internal_server');
    }
    const address = (a: unknown) => (typeof a === 'string' ? a : String((a as { address?: string })?.address ?? ''));
    const recipients = [body.to, body.cc, body.bcc].flat().filter(Boolean).map(address);
    state.cfSending.emails.push(body);
    return ok({ delivered: recipients, permanent_bounces: [], queued: [], message_id: `<${id(state, 'cfmail')}@cf.test>` });
  }
  if (/^\/accounts\/[^/]+\/email\/routing\/addresses$/.test(path)) {
    if (m === 'POST') {
      const existing = state.destinations.find((d) => d.email === body.email);
      if (existing) return fail(400, 2032, 'Destination address already exists');
      const d = { id: id(state, 'dest'), email: body.email, verified: null };
      state.destinations.push(d);
      return ok(d);
    }
    return page(state.destinations, url);
  }
  if ((r = /^\/accounts\/[^/]+\/email\/routing\/addresses\/([^/]+)$/.exec(path)) && m === 'DELETE') {
    state.destinations = state.destinations.filter((d) => d.id !== r![1]);
    return ok({});
  }
  if (/^\/accounts\/[^/]+\/r2\/buckets$/.test(path)) {
    if (!state.r2Enabled) return fail(403, 10042, 'Please enable R2 through the Cloudflare Dashboard.');
    if (m === 'POST') {
      if (state.buckets.includes(body.name)) return fail(409, 10004, 'The bucket you tried to create already exists, and you own it.');
      state.buckets.push(body.name);
      return ok({ name: body.name });
    }
    return ok({ buckets: state.buckets.map((name) => ({ name })) });
  }
  if (path === '/zones') {
    const only = url.searchParams.get('account.id');
    return page(state.zones.filter((z) => !only || zoneAccount(state, z.id).id === only).map((z) => withAccount(state, z)), url);
  }
  if ((r = /^\/zones\/([^/]+)$/.exec(path))) {
    const z = state.zones.find((x) => x.id === r![1]);
    return z ? ok(withAccount(state, z)) : fail(404, 7003, 'Could not route to /zones');
  }
  if ((r = /^\/zones\/([^/]+)\/dns_records$/.exec(path))) {
    const recs = (state.dns[r[1]] ??= []);
    if (m === 'POST') {
      const rec: FakeRecord = { id: id(state, 'rec'), type: body.type, name: body.name, content: body.content, priority: body.priority, proxied: body.proxied };
      recs.push(rec);
      return ok(rec);
    }
    const type = url.searchParams.get('type');
    const name = url.searchParams.get('name');
    return page(recs.filter((x) => (!type || x.type === type) && (!name || x.name === name)), url);
  }
  if ((r = /^\/zones\/([^/]+)\/dns_records\/([^/]+)$/.exec(path))) {
    const recs = (state.dns[r[1]] ??= []);
    const i = recs.findIndex((x) => x.id === r![2]);
    if (i < 0) return fail(404, 81044, 'Record does not exist.');
    if (m === 'DELETE') {
      recs.splice(i, 1);
      return ok({ id: r[2] });
    }
    recs[i] = { ...recs[i], type: body.type, name: body.name, content: body.content, priority: body.priority, proxied: body.proxied };
    return ok(recs[i]);
  }
  if ((r = /^\/zones\/([^/]+)\/email\/routing$/.exec(path))) return ok({ name: zoneName(state, r[1]), ...(state.routing[r[1]] ?? { enabled: false, status: 'unconfigured' }) });
  if ((r = /^\/zones\/([^/]+)\/email\/routing\/(dns|enable)$/.exec(path))) {
    const zid = r[1];
    if (m === 'GET') return ok({ errors: [], record: [] });
    const recs = (state.dns[zid] ??= []);
    const apex = zoneName(state, zid);
    if (recs.some((x) => x.type === 'MX' && x.name === apex && !/mx\.cloudflare\.net$/.test(x.content))) {
      return fail(400, 2017, 'Your zone has MX records that are not Cloudflare Email Routing records.');
    }
    for (const [host, prio] of [['route1.mx.cloudflare.net', 13], ['route2.mx.cloudflare.net', 86], ['route3.mx.cloudflare.net', 24]] as const) {
      if (!recs.some((x) => x.type === 'MX' && x.content === host)) recs.push({ id: id(state, 'rec'), type: 'MX', name: apex, content: host, priority: prio });
    }
    const spf = recs.find((x) => x.type === 'TXT' && x.name === apex && /^v=spf1/i.test(unq(x.content)));
    if (!spf) recs.push({ id: id(state, 'rec'), type: 'TXT', name: apex, content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' });
    else if (!unq(spf.content).includes('_spf.mx.cloudflare.net')) spf.content = `"${unq(spf.content).replace(/\s+([~?+-]?all)$/, ' include:_spf.mx.cloudflare.net $1')}"`;
    if (!recs.some((x) => x.name === `cf2024-1._domainkey.${apex}`)) recs.push({ id: id(state, 'rec'), type: 'TXT', name: `cf2024-1._domainkey.${apex}`, content: '"v=DKIM1; h=sha256; k=rsa; p=MIIBfake"' });
    state.routing[zid] = { enabled: true, status: 'ready' };
    return ok({ name: apex, enabled: true, status: 'ready' });
  }
  if ((r = /^\/zones\/([^/]+)\/email\/routing\/rules\/catch_all$/.exec(path))) {
    if (m === 'PUT') {
      // Email Routing hands mail only to a Worker in the zone's own account.
      const account = zoneAccount(state, r[1]).id;
      const exists = (w: string) => state.uploads[`${account}/${w}`] || (account === state.accounts[0].id && state.scripts[w]);
      const missing = (body.actions ?? []).filter((a: { type: string }) => a.type === 'worker').flatMap((a: { value?: string[] }) => a.value ?? []).find((w: string) => !exists(w));
      if (missing) return fail(400, 2020, `Worker ${missing} does not exist in this account`);
      state.catchAll[r[1]] = { id: 'catch_all', ...body };
      return ok(state.catchAll[r[1]]);
    }
    return ok(state.catchAll[r[1]] ?? { id: 'catch_all', name: 'Catch-all', enabled: false, matchers: [{ type: 'all' }], actions: [{ type: 'drop' }] });
  }
  if ((r = /^\/zones\/([^/]+)\/email\/routing\/rules$/.exec(path))) return page(state.rules[r[1]] ?? [], url);
  if ((r = /^\/zones\/([^/]+)\/email\/routing\/rules\/([^/]+)$/.exec(path)) && m === 'PUT') {
    const list = state.rules[r[1]] ?? [];
    const i = list.findIndex((x) => x.id === r![2]);
    if (i >= 0) list[i] = { ...list[i], ...body };
    return ok(list[i] ?? null);
  }
  if (/^\/zones\/[^/]+\/workers\/routes$/.test(path)) return ok([]);
  if (path === '/graphql') return graphql(body);
  return fail(404, 7000, `No route for ${m} ${path}`);
}

function zoneAccount(state: FakeState, zoneId: string): { id: string; name: string } {
  const z = state.zones.find((x) => x.id === zoneId);
  return state.accounts.find((a) => a.id === z?.account) ?? state.accounts[0];
}

function withAccount(state: FakeState, z: FakeState['zones'][number]) {
  const { account: _a, ...rest } = z;
  return { ...rest, account: zoneAccount(state, z.id) };
}

function zoneName(state: FakeState, zoneId: string): string {
  return state.zones.find((z) => z.id === zoneId)?.name ?? 'unknown.test';
}

function graphql(body: { query: string }): Response {
  const q = body?.query ?? '';
  const account: Record<string, unknown> = {};
  if (q.includes('workersInvocationsAdaptive')) account.workers = [{ sum: { requests: 1234, errors: 2 }, dimensions: { scriptName: 'openinbox' } }];
  if (q.includes('d1AnalyticsAdaptiveGroups')) account.d1 = [{ sum: { rowsRead: 45678, rowsWritten: 901 }, dimensions: { databaseId: 'db_test' } }];
  if (q.includes('d1StorageAdaptiveGroups')) account.d1Storage = [{ max: { databaseSizeBytes: 3_500_000 }, dimensions: { databaseId: 'db_test' } }];
  if (q.includes('r2StorageAdaptiveGroups')) {
    account.storage = [{ max: { payloadSize: 1_000_000, metadataSize: 1000, objectCount: 12 } }];
    account.ops = [{ sum: { requests: 30 }, dimensions: { actionType: 'PutObject' } }, { sum: { requests: 80 }, dimensions: { actionType: 'GetObject' } }];
  }
  if (q.includes('workersInvocationsAdaptive(limit: 1')) account.workersInvocationsAdaptive = [{ sum: { requests: 1 } }];
  const zones = q.includes('emailRoutingAdaptive')
    ? [{ emailRoutingAdaptive: [{ datetime: new Date().toISOString(), from: 'sender@example.org', to: 'admin@example.com', subject: 'Hello', status: 'delivered', action: 'worker', errorDetail: null, spf: 'pass', dkim: 'pass', dmarc: 'pass' }] }]
    : [];
  return json({ data: { viewer: { accounts: [account], zones } }, errors: null });
}

function resend(state: FakeState, req: Request, path: string, body: any): Response {
  const auth = req.headers.get('authorization') ?? '';
  if (!/^Bearer re_/.test(auth)) return json({ statusCode: 401, name: 'validation_error', message: 'API key is invalid' }, 401);
  // A sending-only key: anything but sending is refused.
  if (auth.startsWith('Bearer re_send_only') && !(path === '/emails' && req.method === 'POST')) {
    return json({ statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' }, 401);
  }
  let r: RegExpExecArray | null;
  if (path === '/domains' && req.method === 'GET') return json({ data: state.resend.domains.map(({ records: _r, ...d }) => d) });
  if (path === '/domains' && req.method === 'POST') {
    const d = {
      id: `rd_${state.seq++}`,
      name: body.name,
      status: 'not_started',
      records: [
        { record: 'SPF', name: 'send', type: 'MX', ttl: 'Auto', status: 'not_started', value: 'feedback-smtp.us-east-1.amazonses.com', priority: 10 },
        { record: 'SPF', name: 'send', type: 'TXT', ttl: 'Auto', status: 'not_started', value: 'v=spf1 include:amazonses.com ~all' },
        { record: 'DKIM', name: 'resend._domainkey', type: 'TXT', ttl: 'Auto', status: 'not_started', value: 'p=MIGfMA0GCSqfakeresendkey' },
      ],
    };
    state.resend.domains.push(d);
    return json(d);
  }
  if ((r = /^\/domains\/([^/]+)$/.exec(path))) {
    const d = state.resend.domains.find((x) => x.id === r![1]);
    return d ? json(d) : json({ message: 'Domain not found' }, 404);
  }
  if ((r = /^\/domains\/([^/]+)\/verify$/.exec(path))) {
    const d = state.resend.domains.find((x) => x.id === r![1]);
    if (!d) return json({ message: 'Domain not found' }, 404);
    const zone = state.zones.find((z) => z.name === d.name);
    const recs = zone ? (state.dns[zone.id] ?? []) : [];
    const hasDkim = recs.some((x) => x.name === `resend._domainkey.${d.name}` && unq(x.content).includes('fakeresendkey'));
    d.status = hasDkim ? 'verified' : 'pending';
    d.records = d.records.map((x) => ({ ...x, status: hasDkim ? 'verified' : 'pending' }));
    return json({ object: 'domain', id: d.id });
  }
  if (path === '/emails' && req.method === 'POST') {
    if (state.resend.failNext > 0) {
      state.resend.failNext--;
      return json({ statusCode: 500, name: 'internal_server_error', message: 'Temporary failure' }, 500);
    }
    const sent = { id: crypto.randomUUID(), ...body };
    state.resend.emails.push(sent);
    return json({ id: sent.id });
  }
  if (path === '/webhooks' && req.method === 'POST') {
    const id = `wh_${state.seq++}`;
    state.resend.webhooks.push(id);
    state.resend.webhookEvents[id] = body.events;
    return json({ object: 'webhook', id, signing_secret: 'whsec_dGVzdC1zZWNyZXQtZm9yLXdlYmhvb2tz' });
  }
  if ((r = /^\/emails\/([^/]+)$/.exec(path)) && req.method === 'GET') {
    if (state.resend.failGet > 0) {
      state.resend.failGet--;
      return json({ statusCode: 500, name: 'internal_server_error', message: 'Temporary failure' }, 500);
    }
    const e = state.resend.emails.find((x) => x.id === r![1]);
    if (!e) return json({ statusCode: 404, name: 'not_found', message: 'Email not found' }, 404);
    return json({ object: 'email', cc: [], bcc: [], reply_to: [], text: null, html: null, last_event: 'sent', ...e });
  }
  const hook = path.match(/^\/webhooks\/([^/]+)$/);
  if (hook && req.method === 'DELETE') {
    if (!state.resend.webhooks.includes(hook[1])) return json({ statusCode: 404, name: 'not_found', message: 'Webhook not found' }, 404);
    state.resend.webhooks = state.resend.webhooks.filter((w) => w !== hook[1]);
    return json({ object: 'webhook', id: hook[1], deleted: true });
  }
  return json({ message: `No fake for ${req.method} ${path}` }, 404);
}

function brevo(state: FakeState, req: Request, path: string, body: any): Response {
  if (!req.headers.get('api-key')?.startsWith('xkeysib-')) return json({ code: 'unauthorized', message: 'Key not found' }, 401);
  let r: RegExpExecArray | null;
  if (path === '/account') return json({ email: 'owner@example.com', companyName: 'Example', plan: [{ type: 'free', credits: state.brevo.credits, creditsType: 'sendLimit' }] });
  if (path === '/senders/domains' && req.method === 'POST') {
    state.brevo.domains[body.name] = { id: state.seq++, authenticated: false };
    return json({ id: state.brevo.domains[body.name].id, domain_name: body.name, message: 'Domain added' });
  }
  if ((r = /^\/senders\/domains\/([^/]+)\/authenticate$/.exec(path))) {
    const d = state.brevo.domains[decodeURIComponent(r[1])];
    if (d) d.authenticated = true;
    return json({ domain_name: r[1], message: 'Domain authenticated' });
  }
  if ((r = /^\/senders\/domains\/([^/]+)$/.exec(path))) {
    const name = decodeURIComponent(r[1]);
    const d = state.brevo.domains[name];
    if (!d) return json({ code: 'document_not_found', message: 'Domain does not exist' }, 404);
    return json({
      domain: name,
      verified: d.authenticated,
      authenticated: d.authenticated,
      dns_records: {
        dkim_record: { type: 'TXT', value: 'k=rsa;p=MIGfMA0brevo', host_name: 'mail._domainkey', status: d.authenticated },
        brevo_code: { type: 'TXT', value: 'brevo-code:abc123', host_name: '@', status: d.authenticated },
        dmarc_record: { type: 'TXT', value: 'v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com', host_name: '_dmarc', status: true },
      },
    });
  }
  if (path === '/smtp/email' && req.method === 'POST') {
    state.brevo.emails.push(body);
    return json({ messageId: `<${crypto.randomUUID()}@smtp-relay.mailin.fr>` }, 201);
  }
  if (path === '/webhooks' && req.method === 'POST') return json({ id: state.seq++ }, 201);
  return json({ message: `No fake for ${req.method} ${path}` }, 404);
}

function mailjet(state: FakeState, req: Request, path: string, body: any): Response {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Basic ')) return json({ ErrorMessage: 'Unauthorized' }, 401);
  let r: RegExpExecArray | null;
  if (path === '/v3/REST/myprofile') return json({ Count: 1, Data: [{ Email: 'owner@example.com', CompanyName: 'Example' }] });
  if (path === '/v3/REST/sender' && req.method === 'POST') {
    const domain = String(body.Email).split('@')[1];
    state.mailjet.dns[domain] ??= { id: state.seq++ };
    return json({ Count: 1, Data: [{ ID: state.seq++, Email: body.Email, Status: 'Inactive' }] }, 201);
  }
  if (path.startsWith('/v3/REST/sender')) return json({ Count: 0, Data: [] });
  if (/^\/v3\/REST\/dns\/(\d+)\/check$/.test(path)) return json({ Count: 1, Data: [{ DKIMStatus: 'OK', SPFStatus: 'OK' }] });
  if ((r = /^\/v3\/REST\/dns\/([^/]+)$/.exec(path))) {
    const domain = decodeURIComponent(r[1]);
    const d = state.mailjet.dns[domain];
    if (!d) return json({ ErrorMessage: 'Object not found' }, 404);
    return json({
      Count: 1,
      Data: [
        {
          ID: d.id,
          Domain: domain,
          DKIMRecordName: `mailjet._domainkey.${domain}.`,
          DKIMRecordValue: 'k=rsa; p=MIGfMA0mailjet',
          DKIMStatus: 'Not checked',
          SPFRecordValue: 'v=spf1 include:spf.mailjet.com ~all',
          SPFStatus: 'Not checked',
          OwnerShipToken: 'mj-ownership-123',
          OwnerShipTokenRecordName: `mailjet._abc123.${domain}.`,
        },
      ],
    });
  }
  if (path === '/v3.1/send') {
    // Like the real API, headers that Mailjet sets itself or that have their own property are refused.
    const refused = Object.keys(body.Messages?.[0]?.Headers ?? {}).find((h) => /^(message-id|date|from|to|cc|bcc|subject|reply-to|list-id|x-mailer|user-agent)$/i.test(h));
    if (refused) {
      return json(
        {
          Messages: [
            {
              Status: 'error',
              Errors: [
                {
                  ErrorIdentifier: crypto.randomUUID(),
                  ErrorCode: 'send-0011',
                  StatusCode: 400,
                  ErrorMessage: 'Header cannot be customized using the "Headers" collection. Please use the dedicated property to set this header.',
                  ErrorRelatedTo: [`Headers["${refused}"]`],
                },
              ],
            },
          ],
        },
        400,
      );
    }
    state.mailjet.emails.push(body);
    return json({ Messages: [{ Status: 'success', To: [{ Email: 'x', MessageUUID: crypto.randomUUID(), MessageID: state.seq++ }] }] });
  }
  if (path === '/v3/REST/eventcallbackurl') return json({ Count: 1, Data: [{ ID: state.seq++ }] }, 201);
  return json({ ErrorMessage: `No fake for ${req.method} ${path}` }, 404);
}
