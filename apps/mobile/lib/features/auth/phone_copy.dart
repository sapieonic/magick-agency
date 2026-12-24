import 'package:agency_wire/agency_wire.dart';

/// The words of signing in with a mobile number (docs/mobile-number-sign-in.md). What is wrong with
/// a typed number is `SignInNumberError`'s; what Firebase refused is `authErrorMessage`'s.
abstract final class PhoneCopy {
  static const title = 'Sign in with mobile number';

  /// Their own number in a sentence, never broken over two lines.
  static String number(String e164) => formatSignInNumber(e164).replaceAll(' ', '\u00A0');

  static const numberLabel = 'Mobile number';
  static const numberHelper = 'We will send you a code by SMS.';
  static const countryLabel = 'Country';
  static const pickCountry = 'Choose your country';
  static const sendCode = 'Send code';
  static const sending = 'Sending code…';

  static const codeLabel = 'Code';
  static const codeSentTo = 'Enter the 6-digit code we sent to';
  static const change = 'Change';
  static const signIn = 'Sign in';
  static const signingIn = 'Signing in…';
  static const codeMissing = 'Enter the 6-digit code from the SMS.';
  static const sendAgain = 'Send again';
  static String sendAgainIn(int seconds) => 'Send again in $seconds s';
  static const newCodeSent = 'We sent a new code.';
  static const slow = 'This is taking too long. Check your connection and try again.';

  static const notAvailable = 'Signing in with a mobile number is not available right now. Ask your supervisor.';
  static const checkingOffer = 'Please wait…';
  static const offerUnreachable = 'We could not reach the network. Check your connection. We will keep trying.';
  static const backToSignIn = 'Back to sign in';

  /// On an invitation: a number with another ending costs no SMS (MN5).
  static String invitedEnding(String last4) => 'This invitation is for the mobile number ending $last4.';
  static String otherEnding(String last4) => '${invitedEnding(last4)} Enter that number.';

  /// The ending was right and the number still was not.
  static const sameEndingOtherNumber =
      'This number has the same ending, but it is not the invited number. Check it, or ask your supervisor.';

  /// The server no longer takes the sign-in the invitation was to be accepted with.
  static const provedTooLongAgo = 'Your sign-in has expired. Enter your number again to get a new code.';

  /// On an invitation of any kind, while a call keeps the agent at the station.
  static const finishCallFirst = 'Finish your call first, then open this invitation again.';

  /// On an invitation, to somebody already signed in with a number of that ending.
  static String signedInAs(String e164) => 'You are signed in with ${number(e164)}.';
  static const acceptInvitation = 'Accept invitation';

  static const inviteTitle = 'You have an invitation';
  static String inviteTitleMany(int n) => 'You have $n invitations';
  static const acceptAll = 'Accept all';
  static const accept = 'Accept';
  static const accepting = 'Accepting…';
  static const notNow = 'Not now';
  static const inviteStranger = 'If you do not know who this is from, tap “Not now” and ask your supervisor.';

  /// Who invited them, to where, dropping what cannot be named.
  static String invited(PendingPhoneInvitation i) {
    final role = i.role == Role.agent ? 'an agent' : 'a team member';
    return switch ((i.inviterName, i.tenantName)) {
      (final by?, final org?) => '$by invited you to join $org as $role.',
      (null, final org?) => 'You are invited to join $org as $role.',
      (final by?, null) => '$by invited you to work as $role.',
      (null, null) => 'You are invited to work as $role.',
    };
  }

  static String signedInWith(String e164) => 'You signed in with ${number(e164)}.';

  static const expiredTitle = 'Your invitation has expired';
  static const expiredBody = 'Ask your supervisor to send it again. Then tap “Check again”.';
  static const pausedTitle = 'Your access is paused';

  /// No reason is given: the server does not say which one it was.
  static const pausedBody =
      'Ask your supervisor to turn it back on. Then tap “Check again”.';
  static const unknownTitle = 'This number is not invited';
  static String unknownBody(String e164) =>
      'Nobody has invited ${number(e164)} yet. If your supervisor invited another number, use that one. If not, ask '
      'them to invite this number. Then tap “Check again”.';

  static const checkAgain = 'Check again';
  static const checking = 'Checking…';
  static const noChange = 'Nothing has changed yet. Ask your supervisor, then check again.';
  static const otherNumber = 'Use a different number';
  static const signingOut = 'Signing out…';
}
