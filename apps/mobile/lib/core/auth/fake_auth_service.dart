import 'dart:async';

import 'auth_service.dart';

/// An in-memory [AuthService] for tests and for running the screens without
/// Firebase. Accounts are registered with [addPasswordAccount]; Google returns
/// [googleUser]; [verifyPhone] sends no SMS: a test says what happens through
/// [codeSent], [autoVerify] and [failSend], and [smsCode] is the right code.
/// [failNext] makes the next call fail with a given code.
class FakeAuthService implements AuthService {
  FakeAuthService({AuthUser? signedIn, this.googleUser, this.restoreDelay = Duration.zero}) : _user = signedIn;

  AuthUser? _user;

  /// What the Google sheet answers with; null behaves as a cancelled sheet.
  AuthUser? googleUser;

  /// Who a proved mobile number signs in.
  AuthUser phoneUser = const AuthUser(uid: 'fb-u1', phoneNumber: '+919876544821');

  /// How long [restoredUser] takes (Firebase reads its keychain/disk).
  Duration restoreDelay;

  /// How long [signOut] takes (Google's session goes first).
  Duration signOutDelay = Duration.zero;

  /// Google and SMS codes are answered once this completes; null: at once.
  Future<void>? proofAnswered;

  /// The code "sent" to the phone.
  String smsCode = '123456';

  /// Whether a code is sent as soon as it is asked for; off, a test calls [codeSent] itself.
  bool sendsCodes = true;

  /// The numbers a code was asked for, and the token each asked with, in order.
  final List<({String e164, int? resendToken})> codeRequests = [];
  StreamController<PhoneAuthEvent>? _phone;
  Object? _phoneCredential;

  final Map<String, ({String password, AuthUser user})> _accounts = {};
  final StreamController<AuthUser?> _changes = StreamController<AuthUser?>.broadcast();
  final List<String> _failures = [];

  /// Tokens handed out, in order (`forceRefresh` ones end in `!`).
  final List<String> tokensIssued = [];
  final List<String> resetEmailsSent = [];
  int verificationEmailsSent = 0;
  int signOuts = 0;

  /// Set to simulate the address being verified in the mail app.
  bool verifyOnReload = false;

  /// The ID token prefix; tests change it to tell sessions apart.
  String tokenPrefix = 'token';

  /// What the next [idToken] calls throw, one each, in order (an
  /// `ApiNetworkError` stands for Firebase failing to mint offline).
  final List<Object> idTokenErrors = [];

  void addPasswordAccount(String email, String password, {String? uid, bool verified = true}) {
    _accounts[email.toLowerCase()] = (
      password: password,
      user: AuthUser(uid: uid ?? 'uid-$email', email: email, emailVerified: verified, usesPassword: true),
    );
  }

  /// The next call that can fail throws `AuthFailure(code)`.
  void failNext(String code) => _failures.add(code);

  void _maybeFail() {
    if (_failures.isNotEmpty) throw AuthFailure(_failures.removeAt(0));
  }

  void _set(AuthUser? user) {
    _user = user;
    _changes.add(user);
  }

  /// Simulates Firebase signing the user out on its own (a disabled account).
  void externalSignOut() => _set(null);

  /// Simulates a sign-in that did not come through this app's buttons.
  void externalSignIn(AuthUser user) => _set(user);

  @override
  Future<AuthUser?> restoredUser() async {
    if (restoreDelay > Duration.zero) await Future<void>.delayed(restoreDelay);
    return _user;
  }

  @override
  Stream<AuthUser?> authStateChanges() => _changes.stream;

  @override
  AuthUser? get currentUser => _user;

  @override
  Future<String?> idToken({bool forceRefresh = false}) async {
    final u = _user;
    if (u == null) return null;
    if (idTokenErrors.isNotEmpty) throw idTokenErrors.removeAt(0);
    final t = '$tokenPrefix-${u.uid}${forceRefresh ? '!' : ''}';
    tokensIssued.add(t);
    return t;
  }

  @override
  Future<AuthUser> signInWithEmail(String email, String password) async {
    _maybeFail();
    final account = _accounts[email.trim().toLowerCase()];
    if (account == null) throw const AuthFailure('user-not-found');
    if (account.password != password) throw const AuthFailure('wrong-password');
    _set(account.user);
    return account.user;
  }

  @override
  Future<AuthUser> signInWithGoogle() async {
    await proofAnswered;
    _maybeFail();
    final g = googleUser;
    if (g == null) throw const AuthFailure(AuthFailure.cancelled);
    _set(g);
    return g;
  }

  /// Whether a screen is still waiting to hear about a code.
  bool get verifyingPhone => _phone?.hasListener ?? false;

  @override
  Stream<PhoneAuthEvent> verifyPhone(String e164, {int? resendToken}) {
    codeRequests.add((e164: e164, resendToken: resendToken));
    _phone = StreamController<PhoneAuthEvent>();
    if (_failures.isNotEmpty) {
      failSend(_failures.removeAt(0));
    } else if (sendsCodes) {
      codeSent();
    }
    return _phone!.stream;
  }

  /// The SMS is on its way.
  void codeSent() {
    final n = codeRequests.length;
    _phone!.add(PhoneCodeSentEvent(PhoneCode(verificationId: 'verification-$n', resendToken: n)));
  }

  /// Android proved the number by itself, from the SMS ([code]) or without one.
  void autoVerify({String? code}) =>
      _phone!.add(PhoneVerifiedEvent(AutomaticProof(_phoneCredential = Object()), smsCode: code));

  void failSend(String code) => _phone!.addError(AuthFailure(code));

  @override
  Future<AuthUser> signInWithPhone(PhoneProof proof) async {
    await proofAnswered;
    _maybeFail();
    switch (proof) {
      case TypedCodeProof(:final verificationId, :final smsCode):
        // Only the last code sent works. One restored after a restart was sent by another process.
        final n = codeRequests.length;
        if (n > 0 && verificationId != 'verification-$n') throw const AuthFailure('session-expired');
        if (smsCode != this.smsCode) throw const AuthFailure('invalid-verification-code');
      case AutomaticProof(:final credential):
        if (!identical(credential, _phoneCredential)) throw const AuthFailure('session-expired');
    }
    final user = phoneUser;
    _set(user);
    return user;
  }

  @override
  Future<AuthUser> createPasswordAccount(String email, String password) async {
    _maybeFail();
    if (_accounts.containsKey(email.trim().toLowerCase())) throw const AuthFailure('email-already-in-use');
    addPasswordAccount(email, password, verified: false);
    final user = _accounts[email.trim().toLowerCase()]!.user;
    _set(user);
    return user;
  }

  @override
  Future<void> sendPasswordReset(String email) async {
    _maybeFail();
    resetEmailsSent.add(email);
  }

  @override
  Future<void> sendEmailVerification() async {
    _maybeFail();
    verificationEmailsSent++;
  }

  @override
  Future<AuthUser?> reloadUser() async {
    _maybeFail();
    final u = _user;
    if (u == null) return null;
    if (verifyOnReload && !u.emailVerified) {
      _user = AuthUser(uid: u.uid, email: u.email, displayName: u.displayName, emailVerified: true, usesPassword: u.usesPassword);
    }
    return _user;
  }

  @override
  Future<void> signOut() async {
    signOuts++;
    if (signOutDelay > Duration.zero) await Future<void>.delayed(signOutDelay);
    _set(null);
  }

  Future<void> dispose() async {
    unawaited(_phone?.close());
    await _changes.close();
  }
}
