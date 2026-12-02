-- 0093_call_style_erasure.sql — talking style coaching: a data-subject erasure takes the call's talking
-- style reading with it (docs/talking-style.md §10.8, TS26, D14). 0090–0092 are applied with it and are
-- not edited.
--
-- ── The erasure ─────────────────────────────────────────────────────────────────────────────────
-- A data-subject erasure is the call row moving to `analysis_status = 'deleted'` with its transcript,
-- analysis and transcript provenance nulled (the state `dialer-analysis-job.repository.ts` guards every
-- write against). It is an operator's statement today, not a route, so the rule that the call's
-- talking style goes with it is held here, in the database, where no path can miss it:
--
--  - `trg_agency_calls_style_erasure`, AFTER UPDATE OF analysis_status ON agency_calls, for a row that
--    BECOMES `deleted`, in the erasure's own transaction:
--     - deletes the call's `agency_call_style` row (numbers and line pointers, never text, but they
--       describe the call); its "Not right?" answers go with it (0092's ON DELETE CASCADE);
--     - removes the call from every coaching plan's `evidence` (the calls kept on a plan to go through
--       together, `agency_coaching_plans.evidence`, 0091), keeping the rest of the plan: its baseline
--       and what was shown are aggregates that name no call.
--  - The analysis runner's style write moves only a `queued` row (`call-style.repository.ts`), so a
--    job that completes after the erasure never writes the reading back.
--
-- The plans are found by tenant (`idx_agency_coaching_plans_account` leads with it) and a containment
-- test on `evidence`: a small table, a few plans per agent.
--
-- ── Locking ─────────────────────────────────────────────────────────────────────────────────────
-- CREATE TRIGGER (and the Down's DROP TRIGGER) takes SHARE ROW EXCLUSIVE on agency_calls, the hot
-- call table every live call, pacing tick and analysis completion writes, until commit. Waiting for
-- it queues those writes behind this migration, so it waits at most 2 s (`SET LOCAL lock_timeout =
-- '2s'`, shorter than the usual 10 s) and fails rather than stalling calls. On that failure retry the
-- deploy (the migration runs again from the start), at a quiet moment if it keeps failing, after
-- finding the holder as db-hygiene.md §6 says. Amended in place (this branch was never pushed).
--
-- ── Down ────────────────────────────────────────────────────────────────────────────────────────
-- Drops the trigger and its function. Erasures after it leave the style row in place until the
-- retention purge.

-- Up Migration

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION agency_call_style_erasure() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM agency_call_style WHERE call_id = NEW.id;
  UPDATE agency_coaching_plans p
     SET evidence = COALESCE((
           SELECT jsonb_agg(e ORDER BY ord)
             FROM jsonb_array_elements(p.evidence) WITH ORDINALITY AS x(e, ord)
            WHERE e->>'call_id' IS DISTINCT FROM NEW.id::text
         ), '[]'::jsonb),
         updated_at = now()
   WHERE p.tenant_id = NEW.tenant_id
     AND p.evidence @> jsonb_build_array(jsonb_build_object('call_id', NEW.id::text));
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_agency_calls_style_erasure
  AFTER UPDATE OF analysis_status ON agency_calls
  FOR EACH ROW
  WHEN (NEW.analysis_status = 'deleted' AND OLD.analysis_status IS DISTINCT FROM 'deleted')
  EXECUTE FUNCTION agency_call_style_erasure();

COMMENT ON FUNCTION agency_call_style_erasure() IS
  'A data-subject erasure (agency_calls.analysis_status -> deleted) deletes the call''s talking style row and removes the call from coaching plans'' evidence (docs/talking-style.md §10.8).';

-- Down Migration

SET LOCAL lock_timeout = '2s';

DROP TRIGGER IF EXISTS trg_agency_calls_style_erasure ON agency_calls;
DROP FUNCTION IF EXISTS agency_call_style_erasure();
