/**
 * A disposition code: lowercase letters, digits and underscores, at most 50
 * (`agency_call_attempts.disposition_code` and `auto_disposition_code` are `VARCHAR(50)`).
 *
 * A leaf of its own so both `campaign-config.ts` and the automation rules' schema
 * (`integrations/automation-rules-schema.ts`, which `campaign-config.ts` imports) read one pattern
 * without an import cycle.
 */
export const DISPOSITION_CODE_RE = /^[a-z0-9_]{1,50}$/;
