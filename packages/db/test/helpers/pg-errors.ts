import { expect } from 'vitest';

/**
 * A DELETE refused by an `ON DELETE RESTRICT` foreign key. Postgres 18 and later report it as
 * `23001` (restrict_violation); 16 and 17 report `23503` (foreign_key_violation), as a NO ACTION
 * key still does on every major. The dev stack and CI run 19, and production's Supabase project
 * picks its own major, so these tests accept either code. A missing parent on INSERT is `23503`
 * on every major: assert that code as it is.
 */
export const RESTRICT_DELETE_REFUSED = { code: expect.stringMatching(/^(23001|23503)$/) };
