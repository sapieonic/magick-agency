/**
 * Campaign names are unique within an account (docs/decisions.md CN1–CN6). The rule is the
 * database's (0128): this file names its constraint and the default name of a retry. A leaf module
 * beyond the `23505` predicate.
 */
import { isUniqueViolation } from '@magick-agency/db/pg-errors';

/** The unique index that holds the rule; its trigger raises under the same name. */
export const CAMPAIGN_NAME_UNIQUE = 'uq_agency_campaigns_name';

/** `agency_campaigns.name`'s column width. */
export const CAMPAIGN_NAME_MAX = 255;

/** Whether a campaign write was refused because another campaign of the account has its name. */
export function isCampaignNameTaken(err: unknown): boolean {
  return isUniqueViolation(err, CAMPAIGN_NAME_UNIQUE);
}

/**
 * `<parent> — Retry <n>`, clipped to the column. The suffix is kept whole and the parent's name is
 * what gives way, because the suffix is the part that says which pass this is. Not necessarily
 * free: `freeCampaignName` numbers it further when it is taken (CN5).
 */
export function defaultRetryName(parentName: string, generation: number): string {
  const suffix = ` — Retry ${generation}`;
  return `${parentName.slice(0, CAMPAIGN_NAME_MAX - suffix.length)}${suffix}`;
}
