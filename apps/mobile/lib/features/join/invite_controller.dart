import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_error.dart';
import '../../core/auth/app_gate.dart';
import '../../core/auth/auth_copy.dart';
import '../../core/auth/auth_service.dart';
import '../../core/session/session_api.dart';
import '../../core/telemetry/log.dart';
import '../auth/phone_copy.dart';
import 'invite_copy.dart';

/// What the invite page is showing.
enum InvitePhase {
  loading,

  /// The invitation, ready to accept.
  pending,

  /// Claimed, expired, revoked, not found or already bound ([InviteState.status]).
  unavailable,

  /// The lookup itself failed: a retry, not a dead end.
  unreachable,

  /// A non-agent invitation: accepted on the web, not here.
  wrongApp,

  /// Claimed: the gate takes over.
  done,
}

/// The button whose work is in flight, so it shows progress and nothing
/// double-fires.
enum InviteBusy { none, google, create, signIn, confirm, decline, claim }

/// Where an invitation to a mobile number stands (docs/mobile-number-sign-in.md MN5).
enum NumberStep {
  /// "Accept invitation" at once, when somebody is signed in with a number that has the invited
  /// ending; else the number is asked for.
  offer,

  /// A number is to be typed, whoever is signed in: the agent chose another, or the server refused
  /// that one.
  ask,

  /// The invited number is proved and only the claim did not get through: it can be sent again
  /// without another code.
  proved,
}

@immutable
class InviteState {
  const InviteState({
    this.phase = InvitePhase.loading,
    this.invite,
    this.status,
    this.unreachableMessage,
    this.showPassword = false,
    this.existingPassword = false,
    this.busy = InviteBusy.none,
    this.error,
    this.errorOffersSignIn = false,
    this.mismatchEmail,
    this.mismatch = false,
    this.addressRequired = false,
    this.addressRequiredSignedInAs,
    this.numberStep = NumberStep.offer,
  });

  final InvitePhase phase;
  final AgencyInvite? invite;
  final InviteStatus? status;
  final String? unreachableMessage;

  /// The password form is open.
  final bool showPassword;

  /// The invited address already has a password: the form signs in instead
  /// of creating one.
  final bool existingPassword;
  final InviteBusy busy;
  final String? error;

  /// The error's remedy is the sign-in page (`identity_in_use`).
  final bool errorOffersSignIn;

  /// Google answered with another address: confirm or use another account.
  final bool mismatch;
  final String? mismatchEmail;

  /// This invitation must be accepted at the invited address, and the
  /// account used was another (it has been signed out).
  final bool addressRequired;
  final String? addressRequiredSignedInAs;

  final NumberStep numberStep;

  InviteState copyWith({
    InvitePhase? phase,
    AgencyInvite? invite,
    InviteStatus? status,
    String? unreachableMessage,
    bool? showPassword,
    bool? existingPassword,
    InviteBusy? busy,
    String? Function()? error,
    bool? errorOffersSignIn,
    bool? mismatch,
    String? Function()? mismatchEmail,
    bool? addressRequired,
    String? Function()? addressRequiredSignedInAs,
    NumberStep? numberStep,
  }) =>
      InviteState(
        phase: phase ?? this.phase,
        invite: invite ?? this.invite,
        status: status ?? this.status,
        unreachableMessage: unreachableMessage ?? this.unreachableMessage,
        showPassword: showPassword ?? this.showPassword,
        existingPassword: existingPassword ?? this.existingPassword,
        busy: busy ?? this.busy,
        error: error == null ? this.error : error(),
        errorOffersSignIn: errorOffersSignIn ?? this.errorOffersSignIn,
        mismatch: mismatch ?? this.mismatch,
        mismatchEmail: mismatchEmail == null ? this.mismatchEmail : mismatchEmail(),
        addressRequired: addressRequired ?? this.addressRequired,
        addressRequiredSignedInAs:
            addressRequiredSignedInAs == null ? this.addressRequiredSignedInAs : addressRequiredSignedInAs(),
        numberStep: numberStep ?? this.numberStep,
      );

  @override
  bool operator ==(Object other) =>
      other is InviteState &&
      other.phase == phase &&
      other.invite == invite &&
      other.status == status &&
      other.unreachableMessage == unreachableMessage &&
      other.showPassword == showPassword &&
      other.existingPassword == existingPassword &&
      other.busy == busy &&
      other.error == error &&
      other.errorOffersSignIn == errorOffersSignIn &&
      other.mismatch == mismatch &&
      other.mismatchEmail == mismatchEmail &&
      other.addressRequired == addressRequired &&
      other.addressRequiredSignedInAs == addressRequiredSignedInAs &&
      other.numberStep == numberStep;

  @override
  int get hashCode => Object.hash(phase, invite, status, unreachableMessage, showPassword, existingPassword, busy, error,
      errorOffersSignIn, mismatch, mismatchEmail, addressRequired, addressRequiredSignedInAs, numberStep);
}

/// The invite page's state machine, keyed by the token in the link.
///
/// Lookup (`GET /invites/:token`) → a credential (Google or a password at the
/// invited address, or a code sent to the invited mobile number; held by the
/// gate so no session is made from it) → the
/// claim (`POST /invites/:token/claim`) → the gate signs in. Leaving the page
/// with an unclaimed credential drops it.
class InviteController extends Notifier<InviteState> {
  InviteController(this.token);

  final String token;
  static final _log = Log('invite');
  int _lookupSeq = 0;

  /// A credential is being proved or claimed with. Leaving the page then drops nothing yet:
  /// [_establish] and [_claim] do, once they know whether there is one to drop.
  bool _inFlight = false;

  /// Read once: the gate outlives this page and must not rebuild it, and is still needed to drop a
  /// credential after the page has gone.
  late AppGateNotifier _gate;

  @override
  InviteState build() {
    _gate = ref.read(appGateProvider.notifier);
    ref.onDispose(() {
      _lookupSeq++;
      // An unclaimed credential left behind would sit signed in behind a
      // page that no longer exists.
      // After the dispose, not inside it: a lifecycle callback may not change
      // another provider.
      if (!_inFlight) unawaited(Future.microtask(_gate.abandonInvite));
    });
    unawaited(Future.microtask(load));
    return const InviteState();
  }

  Future<void> load() async {
    final seq = ++_lookupSeq;
    state = const InviteState();
    try {
      final result = await ref.read(sessionApiProvider).lookupInvite(token);
      if (!ref.mounted || seq != _lookupSeq) return;
      switch (result) {
        case InvitePending(:final invite):
          if (invite.role != Role.agent && invite.role != Role.unknown) {
            state = InviteState(phase: InvitePhase.wrongApp, invite: invite);
          } else {
            state = InviteState(phase: InvitePhase.pending, invite: invite);
          }
        case InviteUnavailable(:final status):
          state = InviteState(phase: InvitePhase.unavailable, status: status);
      }
    } on ApiError catch (e) {
      if (!ref.mounted || seq != _lookupSeq) return;
      _log.warn('Invite lookup failed', {'error': e.runtimeType.toString()});
      state = InviteState(phase: InvitePhase.unreachable, unreachableMessage: e.userMessage);
    }
  }

  void revealPassword() => state = state.copyWith(showPassword: true);

  void clearError() => state = state.copyWith(error: () => null, errorOffersSignIn: false);

  Future<void> continueWithGoogle() async {
    final invite = state.invite;
    if (invite == null || state.busy != InviteBusy.none) return;
    state = state.copyWith(busy: InviteBusy.google, error: () => null, errorOffersSignIn: false);
    try {
      final user = await _establish(const InviteViaGoogle());
      if (user == null) return;
      if (!sameAddress(user.email, invite.email)) {
        if (invite.requiresMatchingAddress) {
          await _requireInvitedAddress(user.email);
          return;
        }
        // Allowed, but never silently: the two addresses side by side, and
        // nothing claimed until the agent says yes.
        state = state.copyWith(busy: InviteBusy.none, mismatch: true, mismatchEmail: () => user.email);
        return;
      }
      await _claim(invite);
    } catch (e) {
      _fail(e);
    }
  }

  Future<void> confirmMismatch() async {
    final invite = state.invite;
    if (invite == null || !state.mismatch || state.busy != InviteBusy.none) return;
    state = state.copyWith(busy: InviteBusy.confirm, error: () => null, errorOffersSignIn: false);
    try {
      await _claim(invite);
    } catch (e) {
      // The confirmation stays up: "Use a different account" is the only way
      // out of a refused claim with this account still signed in.
      _fail(e);
    }
  }

  /// "Use a different account": drops the credential, not just the screen,
  /// so the next Google sheet asks again.
  Future<void> declineMismatch() async {
    state = state.copyWith(busy: InviteBusy.decline, error: () => null, errorOffersSignIn: false);
    await _gate.abandonInvite();
    if (!ref.mounted) return;
    state = state.copyWith(busy: InviteBusy.none, mismatch: false, mismatchEmail: () => null);
  }

  /// Back to the options after an address-required refusal.
  void retryWithInvitedAddress() => state = state.copyWith(
        addressRequired: false,
        addressRequiredSignedInAs: () => null,
        error: () => null,
        showPassword: true,
      );

  /// The invited number's proof (docs/mobile-number-sign-in.md MN5): `PhoneSteps.onProof`. Throws
  /// [AuthFailure] when the code is refused. Null when the page moved on; else why another number
  /// must be proved, the invitation still being open.
  Future<String?> submitPhone(PhoneProof proof) async {
    final invite = state.invite;
    if (invite == null) return null;
    state = state.copyWith(busy: InviteBusy.claim, numberStep: NumberStep.ask, error: () => null);
    try {
      final user = await _establish(InviteViaPhone(proof));
      if (user == null) return null;
      return await _claimWithPhone(invite, provedNumber: user.phoneNumber);
    } on InviteHeldByCall {
      // The code is used up, and whoever is signed in is signed out when the call ends.
      return PhoneCopy.finishCallFirst;
    } on InviteStepOver {
      return PhoneCopy.provedTooLongAgo;
    } finally {
      if (ref.mounted) state = state.copyWith(busy: InviteBusy.none);
    }
  }

  /// "Use a different number". Whoever is signed in stays so until another number is proved.
  void useAnotherNumber() => state = state.copyWith(numberStep: NumberStep.ask, error: () => null);

  /// Accepts as whoever is signed in with [number], which has the invited ending: no new code. When
  /// the server does not take it, the number is asked for, with the reason.
  Future<void> acceptSignedIn(String number) => _claimAgain(provedNumber: number);

  /// Sends the claim again with the number already proved.
  Future<void> retryClaim() async {
    if (state.numberStep == NumberStep.proved) await _claimAgain();
  }

  /// Claims with a number proved before. When another is needed, asks for it, with the reason.
  Future<void> _claimAgain({String? provedNumber}) async {
    final invite = state.invite;
    if (invite == null || state.busy != InviteBusy.none) return;
    state = state.copyWith(busy: InviteBusy.claim, error: () => null);
    final again = await _claimWithPhone(invite, provedNumber: provedNumber);
    if (again != null && ref.mounted) {
      state = state.copyWith(busy: InviteBusy.none, numberStep: NumberStep.ask, error: () => again);
    }
  }

  Future<String?> _claimWithPhone(AgencyInvite invite, {String? provedNumber}) async {
    // Nobody typed a number here: the claim is made as whoever was signed in already.
    final signedIn = state.numberStep == NumberStep.offer;
    try {
      await _claim(invite);
    } on InviteClaimRefused catch (e) {
      if (!e.refusal.invitationStillUsable) {
        _fail(e);
        return null;
      }
      await _gate.abandonInvite();
      final sameEnding =
          e.refusal.status == InviteStatus.phoneRequired &&
          provedNumber != null &&
          signInNumberLast4(provedNumber) == invite.phoneLast4;
      if (sameEnding) return PhoneCopy.sameEndingOtherNumber;
      return e.refusal.message.isEmpty ? PhoneCopy.otherEnding(invite.phoneLast4 ?? '') : e.refusal.message;
    } on ApiUnauthorized catch (e) {
      // This sign-in will never be taken, however often it is sent (a code typed over an hour ago,
      // `session_too_old`). Only a new code helps; the invitation stays open on this page.
      if (!ref.mounted) return null;
      await (signedIn ? _gate.signOut() : _gate.abandonInvite());
      return e.code == SessionEndedCode.emailSignInRequired ? e.userMessage : PhoneCopy.provedTooLongAgo;
    } catch (e) {
      if (ref.mounted && !signedIn) state = state.copyWith(numberStep: NumberStep.proved);
      _fail(e);
    }
    return null;
  }

  Future<void> submitPassword(String password) async {
    final invite = state.invite;
    final email = invite?.email;
    if (invite == null || email == null || state.busy != InviteBusy.none) return;
    final existing = state.existingPassword;
    // The strength rule is for a password being CREATED, never one they
    // already have and cannot change from here.
    if (!existing) {
      final blocker = assessPassword(password, email).blocker;
      if (blocker != null) {
        state = state.copyWith(error: () => blocker, errorOffersSignIn: false);
        return;
      }
    }
    state = state.copyWith(busy: existing ? InviteBusy.signIn : InviteBusy.create, error: () => null, errorOffersSignIn: false);
    try {
      final user = await _establish(
        existing ? InviteSignInPassword(email, password) : InviteCreatePassword(email, password),
      );
      if (user == null) return;
      await _claim(invite);
    } on AuthFailure catch (e) {
      if (!ref.mounted) return;
      if (e.code == 'email-already-in-use') {
        // Invited to a second workspace with a password from the first: the
        // form becomes a sign-in and the claim adds this workspace to it.
        state = state.copyWith(
          busy: InviteBusy.none,
          existingPassword: true,
          error: () => 'That address already has a password. Enter it and we will add this organisation to it.',
        );
        return;
      }
      _fail(e);
    } catch (e) {
      _fail(e);
    }
  }

  /// The invited person's credential, held by the gate. Null when the page was left meanwhile: it has
  /// been dropped, as nobody is left to claim with it. Throws [AuthFailure]. After an
  /// [InviteStepOver] there is none of this page's to drop: another page may hold one.
  Future<AuthUser?> _establish(InviteCredentialRequest request) async {
    _inFlight = true;
    var over = false;
    try {
      final user = await _gate.establishInviteCredential(request);
      return ref.mounted ? user : null;
    } on InviteStepOver {
      over = true;
      rethrow;
    } finally {
      _inFlight = false;
      if (!ref.mounted && !over) await _gate.abandonInvite();
    }
  }

  Future<void> _claim(AgencyInvite invite) async {
    _inFlight = true;
    try {
      await _gate.claimInvite(token, invite: invite);
    } catch (e) {
      // Refused after the page was left. Somebody who accepted as they were signed in stays so.
      if (!ref.mounted && e is! InviteStepOver) await _gate.abandonInvite();
      rethrow;
    } finally {
      _inFlight = false;
    }
    if (!ref.mounted) return;
    state = state.copyWith(phase: InvitePhase.done, busy: InviteBusy.none);
  }

  Future<void> _requireInvitedAddress(String? signedInAs) async {
    await _gate.abandonInvite();
    if (!ref.mounted) return;
    state = state.copyWith(
      busy: InviteBusy.none,
      mismatch: false,
      mismatchEmail: () => null,
      addressRequired: true,
      addressRequiredSignedInAs: () => signedInAs,
    );
  }

  void _fail(Object e) {
    if (!ref.mounted) return;
    switch (e) {
      case InviteClaimRefused(:final refusal):
        switch (refusal.status) {
          case InviteStatus.addressRequired:
            unawaited(_requireInvitedAddress(state.mismatchEmail));
          case InviteStatus.identityInUse:
            // The invitation is untouched; this account belongs to someone
            // else here. The server's own sentence, with the way to sign in.
            state = state.copyWith(
              busy: InviteBusy.none,
              error: () => refusal.message.isEmpty
                  ? 'That account is already set up with this organisation. Sign in with it directly.'
                  : refusal.message,
              errorOffersSignIn: true,
            );
          default:
            unawaited(_gate.abandonInvite());
            state = InviteState(phase: InvitePhase.unavailable, status: refusal.status);
        }
      case AuthFailure():
        state = state.copyWith(
          busy: InviteBusy.none,
          error: () => authErrorMessage(e, action: AuthAction.invite),
          errorOffersSignIn: false,
        );
      case ApiError():
        state = state.copyWith(busy: InviteBusy.none, error: () => e.userMessage, errorOffersSignIn: false);
      case InviteHeldByCall():
        state = state.copyWith(busy: InviteBusy.none, error: () => PhoneCopy.finishCallFirst, errorOffersSignIn: false);
      default:
        if (e is! InviteStepOver) _log.error('Invite step failed', const {}, e);
        state = state.copyWith(busy: InviteBusy.none, error: () => 'That did not work. Try again.', errorOffersSignIn: false);
    }
  }
}

final inviteControllerProvider =
    NotifierProvider.autoDispose.family<InviteController, InviteState, String>(InviteController.new);
