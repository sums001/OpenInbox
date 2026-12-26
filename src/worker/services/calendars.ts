// Owned and shared calendars CRUD and access control.
import { all, first, run } from '../db/db';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { ensureDefaultCalendar } from './calendar-provision';

export type CalendarRole = 'owner' | 'write' | 'read';

export interface CalendarRow {
  id: number;
  owner_user_id: number;
  name: string;
  description: string;
  color: string;
  is_default: number;
  is_visible: number;
  ics_share_token: string | null;
  ics_share_enabled: number;
  created_at: number;
  updated_at: number;
}

export interface CalendarDto {
  id: number;
  ownerUserId: number;
  ownerEmail: string;
  ownerName: string;
  isOwner: boolean;
  permission: CalendarRole;
  name: string;
  description: string;
  color: string;
  colorOverride: string | null;
  isDefault: boolean;
  isVisible: boolean;
  icsShareEnabled: boolean;
  icsShareToken: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CalendarSubscriptionDto {
  id: number;
  name: string;
  url: string;
  color: string;
  isVisible: boolean;
  lastSyncedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

interface CalendarJoinRow extends CalendarRow {
  owner_email: string;
  owner_name: string;
  share_permission: 'read' | 'write' | null;
  share_color: string | null;
  share_visible: number | null;
}

function toDto(row: CalendarJoinRow, userId: number): CalendarDto {
  const isOwner = row.owner_user_id === userId;
  const permission: CalendarRole = isOwner ? 'owner' : (row.share_permission ?? 'read');
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    ownerEmail: row.owner_email,
    ownerName: row.owner_name,
    isOwner,
    permission,
    name: row.name,
    description: row.description,
    color: isOwner ? row.color : (row.share_color || row.color),
    colorOverride: isOwner ? null : row.share_color,
    isDefault: isOwner ? !!row.is_default : false,
    isVisible: isOwner ? !!row.is_visible : !!row.share_visible,
    icsShareEnabled: isOwner ? !!row.ics_share_enabled : false,
    icsShareToken: isOwner ? row.ics_share_token : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getCalendarAccess(
  db: D1Database,
  userId: number,
  calendarId: number,
): Promise<{ calendar: CalendarRow; role: CalendarRole; shareColor: string | null; shareVisible: number | null }> {
  const row = await first<CalendarRow & { share_permission: 'read' | 'write' | null; share_color: string | null; share_visible: number | null }>(
    db,
    `SELECT c.*, s.permission AS share_permission, s.color_override AS share_color, s.is_visible AS share_visible
     FROM calendars c
     LEFT JOIN calendar_shares s ON s.calendar_id = c.id AND s.shared_with_user_id = ?
     WHERE c.id = ? AND (c.owner_user_id = ? OR s.shared_with_user_id = ?)`,
    userId,
    calendarId,
    userId,
    userId,
  );
  if (!row) throw notFound('Calendar not found.');
  const role: CalendarRole = row.owner_user_id === userId ? 'owner' : (row.share_permission ?? 'read');
  return { calendar: row, role, shareColor: row.share_color, shareVisible: row.share_visible };
}

export async function getCalendarDtoForUser(db: D1Database, userId: number, calendarId: number): Promise<CalendarDto> {
  const row = await first<CalendarJoinRow>(
    db,
    `SELECT c.*, u.email AS owner_email, u.name AS owner_name,
            s.permission AS share_permission, s.color_override AS share_color, s.is_visible AS share_visible
     FROM calendars c
     JOIN users u ON u.id = c.owner_user_id
     LEFT JOIN calendar_shares s ON s.calendar_id = c.id AND s.shared_with_user_id = ?
     WHERE c.id = ? AND (c.owner_user_id = ? OR s.shared_with_user_id = ?)`,
    userId,
    calendarId,
    userId,
    userId,
  );
  if (!row) throw notFound('Calendar not found.');
  return toDto(row, userId);
}

export async function listCalendarsForUser(
  db: D1Database,
  userId: number,
): Promise<{ calendars: CalendarDto[]; subscriptions: CalendarSubscriptionDto[] }> {
  const [calRes, subRes] = await db.batch([
    db
      .prepare(
        `SELECT c.*, u.email AS owner_email, u.name AS owner_name,
                s.permission AS share_permission, s.color_override AS share_color, s.is_visible AS share_visible
         FROM calendars c
         JOIN users u ON u.id = c.owner_user_id
         LEFT JOIN calendar_shares s ON s.calendar_id = c.id AND s.shared_with_user_id = ?
         WHERE c.owner_user_id = ? OR s.shared_with_user_id = ?
         ORDER BY (c.owner_user_id = ?) DESC, c.is_default DESC, c.created_at ASC`,
      )
      .bind(userId, userId, userId, userId),
    db
      .prepare(
        `SELECT id, name, url, color, is_visible, last_synced_at, last_error, created_at, updated_at
         FROM calendar_subscriptions
         WHERE user_id = ?
         ORDER BY created_at ASC`,
      )
      .bind(userId),
  ]);
  const rows = (calRes.results ?? []) as CalendarJoinRow[];
  const subRows = (subRes.results ?? []) as {
    id: number;
    name: string;
    url: string;
    color: string;
    is_visible: number;
    last_synced_at: number | null;
    last_error: string | null;
    created_at: number;
    updated_at: number;
  }[];
  return {
    calendars: rows.map((r) => toDto(r, userId)),
    subscriptions: subRows.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      color: s.color,
      isVisible: !!s.is_visible,
      lastSyncedAt: s.last_synced_at,
      lastError: s.last_error,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    })),
  };
}

export async function createCalendar(
  db: D1Database,
  userId: number,
  input: { name: string; description: string; color: string; isDefault: boolean },
): Promise<CalendarDto> {
  await ensureDefaultCalendar(db, userId);
  const id = newId();
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  if (input.isDefault) {
    stmts.push(db.prepare('UPDATE calendars SET is_default = 0, updated_at = ? WHERE owner_user_id = ? AND is_default = 1').bind(now, userId));
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO calendars (id, owner_user_id, name, description, color, is_default, is_visible, ics_share_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
      )
      .bind(id, userId, input.name, input.description, input.color, input.isDefault ? 1 : 0, now, now),
  );
  await db.batch(stmts);
  return getCalendarDtoForUser(db, userId, id);
}

export async function updateCalendar(
  db: D1Database,
  userId: number,
  calendarId: number,
  patch: { name?: string; description?: string; color?: string; isDefault?: boolean; isVisible?: boolean },
): Promise<CalendarDto> {
  const { calendar, role } = await getCalendarAccess(db, userId, calendarId);
  const now = Date.now();

  if (role !== 'owner') {
    if (patch.name !== undefined || patch.description !== undefined || patch.isDefault !== undefined) {
      throw forbidden('Only the calendar owner can change these settings.');
    }
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.isVisible !== undefined) {
      sets.push('is_visible = ?');
      params.push(patch.isVisible ? 1 : 0);
    }
    if (patch.color !== undefined) {
      sets.push('color_override = ?');
      params.push(patch.color);
    }
    if (sets.length > 0) {
      await run(db, `UPDATE calendar_shares SET ${sets.join(', ')} WHERE calendar_id = ? AND shared_with_user_id = ?`, ...params, calendarId, userId);
    }
    return getCalendarDtoForUser(db, userId, calendarId);
  }

  if (patch.isDefault === false && calendar.is_default === 1) {
    throw badRequest('Set another calendar as default instead.');
  }

  const stmts: D1PreparedStatement[] = [];
  if (patch.isDefault === true) {
    stmts.push(
      db.prepare('UPDATE calendars SET is_default = 0, updated_at = ? WHERE owner_user_id = ? AND is_default = 1 AND id != ?').bind(now, userId, calendarId),
    );
  }
  stmts.push(
    db
      .prepare('UPDATE calendars SET name = ?, description = ?, color = ?, is_default = ?, is_visible = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?')
      .bind(
        patch.name ?? calendar.name,
        patch.description ?? calendar.description,
        patch.color ?? calendar.color,
        patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : calendar.is_default,
        patch.isVisible !== undefined ? (patch.isVisible ? 1 : 0) : calendar.is_visible,
        now,
        calendarId,
        userId,
      ),
  );
  await db.batch(stmts);
  return getCalendarDtoForUser(db, userId, calendarId);
}

export async function deleteCalendar(db: D1Database, userId: number, calendarId: number): Promise<void> {
  const { calendar, role } = await getCalendarAccess(db, userId, calendarId);
  if (role !== 'owner') {
    throw forbidden('Only the owner can delete a calendar.');
  }
  const owned = await all<{ id: number; is_default: number }>(
    db,
    'SELECT id, is_default FROM calendars WHERE owner_user_id = ? ORDER BY created_at ASC',
    userId,
  );
  if (owned.length <= 1) {
    throw badRequest('You cannot delete your last remaining calendar.');
  }
  const stmts: D1PreparedStatement[] = [db.prepare('DELETE FROM calendars WHERE id = ? AND owner_user_id = ?').bind(calendarId, userId)];
  if (calendar.is_default === 1) {
    const nextDefault = owned.find((c) => c.id !== calendarId);
    if (nextDefault) {
      stmts.push(db.prepare('UPDATE calendars SET is_default = 1, updated_at = ? WHERE id = ? AND owner_user_id = ?').bind(Date.now(), nextDefault.id, userId));
    }
  }
  await db.batch(stmts);
}
