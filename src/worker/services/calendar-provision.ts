// Automatic default "Personal" calendar provisioning for new and existing users.
import { first } from '../db/db';
import { newId } from '../lib/ids';

export function defaultCalendarStatement(db: D1Database, userId: number, now = Date.now()): D1PreparedStatement {
  const calendarId = newId(now);
  return db
    .prepare(
      `INSERT OR IGNORE INTO calendars (id, owner_user_id, name, description, color, is_default, is_visible, ics_share_enabled, created_at, updated_at)
       SELECT ?, ?, 'Personal', '', '#4f46e5', 1, 1, 0, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM calendars WHERE owner_user_id = ?)`,
    )
    .bind(calendarId, userId, now, now, userId);
}

// Idempotently ensures a user has at least one calendar (creating default "Personal" on first load).
export async function ensureDefaultCalendar(db: D1Database, userId: number): Promise<void> {
  const existing = await first<{ id: number }>(db, 'SELECT id FROM calendars WHERE owner_user_id = ? LIMIT 1', userId);
  if (existing) return;
  await defaultCalendarStatement(db, userId).run();
}
