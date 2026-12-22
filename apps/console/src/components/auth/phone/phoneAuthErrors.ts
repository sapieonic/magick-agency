/** A Firebase Auth error's code (`auth/…`), or null for anything else. */
export function phoneAuthCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('auth/') ? code : null;
}

/** Our own: the send never answered (`SEND_TIMEOUT_MS`). */
export const SEND_TIMED_OUT = 'auth/x-send-timed-out';

const NO_NETWORK = 'We could not connect. Check your internet and try again.';
const NOT_A_PERSON = 'A security check failed, so no code was sent. Try again. If it fails again, reload this page.';
const NOT_AVAILABLE = 'We cannot send a code to this number right now. Tell your supervisor, or sign in another way.';
const EXPIRED = 'This code has expired. Send a new one.';

/** Every code Firebase can answer with while sending or checking an SMS code, in plain words. */
const MESSAGES: Record<string, string> = {
  'auth/invalid-phone-number': 'This is not a valid mobile number. Check it and try again.',
  'auth/missing-phone-number': 'Enter a mobile number.',
  'auth/too-many-requests': 'Too many tries. Wait for some time, then try again.',
  'auth/quota-exceeded': 'We cannot send more codes right now. Try again later, or tell your supervisor.',
  'auth/captcha-check-failed': NOT_A_PERSON,
  'auth/invalid-app-credential': NOT_A_PERSON,
  'auth/missing-app-credential': NOT_A_PERSON,
  'auth/missing-recaptcha-token': NOT_A_PERSON,
  'auth/invalid-recaptcha-token': NOT_A_PERSON,
  'auth/invalid-recaptcha-action': NOT_A_PERSON,
  'auth/firebase-app-check-token-is-invalid': NOT_A_PERSON,
  // The provider is off, or the number's country is outside Firebase's SMS region policy.
  'auth/operation-not-allowed': NOT_AVAILABLE,
  'auth/billing-not-enabled': NOT_AVAILABLE,
  'auth/app-not-authorized': NOT_AVAILABLE,
  'auth/unauthorized-domain': NOT_AVAILABLE,
  // Firebase's unnamed refusal, in practice a country or an operator it will not text.
  'auth/error-code:-39': NOT_AVAILABLE,
  [SEND_TIMED_OUT]: 'This is taking too long, so we stopped. If you saw a picture test, finish it this time. Try again.',
  'auth/network-request-failed': NO_NETWORK,
  'auth/timeout': NO_NETWORK,
  'auth/invalid-verification-code': 'This code is not right. Check the SMS and enter it again.',
  'auth/missing-verification-code': 'Enter the 6-digit code from the SMS.',
  'auth/code-expired': EXPIRED,
  'auth/invalid-verification-id': EXPIRED,
  'auth/user-disabled': 'This number can no longer sign in. Ask your supervisor for help.',
};

/** What to show for a failure while sending a code (`send`) or checking one (`check`). */
export function phoneAuthMessage(err: unknown, step: 'send' | 'check'): string {
  const known = MESSAGES[phoneAuthCode(err) ?? ''];
  if (known) return known;
  return step === 'send'
    ? 'We could not send the code. Check your internet and try again.'
    : 'We could not check the code. Check your internet and try again.';
}
