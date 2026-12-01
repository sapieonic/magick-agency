-- 0089_integration_link_events_failed_event.sql — which event the events sweep's apply failures
-- belong to, and the events it went past (docs/integrations.md MV121 amended, MV157). 0088 is not
-- edited: it may already be applied where this branch ran.
--
-- ── agency_integration_links: the sweep's failures, by event ────────────────
-- 0088 counted passes in a row whose apply threw at the link's cursor, and at five the next pass
-- went past every event on the page whose apply threw: a database fault on that pass sent events
-- that had failed once past with the one that kept failing. The count is now one event's:
--
--  - `events_apply_failed_event_id`: the MagickVoice event (its `id`, 1–128 characters, as the
--    adapter reads it) whose apply threw on the passes `events_apply_failures` counts. A throw of
--    another event starts the count again at 1 for that event. NULL: none.
--  - `events_apply_passed_event_ids`: the events at this cursor the sweep has gone past (MV121
--    amended), so a later pass that reads the page again judges them gone past without counting them
--    again, while another event's failures build up their own count. At most 100, a page's most
--    (`ck_agency_integration_links_events_apply_passed`).
-- All three start again when the cursor moves (the page is behind it) or a pass applies at the
-- cursor with nothing thrown.
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default or a constant one is a catalogue change; the CHECKs are validated in
-- place, one read of a small table under ACCESS EXCLUSIVE. `SET LOCAL lock_timeout = '10s'` first
-- (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the columns. The server code that reads them must be rolled back with it.

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_integration_links
  ADD COLUMN events_apply_failed_event_id  TEXT,
  ADD COLUMN events_apply_passed_event_ids TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE agency_integration_links
  ADD CONSTRAINT ck_agency_integration_links_events_apply_failed CHECK (
    events_apply_failed_event_id IS NULL OR length(events_apply_failed_event_id) BETWEEN 1 AND 128
  ),
  ADD CONSTRAINT ck_agency_integration_links_events_apply_passed CHECK (
    cardinality(events_apply_passed_event_ids) <= 100
  );

COMMENT ON COLUMN agency_integration_links.events_apply_failed_event_id IS
  'The MagickVoice event whose apply threw on the passes events_apply_failures counts (MV157); NULL: none.';
COMMENT ON COLUMN agency_integration_links.events_apply_passed_event_ids IS
  'The events at this cursor the events sweep has gone past after five failed passes (MV157).';
COMMENT ON COLUMN agency_integration_links.events_apply_failures IS
  'Events sweep passes in a row whose apply of events_apply_failed_event_id threw; at five that event is gone past (MV121, MV157).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

COMMENT ON COLUMN agency_integration_links.events_apply_failures IS
  'Events sweep passes in a row whose apply threw at this cursor; at five the event is gone past (MV121).';

ALTER TABLE agency_integration_links
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_events_apply_passed,
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_events_apply_failed,
  DROP COLUMN IF EXISTS events_apply_passed_event_ids,
  DROP COLUMN IF EXISTS events_apply_failed_event_id;
