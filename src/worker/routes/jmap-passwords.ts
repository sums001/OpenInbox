// JMAP app passwords (/api/account/jmap-passwords).
// Stored in the dedicated jmap_passwords table so they stay isolated from core api_keys.
import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types';
import { jmapPasswordSchema } from '../../shared/schemas';
import { body } from '../lib/validate';
import { all, first, run } from '../db/db';
import { clientIp, currentUser } from '../auth/middleware';
import { accessibleMailboxes } from '../auth/access';
import { newJmapPassword } from '../auth/jmap';
import { verifyPassword } from '../lib/password';
import { badRequest, forbidden, HttpError, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { audit } from '../services/audit';
import type { UserRow } from '../services/users';

const MAX_JMAP_PASSWORDS = 20;

export const jmapPasswords = new Hono<AppBindings>();

// Re-authentication check for creating long-lived JMAP credentials.
// Mirrors /api/account/api-keys so future OAuth or passkey re-auth drops into this helper cleanly.
async function verifyJmapPasswordReauth(c: Context<AppBindings>, userId: number, password: string): Promise<void> {
  const row = await first<UserRow>(c.env.DB, 'SELECT * FROM users WHERE id = ?', userId);
  if (!row || !(await verifyPassword(password, row.password_hash))) {
    throw new HttpError(400, 'wrong_password', 'Your password is not correct.');
  }
}

jmapPasswords.get('/', async (c) => {
  const user = currentUser(c);
  const rows = await all<{
    id: number;
    name: string;
    prefix: string;
    scopes: string;
    mailbox_ids: string | null;
    mode: string;
    created_at: number;
    expires_at: number | null;
    last_used_at: number | null;
    last_used_ip: string | null;
  }>(
    c.env.DB,
    'SELECT id, name, prefix, scopes, mailbox_ids, mode, created_at, expires_at, last_used_at, last_used_ip FROM jmap_passwords WHERE user_id = ? ORDER BY created_at DESC',
    user.id,
  );
  return c.json(
    rows.map((r) => {
      const scopes = parseJson<string[]>(r.scopes, []);
      return {
        id: r.id,
        name: r.name,
        prefix: r.prefix,
        scopes,
        readOnly: !scopes.includes('modify') && !scopes.includes('send'),
        mailboxIds: parseJson<number[] | null>(r.mailbox_ids, null),
        mode: r.mode === 'unified' ? 'unified' : 'separate',
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        lastUsedAt: r.last_used_at,
        lastUsedIp: r.last_used_ip,
      };
    }),
  );
});

jmapPasswords.post('/', async (c) => {
  if (c.get('settings').jmap !== 'on') throw forbidden('JMAP is disabled by your administrator.');
  const user = currentUser(c);
  const input = await body(c, jmapPasswordSchema);
  await verifyJmapPasswordReauth(c, user.id, input.password);
  const count = await first<{ n: number }>(c.env.DB, 'SELECT COUNT(*) AS n FROM jmap_passwords WHERE user_id = ?', user.id);
  if ((count?.n ?? 0) >= MAX_JMAP_PASSWORDS) throw badRequest(`You can have at most ${MAX_JMAP_PASSWORDS} app passwords. Delete one you no longer use.`);
  let mailboxIds: number[] | null = null;
  if (input.mailboxIds?.length) {
    const own = (await accessibleMailboxes(c.env.DB, user)).map((a) => a.mailboxId);
    mailboxIds = [...new Set(input.mailboxIds)];
    if (mailboxIds.some((id) => !own.includes(id))) throw badRequest('You can only limit an app password to mailboxes you are a member of.');
  }
  const scopes = input.readOnly ? ['read'] : ['read', 'modify', 'send'];
  const mode = mailboxIds && mailboxIds.length === 1 ? 'separate' : input.mode;
  const { password, prefix, hash } = await newJmapPassword();
  const id = newId();
  const now = Date.now();
  const expiresAt = input.expiresInDays ? now + input.expiresInDays * 86_400_000 : null;
  await run(
    c.env.DB,
    'INSERT INTO jmap_passwords (id, user_id, name, prefix, key_hash, scopes, mailbox_ids, mode, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    user.id,
    input.name,
    prefix,
    hash,
    JSON.stringify(scopes),
    mailboxIds ? JSON.stringify(mailboxIds) : null,
    mode,
    now,
    expiresAt,
  );
  await audit(c.env.DB, {
    userId: user.id,
    action: 'account.jmap_password_created',
    target: prefix,
    details: { name: input.name, readOnly: input.readOnly, mode, mailboxIds },
    ip: clientIp(c),
  });
  return c.json({ id, password, name: input.name, prefix, scopes, readOnly: input.readOnly, mailboxIds, mode, createdAt: now, expiresAt, lastUsedAt: null, lastUsedIp: null });
});

jmapPasswords.delete('/:id', async (c) => {
  const user = currentUser(c);
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw notFound('App password not found.');
  const key = await first<{ prefix: string }>(c.env.DB, 'SELECT prefix FROM jmap_passwords WHERE id = ? AND user_id = ?', id, user.id);
  if (!key) throw notFound('App password not found.');
  await run(c.env.DB, 'DELETE FROM jmap_passwords WHERE id = ? AND user_id = ?', id, user.id);
  await audit(c.env.DB, { userId: user.id, action: 'account.jmap_password_deleted', target: key.prefix, ip: clientIp(c) });
  return c.json({ ok: true });
});
