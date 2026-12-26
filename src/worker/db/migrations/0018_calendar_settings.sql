-- Per-user Calendar opt-in state and regional display preferences.
ALTER TABLE users ADD COLUMN calendar_enabled INTEGER DEFAULT NULL
  CHECK (calendar_enabled IS NULL OR calendar_enabled IN (0, 1));
ALTER TABLE users ADD COLUMN calendar_week_start TEXT NOT NULL DEFAULT 'monday'
  CHECK (calendar_week_start IN ('monday', 'sunday'));
ALTER TABLE users ADD COLUMN calendar_time_format TEXT NOT NULL DEFAULT '24h'
  CHECK (calendar_time_format IN ('24h', '12h'));

-- Preserve opt-in state for any pre-existing user who already owns a calendar.
UPDATE users
   SET calendar_enabled = 1
 WHERE EXISTS (SELECT 1 FROM calendars c WHERE c.owner_user_id = users.id);
