// A domain is "not receiving" only when receiving is broken. A sending provider refusing the domain
// (a plan's domain limit, say) is a sending problem: the domain still receives, and the admin pages
// point to it on the Domains page, not to Mail flow.
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { useFakeApis } from '../helpers/fake';
import { Client, setupInstance } from '../helpers/client';

describe('domain health', () => {
  let admin: Client;
  let fake: ReturnType<typeof useFakeApis>;
  let domainId: number;

  beforeEach(async () => {
    fake = useFakeApis();
    admin = new Client();
    ({ domainId } = await setupInstance(admin));
  });

  const domain = async () => (await admin.get('/api/admin/domains')).find((d: { id: number }) => d.id === domainId);

  it('keeps receiving when a sending provider refuses the domain, and counts it as a sending problem', async () => {
    const { id } = await admin.post('/api/admin/providers', { type: 'mailjet', config: { apiKey: 'mj-key', apiSecret: 'mj-secret' } });
    await env.DB.prepare("UPDATE provider_domains SET status = 'failed', last_error = 'You have reached the domain limit of your plan.' WHERE provider_id = ? AND domain_id = ?")
      .bind(id, domainId)
      .run();

    const health = await admin.post(`/api/admin/domains/${domainId}/check`, {});
    expect(health.items.find((i: { key: string }) => i.key === 'provider:mailjet')).toMatchObject({ status: 'error', detail: 'You have reached the domain limit of your plan.' });
    expect((await domain()).status).toBe('active');
    const { problems } = await admin.get('/api/admin/overview');
    expect(problems).toMatchObject({ domainErrors: 0, domainSendingErrors: 1 });
  });

  it('is not receiving when Email Routing is off', async () => {
    const zoneId = (await env.DB.prepare('SELECT zone_id FROM domains WHERE id = ?').bind(domainId).first<{ zone_id: string }>())!.zone_id;
    fake.state.routing[zoneId] = { enabled: false, status: 'unconfigured' };
    await admin.post(`/api/admin/domains/${domainId}/check`, {});
    expect((await domain()).status).toBe('error');
    expect((await admin.get('/api/admin/overview')).problems).toMatchObject({ domainErrors: 1, domainSendingErrors: 0 });
  });
});
