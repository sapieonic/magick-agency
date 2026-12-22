import 'package:agency_wire/agency_wire.dart' show SignInNumberError;

import 'auth_service.dart';

/// Where a Firebase failure is being explained: the wording of a few codes
/// depends on what the person was doing.
///
/// [phoneSend] and [phoneCode] are the two steps of a mobile number: asking for a code, checking it.
enum AuthAction { signIn, passwordReset, invite, phoneSend, phoneCode }

/// A Firebase failure as a sentence for the agent, in the console's words
/// (`agencyInviteJoinCopy.credentialMessage`, the sign-in and reset pages).
/// Firebase's own messages are written for developers, so they are never
/// shown; an unrecognised code gets a plain retry line.
String authErrorMessage(AuthFailure failure, {AuthAction action = AuthAction.signIn}) {
  if (action == AuthAction.phoneSend || action == AuthAction.phoneCode) {
    return _phoneMessage(failure.code) ??
        (action == AuthAction.phoneSend
            ? 'We could not send the code. Check your internet and try again.'
            : 'We could not check the code. Check your internet and try again.');
  }
  switch (failure.code) {
    case 'wrong-password':
    case 'invalid-credential':
    case 'invalid-login-credentials':
      return action == AuthAction.invite
          ? 'That password does not match this address. Try again, or use Google instead.'
          : 'That email and password don\'t match. Try again, or reset your password.';
    case 'user-not-found':
      return switch (action) {
        AuthAction.invite => 'That address has no password yet. Create one below.',
        _ => 'No account found with this email address',
      };
    case 'invalid-email':
      return action == AuthAction.passwordReset
          ? 'No account found with this email address'
          : 'That doesn\'t look like an email address. Check it and try again.';
    case 'user-disabled':
      return 'This account has been switched off. Ask your supervisor.';
    case 'too-many-requests':
      return 'Too many attempts. Wait a minute and try again.';
    case 'network-request-failed':
      return 'We could not reach the network. Check your connection and try again.';
    case 'weak-password':
      return 'That password is too easy to guess. Make it longer.';
    case 'email-already-in-use':
      return 'That address already has a password. Enter it and we will add this organisation to it.';
    case AuthFailure.cancelled:
      return 'The Google window closed before you finished. Try again.';
    case 'google-unavailable':
      return 'Google sign-in isn\'t available on this phone. Use your email and password instead.';
    case 'google-config':
    case 'google-no-token':
      return 'Google sign-in isn\'t set up for this app yet. Use your email and password instead.';
    case AuthFailure.notConfigured:
      return 'This build of the app can\'t sign anyone in. Install it from the store.';
    default:
      return 'That did not work. Try again.';
  }
}

/// Whether the code sent is no longer any use: only a new one helps.
bool phoneCodeExpired(AuthFailure failure) => switch (failure.code) {
      'session-expired' || 'code-expired' || 'invalid-verification-id' || 'missing-verification-id' => true,
      _ => false,
    };

/// Whether the code itself was refused, wrong or no longer any use. After any other failure (no
/// network, too many tries) the same code can be sent again.
bool phoneCodeRefused(AuthFailure failure) =>
    phoneCodeExpired(failure) ||
    switch (failure.code) {
      'invalid-verification-code' || 'missing-verification-code' || 'invalid-credential' => true,
      _ => false,
    };

const _notAvailable = 'We cannot send a code to this number right now. Tell your supervisor, or sign in another way.';

/// Firebase's refusals of a mobile number, of sending a code and of a code, each with what to do
/// next, in the console's words (`components/auth/phone/phoneAuthErrors.ts`); null for a code that
/// is not about these. Firebase says `region-not-enabled` as `operation-not-allowed`
/// (firebase_auth_service.dart, `authFailureCode`).
String? _phoneMessage(String code) => switch (code) {
      'invalid-phone-number' => SignInNumberError.invalid.message,
      'missing-phone-number' => SignInNumberError.empty.message,
      // The console cannot tell this one from the provider being off.
      AuthFailure.regionNotEnabled => SignInNumberError.countryNotAllowed.message,
      'too-many-requests' => 'Too many tries. Wait for some time, then try again.',
      'quota-exceeded' => 'We cannot send more codes right now. Try again later, or tell your supervisor.',
      'operation-not-allowed' ||
      'admin-restricted-operation' ||
      'app-not-authorized' ||
      AuthFailure.smsUnavailable ||
      AuthFailure.notConfigured =>
        _notAvailable,
      'invalid-verification-code' ||
      'invalid-credential' =>
        'This code is not right. Check the SMS and enter it again.',
      'missing-verification-code' => 'Enter the 6-digit code from the SMS.',
      'session-expired' ||
      'code-expired' ||
      'invalid-verification-id' ||
      'missing-verification-id' =>
        'This code has expired. Send a new one.',
      // The console says "reload this page"; the app has none.
      'app-not-verified' ||
      'invalid-app-credential' ||
      'missing-app-credential' ||
      'missing-app-token' ||
      'missing-client-identifier' ||
      'missing-client-type' ||
      'notification-not-forwarded' ||
      'captcha-check-failed' ||
      'invalid-recaptcha-token' ||
      'missing-recaptcha-token' ||
      'web-internal-error' ||
      'firebase-app-check-token-is-invalid' =>
        'A security check failed, so no code was sent. Try again. If it fails again, update the app or tell your '
            'supervisor.',
      'web-context-cancelled' || 'web-context-canceled' || 'web-context-already-presented' =>
        'The check was closed before it finished. Try again.',
      'network-request-failed' ||
      'web-network-request-failed' =>
        'We could not connect. Check your internet and try again.',
      'user-disabled' => 'This number can no longer sign in. Ask your supervisor for help.',
      _ => null,
    };
