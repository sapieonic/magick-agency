import { PHONE_SIGN_IN_DEFAULTS } from '../config/blocks/platform.js';
import type { AppConfig } from '../config/schema.js';

/*
 * The `PHONE_SIGN_IN_*` settings as the routes read them (docs/mobile-number-sign-in.md MN9, MN10,
 * MN12): set from config at the platform's start, as `session-rules.ts` is. Until then the defaults
 * hold, with the switch off.
 */

export type PhoneSignInRules = Pick<
  AppConfig['phoneSignIn'], 'enabled' | 'callingCodes' | 'invitesPerDay' | 'pauseAfterDays'
>;

let rules: PhoneSignInRules = PHONE_SIGN_IN_DEFAULTS;

/** Called by the platform plugin with `config.phoneSignIn`; tests set and reset it. */
export function configurePhoneSignIn(next: PhoneSignInRules = PHONE_SIGN_IN_DEFAULTS): void {
  rules = next;
}

export function phoneSignInRules(): PhoneSignInRules {
  return rules;
}
