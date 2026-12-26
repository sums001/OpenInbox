-- Per-occurrence recurrence exceptions (EXDATE) and single-occurrence override rows.
ALTER TABLE calendar_events ADD COLUMN exdates TEXT NOT NULL DEFAULT '[]';
ALTER TABLE calendar_events ADD COLUMN recurrence_parent_id INTEGER REFERENCES calendar_events (id) ON DELETE CASCADE;
ALTER TABLE calendar_events ADD COLUMN recurrence_instance_start INTEGER;

DROP INDEX IF EXISTS calendar_events_uid;
CREATE UNIQUE INDEX calendar_events_uid_master ON calendar_events (calendar_id, uid) WHERE recurrence_parent_id IS NULL;
CREATE UNIQUE INDEX calendar_events_override_slot ON calendar_events (recurrence_parent_id, recurrence_instance_start) WHERE recurrence_parent_id IS NOT NULL;
CREATE INDEX calendar_events_parent ON calendar_events (recurrence_parent_id) WHERE recurrence_parent_id IS NOT NULL;
