// JMAP server integration tests (RFC 8620/8621): admin gating, Basic/Bearer app password auth,
// credential isolation, separate & unified account modes, Mailbox/Thread/Email/Identity/Submission,
// blobs (D1 upload fallback + download), and lightweight state sync.
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, MAX_OBJECTS_IN_GET, MAX_OBJECTS_IN_SET, MAX_SIZE_REQUEST } from '../../src/worker/jmap/types';
import { resetJmapAuthFailures } from '../../src/worker/auth/jmap';
import { cleanup } from '../../src/worker/services/retention';
import { API_WRITES_PER_USER } from '../../src/worker/auth/rate-limit';
import { RAW_D1_MAX_BYTES } from '../../src/shared/constants';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, ORIGIN, setupInstance } from '../helpers/client';

const USING = [CAP_CORE, CAP_MAIL, CAP_SUBMISSION];
const PASSWORD = 'correct horse battery';

const basicHeader = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

async function jmapFetch(path: string, auth: string | null, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (auth) headers.set('Authorization', auth);
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function jmapSession(auth: string | null, path = '/.well-known/jmap') {
  const res = await jmapFetch(path, auth);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

async function jmapCall(auth: string | null, methodCalls: [string, Record<string, unknown>, string][], using = USING) {
  const res = await jmapFetch('/api/jmap', auth, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ using, methodCalls }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

function rawWithAttachment(to: string, subject: string, bodyText: string, filename = 'hello.txt', content = 'hello world') {
  return [
    'From: Ann Sender <ann@dest.test>',
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@dest.test>`,
    'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=dest.test; dmarc=pass header.from=dest.test; spf=pass smtp.mailfrom=ann@dest.test',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    bodyText,
    '--b1',
    `Content-Type: text/plain; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(content).toString('base64'),
    '--b1--',
    '',
  ].join('\n');
}

describe('JMAP server', () => {
  let admin: Client;
  let fake: ReturnType<typeof useFakeApis>;
  let domainId: number;
  let adminBoxId: number;
  let supportBoxId: number;

  beforeEach(async () => {
    resetJmapAuthFailures();
    fake = useFakeApis();
    admin = new Client();
    await setupInstance(admin);
    await admin.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });

    const boxes = await admin.get('/api/admin/mailboxes');
    domainId = boxes[0].domainId;
    adminBoxId = boxes[0].id;
    const ownerRow = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('admin@example.com').first<{ id: number }>();
    const created = await admin.post('/api/admin/mailboxes', {
      localPart: 'support',
      domainId,
      displayName: 'Support Team',
      kind: 'shared',
      members: [{ userId: ownerRow!.id, canSend: true }],
    });
    supportBoxId = created.id;
  });

  const enableJmap = () => admin.patch('/api/admin/settings', { jmap: 'on' });

  const newAppPass = async (opts: { name?: string; readOnly?: boolean; mode?: 'separate' | 'unified'; mailboxIds?: number[] | null } = {}) => {
    const res = await admin.post('/api/account/jmap-passwords', {
      password: PASSWORD,
      name: opts.name ?? 'Thunderbird',
      readOnly: opts.readOnly ?? false,
      mode: opts.mode ?? 'separate',
      mailboxIds: opts.mailboxIds ?? null,
    });
    return res as { id: number; password: string; prefix: string; mode: string; readOnly: boolean };
  };

  it('is gated behind the admin jmap setting (off by default)', async () => {
    const sessionBefore = await admin.get('/api/auth/session');
    expect(sessionBefore.jmap).toBe('off');

    expect((await jmapSession(null)).status).toBe(404);
    expect((await jmapCall(null, [['Core/echo', { hi: true }, 'c1']])).status).toBe(404);
    expect((await admin.request('POST', '/api/account/jmap-passwords', { password: PASSWORD, name: 'x' })).status).toBe(403);

    await enableJmap();
    const sessionAfter = await admin.get('/api/auth/session');
    expect(sessionAfter.jmap).toBe('on');

    const unauth = await jmapSession(null);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toMatch(/^Basic /);
  });

  it('enforces app password auth (Basic + Bearer) and isolates from login passwords and API keys', async () => {
    await enableJmap();
    const appPass = await newAppPass({ mode: 'separate' });
    const apiKey = (await admin.post('/api/account/api-keys', { password: PASSWORD, name: 'script', scopes: ['read'] })).key as string;

    // Basic auth with user email works.
    const okEmail = await jmapSession(basicHeader('admin@example.com', appPass.password));
    expect(okEmail.status).toBe(200);
    expect(okEmail.body.primaryAccounts[CAP_MAIL]).toBe(String(adminBoxId));

    // Basic auth with secondary mailbox address works and selects it as primaryAccount + username.
    const okSupport = await jmapSession(basicHeader('support@example.com', appPass.password));
    expect(okSupport.status).toBe(200);
    expect(okSupport.body.primaryAccounts[CAP_MAIL]).toBe(String(supportBoxId));
    expect(okSupport.body.username).toBe('support@example.com');

    // Bearer auth scoped to a single secondary mailbox also reports that mailbox as username.
    const supportOnlyPass = await newAppPass({ name: 'Support only', mailboxIds: [supportBoxId] });
    const okSupportBearer = await jmapSession(`Bearer ${supportOnlyPass.password}`);
    expect(okSupportBearer.status).toBe(200);
    expect(okSupportBearer.body.primaryAccounts[CAP_MAIL]).toBe(String(supportBoxId));
    expect(okSupportBearer.body.username).toBe('support@example.com');
    await admin.del(`/api/account/jmap-passwords/${supportOnlyPass.id}`);

    // Bearer auth works.
    const okBearer = await jmapSession(`Bearer ${appPass.password}`);
    expect(okBearer.status).toBe(200);
    expect(okBearer.body.username).toBe('admin@example.com');

    // Wrong Basic username rejected.
    expect((await jmapSession(basicHeader('stranger@example.com', appPass.password))).status).toBe(401);

    // Main login password rejected on JMAP.
    expect((await jmapSession(basicHeader('admin@example.com', PASSWORD))).status).toBe(401);

    // Regular oik_ API key rejected on JMAP.
    expect((await jmapSession(`Bearer ${apiKey}`)).status).toBe(401);
    expect((await jmapSession(basicHeader('admin@example.com', apiKey))).status).toBe(401);

    // JMAP oij_ app password rejected on Inbox API (/api/v1/*).
    const v1Res = await jmapFetch('/api/v1/me', `Bearer ${appPass.password}`);
    expect(v1Res.status).toBe(401);

    // Listing & deleting app passwords works.
    const list = await admin.get('/api/account/jmap-passwords');
    expect(list).toHaveLength(1);
    expect(list[0].prefix).toBe(appPass.prefix);
    expect(list[0].password).toBeUndefined();
    await admin.del(`/api/account/jmap-passwords/${appPass.id}`);
    expect((await jmapSession(`Bearer ${appPass.password}`)).status).toBe(401);
  });

  it('supports separate mode: Mailbox/*, labels, Thread/get, Email/query (FTS5), Email/get, Email/set, Email/import, and state sync', async () => {
    await enableJmap();
    const appPass = await newAppPass({ mode: 'separate' });
    const auth = basicHeader('admin@example.com', appPass.password);
    const accountId = String(adminBoxId);

    await deliver(rawWithAttachment('admin@example.com', 'Quarterly Invoice', 'Please review the zebra invoice.'), { from: 'ann@dest.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Hello world', body: 'Just saying hi.' }), { from: 'bob@dest.test', to: 'admin@example.com' });

    // Core/echo + Mailbox/get + initial state.
    const init = await jmapCall(auth, [
      ['Core/echo', { ping: 1 }, 'e1'],
      ['Mailbox/get', { accountId }, 'm1'],
    ]);
    expect(init.status).toBe(200);
    expect(init.body.methodResponses[0]).toEqual(['Core/echo', { ping: 1 }, 'e1']);
    const mbList = init.body.methodResponses[1][1].list as { id: string; role: string | null; totalEmails: number; unreadEmails: number }[];
    const state0 = init.body.methodResponses[1][1].state as string;
    expect(mbList.find((m) => m.id === 'mb:inbox')).toMatchObject({ role: 'inbox', totalEmails: 2, unreadEmails: 2 });

    // Unchanged state returns empty changes.
    const unchanged = await jmapCall(auth, [
      ['Mailbox/changes', { accountId, sinceState: state0 }, 'mc1'],
      ['Email/changes', { accountId, sinceState: state0 }, 'ec1'],
      ['Thread/changes', { accountId, sinceState: state0 }, 'tc1'],
      ['Identity/changes', { accountId, sinceState: state0 }, 'ic1'],
    ]);
    for (const resp of unchanged.body.methodResponses) {
      expect(resp[1]).toMatchObject({ oldState: state0, newState: state0, created: [], updated: [], destroyed: [] });
    }

    // Create, rename, and query custom label.
    const labelCreate = await jmapCall(auth, [
      ['Mailbox/set', { accountId, create: { l1: { name: 'Receipts' } } }, 'ls1'],
    ]);
    const labelId = labelCreate.body.methodResponses[0][1].created.l1.id as string;
    expect(labelId).toMatch(/^lbl:/);

    const labelRename = await jmapCall(auth, [
      ['Mailbox/set', { accountId, update: { [labelId]: { name: 'Invoices' } } }, 'ls2'],
    ]);
    expect(labelRename.body.methodResponses[0][1].updated[labelId]).toBeNull();

    // After mutation, old state returns cannotCalculateChanges.
    const stale = await jmapCall(auth, [['Mailbox/changes', { accountId, sinceState: state0 }, 'mc2']]);
    expect(stale.body.methodResponses[0][0]).toBe('error');
    expect(stale.body.methodResponses[0][1].type).toBe('cannotCalculateChanges');

    // FTS5 search + pipelined Email/get via result reference.
    const q = await jmapCall(auth, [
      ['Email/query', { accountId, filter: { text: 'zebra' }, calculateTotal: true }, 'q1'],
      [
        'Email/get',
        {
          accountId,
          '#ids': { resultOf: 'q1', name: 'Email/query', path: '/ids' },
          properties: ['id', 'threadId', 'subject', 'keywords', 'mailboxIds', 'attachments', 'bodyValues', 'textBody', 'header:Subject'],
          fetchTextBodyValues: true,
        },
        'g1',
      ],
      [
        'Thread/get',
        {
          accountId,
          '#ids': { resultOf: 'g1', name: 'Email/get', path: '/list/*/threadId' },
        },
        't1',
      ],
    ]);
    expect(q.body.methodResponses[0][1].total).toBe(1);
    const msg = q.body.methodResponses[1][1].list[0];
    expect(msg.subject).toBe('Quarterly Invoice');
    expect(msg['header:Subject']).toBe('Quarterly Invoice');
    expect(msg.bodyValues.text.value).toContain('zebra invoice');
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0].name).toBe('hello.txt');
    expect(q.body.methodResponses[2][1].list[0].emailIds).toEqual([msg.id]);

    // Email/set: mark read, flag, label, move to archive.
    const upd = await jmapCall(auth, [
      [
        'Email/set',
        {
          accountId,
          update: {
            [msg.id]: {
              'keywords/$seen': true,
              'keywords/$flagged': true,
              'mailboxIds/mb:inbox': null,
              'mailboxIds/mb:archive': true,
              [`mailboxIds/${labelId}`]: true,
            },
          },
        },
        'u1',
      ],
      ['Email/get', { accountId, ids: [msg.id], properties: ['keywords', 'mailboxIds'] }, 'g2'],
    ]);
    expect(upd.body.methodResponses[0][1].updated[msg.id]).toBeNull();
    expect(upd.body.methodResponses[1][1].list[0].keywords).toMatchObject({ $seen: true, $flagged: true });
    expect(upd.body.methodResponses[1][1].list[0].mailboxIds).toEqual({ 'mb:archive': true, [labelId]: true });

    // Deleting a non-empty label refuses when onDestroyRemoveEmails is false, succeeds when true.
    const delFail = await jmapCall(auth, [['Mailbox/set', { accountId, destroy: [labelId], onDestroyRemoveEmails: false }, 'd1']]);
    expect(delFail.body.methodResponses[0][1].notDestroyed[labelId].type).toBe('mailboxHasEmail');
    const delOk = await jmapCall(auth, [['Mailbox/set', { accountId, destroy: [labelId], onDestroyRemoveEmails: true }, 'd2']]);
    expect(delOk.body.methodResponses[0][1].destroyed).toEqual([labelId]);

    // Email/import via upload endpoint (D1 fallback).
    const rawEml = email({ subject: 'Imported Note', body: 'Imported via JMAP.', messageId: 'imp1@dest.test' });
    const ulRes = await jmapFetch(`/api/jmap/upload/${accountId}`, auth, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822' },
      body: rawEml,
    });
    expect(ulRes.status).toBe(201);
    const ul = await ulRes.json() as { blobId: string };
    const imp = await jmapCall(auth, [
      ['Email/import', { accountId, emails: { i1: { blobId: ul.blobId, mailboxIds: { 'mb:inbox': true }, keywords: { $seen: true } } } }, 'im1'],
    ]);
    expect(imp.body.methodResponses[0][1].created.i1.id).toBeTruthy();
  });

  it('supports unified mode: per-inbox folders, cross-inbox Send As identities, pipelined send, and scheduled cancel', async () => {
    await enableJmap();
    const appPass = await newAppPass({ mode: 'unified' });
    const auth = `Bearer ${appPass.password}`;

    const session = await jmapSession(auth);
    expect(session.status).toBe(200);
    expect(Object.keys(session.body.accounts)).toEqual(['unified']);
    expect(session.body.primaryAccounts[CAP_MAIL]).toBe('unified');

    await deliver(email({ subject: 'For Admin' }), { from: 'a@dest.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'For Support' }), { from: 'b@dest.test', to: 'support@example.com' });

    const info = await jmapCall(auth, [
      ['Mailbox/get', { accountId: 'unified' }, 'mb1'],
      ['Identity/get', { accountId: 'unified' }, 'id1'],
      ['Email/query', { accountId: 'unified', filter: { inMailbox: `inb:${supportBoxId}` } }, 'q1'],
    ]);
    const boxes = info.body.methodResponses[0][1].list as { id: string; parentId: string | null; name: string }[];
    expect(boxes.find((b) => b.id === 'inb:root')?.name).toBe('Inboxes');
    expect(boxes.find((b) => b.id === `inb:${adminBoxId}`)?.parentId).toBe('inb:root');
    expect(boxes.find((b) => b.id === `inb:${supportBoxId}`)?.name).toBe('support@example.com');

    const identities = info.body.methodResponses[1][1].list as { id: string; email: string }[];
    const supportIdent = identities.find((i) => i.email === 'support@example.com');
    expect(identities.map((i) => i.email)).toEqual(expect.arrayContaining(['admin@example.com', 'support@example.com']));
    expect(supportIdent).toBeTruthy();

    // Filtering by inb:<supportBoxId> returns only support's email.
    expect(info.body.methodResponses[2][1].ids).toHaveLength(1);

    // Upload an attachment (D1 fallback), compose draft from support@example.com (Send As), and submit with onSuccessUpdateEmail.
    const ulRes = await jmapFetch('/api/jmap/upload/unified', auth, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'attached notes',
    });
    expect(ulRes.status).toBe(201);
    const ul = await ulRes.json() as { blobId: string };

    const sendRes = await jmapCall(auth, [
      [
        'Email/set',
        {
          accountId: 'unified',
          create: {
            d1: {
              from: [{ name: 'Support', email: 'support@example.com' }],
              to: [{ name: 'Customer', email: 'cust@dest.test' }],
              subject: 'Ticket #42',
              textBody: [{ partId: 'p1', type: 'text/plain' }],
              bodyValues: { p1: { value: 'We got your message!' } },
              attachments: [{ blobId: ul.blobId, name: 'notes.txt', type: 'text/plain' }],
            },
          },
        },
        'e1',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: 'unified',
          create: {
            s1: { emailId: '#d1', identityId: supportIdent!.id },
          },
          onSuccessUpdateEmail: {
            '#s1': { 'mailboxIds/mb:drafts': null, 'mailboxIds/mb:sent': true, 'keywords/$draft': null, 'keywords/$flagged': true },
          },
        },
        's1',
      ],
    ]);
    const draftId = sendRes.body.methodResponses[0][1].created.d1.id as string;
    const subCreated = sendRes.body.methodResponses[1][1].created.s1;
    expect(subCreated.undoStatus).toBe('final');
    // Implicit Email/set emitted by onSuccessUpdateEmail.
    expect(sendRes.body.methodResponses[2][0]).toBe('Email/set');
    expect(sendRes.body.methodResponses[2][1].updated[draftId]).toBeNull();
    expect(fake.state.resend.emails).toHaveLength(1);
    expect(fake.state.resend.emails[0].from).toContain('support@example.com');

    // Scheduled send + cancel via EmailSubmission/set destroy.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const sched = await jmapCall(auth, [
      [
        'Email/set',
        {
          accountId: 'unified',
          create: {
            d2: {
              from: [{ email: 'support@example.com' }],
              to: [{ email: 'cust@dest.test' }],
              subject: 'Scheduled Follow-up',
              textBody: [{ partId: 'p1', type: 'text/plain' }],
              bodyValues: { p1: { value: 'Later.' } },
            },
          },
        },
        'e2',
      ],
      [
        'EmailSubmission/set',
        { accountId: 'unified', create: { s2: { emailId: '#d2', identityId: supportIdent!.id, sendAt: future } } },
        's2',
      ],
    ]);
    const sub2 = sched.body.methodResponses[1][1].created.s2;
    expect(sub2.undoStatus).toBe('pending');
    const cancel = await jmapCall(auth, [
      ['EmailSubmission/set', { accountId: 'unified', destroy: [sub2.id] }, 's3'],
    ]);
    expect(cancel.body.methodResponses[0][1].destroyed).toEqual([sub2.id]);
  });

  it('enforces blob download isolation and read-only app passwords', async () => {
    await enableJmap();
    const adminPass = await newAppPass({ readOnly: true, mailboxIds: [adminBoxId] });
    const auth = `Bearer ${adminPass.password}`;

    await deliver(rawWithAttachment('admin@example.com', 'Admin Doc', 'Admin body.', 'doc.txt', 'secret-doc'), { from: 'a@dest.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Support Secret', body: 'Hidden.' }), { from: 'b@dest.test', to: 'support@example.com' });

    const supportMsg = await env.DB.prepare('SELECT id FROM messages WHERE mailbox_id = ? LIMIT 1').bind(supportBoxId).first<{ id: number }>();

    // Reading works.
    const q = await jmapCall(auth, [
      ['Email/query', { accountId: String(adminBoxId) }, 'q1'],
      ['Email/get', { accountId: String(adminBoxId), '#ids': { resultOf: 'q1', name: 'Email/query', path: '/ids' }, properties: ['id', 'blobId', 'attachments'] }, 'g1'],
    ]);
    const msg = q.body.methodResponses[1][1].list[0];
    const attBlobId = msg.attachments[0].blobId as string;

    // Downloading own attachment & part & raw eml works.
    const attDl = await jmapFetch(`/api/jmap/download/${adminBoxId}/${attBlobId}/doc.txt`, auth);
    expect(attDl.status).toBe(200);
    expect(await attDl.text()).toBe('secret-doc');

    const partDl = await jmapFetch(`/api/jmap/download/${adminBoxId}/part:${msg.id}:text/body.txt`, auth);
    expect(partDl.status).toBe(200);
    expect(await partDl.text()).toContain('Admin body.');

    const rawDl = await jmapFetch(`/api/jmap/download/${adminBoxId}/${msg.blobId}/msg.eml`, auth);
    expect(rawDl.status).toBe(200);
    expect(await rawDl.text()).toContain('Admin Doc');

    // Cross-account blob download denied.
    expect((await jmapFetch(`/api/jmap/download/${adminBoxId}/msg:${supportMsg!.id}/s.eml`, auth)).status).toBe(404);
    expect((await jmapFetch(`/api/jmap/download/${supportBoxId}/msg:${supportMsg!.id}/s.eml`, auth)).status).toBe(404);

    // Read-only password rejects all mutations & uploads.
    const mutations = await jmapCall(auth, [
      ['Mailbox/set', { accountId: String(adminBoxId), create: { l: { name: 'Nope' } } }, 'm1'],
      ['Email/set', { accountId: String(adminBoxId), update: { [msg.id]: { 'keywords/$seen': true } } }, 'e1'],
      ['EmailSubmission/set', { accountId: String(adminBoxId), create: { s: { emailId: msg.id, identityId: '1' } } }, 's1'],
    ]);
    expect(mutations.body.methodResponses[0][1].type).toBe('accountReadOnly');
    expect(mutations.body.methodResponses[1][1].type).toBe('accountReadOnly');
    expect(mutations.body.methodResponses[2][1].type).toBe('forbidden');

    const ulDenied = await jmapFetch(`/api/jmap/upload/${adminBoxId}`, auth, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'nope',
    });
    expect(ulDenied.status).toBe(403);
  });

  it('enforces CORS headers on errors and blob downloads, guards malformed filenames, and throttles failed auth', async () => {
    await enableJmap();
    const appPass = await newAppPass({ mode: 'separate' });
    const auth = `Bearer ${appPass.password}`;

    // 401 includes CORS and exposes WWW-Authenticate.
    const unauth = await jmapSession(null);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('access-control-allow-origin')).toBe('*');
    expect(unauth.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');

    // 400 malformed JSON includes CORS.
    const badJson = await jmapFetch('/api/jmap', auth, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(badJson.headers.get('access-control-allow-origin')).toBe('*');

    // 404 blob not found includes CORS.
    const missingBlob = await jmapFetch(`/api/jmap/download/${adminBoxId}/msg:999999/a.eml`, auth);
    expect(missingBlob.status).toBe(404);
    expect(missingBlob.headers.get('access-control-allow-origin')).toBe('*');

    // Malformed percent-encoding in filename returns 400 (not 500) with CORS.
    const badName = await jmapFetch(`/api/jmap/download/${adminBoxId}/msg:1/%ZZbad`, auth);
    expect(badName.status).toBe(400);
    expect(badName.headers.get('access-control-allow-origin')).toBe('*');

    // 200 blob download includes CORS.
    await deliver(email({ subject: 'CORS Check', body: 'ok' }), { from: 'a@dest.test', to: 'admin@example.com' });
    const msgRow = await env.DB.prepare('SELECT id FROM messages WHERE mailbox_id = ? LIMIT 1').bind(adminBoxId).first<{ id: number }>();
    const dlOk = await jmapFetch(`/api/jmap/download/${adminBoxId}/part:${msgRow!.id}:text/body.txt`, auth);
    expect(dlOk.status).toBe(200);
    expect(dlOk.headers.get('access-control-allow-origin')).toBe('*');

    // Disallowed method on /.well-known/jmap returns 405.
    const postWellKnown = await jmapFetch('/.well-known/jmap', auth, { method: 'POST' });
    expect(postWellKnown.status).toBe(405);
    expect(postWellKnown.headers.get('allow')).toContain('GET');

    // Failed-auth per-IP throttle returns 429 with Retry-After and CORS.
    for (let i = 0; i < 20; i++) {
      const fail = await jmapSession('Bearer oij_invalid_secret_123456789012');
      expect(fail.status).toBe(401);
    }
    const throttled = await jmapSession('Bearer oij_invalid_secret_123456789012');
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).toBeTruthy();
    expect(throttled.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('aborts oversized chunked uploads and requests with 413, cleans up orphaned d1uploads, and enforces upload quotas and scoping', async () => {
    await enableJmap();
    const passA = await newAppPass({ name: 'Key A', mode: 'separate' });
    const passB = await newAppPass({ name: 'Key B', mode: 'separate', mailboxIds: [supportBoxId] });
    const authA = `Bearer ${passA.password}`;
    const authB = `Bearer ${passB.password}`;

    // Chunked upload without Content-Length exceeding RAW_D1_MAX_BYTES returns 413 with CORS.
    const bigStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const chunk = new Uint8Array(250_000);
        for (let i = 0; i < 5; i++) ctrl.enqueue(chunk);
        ctrl.close();
      },
    });
    const bigRes = await jmapFetch(`/api/jmap/upload/${adminBoxId}`, authA, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bigStream,
      duplex: 'half',
    } as RequestInit);
    expect(bigRes.status).toBe(413);
    expect(bigRes.headers.get('access-control-allow-origin')).toBe('*');

    // Oversized POST /api/jmap returns 413 with CORS.
    const hugeBody = '{"a":"' + 'x'.repeat(MAX_SIZE_REQUEST + 10) + '"}';
    const hugeRpc = await jmapFetch('/api/jmap', authA, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    expect(hugeRpc.status).toBe(413);
    expect(hugeRpc.headers.get('access-control-allow-origin')).toBe('*');

    // Upload a blob with Key A for adminBoxId.
    const ulRes = await jmapFetch(`/api/jmap/upload/${adminBoxId}`, authA, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'private-blob-a',
    });
    expect(ulRes.status).toBe(201);
    const ul = (await ulRes.json()) as { blobId: string };
    const rawUploadId = ul.blobId.slice(4);
    expect(rawUploadId.length).toBeGreaterThan(10);

    // Key A can download its own upload; Key B and another account cannot.
    expect((await jmapFetch(`/api/jmap/download/${adminBoxId}/${ul.blobId}/f.txt`, authA)).status).toBe(200);
    expect((await jmapFetch(`/api/jmap/download/${supportBoxId}/${ul.blobId}/f.txt`, authA)).status).toBe(404);
    expect((await jmapFetch(`/api/jmap/download/${supportBoxId}/${ul.blobId}/f.txt`, authB)).status).toBe(404);

    // Key B cannot attach or import Key A's upload.
    const attachDenied = await jmapCall(authB, [
      [
        'Email/set',
        {
          accountId: String(supportBoxId),
          create: {
            d1: {
              from: [{ email: 'support@example.com' }],
              to: [{ email: 'x@dest.test' }],
              subject: 'Steal',
              textBody: [{ partId: 'p1', type: 'text/plain' }],
              bodyValues: { p1: { value: 'hi' } },
              attachments: [{ blobId: ul.blobId, name: 'stolen.txt', type: 'text/plain' }],
            },
          },
        },
        'e1',
      ],
    ]);
    expect(attachDenied.body.methodResponses[0][1].notCreated.d1.type).toBe('blobNotFound');

    const importDenied = await jmapCall(authB, [
      ['Email/import', { accountId: String(supportBoxId), emails: { i1: { blobId: ul.blobId, mailboxIds: { 'mb:inbox': true } } } }, 'im1'],
    ]);
    expect(importDenied.body.methodResponses[0][1].notCreated.i1.type).toBe('notFound');

    // Orphan cleanup deletes d1uploads/ from BOTH raw_messages and uploads.
    await env.DB.prepare('UPDATE uploads SET created_at = ? WHERE id = ?').bind(Date.now() - 2 * 86_400_000, rawUploadId).run();
    const rawKey = `d1uploads/${rawUploadId}`;
    expect(await env.DB.prepare('SELECT 1 FROM raw_messages WHERE key = ?').bind(rawKey).first()).toBeTruthy();
    await cleanup(env);
    expect(await env.DB.prepare('SELECT 1 FROM uploads WHERE id = ?').bind(rawUploadId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM raw_messages WHERE key = ?').bind(rawKey).first()).toBeNull();

    // Daily write quota is enforced on uploadBlob.
    await env.DB.prepare("UPDATE auth_attempts SET count = ? WHERE key LIKE 'api:writes:%'").bind(API_WRITES_PER_USER.max).run();
    const quotaFail = await jmapFetch(`/api/jmap/upload/${adminBoxId}`, authA, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'x'.repeat(Math.min(100, RAW_D1_MAX_BYTES)),
    });
    expect(quotaFail.status).toBe(429);
  });

  it('enforces RFC 8620/8621 contracts, caps, reply mailbox preservation, Trash restore, and shared mailbox permissions', async () => {
    await enableJmap();
    const ownerRow = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('admin@example.com').first<{ id: number }>();

    // Create a read-only shared mailbox (canSend = false).
    const roBox = await admin.post('/api/admin/mailboxes', {
      localPart: 'readonly',
      domainId,
      displayName: 'Read Only Box',
      kind: 'shared',
      members: [{ userId: ownerRow!.id, canSend: false }],
    });
    const roPass = await newAppPass({ name: 'RO Box', mailboxIds: [roBox.id] });
    const roAuth = `Bearer ${roPass.password}`;

    // CAP_SUBMISSION omitted for read-only shared mailbox.
    const roSession = await jmapSession(roAuth);
    expect(roSession.body.accounts[String(roBox.id)].accountCapabilities[CAP_SUBMISSION]).toBeUndefined();
    expect(roSession.body.primaryAccounts[CAP_SUBMISSION]).toBeUndefined();

    // Creating a draft in a canSend=false mailbox is forbidden.
    const roDraft = await jmapCall(roAuth, [
      ['Email/set', { accountId: String(roBox.id), create: { d1: { to: [{ email: 'x@dest.test' }], subject: 'Nope' } } }, 'd1'],
    ]);
    expect(roDraft.body.methodResponses[0][1].notCreated.d1.type).toBe('forbidden');

    const appPass = await newAppPass({ mode: 'separate' });
    const auth = `Bearer ${appPass.password}`;
    const accountId = String(adminBoxId);

    // Missing capability in `using` returns unknownMethod.
    const noCap = await jmapCall(auth, [['Email/get', { accountId, ids: [] }, 'g1']], [CAP_CORE]);
    expect(noCap.body.methodResponses[0][0]).toBe('error');
    expect(noCap.body.methodResponses[0][1].type).toBe('unknownMethod');

    // maxObjectsInGet and maxObjectsInSet enforced.
    const tooManyGet = await jmapCall(auth, [
      ['Email/get', { accountId, ids: Array.from({ length: MAX_OBJECTS_IN_GET + 1 }, (_, i) => String(i + 1)) }, 'g2'],
    ]);
    expect(tooManyGet.body.methodResponses[0][1].type).toBe('requestTooLarge');

    const tooManyDestroy = await jmapCall(auth, [
      ['Email/set', { accountId, destroy: Array.from({ length: MAX_OBJECTS_IN_SET + 1 }, (_, i) => String(i + 1)) }, 's1'],
    ]);
    expect(tooManyDestroy.body.methodResponses[0][1].type).toBe('requestTooLarge');

    // Missing/non-string sinceState returns invalidArguments.
    const badSince = await jmapCall(auth, [['Email/changes', { accountId }, 'c1']]);
    expect(badSince.body.methodResponses[0][1].type).toBe('invalidArguments');

    // Deeply nested filter rejected.
    let nested: Record<string, unknown> = { subject: 'hi' };
    for (let i = 0; i < 12; i++) nested = { operator: 'AND', conditions: [nested] };
    const deepQ = await jmapCall(auth, [['Email/query', { accountId, filter: nested }, 'qdeep']]);
    expect(deepQ.body.methodResponses[0][1].type).toBe('invalidArguments');

    // Deliver a message with HTML + text + attachment + quoted comma From header.
    await deliver(
      [
        'From: "Doe, John" <john@dest.test>',
        'To: b@dest.test',
        'Subject: Thread Subject',
        `Date: ${new Date().toUTCString()}`,
        'Message-ID: <root-reply-1@dest.test>',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Original body',
        '--b1',
        'Content-Type: text/plain; name="a.txt"',
        'Content-Disposition: attachment; filename="a.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('att').toString('base64'),
        '--b1--',
        '',
      ].join('\n'),
      { from: 'john@dest.test', to: 'admin@example.com' },
    );
    await deliver(
      [
        'From: Ann <ann@dest.test>',
        'To: a@dest.test',
        'Subject: Sort First',
        `Date: ${new Date().toUTCString()}`,
        'Message-ID: <sort-a@dest.test>',
        '',
        'body',
      ].join('\n'),
      { from: 'ann@dest.test', to: 'admin@example.com' },
    );

    // Check multipart/* partId is null, quoted-comma asAddresses, and `to` sorting.
    const check = await jmapCall(auth, [
      ['Email/query', { accountId, sort: [{ property: 'to', isAscending: true }] }, 'qs'],
      [
        'Email/get',
        {
          accountId,
          '#ids': { resultOf: 'qs', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'bodyStructure', 'header:From:asAddresses'],
        },
        'ge',
      ],
    ]);
    const list = check.body.methodResponses[1][1].list as { id: string; subject: string; bodyStructure: { partId: string | null; type: string }; [k: string]: unknown }[];
    expect(list[0].subject).toBe('Sort First');
    const johnMsg = list[1];
    expect(johnMsg.bodyStructure.type).toBe('multipart/mixed');
    expect(johnMsg.bodyStructure.partId).toBeNull();
    expect(johnMsg['header:From:asAddresses']).toEqual([{ name: 'Doe, John', email: 'john@dest.test' }]);

    // Negative anchorOffset adjusts limit per RFC 8620 Section 5.5.
    const negAnchor = await jmapCall(auth, [
      ['Email/query', { accountId, sort: [{ property: 'to', isAscending: true }], anchor: list[0].id, anchorOffset: -1, limit: 2 }, 'qa'],
    ]);
    expect(negAnchor.body.methodResponses[0][1].position).toBe(0);
    expect(negAnchor.body.methodResponses[0][1].ids).toEqual([list[0].id]);

    // Email/set update rejects immutable property.
    const imm = await jmapCall(auth, [
      ['Email/set', { accountId, update: { [johnMsg.id]: { subject: 'Tampered' } } }, 'im'],
    ]);
    expect(imm.body.methodResponses[0][1].notUpdated[johnMsg.id].type).toBe('invalidProperties');

    // Create a label and apply it to johnMsg's thread.
    const lblRes = await jmapCall(auth, [['Mailbox/set', { accountId, create: { l1: { name: 'Important' } } }, 'l1']]);
    const lblId = lblRes.body.methodResponses[0][1].created.l1.id as string;
    await jmapCall(auth, [['Email/set', { accountId, update: { [johnMsg.id]: { [`mailboxIds/${lblId}`]: true } } }, 'tag']]);

    // Reply in Inbox thread with FULL replacement mailboxIds: { 'mb:sent': true } in onSuccessUpdateEmail.
    // Must preserve Inbox folder and thread label.
    const identRes = await jmapCall(auth, [['Identity/get', { accountId }, 'id1']]);
    const identId = identRes.body.methodResponses[0][1].list[0].id as string;
    const replyRes = await jmapCall(auth, [
      [
        'Email/set',
        {
          accountId,
          create: {
            r1: {
              from: [{ email: 'admin@example.com' }],
              to: [{ email: 'john@dest.test' }],
              inReplyTo: ['root-reply-1@dest.test'],
              subject: 'Re: Thread Subject',
              textBody: [{ partId: 'p1', type: 'text/plain' }],
              bodyValues: { p1: { value: 'Reply text' } },
            },
          },
        },
        'er',
      ],
      [
        'EmailSubmission/set',
        {
          accountId,
          create: { s1: { emailId: '#r1', identityId: identId } },
          onSuccessUpdateEmail: { '#s1': { mailboxIds: { 'mb:sent': true } } },
        },
        'sr',
      ],
      ['Email/get', { accountId, ids: [johnMsg.id], properties: ['mailboxIds'] }, 'chk'],
    ]);
    expect(replyRes.body.methodResponses[1][1].created.s1.undoStatus).toBe('final');
    const afterMailboxIds = replyRes.body.methodResponses[3][1].list[0].mailboxIds as Record<string, boolean>;
    expect(afterMailboxIds['mb:inbox']).toBe(true);
    expect(afterMailboxIds[lblId]).toBe(true);

    // Move Trash -> Inbox via mailboxIds/mb:inbox: true (without clearing mb:trash first).
    await jmapCall(auth, [
      ['Email/set', { accountId, update: { [list[0].id]: { 'mailboxIds/mb:inbox': null, 'mailboxIds/mb:trash': true } } }, 'tr'],
      ['Email/set', { accountId, update: { [list[0].id]: { 'mailboxIds/mb:inbox': true } } }, 'in'],
    ]);
    const restored = await jmapCall(auth, [
      ['Email/get', { accountId, ids: [list[0].id], properties: ['mailboxIds'] }, 'rc'],
    ]);
    expect(restored.body.methodResponses[0][1].list[0].mailboxIds).toEqual({ 'mb:inbox': true });
  });

  it('stores app passwords in jmap_passwords, cascades upload scopes on revoke, and revokes on password reset and owner recovery', async () => {
    await enableJmap();
    const apiKeysBefore = (await env.DB.prepare('SELECT COUNT(*) AS n FROM api_keys').first<{ n: number }>())?.n ?? 0;

    // App password is stored only in jmap_passwords, never api_keys.
    const passA = await newAppPass({ name: 'Cascade Test', mode: 'separate' });
    const apiKeysAfter = (await env.DB.prepare('SELECT COUNT(*) AS n FROM api_keys').first<{ n: number }>())?.n ?? 0;
    expect(apiKeysAfter).toBe(apiKeysBefore);
    expect(await env.DB.prepare('SELECT id FROM jmap_passwords WHERE id = ?').bind(passA.id).first()).toBeTruthy();

    // Upload creates a matching row in jmap_upload_scopes; revoking the password cascades it.
    const ulRes = await jmapFetch(`/api/jmap/upload/${adminBoxId}`, `Bearer ${passA.password}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'scoped-upload',
    });
    expect(ulRes.status).toBe(201);
    const { blobId } = (await ulRes.json()) as { blobId: string };
    const uploadId = blobId.slice(4);
    expect(await env.DB.prepare('SELECT upload_id FROM jmap_upload_scopes WHERE upload_id = ? AND password_id = ?').bind(uploadId, passA.id).first()).toBeTruthy();

    await admin.del(`/api/account/jmap-passwords/${passA.id}`);
    expect(await env.DB.prepare('SELECT upload_id FROM jmap_upload_scopes WHERE upload_id = ?').bind(uploadId).first()).toBeNull();
    // The underlying upload row stays eligible for retention cleanup.
    expect(await env.DB.prepare('SELECT id FROM uploads WHERE id = ?').bind(uploadId).first()).toBeTruthy();

    // Admin password reset revokes the user's active JMAP app passwords.
    const memberUser = await admin.post('/api/admin/users', {
      name: 'Bob Member',
      email: 'bob@example.com',
      role: 'member',
      mailboxIds: [supportBoxId],
    });
    const bobClient = new Client();
    await bobClient.get('/api/auth/session');
    await bobClient.post('/api/auth/login', { email: 'bob@example.com', password: memberUser.password });
    await bobClient.post('/api/account/password', { current: memberUser.password, next: 'bob new strong pass' });
    const bobPass = (await bobClient.post('/api/account/jmap-passwords', {
      password: 'bob new strong pass',
      name: 'Bob Phone',
      mode: 'separate',
    })) as { id: number; password: string };
    expect((await jmapSession(`Bearer ${bobPass.password}`)).status).toBe(200);

    await admin.post(`/api/admin/users/${memberUser.id}/reset-password`);
    expect(await env.DB.prepare('SELECT id FROM jmap_passwords WHERE id = ?').bind(bobPass.id).first()).toBeNull();
    expect((await jmapSession(`Bearer ${bobPass.password}`)).status).toBe(401);

    // Owner recovery revokes the owner's active JMAP app passwords.
    const ownerPass = await newAppPass({ name: 'Owner Phone', mode: 'separate' });
    expect((await jmapSession(`Bearer ${ownerPass.password}`)).status).toBe(200);
    const recoverRes = await admin.request('POST', '/api/auth/recover', {
      email: 'admin@example.com',
      setupKey: env.ENCRYPTION_KEY,
      newPassword: 'recovered owner password',
    });
    expect(recoverRes.status).toBe(200);
    expect(await env.DB.prepare('SELECT id FROM jmap_passwords WHERE id = ?').bind(ownerPass.id).first()).toBeNull();
    expect((await jmapSession(`Bearer ${ownerPass.password}`)).status).toBe(401);
  });
});
