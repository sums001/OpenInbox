-- JMAP app passwords live in api_keys with kind = 'jmap'.
-- jmap_mode decides whether multiple mailboxes appear as separate JMAP accounts ('separate')
-- or combined into a single unified JMAP account ('unified').
ALTER TABLE api_keys ADD COLUMN jmap_mode TEXT NOT NULL DEFAULT 'separate';
