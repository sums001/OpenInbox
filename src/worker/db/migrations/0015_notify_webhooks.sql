-- Outgoing notification webhooks (Discord or plain JSON), configured by admins in Mail flow.
-- Not to be confused with the provider delivery webhooks in routes/webhooks.ts, which are inbound.
CREATE TABLE notify_webhooks (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('discord', 'json')),
  url TEXT NOT NULL,
  addresses TEXT NOT NULL DEFAULT '[]',  -- JSON: addresses or @domains to match; empty = all mail
  events TEXT NOT NULL DEFAULT '["received"]',  -- JSON: 'received' | 'spam'
  fields TEXT NOT NULL DEFAULT '["to","from","subject"]',  -- JSON: what the notification shows
  enabled INTEGER NOT NULL DEFAULT 1,
  last_status TEXT,                      -- 'ok' | 'error'
  last_error TEXT,
  last_at INTEGER,
  -- Custom sender name and avatar for Discord. An uploaded image is kept here as a small base64
  -- data URL (TEXT, never a BLOB) and served publicly by the Worker, since Discord fetches avatars by URL.
  username TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  avatar_image TEXT,
  avatar_hash TEXT,
  -- Origin the admin used when saving, so uploaded avatars resolve even without Settings → App URL.
  public_origin TEXT,
  created_at INTEGER NOT NULL
);
