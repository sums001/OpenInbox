// Resolves the authenticated JMAP app password's accessible OpenInbox mailboxes into either
// separate JMAP accounts (one per mailbox) or a single unified JMAP account.
import type { Context } from 'hono';
import type { AppBindings } from '../types';
import { currentJmapKey, jmapKeyMailboxes } from '../auth/jmap';
import { currentUser } from '../auth/middleware';
import { all, placeholders } from '../db/db';
import { JmapMethodError } from './types';

export interface JmapMailboxInfo {
  id: number;
  address: string;
  displayName: string;
  kind: 'personal' | 'shared';
  signature: string;
  state: number;
  canSend: boolean;
}

export interface JmapAccount {
  id: string;
  mode: 'separate' | 'unified';
  name: string;
  isPersonal: boolean;
  canModify: boolean;
  canSend: boolean;
  mailboxes: JmapMailboxInfo[];
  primaryMailboxId: number;
  state: string;
}

export function chunkIds<T>(items: T[], size = 90): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function stateOf(mailboxes: JmapMailboxInfo[], mode: 'separate' | 'unified'): string {
  if (mode === 'separate') return String(mailboxes[0]?.state ?? 0);
  return [...mailboxes]
    .sort((a, b) => a.id - b.id)
    .map((m) => `${m.id}:${m.state}`)
    .join(',');
}

export async function loadJmapAccounts(c: Context<AppBindings>): Promise<{ accounts: JmapAccount[]; primaryAccountId: string }> {
  const user = currentUser(c);
  const key = currentJmapKey(c);
  const mode = key.mode === 'unified' ? 'unified' : 'separate';
  const access = await jmapKeyMailboxes(c);
  if (!access.length) return { accounts: [], primaryAccountId: '' };

  const ids = access.map((a) => a.mailboxId);
  const rows: { id: number; address: string; display_name: string; kind: 'personal' | 'shared'; signature: string; state: number }[] = [];
  for (const chunk of chunkIds(ids)) {
    rows.push(
      ...(await all<{ id: number; address: string; display_name: string; kind: 'personal' | 'shared'; signature: string; state: number }>(
        c.env.DB,
        `SELECT id, address, display_name, kind, signature, state FROM mailboxes WHERE id IN (${placeholders(chunk.length)}) ORDER BY address`,
        ...chunk,
      )),
    );
  }
  rows.sort((a, b) => a.address.localeCompare(b.address));

  const mailboxes: JmapMailboxInfo[] = rows.map((r) => ({
    id: r.id,
    address: r.address,
    displayName: r.display_name,
    kind: r.kind,
    signature: r.signature,
    state: r.state,
    canSend: access.find((a) => a.mailboxId === r.id)?.canSend ?? false,
  }));

  // Pick the primary mailbox: Basic-auth login address -> user's own email -> first mailbox.
  let primaryMailboxId = mailboxes[0].id;
  const preferredAddresses = [key.loginAddress, user.email.toLowerCase()].filter((x): x is string => !!x);
  for (const pref of preferredAddresses) {
    const direct = mailboxes.find((m) => m.address.toLowerCase() === pref);
    if (direct) {
      primaryMailboxId = direct.id;
      break;
    }
    const addrChunks = chunkIds(mailboxes.map((m) => m.id));
    let matched: number | null = null;
    for (const chunk of addrChunks) {
      const hit = await all<{ mailbox_id: number }>(
        c.env.DB,
        `SELECT mailbox_id FROM addresses WHERE address = ? AND mailbox_id IN (${placeholders(chunk.length)}) LIMIT 1`,
        pref,
        ...chunk,
      );
      if (hit[0]) {
        matched = hit[0].mailbox_id;
        break;
      }
    }
    if (matched !== null) {
      primaryMailboxId = matched;
      break;
    }
  }

  const canModify = key.scopes.includes('modify');
  const keyCanSend = key.scopes.includes('send');

  if (mode === 'unified') {
    const account: JmapAccount = {
      id: 'unified',
      mode: 'unified',
      name: mailboxes.length === 1 ? mailboxes[0].address : user.email,
      isPersonal: mailboxes.every((m) => m.kind === 'personal'),
      canModify,
      canSend: keyCanSend && mailboxes.some((m) => m.canSend),
      mailboxes,
      primaryMailboxId,
      state: stateOf(mailboxes, 'unified'),
    };
    return { accounts: [account], primaryAccountId: 'unified' };
  }

  const accounts: JmapAccount[] = mailboxes.map((mb) => ({
    id: String(mb.id),
    mode: 'separate',
    name: mb.address,
    isPersonal: mb.kind === 'personal',
    canModify,
    canSend: keyCanSend && mb.canSend,
    mailboxes: [mb],
    primaryMailboxId: mb.id,
    state: stateOf([mb], 'separate'),
  }));
  return { accounts, primaryAccountId: String(primaryMailboxId) };
}

export async function requireAccount(c: Context<AppBindings>, accountId: unknown): Promise<JmapAccount> {
  if (typeof accountId !== 'string' || !accountId) {
    throw new JmapMethodError('accountNotFound', 'Missing or invalid accountId.');
  }
  const { accounts } = await loadJmapAccounts(c);
  const account = accounts.find((a) => a.id === accountId);
  if (!account) throw new JmapMethodError('accountNotFound', `Account "${accountId}" not found.`);
  return account;
}

export function isMultiInboxUnified(account: JmapAccount): boolean {
  return account.mode === 'unified' && account.mailboxes.length > 1;
}

export function mailboxIdsSql(account: JmapAccount): number[] {
  return account.mailboxes.map((m) => m.id);
}

export function isMailboxAllowed(account: JmapAccount, mailboxId: number): boolean {
  return account.mailboxes.some((m) => m.id === mailboxId);
}
