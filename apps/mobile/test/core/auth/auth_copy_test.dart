import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/auth/auth_copy.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart';

void main() {
  String msg(String code, [AuthAction action = AuthAction.signIn]) => authErrorMessage(AuthFailure(code), action: action);

  test('a wrong password reads differently on the sign-in and invite pages', () {
    for (final code in ['wrong-password', 'invalid-credential', 'invalid-login-credentials']) {
      expect(msg(code), 'That email and password don\'t match. Try again, or reset your password.');
      expect(msg(code, AuthAction.invite), 'That password does not match this address. Try again, or use Google instead.');
    }
  });

  test('user-not-found: no account on sign-in and reset; "create one" on the invite', () {
    expect(msg('user-not-found'), 'No account found with this email address');
    expect(msg('user-not-found', AuthAction.passwordReset), 'No account found with this email address');
    expect(msg('user-not-found', AuthAction.invite), 'That address has no password yet. Create one below.');
    expect(msg('invalid-email', AuthAction.passwordReset), 'No account found with this email address');
  });

  test('the console\'s copy for throttling, network, weak password and an existing password', () {
    expect(msg('too-many-requests'), 'Too many attempts. Wait a minute and try again.');
    expect(msg('network-request-failed'), 'We could not reach the network. Check your connection and try again.');
    expect(msg('weak-password', AuthAction.invite), 'That password is too easy to guess. Make it longer.');
    expect(
      msg('email-already-in-use', AuthAction.invite),
      'That address already has a password. Enter it and we will add this organisation to it.',
    );
  });

  test('Google outcomes and an unconfigured build have their own sentences', () {
    expect(msg(AuthFailure.cancelled), 'The Google window closed before you finished. Try again.');
    expect(msg('google-unavailable'), contains('Use your email and password'));
    expect(msg('google-config'), contains('isn\'t set up'));
    expect(msg(AuthFailure.notConfigured), contains('can\'t sign anyone in'));
  });

  test('an unknown code never shows the SDK\'s developer message', () {
    expect(authErrorMessage(const AuthFailure('internal-error', 'Firebase: Error (auth/internal-error).')),
        'That did not work. Try again.');
  });

  group('a mobile number (docs/mobile-number-sign-in.md): what happened and what to do next', () {
    const again = 'That did not work. Try again.';
    final said = {
      'invalid-phone-number': 'This is not a valid mobile number. Check it and try again.',
      'too-many-requests': 'Too many tries. Wait for some time and try again, or ask your supervisor.',
      'quota-exceeded': 'We cannot send codes right now. Try again later, or ask your supervisor.',
      AuthFailure.smsUnavailable: 'We cannot send codes right now. Try again later, or ask your supervisor.',
      AuthFailure.regionNotEnabled: 'We cannot send a code to numbers in this country. Use another number.',
      'operation-not-allowed': 'Signing in with a mobile number is not available right now. Ask your supervisor.',
      'invalid-verification-code': 'That code is not right. Check the SMS and enter it again.',
      'session-expired': 'This code has expired. Tap “Send again” to get a new one.',
      'invalid-verification-id': 'This code has expired. Tap “Send again” to get a new one.',
      'app-not-authorized': 'This app could not be checked, so no code was sent. Update the app, or ask your supervisor.',
      'missing-client-identifier':
          'This app could not be checked, so no code was sent. Update the app, or ask your supervisor.',
      'captcha-check-failed': 'This app could not be checked, so no code was sent. Update the app, or ask your supervisor.',
      'web-context-cancelled': 'The check was closed before it finished. Try again.',
      'network-request-failed': 'We could not reach the network. Check your connection and try again.',
      'user-disabled': 'This account has been switched off. Ask your supervisor.',
      'internal-error': again,
    };
    said.forEach((code, words) => test(code, () => expect(msg(code, AuthAction.phone), words)));

    test('only a code that is no more use lets the agent send another at once', () {
      expect([for (final c in said.keys) if (phoneCodeExpired(AuthFailure(c))) c], ['session-expired', 'invalid-verification-id']);
    });

    test('only a code that was refused has to be typed again', () {
      expect(
        [for (final c in said.keys) if (phoneCodeRefused(AuthFailure(c))) c],
        ['invalid-verification-code', 'session-expired', 'invalid-verification-id'],
      );
    });

    test('an email sign-in keeps its own words', () {
      expect(msg('too-many-requests'), 'Too many attempts. Wait a minute and try again.');
      expect(msg('operation-not-allowed'), again);
    });
  });
}
