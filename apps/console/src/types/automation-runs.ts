/**
 * A campaign's automation run log's wire types live in `@magick-agency/contracts`
 * (`api/agency/automation-runs.ts`), the one contract the server and the console compile against.
 * Re-exported here so the console imports them from one place, like every other area under `types/`.
 */
export * from '@magick-agency/contracts/api/agency/automation-runs';
export { AGENCY_ACTION_RUN_STATUSES, type AgencyActionRunStatus } from '@magick-agency/contracts/agency';
