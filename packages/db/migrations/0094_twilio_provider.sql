-- 0094_twilio_provider.sql — Twilio's provider row (docs/twilio.md TW1, TW2).
--
-- Twilio joins VoiceLink and Plivo as a carrier, on the service's own account and on tenants'
-- own accounts. Its row is seeded INACTIVE, as 0002 seeded Plivo's: credentials may be made
-- (telephony_credentials.provider references the row by name), but numbers, allocations and
-- campaigns must not use Twilio until its dial path ships, which activates it (0095, as 0019
-- did for Plivo).
--
-- No lock worth a timeout: one row inserted into the small provider table.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down
-- marker comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

INSERT INTO telephony_providers (name, display_name, status)
  VALUES ('twilio', 'Twilio', 'inactive')
  ON CONFLICT (name) DO NOTHING;

-- Down Migration

-- Kept while a phone number (phone_numbers.provider_id) or a credential
-- (telephony_credentials.provider) still references it.
DELETE FROM telephony_providers t
 WHERE t.name = 'twilio'
   AND NOT EXISTS (SELECT 1 FROM phone_numbers p WHERE p.provider_id = t.id)
   AND NOT EXISTS (SELECT 1 FROM telephony_credentials c WHERE c.provider = t.name);
