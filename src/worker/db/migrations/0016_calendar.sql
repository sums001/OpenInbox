-- Native Calendar: owned calendars, events (with RFC 5545 UID & RRULE), internal cross-domain
-- user sharing, and external .ics feed subscriptions.

CREATE TABLE calendars (
  id INTEGER PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#4f46e5',
  is_default INTEGER NOT NULL DEFAULT 0,
  is_visible INTEGER NOT NULL DEFAULT 1,
  ics_share_token TEXT UNIQUE,
  ics_share_enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX calendars_owner ON calendars (owner_user_id);
CREATE UNIQUE INDEX calendars_one_default ON calendars (owner_user_id) WHERE is_default = 1;

CREATE TABLE calendar_events (
  id INTEGER PRIMARY KEY,
  calendar_id INTEGER NOT NULL REFERENCES calendars (id) ON DELETE CASCADE,
  uid TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  rrule TEXT,
  created_by_user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX calendar_events_calendar_time ON calendar_events (calendar_id, start_at, end_at);
CREATE INDEX calendar_events_calendar_rrule ON calendar_events (calendar_id) WHERE rrule IS NOT NULL;
CREATE UNIQUE INDEX calendar_events_uid ON calendar_events (calendar_id, uid);

CREATE TABLE calendar_shares (
  id INTEGER PRIMARY KEY,
  calendar_id INTEGER NOT NULL REFERENCES calendars (id) ON DELETE CASCADE,
  shared_with_user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
  color_override TEXT,
  is_visible INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE (calendar_id, shared_with_user_id)
);
CREATE INDEX calendar_shares_user ON calendar_shares (shared_with_user_id);

CREATE TABLE calendar_subscriptions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0d9488',
  is_visible INTEGER NOT NULL DEFAULT 1,
  last_synced_at INTEGER,
  last_error TEXT,
  cached_ics TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX calendar_subscriptions_user ON calendar_subscriptions (user_id);
