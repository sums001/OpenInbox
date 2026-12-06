import { describe, expect, it } from 'vitest';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, setupInstance } from '../helpers/client';

type Thread = { id: number; subject: string };

// D1 allows at most 5 terms in a compound SELECT. With more than 5 inboxes, "All inboxes" used to
// fail with a 500 (the list showed nothing) while the unread counts still worked.
describe('All inboxes with more than 5 inboxes', () => {
  it('lists and counts every view across 9 inboxes, newest first', async () => {
    useFakeApis();
    const admin = new Client();
    await setupInstance(admin);
    const [adminBox] = await admin.get('/api/admin/mailboxes');
    const [me] = await admin.get('/api/admin/users');
    const names = ['dev', 'jobs', 'newsletter', 'personal', 'security', 'shop', 'support', 'hello'];
    for (const lp of names) await admin.post('/api/admin/mailboxes', { localPart: lp, domainId: adminBox.domainId, members: [{ userId: me.id, canSend: true }] });

    // One email per inbox (9), delivered in order, so the newest is the last one.
    const order = ['admin', ...names];
    for (const [i, to] of order.entries()) {
      await deliver(email({ subject: `Mail ${i} to ${to}`, messageId: `m${i}@s.test` }), { from: 'ann@sender.test', to: `${to}@example.com` });
      await new Promise((r) => setTimeout(r, 2));
    }
    const expected = order.map((to, i) => `Mail ${i} to ${to}`).reverse();

    const res = await admin.request('GET', '/api/threads?mailbox=all&view=inbox');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { threads: Thread[] }).threads.map((t) => t.subject)).toEqual(expected);

    // Every other view also works across all 9 inboxes.
    for (const view of ['starred', 'snoozed', 'sent', 'drafts', 'scheduled', 'archive', 'allmail', 'spam', 'trash']) {
      expect((await admin.request('GET', `/api/threads?mailbox=all&view=${view}`)).status, view).toBe(200);
    }

    // "Select all" count works too.
    const count = await admin.request('GET', '/api/threads/count?mailbox=all&view=inbox');
    expect(count.status).toBe(200);
    expect(await count.json()).toEqual({ count: 9, capped: false });
  });
});
