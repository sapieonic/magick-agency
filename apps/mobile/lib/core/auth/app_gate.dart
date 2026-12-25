import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:collection/collection.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/providers.dart';
import '../access/tenant_access.dart' show TenantAccessSync, tenantAccessSyncProvider;
import '../api/api_client.dart';
import '../api/api_error.dart';
import '../session/account_choice.dart';
import '../session/client_config.dart';
import '../session/session_api.dart';
import '../session/session_store.dart';
import '../station/station_signals.dart';
import '../telemetry/log.dart';
import 'auth_providers.dart';
import 'auth_service.dart';

/// Where the agent stands before any agency screen can open. The router
/// redirects on this and nothing else, so every entry path (cold start, an
/// invite link, a 401, an account switch) resolves the same way.
///
/// The names [AppGate], its subtypes and [appGateProvider] are a fixed
/// interface: `lib/app/router.dart` depends on them. Every state has value
/// equality, so setting an equal state does not re-run the router.
sealed class AppGate {
  const AppGate();
}

/// Start-up: reading the version gate, Firebase's persisted user and the session.
@immutable
final class GateLoading extends AppGate {
  const GateLoading({this.notice});

  /// Set while start-up cannot reach the server and is retrying on its own:
  /// what to tell the agent (the splash shows it).
  final String? notice;

  @override
  bool operator ==(Object other) => other is GateLoading && other.notice == notice;
  @override
  int get hashCode => Object.hash(GateLoading, notice);
}

/// The server's `GET /client-config` says this build is below `min_supported`.
@immutable
final class GateUpdateRequired extends AppGate {
  const GateUpdateRequired({required this.storeUrl, required this.minSupported});
  final String? storeUrl;
  final String minSupported;

  @override
  bool operator ==(Object other) =>
      other is GateUpdateRequired && other.storeUrl == storeUrl && other.minSupported == minSupported;
  @override
  int get hashCode => Object.hash(GateUpdateRequired, storeUrl, minSupported);
}

@immutable
final class GateSignedOut extends AppGate {
  const GateSignedOut({this.notice, this.opensPhoneSignIn = false});

  /// Why the agent was signed out when it was not their choice
  /// ("Your sign-in has expired…"); the sign-in screen shows it.
  final String? notice;

  /// Whether the way in is the mobile number screen, not the sign-in screen. At start-up, when the
  /// app was stopped while a sign-in code was on its way ([SessionStore.readPhoneCode]); and for
  /// somebody who signs in with a mobile number and was signed out without asking for it, since a
  /// new code is their only way back.
  final bool opensPhoneSignIn;

  @override
  bool operator ==(Object other) =>
      other is GateSignedOut && other.notice == notice && other.opensPhoneSignIn == opensPhoneSignIn;
  @override
  int get hashCode => Object.hash(GateSignedOut, notice, opensPhoneSignIn);
}

/// Signed in to Firebase with an address that is not verified yet.
@immutable
final class GateEmailUnverified extends AppGate {
  const GateEmailUnverified({required this.email});
  final String email;

  @override
  bool operator ==(Object other) => other is GateEmailUnverified && other.email == email;
  @override
  int get hashCode => Object.hash(GateEmailUnverified, email);
}

/// Firebase knows the person, the agency does not (`403 no_membership`).
@immutable
final class GateNoMembership extends AppGate {
  const GateNoMembership({required this.email, this.phone});
  final String? email;

  /// The mobile number they signed in with (E.164), when it was one.
  final String? phone;

  @override
  bool operator ==(Object other) => other is GateNoMembership && other.email == email && other.phone == phone;
  @override
  int get hashCode => Object.hash(GateNoMembership, email, phone);
}

/// The mobile number just proved has open invitations, and the person has not said yes to them
/// (`403 invite_pending`, docs/mobile-number-sign-in.md MN6).
@immutable
final class GateInvitePending extends AppGate {
  const GateInvitePending({required this.phone, required this.invitations});
  final String? phone;
  final List<PendingPhoneInvitation> invitations;

  @override
  bool operator ==(Object other) =>
      other is GateInvitePending &&
      other.phone == phone &&
      const ListEquality<PendingPhoneInvitation>().equals(other.invitations, invitations);
  @override
  int get hashCode => Object.hash(GateInvitePending, phone, Object.hashAll(invitations));
}

/// The number was invited, but no invitation to it is still open (`403 invite_expired`, MN6).
@immutable
final class GateInviteExpired extends AppGate {
  const GateInviteExpired({required this.phone});
  final String? phone;

  @override
  bool operator ==(Object other) => other is GateInviteExpired && other.phone == phone;
  @override
  int get hashCode => Object.hash(GateInviteExpired, phone);
}

/// Signed in, but every seat is paused until a supervisor turns it back on (`access_paused`, MN12;
/// a number not used for a long time is one cause of several).
@immutable
final class GateAccessPaused extends AppGate {
  const GateAccessPaused({required this.phone});
  final String? phone;

  @override
  bool operator ==(Object other) => other is GateAccessPaused && other.phone == phone;
  @override
  int get hashCode => Object.hash(GateAccessPaused, phone);
}

/// Signed in, but more than one account and none chosen yet ([choices]), or
/// no account to work in at all ([choices] empty).
@immutable
final class GateNeedsAccount extends AppGate {
  const GateNeedsAccount({this.choices = const []});
  final List<AccountChoice> choices;

  @override
  bool operator ==(Object other) => other is GateNeedsAccount && const ListEquality<AccountChoice>().equals(other.choices, choices);
  @override
  int get hashCode => Object.hash(GateNeedsAccount, Object.hashAll(choices));
}

/// Ready: [tenantId]/[accountId] are set on the request scope.
@immutable
final class GateReady extends AppGate {
  const GateReady({
    required this.userId,
    required this.displayName,
    required this.email,
    this.phone,
    required this.tenantId,
    required this.accountId,
    required this.accountName,
    this.tenantName = '',
    this.accounts = const [],
  });

  final String userId;
  final String displayName;
  final String? email;

  /// The mobile number they sign in with (E.164); null for a person who signs in by email. In
  /// full only on their own screens, never in a log or telemetry (MN11).
  final String? phone;
  final String tenantId;
  final String accountId;
  final String accountName;
  final String tenantName;

  /// Every account the agent can switch to (this one included).
  final List<AccountChoice> accounts;

  AccountChoice get current =>
      AccountChoice(tenantId: tenantId, tenantName: tenantName, accountId: accountId, accountName: accountName);

  @override
  bool operator ==(Object other) =>
      other is GateReady &&
      other.userId == userId &&
      other.displayName == displayName &&
      other.email == email &&
      other.phone == phone &&
      other.tenantId == tenantId &&
      other.accountId == accountId &&
      other.accountName == accountName &&
      other.tenantName == tenantName &&
      const ListEquality<AccountChoice>().equals(other.accounts, accounts);

  @override
  int get hashCode =>
      Object.hash(userId, displayName, email, phone, tenantId, accountId, accountName, tenantName, accounts.length);
}

/// How an invited agent gets a Firebase credential on the invite page.
sealed class InviteCredentialRequest {
  const InviteCredentialRequest();
}

final class InviteViaGoogle extends InviteCredentialRequest {
  const InviteViaGoogle();
}

/// A new email/password account at the invited address.
final class InviteCreatePassword extends InviteCredentialRequest {
  const InviteCreatePassword(this.email, this.password);
  final String email;
  final String password;
}

/// The invited address already has a password (invited to a second workspace).
final class InviteSignInPassword extends InviteCredentialRequest {
  const InviteSignInPassword(this.email, this.password);
  final String email;
  final String password;
}

/// The invited mobile number, proved with a code.
final class InviteViaPhone extends InviteCredentialRequest {
  const InviteViaPhone(this.proof);
  final PhoneProof proof;
}

/// A call holds the station, so the invitation cannot be accepted before it ends. Nothing was
/// claimed. Expected, so never logged as a fault.
@immutable
final class InviteHeldByCall implements Exception {
  const InviteHeldByCall();

  @override
  String toString() => 'InviteHeldByCall';
}

/// The proof or claim answered after the person had done something else: signed out or in, or gone on
/// to another invitation. It changed nothing, and there is no credential of its own to drop.
@immutable
final class InviteStepOver implements Exception {
  const InviteStepOver();

  @override
  String toString() => 'InviteStepOver';
}

/// Shown on the sign-in screen after the server stopped accepting the sign-in.
const sessionExpiredNotice = ApiUnauthorized.expiredMessage;

/// Shown on the sign-in screen after the server ended the sign-in on purpose
/// (`session_revoked`, SEC21: Sign out of all devices, or removed from their
/// last seat), in the console's words.
const sessionSignedOutNotice = ApiUnauthorized.signedOutMessage;

/// Shown instead of either to a person who signs in with a mobile number, on the screen that asks
/// for it, in the console's words.
const newCodeNotice = 'Your sign-in has ended. Please sign in again with a new code.';

/// The notice for a sign-out the server forced: [error]'s, or the expired one.
String forcedSignOutNotice(ApiUnauthorized? error) => error?.userMessage ?? sessionExpiredNotice;

const _forcedNotices = {
  sessionExpiredNotice,
  sessionSignedOutNotice,
  ApiUnauthorized.usePhoneMessage,
  ApiUnauthorized.useEmailMessage,
};

bool _isForcedNotice(String? notice) => _forcedNotices.contains(notice);

/// The gate's state machine.
///
/// Start-up runs the version check (`GET /client-config`) and Firebase's
/// restore together; a failed version read is logged and ignored, never a
/// reason to stop. Then `POST /auth/session` → `GET /accounts/mine` (per
/// workspace) → the account pick → [RequestScope] → [GateReady].
///
/// Sign-outs the agent did not ask for (a 401 anywhere, Firebase dropping the
/// user) are held while a call or its wrap-up is on screen, or a soft-phone
/// call owes its outcome, and happen as soon as it ends: cutting a customer off
/// to show a sign-in form helps nobody.
///
/// The invite page holds the gate while it gets a credential, so that
/// credential is never turned into a session by the auth listener: the claim
/// is what creates the session ([claimInvite]).
class AppGateNotifier extends Notifier<AppGate> {
  static final _log = Log('gate');

  StreamSubscription<AuthUser?>? _authSub;
  ProviderSubscription<StationSignals>? _signalsSub;
  Timer? _retryTimer;

  /// Re-checks a held sign-out on a clock: a call that went live unseen (a
  /// dial the app was never told of) can end unseen too, and then no signal
  /// ever changes.
  Timer? _deferredRecheck;
  int _retries = 0;

  /// Bumped by every resolution; an async step whose run is stale stops.
  int _run = 0;

  /// The Firebase uid resolved or being resolved; null when signed out.
  String? _uid;

  /// Whether [_uid] signed in with a mobile number and has no email address.
  bool _byPhone = false;
  bool _starting = true;
  bool _updateRequired = false;
  int _manualAuth = 0;
  bool _holdingInvite = false;

  /// A sign-out waiting for the call to end ('' = no notice).
  String? _deferredSignOut;

  /// The sign-out under way (it takes the agent off duty first), until it is done or refused. Who is
  /// signed in is settled only then.
  Completer<void>? _signOutRun;

  /// The proof or claim of an invitation the person waits for ([_runInviteStep]). What they do next
  /// takes its place, so one that answers late, or never, holds nothing up and changes nothing.
  Object? _inviteStep;
  SessionResponse? _session;
  final Set<String> _verificationSentTo = {};

  AuthService get _auth => ref.read(authServiceProvider);
  SessionApi get _api => ref.read(sessionApiProvider);
  SessionStore get _store => ref.read(sessionStoreProvider);
  RequestScope get _scope => ref.read(requestScopeProvider);
  IdTokenHold get _tokenHold => ref.read(idTokenHoldProvider);
  SessionAccessStore get _access => ref.read(sessionAccessProvider.notifier);
  TenantAccessSync get _accessSync => ref.read(tenantAccessSyncProvider);

  @override
  AppGate build() {
    _authSub = ref.read(authServiceProvider).authStateChanges().listen(_onAuthEvent);
    ref.onDispose(() {
      _run++;
      unawaited(_authSub?.cancel());
      _retryTimer?.cancel();
      _deferredRecheck?.cancel();
      _signalsSub?.close();
    });
    unawaited(Future.microtask(_start));
    return const GateLoading();
  }

  bool _current(int run) => ref.mounted && run == _run;

  /// Whether a call or its wrap-up is on screen, or a soft-phone call ended
  /// and owes its outcome (signing out would close the session and let the
  /// outcome lapse).
  bool get _callActive => _holds(ref.read(stationSignalsProvider));

  static bool _holds(StationSignals s) => s.callActive || s.outcomeOwed;

  // ─── Start-up ─────────────────────────────────────────────────────────────

  Future<void> _start() async {
    if (!ref.mounted) return;
    final run = _run;
    final versionCheck = _checkVersion();
    final restored = _auth.restoredUser().catchError((Object e) {
      _log.warn('Restoring the signed-in user failed', {'error': e.runtimeType.toString()});
      return null;
    });
    final update = await versionCheck;
    final user = await restored;
    if (!ref.mounted) return;
    _starting = false;
    if (update != null) {
      _updateRequired = true;
      _run++;
      state = update;
      return;
    }
    // An invite claim or a button press got there first.
    if (run != _run || _holdingInvite) return;
    if (user != null) return _resolve(user, interactive: false);
    final codeWaiting = await _store.readPhoneCode() != null;
    if (!_current(run) || _holdingInvite) return;
    _signedOut(codeWaiting: codeWaiting);
  }

  /// Nobody is signed in. Every way here forgets the numbers searched (as [_signOutNow] does).
  void _signedOut({String? notice, bool codeWaiting = false}) {
    final opensPhoneSignIn = codeWaiting || (notice != null && _byPhone);
    _forget();
    state = GateSignedOut(notice: notice, opensPhoneSignIn: opensPhoneSignIn);
    unawaited(_store.clearRecentSearches());
  }

  /// `GET /client-config`: the update gate, or null. Never throws: a server
  /// that cannot answer must not keep agents out of a working app.
  Future<GateUpdateRequired?> _checkVersion() async {
    try {
      final identity = ref.read(clientIdentityProvider);
      final config = (await ref.read(clientConfigProvider.notifier).read()).mobile;
      // A version that could not be read is not judged: start, never block.
      if (!identity.versionKnown) return null;
      if (!config.mustUpdate(identity.version)) return null;
      _log.warn('This build is below the supported minimum', {'min': config.minSupported, 'have': identity.version});
      final urls = config.storeUrls;
      return GateUpdateRequired(
        storeUrl: identity.platform == 'ios' ? urls?.ios : urls?.android,
        minSupported: config.minSupported,
      );
    } catch (e) {
      _log.warn('Client config unavailable; starting anyway', {'error': e.toString()});
      return null;
    }
  }

  // ─── Resolution ───────────────────────────────────────────────────────────

  /// From a Firebase user to a gate state. [interactive] calls come from a
  /// button: their network failures go back to the screen (which shows them
  /// beside the button); start-up and listener calls retry on their own.
  Future<void> _resolve(
    AuthUser? user, {
    required bool interactive,
    bool forceRefresh = false,
    bool acceptInvitations = false,
  }) async {
    final run = ++_run;
    _retryTimer?.cancel();
    if (user == null) {
      if (_uid == null) return _signedOut();
      // Firebase dropped the person this was for, and has not said so yet.
      await _signOutUnasked(sessionExpiredNotice);
      return;
    }
    _signedInAs(user);
    try {
      final token = await _auth.idToken(forceRefresh: forceRefresh);
      if (!_current(run)) return;
      if (token == null) throw const ApiUnauthorized();
      final session = await _api.createSession(token, acceptInvitations: acceptInvitations);
      if (!_current(run)) return;
      await _adopt(session, run);
      _retries = 0;
    } on SessionRefused catch (e) {
      if (!_current(run)) return;
      switch (e.refusal.code) {
        case SessionRefusalCode.noMembership || SessionRefusalCode.unknown:
          _log.info('Signed in without a membership');
          state = GateNoMembership(email: user.email, phone: user.phoneNumber);
        case SessionRefusalCode.emailUnverified:
          state = GateEmailUnverified(email: user.email ?? '');
          unawaited(_sendVerificationOnce(user));
        case SessionRefusalCode.invitePending:
          state = GateInvitePending(phone: user.phoneNumber, invitations: e.refusal.invitations);
        case SessionRefusalCode.inviteExpired:
          state = GateInviteExpired(phone: user.phoneNumber);
      }
    } on ApiHttpError catch (e) {
      if (!_current(run)) return;
      if (interactive) rethrow;
      if (e.isServerError) {
        _retryLater(e);
      } else {
        _log.warn('Session refused', {'status': e.status, 'code': e.code});
        _signedOut(notice: e.userMessage);
      }
    } on ApiUnauthorized catch (e) {
      if (!_current(run)) return;
      // The server would not accept Firebase's token (revoked, disabled, too old).
      await _signOutUnasked(forcedSignOutNotice(e));
    } on ApiError catch (e) {
      if (!_current(run)) return;
      if (interactive) rethrow;
      _retryLater(e);
    }
  }

  void _retryLater(ApiError e) {
    final delay = Duration(seconds: [2, 4, 8, 15, 30][_retries.clamp(0, 4)]);
    _retries++;
    _log.warn('Start-up could not reach the server; retrying', {'in_s': delay.inSeconds});
    state = GateLoading(notice: e.userMessage);
    _retryTimer = Timer(delay, retryNow);
  }

  /// Retries a start-up that is waiting on the network (the splash's button).
  void retryNow() {
    _retryTimer?.cancel();
    if (state is! GateLoading || _starting || !ref.mounted) return;
    unawaited(_resolve(_auth.currentUser, interactive: false));
  }

  Future<void> _adopt(SessionResponse session, int run, {String? preferTenantId}) async {
    _session = session;
    // Which workspaces are on hold (docs/tenant-access.md TA14), before any screen of one opens.
    // A session read still out is older than this session and must not land over it.
    _accessSync.reset();
    _access.adopt(session.access);
    if (session.accessPaused) {
      _leaveAccount();
      state = GateAccessPaused(phone: session.user.phoneE164);
      return;
    }
    final choices = await _loadChoices(session);
    if (!_current(run)) return;
    final last = await _store.readLastAccount();
    if (!_current(run)) return;
    switch (pickAccount(choices, last: last, preferTenantId: preferTenantId)) {
      case AccountPicked(:final choice):
        await _select(choice, choices, run);
      case AccountMustChoose():
        _leaveAccount();
        state = GateNeedsAccount(choices: choices);
      case AccountNone():
        _log.warn('Signed in with no account to work in');
        _leaveAccount();
        state = const GateNeedsAccount();
    }
  }

  /// Every account across the workspaces the agent is an active member of,
  /// read in parallel (each call carries its own tenant header).
  Future<List<AccountChoice>> _loadChoices(SessionResponse session) async {
    final activeTenants = {
      for (final m in session.memberships)
        if (m.status == MembershipStatus.active) m.tenantId,
    };
    final tenants = session.tenants.where((t) => activeTenants.contains(t.id)).toList(growable: false);
    final lists = await Future.wait(tenants.map((t) async {
      try {
        return await _api.myAccounts(t.id);
      } on ApiHttpError catch (e) {
        // One workspace refusing (suspended) must not lock the agent out of
        // the others; with a single workspace it is the answer.
        if (tenants.length == 1 || e.isServerError) rethrow;
        _log.warn('Accounts unavailable for one workspace', {'status': e.status});
        return const <AccountSummary>[];
      }
    }));
    return [
      for (var i = 0; i < tenants.length; i++)
        for (final a in lists[i])
          AccountChoice(tenantId: tenants[i].id, tenantName: tenants[i].name, accountId: a.id, accountName: a.name),
    ];
  }

  Future<void> _select(AccountChoice choice, List<AccountChoice> choices, int run) async {
    final session = _session;
    if (session == null || !_current(run)) return;
    _scope
      ..tenantId = choice.tenantId
      ..accountId = choice.accountId;
    if (ref.read(sessionAccessProvider).tenantId != choice.tenantId) _accessSync.reset();
    _access.enter(choice.tenantId);
    await _store.writeLastAccount(LastAccount(tenantId: choice.tenantId, accountId: choice.accountId));
    if (!_current(run)) return;
    final user = session.user;
    state = GateReady(
      userId: user.id,
      displayName: personLabel(displayName: user.displayName, email: user.email, phoneE164: user.phoneE164) ?? '',
      email: user.email,
      phone: user.phoneE164,
      tenantId: choice.tenantId,
      accountId: choice.accountId,
      accountName: choice.accountName,
      tenantName: choice.tenantName,
      accounts: choices,
    );
  }

  /// Signed in, and in no account.
  void _leaveAccount() {
    _scope.clear();
    _access.enter(null);
  }

  void _signedInAs(AuthUser user) {
    _uid = user.uid;
    _byPhone = user.phoneNumber != null && user.email == null;
  }

  void _forget() {
    _uid = null;
    _byPhone = false;
    _tokenHold.token = null;
    _session = null;
    _scope.clear();
    // A session read still out must not bring the old user's holds back.
    _accessSync.reset();
    _access.clear();
  }

  // ─── Auth listener ────────────────────────────────────────────────────────

  void _onAuthEvent(AuthUser? user) {
    if (!ref.mounted || _starting || _updateRequired || _manualAuth > 0 || _holdingInvite) return;
    if (user == null) {
      if (_uid == null) return; // our own sign-out, or nobody was in
      _log.warn('Firebase ended the sign-in');
      unawaited(_signOutUnasked(sessionExpiredNotice));
      return;
    }
    if (user.uid == _uid) return;
    unawaited(_resolve(user, interactive: false));
  }

  /// Firebase signs somebody in at the person's request: the listener leaves it to the caller.
  Future<AuthUser> _manual(Future<AuthUser> Function() signIn) async {
    _manualAuth++;
    try {
      return await signIn();
    } finally {
      _manualAuth--;
    }
  }

  /// An ordinary sign-in, which takes the place of an invitation left behind.
  Future<AuthUser> _ordinary(Future<AuthUser> Function() signIn) async {
    final user = await _manual(signIn);
    _inviteStep = null;
    _holdingInvite = false;
    return user;
  }

  // ─── Sign-in (screens call these) ────────────────────────────────────────

  /// Throws [AuthFailure] for a Firebase refusal and [ApiError] when the
  /// server could not be reached; a refused session becomes a gate state.
  Future<void> signInWithEmail(String email, String password) async {
    final user = await _ordinary(() => _auth.signInWithEmail(email, password));
    await _resolve(user, interactive: true);
  }

  Future<void> signInWithGoogle() async {
    final user = await _ordinary(_auth.signInWithGoogle);
    await _resolve(user, interactive: true);
  }

  /// Signs in with a proved mobile number. Throws [AuthFailure] when the code is refused. The proof
  /// works once, so when the server cannot be reached the splash retries by itself: the agent is
  /// never sent back for another code.
  Future<void> signInWithPhone(PhoneProof proof) async {
    final user = await _ordinary(() => _auth.signInWithPhone(proof));
    unawaited(_store.clearPhoneCode());
    await _resolve(user, interactive: false);
  }

  /// Accept on [GateInvitePending]: takes every open invitation to the number (MN6). Throws
  /// [ApiError] when the server could not be reached.
  Future<void> acceptInvitations() => _resolve(_auth.currentUser, interactive: true, acceptInvitations: true);

  /// "Check again" on a screen that waits for a supervisor. The sign-in stands, so it costs no
  /// new code. Throws [ApiError] when the server could not be reached.
  Future<void> checkAgain() => _resolve(_auth.currentUser, interactive: true);

  Future<void> sendPasswordReset(String email) => _auth.sendPasswordReset(email);

  Future<void> _sendVerificationOnce(AuthUser user) async {
    if (!_verificationSentTo.add(user.uid)) return;
    try {
      await _auth.sendEmailVerification();
    } on AuthFailure catch (e) {
      _log.warn('Verification email not sent', {'code': e.code});
    }
  }

  Future<void> resendVerification() => _auth.sendEmailVerification();

  /// After the agent clicked the link: re-read the user and, when verified,
  /// sign in with a fresh token (the old one still says "unverified").
  /// Returns false while the address is still unverified.
  Future<bool> checkEmailVerified() async {
    final user = await _auth.reloadUser();
    if (user == null) {
      await _signOutNow();
      return false;
    }
    if (!user.emailVerified) return false;
    await _resolve(user, interactive: true, forceRefresh: true);
    return state is! GateEmailUnverified;
  }

  // ─── Accounts ─────────────────────────────────────────────────────────────

  /// The account picker's choice.
  Future<void> selectAccount(AccountChoice choice) async {
    final s = state;
    final choices = s is GateNeedsAccount ? s.choices : (s is GateReady ? s.accounts : const <AccountChoice>[]);
    await _select(choice, choices, ++_run);
  }

  /// Reads the accounts again (the picker's "Try again" when there were
  /// none). Network failures go back to the caller.
  Future<void> reloadAccounts() async {
    final session = _session;
    if (session == null) return;
    await _adopt(session, ++_run);
  }

  /// The Me tab's switch: re-reads the accounts (the one asked for may be
  /// gone) and selects it. Refused while on duty: the station belongs to the
  /// account it was opened in. Network failures go back to the caller and
  /// leave the current account in place.
  Future<void> switchAccount(AccountChoice choice) async {
    if (ref.read(stationSignalsProvider).onDuty) {
      throw StateError('Leave the station before switching account.');
    }
    final session = _session;
    if (session == null) return;
    final run = ++_run;
    final choices = await _loadChoices(session);
    if (!_current(run)) return;
    final match = choices.firstWhereOrNull((c) => c.tenantId == choice.tenantId && c.accountId == choice.accountId);
    if (match == null) {
      _leaveAccount();
      state = GateNeedsAccount(choices: choices);
      return;
    }
    await _select(match, choices, run);
  }

  // ─── Sign-out ─────────────────────────────────────────────────────────────

  /// Signs out of Firebase and Google and forgets the account choice. While a
  /// call or wrap-up is on screen, or a soft-phone outcome is owed, it waits
  /// for that to end.
  Future<void> signOut({String? notice}) {
    _inviteStep = null;
    return _signOutNow(notice: notice);
  }

  /// A sign-out nobody asked for. While an invitation is being proved or claimed it waits: it would
  /// take away whoever that brings in.
  Future<void> _signOutUnasked(String? notice) async {
    if (_inviteStep != null) return _deferSignOut(notice);
    await _signOutNow(notice: notice);
  }

  /// The hook for a 401 seen anywhere (after the API client's own forced
  /// token refresh): the session is over. [error] (its `code`) chooses the
  /// notice: "signed out" for a sign-in the server ended on purpose, else
  /// "expired".
  void reportUnauthorized([ApiUnauthorized? error]) {
    final s = state;
    if (s is! GateReady && s is! GateNeedsAccount) return;
    // Already on its way out (leaving the station can itself answer 401).
    if (_signOutRun != null) return;
    final notice = forcedSignOutNotice(error);
    final held = _deferredSignOut;
    if (held != null) {
      // A sign-out is already waiting for a call: this one is forced, so it
      // says why, and goes the moment nothing is live.
      _deferredSignOut = notice;
      if (!_isForcedNotice(held)) _log.warn('The server no longer accepts this sign-in (sign-out already held)');
      if (!_callActive) unawaited(Future.microtask(() => _signOutUnasked(notice)));
      return;
    }
    _log.warn('The server no longer accepts this sign-in', {'code': error?.code.wire ?? ''});
    unawaited(_signOutUnasked(notice));
  }

  /// Convenience for features: pass any caught API error; only an
  /// [ApiUnauthorized] does anything.
  void reportError(Object error) {
    if (error is ApiUnauthorized) reportUnauthorized(error);
  }

  /// Whether a sign-out is waiting for the call to end.
  bool get signOutDeferred => _deferredSignOut != null;

  /// How often a held sign-out looks again when nothing tells it the call
  /// ended. Tests shorten it.
  @visibleForTesting
  static Duration deferredSignOutRecheck = const Duration(seconds: 15);

  void _deferSignOut(String? notice) {
    // A forced sign-out's notice is never replaced by a plain one.
    _deferredSignOut = _isForcedNotice(_deferredSignOut) ? _deferredSignOut : (notice ?? '');
    _log.info('Sign-out held for a call, or an invitation being accepted');
    _signalsSub ??= ref.listen<StationSignals>(stationSignalsProvider, (_, next) {
      if (!_holds(next)) _resumeDeferredSignOut();
    });
    _deferredRecheck?.cancel();
    _deferredRecheck = null;
    // Held with no call on screen: the leave was refused for a call the app
    // never saw, whose end no signal will report. Look again on a clock.
    if (_callActive) return;
    _deferredRecheck = Timer.periodic(deferredSignOutRecheck, (_) {
      if (!_callActive) _resumeDeferredSignOut();
    });
  }

  /// Nothing waits for a call any more: the sign-out goes ahead now, or is not wanted.
  void _dropDeferredSignOut() {
    _deferredSignOut = null;
    _signalsSub?.close();
    _signalsSub = null;
    _deferredRecheck?.cancel();
    _deferredRecheck = null;
  }

  void _resumeDeferredSignOut() {
    final pending = _deferredSignOut;
    if (pending == null || _signOutRun != null) return;
    unawaited(Future.microtask(() => _signOutUnasked(pending.isEmpty ? null : pending)));
  }

  /// How long a sign-out waits for the station to be left. Past it the
  /// sign-out goes ahead and the station finishes closing on its own.
  static const stationTeardownTimeout = Duration(seconds: 6);

  /// [replaced]: Firebase already holds the person who takes over ([_provePhone]), so it is not
  /// signed out and the invitation keeps its credential. False when nobody was signed out: it is
  /// held ([signOutDeferred]), or another sign-out is on its way ([_signOutRun]).
  Future<bool> _signOutNow({String? notice, bool replaced = false}) async {
    if (!ref.mounted || _signOutRun != null) return false;
    // The server refuses the leave only for a live call; a wrap-up or an owed outcome would lapse.
    if (_callActive) {
      _deferSignOut(notice);
      return false;
    }
    // The reason a held sign-out was forced outlives this one, refused or not.
    if (_isForcedNotice(_deferredSignOut)) notice = _deferredSignOut;
    final run = _signOutRun = Completer<void>();
    try {
      _dropDeferredSignOut();
      // Off duty first, while the token still works: a phone showing the
      // sign-in screen must never be sent a customer.
      if (!await _leaveStation()) {
        if (ref.mounted) _deferSignOut(notice);
        return false;
      }
      if (!ref.mounted) return false;
      if (state is GateReady) await _forgetPushDevice();
      if (!ref.mounted) return false;
      final auth = _auth;
      final store = _store;
      _run++;
      _retryTimer?.cancel();
      if (!replaced) _holdingInvite = false;
      // Where the server named the way in to use (MN18), that way is what opens.
      final usePhone = notice == ApiUnauthorized.usePhoneMessage;
      final newCode = _byPhone && (notice == sessionExpiredNotice || notice == sessionSignedOutNotice);
      _forget();
      state = GateSignedOut(notice: newCode ? newCodeNotice : notice, opensPhoneSignIn: newCode || usePhone);
      // The next person on this phone sees neither the account nor the numbers searched.
      await Future.wait([store.clearLastAccount(), store.clearRecentSearches(), store.clearPhoneCode()]);
      if (replaced) return true;
      try {
        await auth.signOut().timeout(firebaseSignOutTimeout);
      } on AuthFailure catch (e) {
        _log.warn('Firebase sign-out failed', {'code': e.code});
      } on TimeoutException {
        _log.warn('Firebase sign-out is taking too long; going on without it');
      }
      return true;
    } finally {
      _signOutRun = null;
      run.complete();
    }
  }

  /// How long a sign-out waits for Firebase and Google.
  static const firebaseSignOutTimeout = Duration(seconds: 5);

  /// How long a sign-out waits for the push device to be forgotten.
  static const pushDeviceTeardownTimeout = Duration(seconds: 3);

  Future<void> _forgetPushDevice() async {
    try {
      await ref.read(pushDeviceTeardownProvider)().timeout(pushDeviceTeardownTimeout);
    } catch (e) {
      _log.warn('Forgetting the push device failed; signing out anyway', {'error': e.runtimeType.toString()});
    }
  }

  /// The station's teardown ([stationTeardownProvider]), bounded and never
  /// throwing. False only when a call went live before it could leave.
  Future<bool> _leaveStation() async {
    final done = Completer<bool>();
    void failed(Object e) {
      _log.warn('Leaving the station failed; signing out anyway', {'error': e.runtimeType.toString()});
      if (!done.isCompleted) done.complete(true);
    }

    try {
      unawaited(ref.read(stationTeardownProvider)().then((left) {
        if (!done.isCompleted) done.complete(left);
      }, onError: failed));
    } catch (e) {
      failed(e);
    }
    return done.future.timeout(stationTeardownTimeout, onTimeout: () {
      _log.warn('Leaving the station is taking too long; signing out anyway');
      return true;
    });
  }

  // ─── Invites ──────────────────────────────────────────────────────────────

  /// Gets a Firebase credential for an invite WITHOUT creating a session from
  /// it. Signs out whoever was signed in first (for a mobile number, once it
  /// is proved): accepting an invitation is signing in as the invited person.
  /// Throws [AuthFailure], and [InviteHeldByCall] when a call keeps the old session. A proved
  /// number has replaced it in Firebase by then, so that one is signed out when the call ends.
  /// [InviteStepOver] when the person did something else meanwhile.
  Future<AuthUser> establishInviteCredential(InviteCredentialRequest request) => _runInviteStep(
        (step) => switch (request) {
          InviteViaGoogle() => _establish(step, _auth.signInWithGoogle),
          InviteCreatePassword(:final email, :final password) =>
            _establish(step, () => _auth.createPasswordAccount(email, password)),
          InviteSignInPassword(:final email, :final password) =>
            _establish(step, () => _auth.signInWithEmail(email, password)),
          InviteViaPhone(:final proof) => _provePhone(step, proof),
        },
      );

  /// Runs a proof or a claim as the one the person waits for, once no sign-out is under way.
  Future<T> _runInviteStep<T>(Future<T> Function(Object step) run) async {
    final step = _inviteStep = Object();
    try {
      await _signOutSettled();
      _checkCurrent(step);
      return await run(step);
    } catch (_) {
      _checkCurrent(step);
      rethrow;
    } finally {
      if (identical(_inviteStep, step)) _inviteStep = null;
    }
  }

  /// Waits for the sign-out under way, and for any that starts as it ends.
  Future<void> _signOutSettled() async {
    while (_signOutRun != null) {
      await _signOutRun!.future;
    }
  }

  void _checkCurrent(Object step) {
    if (!identical(_inviteStep, step)) throw const InviteStepOver();
  }

  Future<AuthUser> _establish(Object step, Future<AuthUser> Function() signIn) async {
    if (_uid != null) {
      final held = signOutDeferred;
      if (!await _signOutNow()) {
        _checkCurrent(step);
        // Nothing has changed yet, so an agent who gives up on the invitation stays signed in.
        if (!held) _dropDeferredSignOut();
        throw const InviteHeldByCall();
      }
      _checkCurrent(step);
    }
    return _signInInvited(step, signIn);
  }

  /// Firebase signs the invited person in, and the invitation holds the credential.
  Future<AuthUser> _signInInvited(Object step, Future<AuthUser> Function() signIn) async {
    final hadCredential = _hasInvited;
    // The auth listener must not take the new person for an ordinary sign-in.
    _holdingInvite = true;
    final AuthUser user;
    try {
      user = await _manual(() async {
        final user = await signIn();
        // Again: what took this step's place may have let go of it.
        _holdingInvite = true;
        return user;
      });
    } catch (_) {
      _checkCurrent(step);
      // Nothing was established, so nothing to hold, unless an earlier
      // credential from this page is still live.
      if (!hadCredential) {
        _holdingInvite = false;
        _tokenHold.token = null;
      }
      rethrow;
    }
    await _dropIfOver(step, user);
    return user;
  }

  /// When [step] is over, [user] must not stay in Firebase behind whatever took its place.
  Future<void> _dropIfOver(Object step, AuthUser user) async {
    if (identical(_inviteStep, step)) return;
    await _signOutSettled();
    final now = _auth.currentUser?.uid;
    if (now == null || _uid == user.uid) {
      // Signed out already, or the same person has signed in by themselves.
      _holdingInvite = false;
    } else if (now == user.uid && !signOutDeferred) {
      // A held sign-out would do it, once the call it waits for is over.
      await _signOutNow(notice: _uid == null ? null : sessionExpiredNotice);
    }
    throw const InviteStepOver();
  }

  /// The proof first, then the old session: a mistyped code must not cost anybody the sign-in they
  /// have. Firebase swaps its user on success, so the old session's last requests go out with the
  /// token held here.
  Future<AuthUser> _provePhone(Object step, PhoneProof proof) async {
    if (_uid != null && !_hasInvited) {
      final token = await _lastToken();
      _checkCurrent(step);
      _tokenHold.token = token;
    }
    final user = await _signInInvited(step, () => _auth.signInWithPhone(proof));
    unawaited(_store.clearPhoneCode());
    // A start-up still retrying for the old person must not pick up the new one.
    _retryTimer?.cancel();
    // A call went live before the station could be left: the old session stays until it ends, then
    // both are signed out. The invitation is still open.
    await _signOutSettled();
    if (_uid != null && !await _signOutNow(replaced: true)) throw const InviteHeldByCall();
    return user;
  }

  /// How long a fresh token for the old session is waited for.
  static const lastTokenTimeout = Duration(seconds: 5);

  /// How long the claim's own token is waited for: nothing goes on without it.
  static const claimTokenTimeout = Duration(seconds: 15);

  /// The signed-in person's token, fresh when it can be had: once Firebase has the next person it
  /// cannot be refreshed, and a call may go on with it. Null when there is none at all.
  Future<String?> _lastToken() async {
    for (final fresh in [true, false]) {
      try {
        final token = await _auth.idToken(forceRefresh: fresh).timeout(lastTokenTimeout);
        if (token != null) return token;
      } on ApiError catch (_) {
      } on TimeoutException catch (_) {}
    }
    return null;
  }

  /// The mobile number whoever is signed in proved: they can accept an invitation to it with no new
  /// code. Null for anybody else, and while the invite page holds a credential of its own.
  String? get signedInNumber => _byPhone && !_holdingInvite ? _auth.currentUser?.phoneNumber : null;

  /// Claims the invitation with the held credential, or as whoever is signed
  /// in ([signedInNumber]), with a fresh token, minted now: the agent may have
  /// paused on a confirmation for a long time. Then signs in on the session it
  /// answers, preferring the invited workspace.
  /// Throws [InviteClaimRefused] or [ApiError], and the credential stays held; or
  /// [InviteHeldByCall], and whoever is signed in stays so; or [InviteStepOver].
  Future<void> claimInvite(String token, {AgencyInvite? invite}) async {
    final claimed = await _runInviteStep((step) async {
      // Already signed in: the claim moves them to the invited account, so a soft phone open in the
      // old one is closed first.
      if (!_holdingInvite && ref.read(stationSignalsProvider).onDuty && (_callActive || !await _leaveStation())) {
        throw const InviteHeldByCall();
      }
      final user = _auth.currentUser;
      final idToken = await _auth.idToken(forceRefresh: true).timeout(
            claimTokenTimeout,
            onTimeout: () => throw const ApiNetworkError('no ID token', timedOut: true),
          );
      if (user == null || idToken == null) throw const ApiUnauthorized();
      _checkCurrent(step);
      final session = await _api.claimInvite(token, idToken);
      if (!ref.mounted) return null;
      // The claim stands, but it is no longer for whoever is, or is not, signed in here.
      _checkCurrent(step);
      if (_auth.currentUser?.uid != user.uid) throw const InviteStepOver();
      // A sign-out still held was the old session's.
      _dropDeferredSignOut();
      unawaited(_store.clearPhoneCode());
      _holdingInvite = false;
      _signedInAs(user);
      return (session: session, run: ++_run);
    });
    if (claimed == null) return;
    final (:session, :run) = claimed;
    try {
      await _adopt(session, run, preferTenantId: invite == null ? null : invitedTenantId(session, invite));
    } on ApiError catch (e) {
      // The claim landed; only the account read failed. The ordinary
      // sign-in path works for this identity now, so retry it.
      if (_current(run)) _retryLater(e);
    }
  }

  /// Leaves the invite flow: drops the held credential (so the next Google
  /// sheet asks again) and stays on the invite page, signed out.
  Future<void> abandonInvite() async {
    if (!_holdingInvite) return;
    // Nobody is proved yet, by a page that has been left: that proof drops whoever it brings in.
    if (_inviteStep != null && !_hasInvited) return;
    await _signOutNow();
  }

  /// Whether Firebase has the invited person already, not only a proof under way.
  bool get _hasInvited {
    final user = _auth.currentUser;
    return _holdingInvite && user != null && user.uid != _uid;
  }

  /// Whether the invite page holds a credential it has not claimed with.
  bool get holdsInviteCredential => _holdingInvite;
}

/// The workspace an invitation was for, recognised in the claim's session
/// without the wire naming it: the only workspace, or the only one where the
/// agent holds the invited role under the invited workspace name. Null when
/// it cannot tell (the last-used rules apply then).
@visibleForTesting
String? invitedTenantId(SessionResponse session, AgencyInvite invite) {
  if (session.tenants.length == 1) return session.tenants.single.id;
  final holding = {
    for (final m in session.memberships)
      if (m.status == MembershipStatus.active && m.roleRaw == invite.roleRaw) m.tenantId,
  };
  final candidates = session.tenants
      .where((t) => holding.contains(t.id) && (invite.tenantName == null || t.name == invite.tenantName))
      .toList(growable: false);
  return candidates.length == 1 ? candidates.single.id : null;
}

final appGateProvider = NotifierProvider<AppGateNotifier, AppGate>(AppGateNotifier.new);

/// Forgets this phone's push device before a sign-out (Mode B: `DELETE /push-devices/:deviceId`),
/// so the next person signed in here is never rung for the last one's callers. Run by the gate
/// after the station is left and while the sign-in still works; bounded, never throws. The
/// ring layer overrides it (`ringOverrides`); the default has nothing to forget.
final pushDeviceTeardownProvider = Provider<Future<void> Function()>((ref) => () async {});

/// The tenant/account of a ready gate, or null. Per-account caches (the
/// campaign list, notification preferences) watch this, so a switch or a
/// sign-out drops them.
final readyAccountProvider = Provider<({String tenantId, String accountId})?>((ref) {
  final gate = ref.watch(appGateProvider);
  return gate is GateReady ? (tenantId: gate.tenantId, accountId: gate.accountId) : null;
});

/// Whose data a per-workspace cache holds: `user:tenant:account`, or null
/// when nobody is signed in to an account.
///
/// The tabs stay mounted in the shell across an account switch, and a
/// different agent can sign in on the same phone to the same account, so the
/// signed-in user is part of the key, not only the account. Everything cached
/// per workspace (the campaign list, notification settings, pages of calls,
/// stats, campaign names) is keyed on this and dropped when it changes: one
/// agent never sees another's data, nor one account another's.
final agentWorkspaceProvider = Provider<String?>((ref) {
  final account = ref.watch(readyAccountProvider);
  final userId = ref.watch(appGateProvider.select((g) => g is GateReady ? g.userId : null));
  if (account == null || userId == null) return null;
  return '$userId:${account.tenantId}:${account.accountId}';
});

/// For features that read the API from a provider: hands an [ApiUnauthorized]
/// to the gate (which signs out, after a live call) on the next microtask, so
/// a provider mid-build never changes the gate synchronously. Anything else is
/// ignored: the feature shows it.
void reportToGate(Ref ref, Object error) {
  if (error is! ApiUnauthorized) return;
  final gate = ref.read(appGateProvider.notifier);
  unawaited(Future.microtask(() => gate.reportError(error)));
}
