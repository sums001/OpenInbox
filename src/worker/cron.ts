// Background jobs. The minute trigger stays cheap (indexed "is anything due?" queries); slower
// jobs run every 10 minutes or in the daily maintenance trigger.
import type { Env } from './env';
import { loadSettings } from './db/settings';
import { all } from './db/db';
import { processQueue } from './services/send';
import { wakeSnoozed } from './services/threads';
import { retryUnparsed } from './services/inbound';
import { reparseQueued } from './services/reparse';
import { refreshPendingDomains, upgradeWebhooks } from './services/providers';
import { importProviderSent } from './services/provider-sent';
import { cleanup, purgeOldTrash } from './services/retention';
import { checkDomainHealth } from './services/domains';
import { checkForUpdate } from './services/updates';
import { logError } from './lib/log';
import { refreshSenderLogos } from './services/sender-logos';
import { addNewZones, advancePendingDomains, pruneSkipped } from './services/auto-domains';

async function safely(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    logError(`cron.${name}`, e);
  }
}

export async function handleScheduled(controller: ScheduledController, env: Env): Promise<void> {
  const settings = await loadSettings(env.DB);
  if (!settings.setupCompletedAt) return;
  if (controller.cron === '17 3 * * *') {
    await safely('purge', () => purgeOldTrash(env));
    await safely('cleanup', () => cleanup(env));
    await safely('updates', () => checkForUpdate(env, true));
    await safely('domains-skipped', () => pruneSkipped(env.DB));
    const domains = await all<{ id: number }>(env.DB, "SELECT id FROM domains WHERE status != 'disabled' LIMIT 5");
    for (const d of domains) await safely('health', () => checkDomainHealth(env, settings, d.id));
    return;
  }
  await safely('queue', () => processQueue(env));
  await safely('snooze', () => wakeSnoozed(env.DB));
  const minute = new Date(controller.scheduledTime).getUTCMinutes();
  const logoMinute = minute % 10 === 5 && settings.senderLogos === 'on';
  // Mail other apps sent through a provider: up to 5 requests for the content, so not in the
  // minute the sender logos use.
  if (!logoMinute) await safely('provider-sent', () => importProviderSent(env));
  if (minute % 10 === 0) {
    await safely('unparsed', () => retryUnparsed(env));
    await safely('reparse', () => reparseQueued(env));
    await safely('domains', () => refreshPendingDomains(env));
    await safely('webhooks', () => upgradeWebhooks(env, settings));
  }
  // Up to 33 requests, so on their own minute: they share the free plan's 50 subrequests per
  // invocation only with the send queue, not with the 10-minute jobs above.
  if (logoMinute) await safely('sender-logos', () => refreshSenderLogos(env));
  // Domains, on minutes of their own for the same reason: once an hour, zones new in the Cloudflare
  // accounts are added; every other free minute, a few setup steps of domains still being set up.
  if (minute % 10 === 0 || minute % 10 === 5) return;
  if (minute === 33) {
    if (settings.autoDomains === 'on') await safely('domains-new', () => addNewZones(env, settings));
  } else {
    await safely('domains-setup', () => advancePendingDomains(env, settings));
  }
}
