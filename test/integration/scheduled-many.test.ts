import { describe, expect, it } from 'vitest';
import { useFakeApis } from '../helpers/fake';
import { Client, setupInstance } from '../helpers/client';

type Thread = { id: number; subject: string };

// D1 allows at most 100 bound parameters per query. The Scheduled view collects up to 200
// conversations, so with more than 100 scheduled sends it must not bind each id.
describe('Scheduled view with more than 100 scheduled sends', () => {
  it('lists them all', async () => {
    useFakeApis();
    const admin = new Client();
    await setupInstance(admin);
    await admin.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });
    const [box] = await admin.get('/api/admin/mailboxes');
    const total = 110;
    for (let i = 0; i < total; i++) {
      const draft = await admin.post('/api/drafts', { mailboxId: box.id, from: 'admin@example.com', to: [{ name: '', address: `x${i}@dest.test` }], subject: `Later ${i}`, html: '<p>Hi</p>' });
      expect((await admin.post(`/api/drafts/${draft.id}/send`, { sendAt: Date.now() + 3_600_000 })).status).toBe('scheduled');
    }

    // Page through it: every send exactly once, newest first.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await admin.request('GET', `/api/threads?mailbox=all&view=scheduled${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as { threads: Thread[]; nextCursor: string | null };
      seen.push(...page.threads.map((t) => t.subject));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(seen[0]).toBe(`Later ${total - 1}`);
  });
});
