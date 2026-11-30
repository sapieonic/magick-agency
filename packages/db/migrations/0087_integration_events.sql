-- 0087_integration_events.sql — the events MagickVoice delivered to a link's webhook receiver, one
-- row per event id, the receiver's de-dup (docs/integrations.md MV111–MV114). 0086 is applied with
-- it and is not edited.
--
-- ── agency_integration_events ───────────────────────────────────────────────
-- The receiver (`POST /api/v1/webhooks/<provider>/:linkId`) writes one row per event it accepts,
-- after the signature and the account check and before it applies the event, in the same
-- transaction: `ON CONFLICT DO NOTHING` on the primary key makes a second delivery of one event
-- (MagickVoice retries until it hears 2xx) a no-op that still answers 2xx.
--
--  - `link_id` (FK, cascades with the link's row; a link row is never deleted by the server, so in
--    practice the retention purge ends a row) and `event_id` (MagickVoice's `id`, TEXT: its own
--    string). The primary key `(link_id, event_id)` is the de-dup key.
--  - `tenant_id`, `account_id`: the link's, so the purge and any read are scoped as every agency
--    table is. No FK on the account, as elsewhere.
--  - `event_type`: MagickVoice's `type` as sent (cut to 64), and `result`: what the receiver did
--    (`applied`, `unchanged`, `unknown_run`, `ignored`), for support. Never the body: it names the
--    customer's number.
--  - `received_at`: when it was accepted. Kept 30 days (`maintenance/retention-purge.ts`, MV114):
--    far beyond MagickVoice's redelivery window, so a late retry still finds its row.
--
-- `idx_agency_integration_events_received` serves the purge's batches by age.
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- A new, empty table. Its FK takes SHARE ROW EXCLUSIVE on agency_integration_links until commit: a
-- short transaction, so `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the table: a redelivery of an event already applied is then applied again (forward only,
-- so it moves nothing). The server code that writes it must be rolled back with it.

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_integration_events (
  link_id      UUID NOT NULL REFERENCES agency_integration_links(id) ON DELETE CASCADE,
  event_id     TEXT NOT NULL,
  tenant_id    UUID NOT NULL,
  account_id   UUID NOT NULL,
  event_type   VARCHAR(64) NOT NULL,
  result       VARCHAR(32) NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_agency_integration_events PRIMARY KEY (link_id, event_id),
  CONSTRAINT ck_agency_integration_events_event_id CHECK (length(event_id) BETWEEN 1 AND 128),
  CONSTRAINT ck_agency_integration_events_result CHECK (result IN ('applied', 'unchanged', 'unknown_run', 'ignored'))
);

CREATE INDEX idx_agency_integration_events_received ON agency_integration_events (received_at);

COMMENT ON TABLE agency_integration_events IS
  'MagickVoice events a link''s webhook receiver accepted, one per event id: the receiver''s de-dup. Kept 30 days (docs/integrations.md MV111–MV114).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_integration_events;
