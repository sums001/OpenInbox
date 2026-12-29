-- Dedicated JMAP app passwords (separate from api_keys) and upload scopes
-- (separate from core uploads columns) so JMAP stays isolated and merge-safe.
CREATE TABLE IF NOT EXISTS jmap_passwords (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  mailbox_ids TEXT,
  mode TEXT NOT NULL DEFAULT 'separate' CHECK (mode IN ('separate', 'unified')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  last_used_ip TEXT
);
CREATE INDEX IF NOT EXISTS jmap_passwords_user ON jmap_passwords (user_id);

CREATE TABLE IF NOT EXISTS jmap_upload_scopes (
  upload_id TEXT PRIMARY KEY REFERENCES uploads (id) ON DELETE CASCADE,
  password_id INTEGER NOT NULL REFERENCES jmap_passwords (id) ON DELETE CASCADE,
  account_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jmap_upload_scopes_password ON jmap_upload_scopes (password_id);
