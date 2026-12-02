-- A connected phone's push token (services/device-push.ts): new mail in an inbox its user reads is
-- announced through Expo's push service. Only keys of kind 'device' have one.
ALTER TABLE api_keys ADD COLUMN push_token TEXT;
CREATE INDEX api_keys_push_token ON api_keys (push_token) WHERE push_token IS NOT NULL;
