// New-mail alerts on phones connected by QR code (the OpenInbox mobile app). The phone registers an
// Expo push token (POST /api/v1/device/push); new mail landing in an inbox then sends the phones of
// that inbox's members an alert through Expo's push service, which hands it to Google's or Apple's.
//
// The alert says only that mail arrived and for which address. No sender, subject or text leaves
// the server: the app fetches the message itself, from this server, when the alert is tapped.
import type { Env } from '../env';
import type { AppSettings } from '../db/settings';
import { all, first, run } from '../db/db';
import { logError } from '../lib/log';

export const PUSH_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/;
const BATCH = 100;

// Null stops the alerts. A phone connected twice keeps one token, so it gets one alert per message.
export async function setPushToken(db: D1Database, keyId: number, userId: number, token: string | null): Promise<void> {
  if (token) await run(db, 'UPDATE api_keys SET push_token = NULL WHERE push_token = ? AND user_id = ? AND id != ?', token, userId, keyId);
  await run(db, 'UPDATE api_keys SET push_token = ? WHERE id = ?', token, keyId);
}

interface Ticket {
  status: 'ok' | 'error';
  message?: string;
  details?: { error?: string };
}

// Sends the alerts for a message that arrived in `mailboxId`. Returns how many Expo accepted.
export async function pushNewMail(env: Env, settings: AppSettings, mailboxId: number, threadId: number): Promise<number> {
  const devices = await all<{ id: number; user_id: number; push_token: string }>(
    env.DB,
    `SELECT k.id, k.user_id, k.push_token FROM api_keys k
       JOIN mailbox_members mm ON mm.user_id = k.user_id AND mm.mailbox_id = ?
       JOIN users u ON u.id = k.user_id
      WHERE k.kind = 'device' AND k.push_token IS NOT NULL AND u.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > ?)`,
    mailboxId,
    Date.now(),
  );
  if (!devices.length) return 0;
  const box = await first<{ address: string }>(env.DB, 'SELECT address FROM mailboxes WHERE id = ?', mailboxId);
  let accepted = 0;
  for (let i = 0; i < devices.length; i += BATCH) {
    const batch = devices.slice(i, i + BATCH);
    const messages = batch.map((d) => ({
      to: d.push_token,
      title: 'New mail',
      body: box ? `To ${box.address}` : undefined,
      sound: 'default',
      priority: 'high',
      channelId: 'mail',
      // What the app needs to open the conversation on the right account.
      data: { kind: 'mail', threadId, mailboxId, userId: d.user_id, server: settings.appUrl },
    }));
    const res = await fetch(`${env.EXPO_PUSH_BASE || 'https://exp.host'}/--/api/v2/push/send`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(messages),
    });
    if (!res.ok) {
      logError('device_push.failed', new Error(`Expo answered ${res.status}`), { devices: batch.length });
      continue;
    }
    const tickets = ((await res.json()) as { data?: Ticket[] }).data ?? [];
    for (const [n, t] of tickets.entries()) {
      if (t.status === 'ok') accepted++;
      // The app was uninstalled or its notifications reset: stop sending to it.
      else if (t.details?.error === 'DeviceNotRegistered') await run(env.DB, 'UPDATE api_keys SET push_token = NULL WHERE id = ?', batch[n].id);
      else logError('device_push.rejected', new Error(t.message ?? 'Expo refused the alert'), { key: batch[n].id });
    }
  }
  return accepted;
}
