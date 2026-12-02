import type { ClientExposedAgencyFlagKey } from '@magick-agency/contracts/flags';

/**
 * Talking style coaching's flag (`docs/talking-style.md` TS4, D3): `agency_talking_style_enabled`,
 * per tenant only, default off, client-exposed. Off, every coaching route answers
 * `403 feature_disabled` and the console offers no Coaching tab, no Talking style panel on a call
 * page, no "Compare talking style" on Compare agents or Team performance and no Settings ›
 * Talking style. Its own module, as Compare's is, so the pure navigation tables (`consoleNav.ts`)
 * can read it without pulling in a context.
 */
export const TALKING_STYLE_FLAG = 'agency_talking_style_enabled' satisfies ClientExposedAgencyFlagKey;

/** The Coaching page, Reports' tab beside Compare agents (§8.2). */
export const COACHING_PATH = '/agency/coaching';

/** The supervisor's coaching plans (S5, §8.8). */
export const COACHING_PLANS_PATH = '/agency/coaching/plans';

/** One plan and its progress (S5). */
export function coachingPlanPath(planId: string): string {
  return `${COACHING_PLANS_PATH}/${encodeURIComponent(planId)}`;
}

/** Settings › Talking style (§8.12), read-only. */
export const TALKING_STYLE_SETTINGS_PATH = '/settings/talking-style';
