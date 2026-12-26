// Cross-domain internal user sharing for calendars.
// Resolves collaborators by exact email match across all domains in the same D1 database without
// exposing a user directory to non-admins.
import { all, first, isUniqueViolation, run } from '../db/db';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { getCalendarAccess } from './calendars';

export interface CalendarShareDto {
  id: number;
  userId: number;
  email: string;
  name: string;
  permission: 'read' | 'write';
  createdAt: number;
}

interface ResolvedUser {
  id: number;
  email: string;
  name: string;
  status: 'active' | 'disabled';
}

async function resolveUserByEmail(db: D1Database, rawEmail: string): Promise<ResolvedUser> {
  const email = rawEmail.trim().toLowerCase();
  const direct = await first<ResolvedUser>(
    db,
    'SELECT id, email, name, status FROM users WHERE email = ? COLLATE NOCASE LIMIT 1',
    email,
  );
  if (direct) {
    if (direct.status !== 'active') {
      throw notFound('No active user with that email address exists on this OpenInbox instance.');
    }
    return direct;
  }

  // Fallback: match a personal mailbox address (including aliases across domains) owned by exactly one active user.
  const viaMailbox = await all<ResolvedUser>(
    db,
    `SELECT DISTINCT u.id, u.email, u.name, u.status
     FROM addresses a
     JOIN mailboxes m ON m.id = a.mailbox_id
     JOIN mailbox_members mm ON mm.mailbox_id = m.id
     JOIN users u ON u.id = mm.user_id
     WHERE a.address = ? COLLATE NOCASE AND m.kind = 'personal' AND u.status = 'active'
     LIMIT 2`,
    email,
  );
  if (viaMailbox.length === 1) return viaMailbox[0];
  throw notFound('No active user with that email address exists on this OpenInbox instance.');
}

export async function listShares(db: D1Database, actorId: number, calendarId: number): Promise<CalendarShareDto[]> {
  const { role } = await getCalendarAccess(db, actorId, calendarId);
  if (role !== 'owner') throw forbidden('Only the calendar owner can view collaborators.');
  const rows = await all<{
    id: number;
    shared_with_user_id: number;
    email: string;
    name: string;
    permission: 'read' | 'write';
    created_at: number;
  }>(
    db,
    `SELECT s.id, s.shared_with_user_id, u.email, u.name, s.permission, s.created_at
     FROM calendar_shares s
     JOIN users u ON u.id = s.shared_with_user_id
     WHERE s.calendar_id = ?
     ORDER BY s.created_at ASC`,
    calendarId,
  );
  return rows.map((r) => ({
    id: r.id,
    userId: r.shared_with_user_id,
    email: r.email,
    name: r.name,
    permission: r.permission,
    createdAt: r.created_at,
  }));
}

export async function addShare(
  db: D1Database,
  actorId: number,
  calendarId: number,
  input: { email: string; permission: 'read' | 'write' },
): Promise<CalendarShareDto> {
  const { role } = await getCalendarAccess(db, actorId, calendarId);
  if (role !== 'owner') throw forbidden('Only the calendar owner can share this calendar.');

  const target = await resolveUserByEmail(db, input.email);
  if (target.id === actorId) throw badRequest('You cannot share a calendar with yourself.');

  const id = newId();
  const now = Date.now();
  try {
    await run(
      db,
      `INSERT INTO calendar_shares (id, calendar_id, shared_with_user_id, permission, color_override, is_visible, created_at)
       VALUES (?, ?, ?, ?, NULL, 1, ?)`,
      id,
      calendarId,
      target.id,
      input.permission,
      now,
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('This calendar is already shared with that user.');
    throw e;
  }

  return {
    id,
    userId: target.id,
    email: target.email,
    name: target.name,
    permission: input.permission,
    createdAt: now,
  };
}

export async function updateShare(
  db: D1Database,
  actorId: number,
  calendarId: number,
  input: { shareId?: number; permission?: 'read' | 'write'; isVisible?: boolean; colorOverride?: string | null },
): Promise<{ ok: true }> {
  const { calendar, role } = await getCalendarAccess(db, actorId, calendarId);

  if (calendar.owner_user_id === actorId) {
    if (!input.shareId || !input.permission) {
      throw badRequest('Specify the shareId and new permission.');
    }
    const res = await run(
      db,
      'UPDATE calendar_shares SET permission = ? WHERE id = ? AND calendar_id = ?',
      input.permission,
      input.shareId,
      calendarId,
    );
    if (!res.meta.changes) throw notFound('Share entry not found.');
    return { ok: true };
  }

  // Recipient updating their own view settings (visibility / color override).
  if (role === 'read' || role === 'write') {
    if (input.permission !== undefined) {
      throw forbidden('Only the calendar owner can change permissions.');
    }
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (input.isVisible !== undefined) {
      sets.push('is_visible = ?');
      params.push(input.isVisible ? 1 : 0);
    }
    if (input.colorOverride !== undefined) {
      sets.push('color_override = ?');
      params.push(input.colorOverride);
    }
    if (sets.length === 0) return { ok: true };
    await run(
      db,
      `UPDATE calendar_shares SET ${sets.join(', ')} WHERE calendar_id = ? AND shared_with_user_id = ?`,
      ...params,
      calendarId,
      actorId,
    );
    return { ok: true };
  }

  throw forbidden();
}

export async function removeShare(db: D1Database, actorId: number, calendarId: number, shareId?: number): Promise<void> {
  const { calendar } = await getCalendarAccess(db, actorId, calendarId);
  if (calendar.owner_user_id === actorId) {
    if (!shareId) throw badRequest('Specify the shareId to remove.');
    const res = await run(db, 'DELETE FROM calendar_shares WHERE id = ? AND calendar_id = ?', shareId, calendarId);
    if (!res.meta.changes) throw notFound('Share entry not found.');
    return;
  }
  // Recipient leaves/removes the shared calendar from their view without deleting the owner's calendar.
  await run(db, 'DELETE FROM calendar_shares WHERE calendar_id = ? AND shared_with_user_id = ?', calendarId, actorId);
}
