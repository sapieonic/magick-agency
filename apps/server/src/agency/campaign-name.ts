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

/** What is wrong with a trimmed name a caller sent, or null. */
export function campaignNameIssue(name: string): string | null {
  if (!name) return 'name is required';
  return [...name].length > CAMPAIGN_NAME_MAX ? `name must be at most ${CAMPAIGN_NAME_MAX} characters` : null;
}

/** Cut to `max` characters as the column counts them (code points), so an emoji is never cut in half. */
export function clipName(name: string, max: number = CAMPAIGN_NAME_MAX): string {
  return [...name].slice(0, max).join('');
}

/**
 * `<parent> — Retry <n><extra>`, clipped to the column. The ending is kept whole and the parent's
 * name is what gives way, because the ending is the part that says which pass this is. Not
 * necessarily free: `freeRetryName` numbers it further when it is taken (CN5).
 */
export function defaultRetryName(parentName: string, generation: number, extra = ''): string {
  const ending = `${retryEnding(generation)}${extra}`;
  return `${clipName(parentName.trim(), CAMPAIGN_NAME_MAX - ending.length)}${ending}`;
}

/** What a retry's default name adds to its parent's. */
export function retryEnding(generation: number): string {
  return ` — Retry ${generation}`;
}
