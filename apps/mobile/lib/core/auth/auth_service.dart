import 'package:flutter/foundation.dart';

import '../api/api_client.dart';

/// The signed-in Firebase identity, as much of it as the app needs.
@immutable
class AuthUser {
  const AuthUser({
    required this.uid,
    this.email,
    this.phoneNumber,
    this.displayName,
    this.emailVerified = false,
    this.usesPassword = false,
  });

  final String uid;
  final String? email;

  /// E.164, for a sign-in with a mobile number.
  final String? phoneNumber;
  final String? displayName;
  final bool emailVerified;

  /// Signed in with an email and password (as opposed to Google).
  final bool usesPassword;

  @override
  bool operator ==(Object other) =>
      other is AuthUser &&
      other.uid == uid &&
      other.email == email &&
      other.phoneNumber == phoneNumber &&
      other.displayName == displayName &&
      other.emailVerified == emailVerified &&
      other.usesPassword == usesPassword;

  @override
  int get hashCode => Object.hash(uid, email, phoneNumber, displayName, emailVerified, usesPassword);

  @override
  String toString() => 'AuthUser($uid, verified=$emailVerified, password=$usesPassword)';
}

/// A code that was sent, and what is needed to check it or send another.
@immutable
class PhoneCode {
  const PhoneCode({required this.verificationId, this.resendToken});

  final String verificationId;

  /// Lets Android send again to the same number at once. It lives only as long as the process.
  final int? resendToken;
}

/// What became of asking for a code ([AuthService.verifyPhone]).
sealed class PhoneAuthEvent {
  const PhoneAuthEvent();
}

/// The SMS is on its way.
final class PhoneCodeSentEvent extends PhoneAuthEvent {
  const PhoneCodeSentEvent(this.code);
  final PhoneCode code;
}

/// Android proved the number by itself: it read the SMS, or needed none (then nothing was sent).
final class PhoneVerifiedEvent extends PhoneAuthEvent {
  const PhoneVerifiedEvent(this.proof, {this.smsCode});
  final PhoneProof proof;

  /// The code it read, to show in the field; null when none was sent.
  final String? smsCode;
}

/// Proof of a mobile number, to sign in with. It works once.
sealed class PhoneProof {
  const PhoneProof();
}

/// The code the person typed.
final class TypedCodeProof extends PhoneProof {
  const TypedCodeProof({required this.verificationId, required this.smsCode});
  final String verificationId;
  final String smsCode;
}

/// What Android answered by itself; [credential] is the SDK's own object.
final class AutomaticProof extends PhoneProof {
  const AutomaticProof(this.credential);
  final Object credential;
}

/// A sign-in step failed. [code] is Firebase's stable code without the
/// `auth/` prefix (`wrong-password`, `too-many-requests`, …), or one of the
/// app's own: [cancelled] when the person closed the Google sheet,
/// [notConfigured] for a build without Firebase, [regionNotEnabled] and
/// [smsUnavailable] for two refusals to send an SMS that Firebase tells apart
/// only in its message, [unknown] otherwise.
/// Turn it into words with `authErrorMessage` (auth_copy.dart).
@immutable
class AuthFailure implements Exception {
  const AuthFailure(this.code, [this.detail]);

  static const cancelled = 'cancelled';
  static const notConfigured = 'not-configured';
  static const regionNotEnabled = 'region-not-enabled';
  static const smsUnavailable = 'sms-unavailable';
  static const unknown = 'unknown';

  final String code;

  /// The SDK's own message, for the log only (it is written for developers).
  final String? detail;

  @override
  bool operator ==(Object other) => other is AuthFailure && other.code == code;

  @override
  int get hashCode => code.hashCode;

  @override
  String toString() => 'AuthFailure($code${detail == null ? '' : ': $detail'})';
}

/// Everything the app does with Firebase Auth (and Google), behind one
/// interface so the gate and the screens are tested with a fake.
///
/// Every method throws [AuthFailure] and nothing else, except [idToken]:
/// null when the sign-in is over, `ApiNetworkError` when a token could not be
/// minted (offline), never a reason to sign out.
abstract interface class AuthService implements IdTokenSource {
  /// The user Firebase restored from its own storage at start-up (null when
  /// nobody is signed in). Completes once Firebase has finished restoring.
  Future<AuthUser?> restoredUser();

  /// Sign-in and sign-out, including ones the app did not ask for (an account
  /// disabled in the Firebase console, a revoked refresh token).
  Stream<AuthUser?> authStateChanges();

  AuthUser? get currentUser;

  Future<AuthUser> signInWithEmail(String email, String password);

  /// Opens the system Google account sheet. [AuthFailure.cancelled] when the
  /// person closes it.
  Future<AuthUser> signInWithGoogle();

  /// Sends a code by SMS to [e164] (docs/mobile-number-sign-in.md). The stream says when it is sent
  /// and, on Android, when the phone proved the number by itself; it ends with that or with an
  /// [AuthFailure]. Cancelling the subscription is how to give up: nothing later is heard.
  Stream<PhoneAuthEvent> verifyPhone(String e164, {int? resendToken});

  Future<AuthUser> signInWithPhone(PhoneProof proof);

  /// Creates an email/password account (the invite flow only: there is no
  /// self sign-up).
  Future<AuthUser> createPasswordAccount(String email, String password);

  Future<void> sendPasswordReset(String email);

  Future<void> sendEmailVerification();

  /// Re-reads the user from Firebase (after they clicked the link), so
  /// [AuthUser.emailVerified] is current. Null when nobody is signed in.
  Future<AuthUser?> reloadUser();

  /// Signs out of Firebase and Google, so the next Google sign-in asks which
  /// account rather than silently reusing the last one.
  Future<void> signOut();
}

/// A build without Firebase config (a dev build with no `env/*.json` keys):
/// nobody is ever signed in and every sign-in says so.
class UnconfiguredAuthService implements AuthService {
  const UnconfiguredAuthService();

  static const _failure = AuthFailure(AuthFailure.notConfigured);

  @override
  Future<AuthUser?> restoredUser() async => null;

  @override
  Stream<AuthUser?> authStateChanges() => const Stream.empty();

  @override
  AuthUser? get currentUser => null;

  @override
  Future<String?> idToken({bool forceRefresh = false}) async => null;

  @override
  Future<AuthUser> signInWithEmail(String email, String password) => Future.error(_failure);

  @override
  Future<AuthUser> signInWithGoogle() => Future.error(_failure);

  @override
  Stream<PhoneAuthEvent> verifyPhone(String e164, {int? resendToken}) => Stream.error(_failure);

  @override
  Future<AuthUser> signInWithPhone(PhoneProof proof) => Future.error(_failure);

  @override
  Future<AuthUser> createPasswordAccount(String email, String password) => Future.error(_failure);

  @override
  Future<void> sendPasswordReset(String email) => Future.error(_failure);

  @override
  Future<void> sendEmailVerification() async {}

  @override
  Future<AuthUser?> reloadUser() async => null;

  @override
  Future<void> signOut() async {}
}
