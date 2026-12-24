// The MCP endpoint for AI agents (issue #65): an Inbox API key's scopes decide the tools, and each
// tool call is an ordinary API request, with the same limits.
import { beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { API_WRITES_PER_USER } from '../../src/worker/auth/rate-limit';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, ORIGIN, setupInstance } from '../helpers/client';

async function rpc(key: string | null, body: unknown) {
  const h = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
  if (key) h.set('Authorization', `Bearer ${key}`);
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}/api/v1/mcp`, { method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body) }), env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let seq = 0;
const call = (key: string, name: string, args: Record<string, unknown> = {}) => rpc(key, { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } });
const parsed = (r: { body: { result: { content: { text: string }[] } } }) => JSON.parse(r.body.result.content[0].text);

describe('MCP endpoint', () => {
  let admin: Client;
  let fake: ReturnType<typeof useFakeApis>;
  beforeEach(async () => {
    fake = useFakeApis();
    admin = new Client();
    await setupInstance(admin);
    await admin.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });
  });
  const newKey = async (scopes: string[]) => (await admin.post('/api/account/api-keys', { password: 'correct horse battery', name: 'agent', scopes })).key as string;

  it('initializes, and lists only the tools the key may use', async () => {
    const key = await newKey(['read']);
    const init = await rpc(key, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'openinbox' } });
    expect((await rpc(key, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);

    const list = await rpc(key, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_mailboxes', 'list_conversations', 'search', 'read_conversation']);
    const all = await rpc(await newKey(['read', 'modify', 'send']), { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(all.body.result.tools.map((t: { name: string }) => t.name)).toContain('send_message');

    // A tool outside the key's scopes is refused, and nothing is sent.
    const send = await call(key, 'send_message', { from: 'admin@example.com', to: ['x@dest.test'], text: 'Hi' });
    expect(send.body.error.message).toMatch(/send permission/);
    expect(fake.state.resend.emails).toHaveLength(0);
  });

  it('reads, searches, changes and replies to mail through the API', async () => {
    const key = await newKey(['read', 'modify', 'send']);
    await deliver(email({ subject: 'Zebra invoice', body: 'Please pay the zebra invoice.', messageId: 'z1@dest.test' }), { from: 'ann@dest.test', to: 'admin@example.com' });

    const boxes = parsed(await call(key, 'list_mailboxes'));
    expect(boxes.mailboxes[0].address).toBe('admin@example.com');
    const inbox = parsed(await call(key, 'list_conversations', { view: 'inbox' }));
    expect(inbox.threads.map((t: { subject: string }) => t.subject)).toEqual(['Zebra invoice']);
    const found = parsed(await call(key, 'search', { query: 'zebra' }));
    expect(found.threads).toHaveLength(1);
    const thread = parsed(await call(key, 'read_conversation', { id: inbox.threads[0].id }));
    expect(thread.messages[0].text).toContain('zebra invoice');
    expect(thread.messages[0].html).toBeUndefined();

    const archived = parsed(await call(key, 'update_conversations', { threadIds: [inbox.threads[0].id], action: 'archive' }));
    expect(archived).toEqual({ ok: true, count: 1 });
    expect(parsed(await call(key, 'list_conversations')).threads).toHaveLength(0);
    // Deleting for good is not a tool action.
    const del = await call(key, 'update_conversations', { threadIds: [inbox.threads[0].id], action: 'delete' });
    expect(del.body.result.isError).toBe(true);

    const reply = await call(key, 'send_message', { from: 'admin@example.com', to: ['ann@dest.test'], subject: 'Re: Zebra invoice', text: 'Paid.', inReplyTo: thread.messages[0].id });
    expect(reply.body.result.isError).toBeUndefined();
    expect(fake.state.resend.emails).toHaveLength(1);
  });

  it('keeps the API limits and answers protocol errors', async () => {
    const key = await newKey(['read', 'modify']);
    await deliver(email({ subject: 'One' }), { from: 'ann@dest.test', to: 'admin@example.com' });
    const id = parsed(await call(key, 'list_conversations')).threads[0].id;
    // A tool call spends the same daily allowance as the API.
    expect(parsed(await call(key, 'update_conversations', { threadIds: [id], action: 'read' }))).toEqual({ ok: true, count: 1 });
    await env.DB.prepare("UPDATE auth_attempts SET count = ? WHERE key LIKE 'api:writes:%'").bind(API_WRITES_PER_USER.max).run();
    const refused = await call(key, 'update_conversations', { threadIds: [id], action: 'star' });
    expect(refused.body.result).toMatchObject({ isError: true });
    expect(refused.body.result.content[0].text).toMatch(/changes/);

    expect((await rpc(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await rpc(key, 'not json')).body.error.code).toBe(-32700);
    expect((await rpc(key, { jsonrpc: '2.0', id: 1, method: 'resources/list' })).body.error.code).toBe(-32601);
    expect((await call(key, 'no_such_tool')).body.error.code).toBe(-32602);
  });
});
