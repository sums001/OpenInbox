-- Per-user CalDAV opt-in toggle (off by default) and dedicated CalDAV app passwords.
ALTER TABLE users ADD COLUMN caldav_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (caldav_enabled IN (0, 1));

-- users.id is INTEGER PRIMARY KEY in 0001_init.sql, so user_id must use INTEGER affinity for
-- enforced foreign key checks in D1.
CREATE TABLE caldav_passwords (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX caldav_passwords_user ON caldav_passwords (user_id);
