-- 0088_integration_link_events_cursor.sql — where the events sweep has read a link's MagickVoice
-- events up to (docs/integrations.md MV120–MV124). 0087 is applied and is not edited.
--
-- ── agency_integration_links: the events sweep ──────────────────────────────
-- The sweep (`agency/integrations/integration-event-sweep.ts`) reads each live link's events with
-- `GET /integrations/v1/events?after=<cursor>` as the safety net under the webhook receiver, and
-- applies each through the receiver's own path. Per link:
--
--  - `events_cursor`: MagickVoice's opaque cursor, written only once every event before it has been
--    applied (MV121). NULL: none yet (a new link, or a cursor MagickVoice no longer had, MV122): the
--    next read starts from the oldest event MagickVoice keeps. At most 2048 characters
--    (`ck_agency_integration_links_events_cursor`), as the adapter reads it.
--  - `events_claimed_at`: when a sweep pass last took the link, to the millisecond. The claim's
--    order (oldest first, the pass's fairness) and its fence: a cursor write names the claim it
--    was made under, so two passes never interleave (MV121).
--  - `events_polled_at`: when a pass last finished with MagickVoice answering (the sweep works);
--    `events_poll_error`: why the last pass did not (a transport code, a held link's reason),
--    NULL after a pass that did. Together they say whether events are flowing for the link, which
--    thins the status check's looks (MV125).
--
-- No index: one live row per account, a few ended ones; the claim reads the table.
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default is a catalogue change; the CHECK is validated in place, one read of a
-- small table under ACCESS EXCLUSIVE. `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the columns: the sweep's place is lost (an Up starts every link from MagickVoice's oldest
-- event again; events applied before are duplicates). The server code that reads them must be
-- rolled back with it.

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_integration_links
  ADD COLUMN events_cursor      TEXT,
  ADD COLUMN events_claimed_at  TIMESTAMPTZ,
  ADD COLUMN events_polled_at   TIMESTAMPTZ,
  ADD COLUMN events_poll_error  VARCHAR(64);

ALTER TABLE agency_integration_links
  ADD CONSTRAINT ck_agency_integration_links_events_cursor CHECK (
    events_cursor IS NULL OR length(events_cursor) BETWEEN 1 AND 2048
  );

COMMENT ON COLUMN agency_integration_links.events_cursor IS
  'MagickVoice''s events cursor the sweep has applied every event up to (MV121); NULL: from the oldest event MagickVoice keeps.';
COMMENT ON COLUMN agency_integration_links.events_claimed_at IS
  'When an events sweep pass last took this link (to the millisecond): its order and the cursor write''s fence (MV121).';
COMMENT ON COLUMN agency_integration_links.events_polled_at IS
  'When an events sweep pass last finished with MagickVoice answering (MV125).';
COMMENT ON COLUMN agency_integration_links.events_poll_error IS
  'Why the last events sweep pass did not finish (a code); NULL after one that did (MV125).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_integration_links
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_events_cursor,
  DROP COLUMN IF EXISTS events_poll_error,
  DROP COLUMN IF EXISTS events_polled_at,
  DROP COLUMN IF EXISTS events_claimed_at,
  DROP COLUMN IF EXISTS events_cursor;
