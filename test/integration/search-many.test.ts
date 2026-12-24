import { describe, expect, it } from 'vitest';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, setupInstance } from '../helpers/client';

type Thread = { id: number; subject: string };

// D1 allows at most 100 bound parameters per query. Search collects up to 200 matching threads
// and then loaded them with one `id IN (...)`, so a word found in more than 100 conversations
// made search fail with a 500.
describe('Search with more than 100 matching conversations', () => {
  it('returns the newest page of results', async () => {
    useFakeApis();
    const admin = new Client();
    await setupInstance(admin);
    const total = 120;
    for (let i = 0; i < total; i++) {
      await deliver(email({ subject: `Weekly report ${i}`, body: 'quarterly numbers inside', messageId: `r${i}@s.test` }), { from: 'ann@sender.test', to: 'admin@example.com' });
    }

    const res = await admin.request('GET', '/api/search?q=quarterly');
    expect(res.status).toBe(200);
    const threads = ((await res.json()) as { threads: Thread[] }).threads;
    expect(threads.length).toBeGreaterThan(0);
    expect(threads.length).toBeLessThanOrEqual(total);
    expect(threads[0].subject).toBe(`Weekly report ${total - 1}`);

    // With filters too (they add their own parameters to the same query).
    const filtered = await admin.request('GET', '/api/search?q=quarterly%20from:ann%20is:unread');
    expect(filtered.status).toBe(200);
    expect(((await filtered.json()) as { threads: Thread[] }).threads[0].subject).toBe(`Weekly report ${total - 1}`);
  });
});
