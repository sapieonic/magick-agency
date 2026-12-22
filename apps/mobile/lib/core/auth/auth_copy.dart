import 'package:agency_wire/agency_wire.dart' show SignInNumberError;

import 'auth_service.dart';

/// Where a Firebase failure is being explained: the wording of a few codes
/// depends on what the person was doing.
enum AuthAction { signIn, passwordReset, invite, phone }

/// A Firebase failure as a sentence for the agent, in the console's words
/// (`agencyInviteJoinCopy.credentialMessage`, the sign-in and reset pages).
/// Firebase's own messages are written for developers, so they are never
/// shown; an unrecognised code gets a plain retry line.
String authErrorMessage(AuthFailure failure, {AuthAction action = AuthAction.signIn}) {
  final phone = action == AuthAction.phone ? _phoneMessage(failure.code) : null;
  if (phone != null) return phone;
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

/// Firebase's refusals of a mobile number, of sending a code and of a code, each with what to do
/// next; null for a code that is not about these. Firebase says `region-not-enabled` as
/// `operation-not-allowed` (firebase_auth_service.dart, `authFailureCode`).
String? _phoneMessage(String code) => switch (code) {
      'invalid-phone-number' || 'missing-phone-number' => SignInNumberError.invalid.message,
      AuthFailure.regionNotEnabled => SignInNumberError.countryNotAllowed.message,
      'too-many-requests' => 'Too many tries. Wait for some time and try again, or ask your supervisor.',
      'quota-exceeded' || AuthFailure.smsUnavailable => 'We cannot send codes right now. Try again later, or ask your supervisor.',
      'invalid-verification-code' || 'missing-verification-code' || 'invalid-credential' =>
        'That code is not right. Check the SMS and enter it again.',
      'session-expired' ||
      'code-expired' ||
      'invalid-verification-id' ||
      'missing-verification-id' =>
        'This code has expired. Tap “Send again” to get a new one.',
      'app-not-authorized' ||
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
        'This app could not be checked, so no code was sent. Update the app, or ask your supervisor.',
      'web-context-cancelled' || 'web-context-canceled' || 'web-context-already-presented' =>
        'The check was closed before it finished. Try again.',
      'web-network-request-failed' => 'We could not reach the network. Check your connection and try again.',
      'operation-not-allowed' || 'admin-restricted-operation' =>
        'Signing in with a mobile number is not available right now. Ask your supervisor.',
      _ => null,
    };
