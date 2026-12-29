// JMAP Thread/* methods (RFC 8621 Section 3).
import type { Context } from 'hono';
import type { AppBindings } from '../types';
import { all, placeholders } from '../db/db';
import { chunkIds, mailboxIdsSql, requireAccount } from './accounts';
import { asStringArray, JmapMethodError, MAX_OBJECTS_IN_GET, type JsonObject } from './types';

export async function handleThreadGet(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  const reqIds = asStringArray(args.ids);
  if (reqIds === null) {
    throw new JmapMethodError('requestTooLarge', 'Specify ids explicitly for Thread/get.');
  }
  if (reqIds.length > MAX_OBJECTS_IN_GET) {
    throw new JmapMethodError('requestTooLarge', `At most ${MAX_OBJECTS_IN_GET} ids may be requested at once.`);
  }
  const boxIds = mailboxIdsSql(account);
  if (!reqIds.length || !boxIds.length) {
    return { accountId: account.id, state: account.state, list: [], notFound: reqIds };
  }

  const numericIds = reqIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0);
  const byThread = new Map<number, string[]>();

  for (const tChunk of chunkIds(numericIds, 80)) {
    for (const bChunk of chunkIds(boxIds, 15)) {
      const rows = await all<{ id: number; thread_id: number }>(
        c.env.DB,
        `SELECT id, thread_id FROM messages
          WHERE thread_id IN (${placeholders(tChunk.length)})
            AND mailbox_id IN (${placeholders(bChunk.length)})
          ORDER BY CASE WHEN direction = 'in' THEN created_at ELSE sent_at END, id`,
        ...tChunk,
        ...bChunk,
      );
      for (const r of rows) {
        const list = byThread.get(r.thread_id) ?? [];
        list.push(String(r.id));
        byThread.set(r.thread_id, list);
      }
    }
  }

  const list: JsonObject[] = [];
  const notFound: string[] = [];
  for (const id of reqIds) {
    const n = Number(id);
    const emailIds = byThread.get(n);
    if (emailIds) list.push({ id, emailIds });
    else notFound.push(id);
  }
  return { accountId: account.id, state: account.state, list, notFound };
}

export async function handleThreadChanges(c: Context<AppBindings>, args: JsonObject): Promise<JsonObject> {
  const account = await requireAccount(c, args.accountId);
  if (typeof args.sinceState !== 'string') {
    throw new JmapMethodError('invalidArguments', 'sinceState must be a string.');
  }
  if (args.sinceState === account.state) {
    return {
      accountId: account.id,
      oldState: account.state,
      newState: account.state,
      hasMoreChanges: false,
      created: [],
      updated: [],
      destroyed: [],
    };
  }
  throw new JmapMethodError('cannotCalculateChanges');
}
