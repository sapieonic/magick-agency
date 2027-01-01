import type { DecodedFirebaseToken } from './firebase.js';

/**
 * The mobile number this sign-in just proved with a code, E.164, or null
 * (docs/mobile-number-sign-in.md MN4). The one place that decides it.
 *
 * Only a sign-in made WITH the number counts (`sign_in_provider` is `phone`). A number linked to an
 * email or Google account sits on that account's tokens too, however long ago it was proved, and a
 * `phone_number` in a request body was only typed. The server compares the answer as a string with
 * what `parseSignInNumber` stored, which writes numbers as Firebase does.
 */
export function provenPhoneNumber(
  token: Pick<DecodedFirebaseToken, 'phone_number' | 'sign_in_provider'>,
): string | null {
  return token.sign_in_provider === 'phone' && token.phone_number ? token.phone_number : null;
}
