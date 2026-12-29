// JMAP server integration tests (RFC 8620/8621): admin gating, Basic/Bearer app password auth,
// credential isolation, separate & unified account modes, Mailbox/Thread/Email/Identity/Submission,
// blobs (D1 upload fallback + download), and lightweight state sync.
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION } from '../../src/worker/jmap/types';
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
});
