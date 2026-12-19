-- 0108_account_calling_window.sql — the account's own calling window, for soft-phone calls filed
-- under no campaign (docs/security.md SEC13; docs/softphone.md SP2, superseded in part).
--
-- Until now an untagged soft-phone call had no window at all ("Untagged calls have no window").
-- From SEC13 it is held to the account's calling window intersected with the tenant's calling
-- ceiling (SEC10), in this zone (the call has no roster contact and no campaign to name one).
-- Four columns on `agency_call_settings` (0071), the account admin's own call settings:
--
--  - `calling_window_start` / `calling_window_end` (TIME, default 00:00 / 24:00): the window, as a
--    campaign's (`24:00` a lawful end, `start > end` an overnight window). The default is the
--    whole day, so an account that never set it is held to the tenant's calling ceiling alone
--    (8 AM–7 PM unless a super admin set another); an admin narrows it from Settings › Calls.
--  - `calling_days` (SMALLINT[], ISO-8601 1=Mon…7=Sun, default every day): untagged calls were
--    never limited by day, and the default keeps it so.
--  - `default_timezone` (default `Asia/Kolkata`, the platform's home zone): the zone the window
--    and the ceiling are read in for an untagged call.
--
-- The server validates them as it does a campaign's (`campaign-config.ts`'s rules); the CHECKs
-- here are the last line: ISO days only, a non-blank zone.
--
-- Existing rows take the defaults (ADD COLUMN with a constant default: no rewrite). A new, small
-- table (one row per account at most); `SET LOCAL lock_timeout = '10s'` first all the same.
--
-- Down drops the four columns: untagged calls are held to the ceiling alone again by a server
-- that reads them (one that does not, has no window for them).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_call_settings
  ADD COLUMN calling_window_start TIME NOT NULL DEFAULT '00:00',
  ADD COLUMN calling_window_end   TIME NOT NULL DEFAULT '24:00',
  ADD COLUMN calling_days         SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5,6,7}',
  ADD COLUMN default_timezone     VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  ADD CONSTRAINT ck_agency_call_settings_calling_days
    CHECK (calling_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  ADD CONSTRAINT ck_agency_call_settings_timezone
    CHECK (char_length(btrim(default_timezone)) > 0);

COMMENT ON COLUMN agency_call_settings.calling_window_start IS
  'SEC13: an untagged soft-phone call''s window opens; intersected with the tenant''s calling ceiling (SEC10).';
COMMENT ON COLUMN agency_call_settings.calling_window_end IS
  'SEC13: an untagged soft-phone call''s window closes (exclusive; 24:00 = end of day; start > end = overnight).';
COMMENT ON COLUMN agency_call_settings.calling_days IS
  'SEC13: ISO-8601 days (1=Mon…7=Sun) an untagged call''s window opens on.';
COMMENT ON COLUMN agency_call_settings.default_timezone IS
  'SEC13: the zone an untagged call''s window and the calling ceiling are read in.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_call_settings
  DROP CONSTRAINT IF EXISTS ck_agency_call_settings_timezone,
  DROP CONSTRAINT IF EXISTS ck_agency_call_settings_calling_days,
  DROP COLUMN IF EXISTS default_timezone,
  DROP COLUMN IF EXISTS calling_days,
  DROP COLUMN IF EXISTS calling_window_end,
  DROP COLUMN IF EXISTS calling_window_start;
