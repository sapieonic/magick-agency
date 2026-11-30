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
--  - `events_polled_at`: when a pass last caught up with MagickVoice (the sweep works and is not
--    behind); `events_poll_error`: why the last pass did not (a transport code, a held link's reason,
--    `behind` for a pass that stopped at its page bound), NULL after one that did. Together they say
--    whether events are flowing for the link, which thins the status check's looks (MV125).
--  - `events_apply_failures`: passes in a row whose apply of an event threw at the link's cursor
--    (0 or more, `ck_agency_integration_links_events_apply_failures`), reset when the cursor moves.
--    At five the next pass goes past the event that keeps failing (MV121 amended), so one event can
--    never hold a link for ever.
--  - `events_retry_at`: MagickVoice's `Retry-After` on a `429` to the events read: the link is not
--    taken again before it (MV124 amended). NULL: no wait.
--
-- No index: one live row per account, a few ended ones; the claim reads the table.
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default or a constant one is a catalogue change; the CHECKs are validated in place, one read of a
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
  ADD COLUMN events_poll_error  VARCHAR(64),
  ADD COLUMN events_apply_failures SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN events_retry_at    TIMESTAMPTZ;

ALTER TABLE agency_integration_links
  ADD CONSTRAINT ck_agency_integration_links_events_cursor CHECK (
    events_cursor IS NULL OR length(events_cursor) BETWEEN 1 AND 2048
  ),
  ADD CONSTRAINT ck_agency_integration_links_events_apply_failures CHECK (events_apply_failures >= 0);

COMMENT ON COLUMN agency_integration_links.events_cursor IS
  'MagickVoice''s events cursor the sweep has applied every event up to (MV121); NULL: from the oldest event MagickVoice keeps.';
COMMENT ON COLUMN agency_integration_links.events_claimed_at IS
  'When an events sweep pass last took this link (to the millisecond): its order and the cursor write''s fence (MV121).';
COMMENT ON COLUMN agency_integration_links.events_polled_at IS
  'When an events sweep pass last caught up with MagickVoice (MV125).';
COMMENT ON COLUMN agency_integration_links.events_apply_failures IS
  'Events sweep passes in a row whose apply threw at this cursor; at five the event is gone past (MV121).';
COMMENT ON COLUMN agency_integration_links.events_retry_at IS
  'MagickVoice''s Retry-After on the events read: not swept before it (MV124).';
COMMENT ON COLUMN agency_integration_links.events_poll_error IS
  'Why the last events sweep pass did not finish (a code); NULL after one that did (MV125).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_integration_links
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_events_apply_failures,
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_events_cursor,
  DROP COLUMN IF EXISTS events_retry_at,
  DROP COLUMN IF EXISTS events_apply_failures,
  DROP COLUMN IF EXISTS events_poll_error,
  DROP COLUMN IF EXISTS events_polled_at,
  DROP COLUMN IF EXISTS events_claimed_at,
  DROP COLUMN IF EXISTS events_cursor;
