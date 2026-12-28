// Admin API for mailing lists (mounted under /api/admin/lists, so admins only; see app.ts).
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { body, intParam } from '../lib/validate';
import { listPatchSchema, listSchema } from '../../shared/schemas';
import { loadSettings } from '../db/settings';
import { clientIp, currentUser } from '../auth/middleware';
import { audit } from '../services/audit';
import { createList, deleteList, getList, listLists, updateList } from '../services/lists';

export const lists = new Hono<AppBindings>();

lists.get('/', async (c) => c.json(await listLists(c.env, await loadSettings(c.env.DB))));

lists.post('/', async (c) => {
  const input = await body(c, listSchema);
  const created = await createList(c.env, await loadSettings(c.env.DB), input);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'list.created', target: created.address, ip: clientIp(c) });
  return c.json(created);
});

lists.patch('/:id', async (c) => {
  const id = intParam(c, 'id');
  const input = await body(c, listPatchSchema);
  await updateList(c.env, await loadSettings(c.env.DB), id, input);
  const list = await getList(c.env.DB, id);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'list.updated', target: list.address, ip: clientIp(c) });
  return c.json({ ok: true });
});

lists.delete('/:id', async (c) => {
  const list = await deleteList(c.env.DB, intParam(c, 'id'));
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'list.deleted', target: list.address, ip: clientIp(c) });
  return c.json({ ok: true });
});
