-- Scope JMAP blob uploads to the JMAP key and account that created them.
ALTER TABLE uploads ADD COLUMN jmap_key_id INTEGER;
ALTER TABLE uploads ADD COLUMN jmap_account_id TEXT;
