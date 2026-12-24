-- Mail a provider reports sending that OpenInbox didn't send: another app using the same Resend
-- account, for example over SMTP (issue #17). The webhook notes it here and the cron imports it a
-- minute later, once OpenInbox's own sends have stored their provider IDs and can be told apart.
CREATE TABLE provider_sent (
  provider_id INTEGER NOT NULL REFERENCES providers (id) ON DELETE CASCADE,
  provider_message_id TEXT NOT NULL,
  message_id TEXT,                -- Message-ID without angle brackets
  from_addr TEXT NOT NULL,        -- lowercase address
  from_name TEXT NOT NULL DEFAULT '',
  to_addrs TEXT NOT NULL DEFAULT '[]',      -- JSON [{name, address}]
  subject TEXT NOT NULL DEFAULT '',
  sent_at INTEGER NOT NULL,
  noted_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider_id, provider_message_id)
);
CREATE INDEX provider_sent_due ON provider_sent (noted_at);

-- Off by default: an admin turns it on per provider (Admin > Integrations), since another app's
-- traffic then costs D1 writes. webhook_version is the event list the webhook was registered with
-- (1: with email.sent), so the cron registers it again when the switch changes.
ALTER TABLE providers ADD COLUMN sent_by_others INTEGER NOT NULL DEFAULT 0;
ALTER TABLE providers ADD COLUMN webhook_version INTEGER NOT NULL DEFAULT 0;
-- How many messages from other apps were stored with their content on others_day (UTC), for the
-- daily cap: past it they are only counted.
ALTER TABLE providers ADD COLUMN others_day TEXT;
ALTER TABLE providers ADD COLUMN others_stored INTEGER NOT NULL DEFAULT 0;
