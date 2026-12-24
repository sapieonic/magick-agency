import 'dart:async';
import 'dart:convert';

import 'package:agency_wire/agency_wire.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/providers.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart';
import 'package:magick_agency_agent/core/auth/fake_auth_service.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';
import 'package:magick_agency_agent/features/join/invite_controller.dart';
import 'package:magick_agency_agent/features/join/invite_copy.dart';

import '../../core/auth/support/harness.dart';

/// Firebase never answers a refresh.
class _StalledRefresh extends FakeAuthService {
  @override
  Future<String?> idToken({bool forceRefresh = false}) =>
      forceRefresh ? Completer<String?>().future : super.idToken();
}

void main() {
  late Harness h;
  late ProviderContainer c;

  const token = 'tok';
  final provider = inviteControllerProvider(token);

  Future<InviteController> open({Map<String, Object?>? lookup, int status = 200}) async {
    h.server.json('GET', '/invites/$token', lookup ?? inviteJson(), status: status);
    c = h.container();
    await startGate(c);
    c.listen(provider, (_, _) {});
    await settle();
    return c.read(provider.notifier);
  }

  void claimAnswers(Object? body, {int status = 200}) => h.server.json('POST', '/invites/$token/claim', body, status: status);

  void claimSucceeds() => claimAnswers(sessionJson(
        tenants: [tenantJson('t1', 'Acme Collections')],
        memberships: [membershipJson('t1', accountId: 'a1')],
      ));

  setUp(() => h = Harness());

  group('lookup', () {
    test('pending → the invitation', () async {
      await open();
      final s = c.read(provider);
      expect(s.phase, InvitePhase.pending);
      expect(s.invite!.tenantName, 'Acme Collections');
    });

    for (final status in ['claimed', 'expired', 'revoked', 'identity_already_bound']) {
      test('$status → its own unavailable screen', () async {
        await open(lookup: {'status': status});
        expect(c.read(provider).phase, InvitePhase.unavailable);
        expect(c.read(provider).status, InviteStatus.fromWire(status));
      });
    }

    test('404 not_found → unavailable(not_found)', () async {
      await open(lookup: {'status': 'not_found'}, status: 404);
      expect(c.read(provider).status, InviteStatus.notFound);
    });

    test('a failed lookup → unreachable, and Try again looks it up again', () async {
      h.server.offline('GET', '/invites/$token');
      c = h.container();
      await startGate(c);
      c.listen(provider, (_, _) {});
      await settle();
      expect(c.read(provider).phase, InvitePhase.unreachable);
      expect(c.read(provider).unreachableMessage, isNotEmpty);
      h.server.json('GET', '/invites/$token', inviteJson());
      await c.read(provider.notifier).load();
      expect(c.read(provider).phase, InvitePhase.pending);
    });

    test('an invitation for another role is accepted on the web, not here', () async {
      await open(lookup: inviteJson(role: 'operator'));
      expect(c.read(provider).phase, InvitePhase.wrongApp);
    });
  });

  group('Google', () {
    test('the invited address → claimed, signed in, no /auth/session in between', () async {
      h.auth.googleUser = meera;
      claimSucceeds();
      final ctl = await open();
      await ctl.continueWithGoogle();
      await settle();
      expect(c.read(provider).phase, InvitePhase.done);
      expect(c.read(appGateProvider), isA<GateReady>());
      expect(h.server.calls('POST', '/auth/session'), isEmpty);
    });

    test('another address → confirmation; "use this account" claims', () async {
      h.auth.googleUser = const AuthUser(uid: 'g1', email: 'meera.personal@gmail.com', emailVerified: true);
      claimSucceeds();
      final ctl = await open();
      await ctl.continueWithGoogle();
      expect(c.read(provider).mismatch, isTrue);
      expect(c.read(provider).mismatchEmail, 'meera.personal@gmail.com');
      expect(h.server.calls('POST', '/invites/$token/claim'), isEmpty);
      await ctl.confirmMismatch();
      expect(c.read(provider).phase, InvitePhase.done);
    });

    test('another address → "use a different account" signs it out and returns to the options', () async {
      h.auth.googleUser = const AuthUser(uid: 'g1', email: 'other@gmail.com', emailVerified: true);
      final ctl = await open();
      await ctl.continueWithGoogle();
      await ctl.declineMismatch();
      expect(c.read(provider).mismatch, isFalse);
      expect(h.auth.currentUser, isNull);
      expect(c.read(appGateProvider.notifier).holdsInviteCredential, isFalse);
    });

    test('a seat that needs the invited address: no confirmation, signed out, told which address', () async {
      h.auth.googleUser = const AuthUser(uid: 'g1', email: 'other@gmail.com', emailVerified: true);
      final ctl = await open(lookup: inviteJson(requiresMatchingAddress: true));
      await ctl.continueWithGoogle();
      final s = c.read(provider);
      expect(s.addressRequired, isTrue);
      expect(s.mismatch, isFalse);
      expect(s.addressRequiredSignedInAs, 'other@gmail.com');
      expect(h.auth.currentUser, isNull);
      ctl.retryWithInvitedAddress();
      expect(c.read(provider).addressRequired, isFalse);
      expect(c.read(provider).showPassword, isTrue);
    });

    test('closing the Google sheet says so and holds nothing', () async {
      final ctl = await open();
      await ctl.continueWithGoogle();
      expect(c.read(provider).error, 'The Google window closed before you finished. Try again.');
      expect(c.read(provider).busy, InviteBusy.none);
      expect(c.read(appGateProvider.notifier).holdsInviteCredential, isFalse);
    });
  });

  group('password', () {
    test('a weak password is refused before the network', () async {
      final ctl = await open();
      ctl.revealPassword();
      await ctl.submitPassword('short');
      expect(c.read(provider).error, 'At least 8 characters — 3 to go.');
      expect(h.auth.currentUser, isNull);
    });

    test('create → claim → done; the address is the invited one', () async {
      claimSucceeds();
      final ctl = await open();
      ctl.revealPassword();
      await ctl.submitPassword('three unrelated words');
      expect(c.read(provider).phase, InvitePhase.done);
      expect(h.auth.currentUser!.email, 'meera.k@acmecollect.in');
      expect(jsonDecode(h.server.calls('POST', '/invites/$token/claim').single.body), {'id_token': 'token-uid-meera.k@acmecollect.in!'}); // minted for the claim
    });

    test('an address that already has a password → the form becomes a sign-in', () async {
      h.auth.addPasswordAccount('meera.k@acmecollect.in', 'existing-pass', uid: 'fb-u1');
      claimSucceeds();
      final ctl = await open();
      ctl.revealPassword();
      await ctl.submitPassword('a brand new one');
      final s = c.read(provider);
      expect(s.existingPassword, isTrue);
      expect(s.error, 'That address already has a password. Enter it and we will add this organisation to it.');
      // The strength rule does not apply to a password they already have.
      await ctl.submitPassword('existing-pass');
      expect(c.read(provider).phase, InvitePhase.done);
    });
  });

  group('claim refusals', () {
    test('identity_in_use → the server\'s sentence, with a way to sign in; the invitation stays', () async {
      h.auth.googleUser = meera;
      claimAnswers({'error': 'Conflict', 'message': 'That account already belongs to someone here.', 'status': 'identity_in_use'},
          status: 409);
      final ctl = await open();
      await ctl.continueWithGoogle();
      final s = c.read(provider);
      expect(s.phase, InvitePhase.pending);
      expect(s.error, 'That account already belongs to someone here.');
      expect(s.errorOffersSignIn, isTrue);
    });

    test('expired while the page was open → the expired screen, credential dropped', () async {
      h.auth.googleUser = meera;
      claimAnswers({'error': 'Gone', 'message': 'x', 'status': 'expired'}, status: 409);
      final ctl = await open();
      await ctl.continueWithGoogle();
      await settle();
      expect(c.read(provider).phase, InvitePhase.unavailable);
      expect(c.read(provider).status, InviteStatus.expired);
      expect(h.auth.currentUser, isNull);
    });

    test('address_required from the server → the address screen', () async {
      claimAnswers({'error': 'Conflict', 'message': 'x', 'status': 'address_required', 'email': 'meera.k@acmecollect.in'},
          status: 409);
      final ctl = await open();
      ctl.revealPassword();
      await ctl.submitPassword('three unrelated words');
      await settle();
      expect(c.read(provider).addressRequired, isTrue);
    });

    test('offline claim → a retryable message, credential still held', () async {
      h.auth.googleUser = meera;
      h.server.offline('POST', '/invites/$token/claim');
      final ctl = await open();
      await ctl.continueWithGoogle();
      expect(c.read(provider).error, contains('offline'));
      expect(c.read(appGateProvider.notifier).holdsInviteCredential, isTrue);
    });
  });

  for (final what in ['Google', 'a password']) {
    test('$what while a call holds the station: said, and nothing is claimed under the call', () async {
      const signedIn = AuthUser(uid: 'fb-old', email: 'old@acme.in', emailVerified: true);
      h.auth
        ..externalSignIn(signedIn)
        ..googleUser = meera;
      claimSucceeds();
      h.server.json('GET', '/invites/$token', inviteJson());
      var live = true;
      c = h.container(extra: [stationTeardownProvider.overrideWithValue(() async => !live)]);
      final before = await startGate(c);
      c.listen(provider, (_, _) {});
      await settle();
      Log.clear();
      final ctl = c.read(provider.notifier);
      Future<void> accept() => what == 'Google' ? ctl.continueWithGoogle() : ctl.submitPassword('a long enough one');

      await accept();
      expect(c.read(provider).error, 'Finish your call first, then open this invitation again.');
      expect(c.read(provider).busy, InviteBusy.none);
      expect(Log.recent().where((r) => r.level == LogLevel.error), isEmpty);
      expect((c.read(appGateProvider), h.auth.currentUser), (before, signedIn));
      expect(h.server.calls('POST', '/invites/$token/claim'), isEmpty);

      live = false;
      await accept();
      await settle();
      expect(c.read(provider).phase, InvitePhase.done);
      expect(c.read(appGateProvider), isA<GateReady>());
    });
  }

  group('a held sign-out looks again (a slow leave) while the invitation is accepted', () {
    const old = AuthUser(uid: 'fb-old', email: 'old@acme.in', emailVerified: true);
    const proof = TypedCodeProof(verificationId: 'v', smsCode: '123456');
    const leave = Duration(milliseconds: 800);
    final recheck = AppGateNotifier.deferredSignOutRecheck;
    const finishFirst = 'Finish your call first, then open this invitation again.';
    late bool live;
    late String? said;

    setUp(() => live = true);

    /// [signedIn] on the page, with a sign-out held for a call the app has not seen.
    void openHeld(FakeAsync async, AuthUser signedIn, {bool byNumber = false}) {
      said = null;
      h.auth.externalSignIn(signedIn);
      h.server.json('GET', '/invites/$token', byNumber ? inviteJson(email: null, phoneLast4: '4821') : inviteJson());
      c = h.container(extra: [
        stationTeardownProvider.overrideWithValue(() => Future.delayed(leave, () => !live)),
      ]);
      c.listen(appGateProvider, (_, _) {});
      async.elapse(const Duration(seconds: 1));
      c.listen(provider, (_, _) {});
      async.elapse(const Duration(seconds: 1));
      c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, onBreak: true));
      c.read(appGateProvider.notifier).signOut();
      async.elapse(leave);
      expect(c.read(appGateProvider.notifier).signOutDeferred, isTrue);
      expect(c.read(appGateProvider), isA<GateReady>());
    }

    void press(String what) {
      final ctl = c.read(provider.notifier);
      switch (what) {
        case 'Google':
          h.auth.googleUser = meera;
          ctl.continueWithGoogle().then((_) => said = c.read(provider).error);
        case 'a password':
          ctl.submitPassword('a long enough one').then((_) => said = c.read(provider).error);
        default:
          ctl.submitPhone(proof).then((again) => said = again);
      }
    }

    /// Signed in as the invited person, by one claim, and still so a minute later.
    void joined(FakeAsync async) {
      async.elapse(const Duration(minutes: 1));
      expect(c.read(provider).phase, InvitePhase.done);
      expect(c.read(appGateProvider), isA<GateReady>());
      expect(h.auth.currentUser, isNot(old));
      expect(h.auth.currentUser, isNotNull);
      expect(h.server.calls('POST', '/invites/$token/claim'), hasLength(1));
      expect(h.server.calls('POST', '/auth/session'), hasLength(1), reason: 'only the start-up one');
      final gate = c.read(appGateProvider.notifier);
      expect((gate.holdsInviteCredential, gate.signOutDeferred), (false, false));
    }

    for (final what in ['Google', 'a password', 'a code']) {
      test('$what, the call still on: refused; joined after the call', () {
        fakeAsync((async) {
          claimSucceeds();
          openHeld(async, old, byNumber: what == 'a code');
          async.elapse(recheck + const Duration(milliseconds: 300));
          press(what);
          async.elapse(const Duration(seconds: 3));
          expect(said, finishFirst);
          expect(c.read(appGateProvider), isA<GateReady>().having((g) => g.userId, 'user', 'u1'));
          expect(h.auth.signOuts, 0);
          expect(h.server.calls('POST', '/invites/$token/claim'), isEmpty);
          live = false;
          press(what);
          joined(async);
        });
      });

      test('$what, the call just over: joined at once', () {
        fakeAsync((async) {
          claimSucceeds();
          openHeld(async, old, byNumber: what == 'a code');
          live = false;
          async.elapse(recheck + const Duration(milliseconds: 300));
          press(what);
          joined(async);
          expect(said, isNull);
        });
      });
    }

    test('a code still being checked when it looks again', () {
      fakeAsync((async) {
        claimSucceeds();
        openHeld(async, old, byNumber: true);
        live = false;
        async.elapse(recheck - const Duration(seconds: 2));
        h.auth.proofAnswered = Future.delayed(const Duration(milliseconds: 2300));
        press('a code');
        joined(async);
        expect(said, isNull);
        expect(h.auth.signOuts, 0, reason: 'the proved number was never signed out');
      });
    });

    for (final (moment, wait) in [
      ('before it looks again', const Duration(seconds: 1)),
      ('while the claim is out', recheck - const Duration(seconds: 1)),
    ]) {
      test('accepted as the number signed in, $moment: the new session stays', () {
        fakeAsync((async) {
          h.server.on('POST', '/invites/$token/claim', (_) async {
            await Future<void>.delayed(const Duration(seconds: 2));
            return jsonResponse(sessionJson(
              tenants: [tenantJson('t1', 'Acme Collections')],
              memberships: [membershipJson('t1', accountId: 'a1')],
              user: phoneUserJson(),
            ));
          });
          h.server.json(
            'POST',
            '/auth/session',
            sessionJson(
              tenants: [tenantJson('t1', 'Bharat Loans')],
              memberships: [membershipJson('t1', accountId: 'a1')],
              user: phoneUserJson(),
            ),
          );
          openHeld(async, h.auth.phoneUser, byNumber: true);
          live = false;
          async.elapse(wait);
          c.read(provider.notifier).acceptSignedIn(ravisNumber);
          joined(async);
          expect(h.auth.signOuts, 0);
        });
      });
    }
  });

  test('leaving the page with an unclaimed credential drops it', () async {
    h.auth.googleUser = const AuthUser(uid: 'g1', email: 'other@gmail.com', emailVerified: true);
    h.server.json('GET', '/invites/$token', inviteJson());
    c = h.container();
    await startGate(c);
    final sub = c.listen(provider, (_, _) {});
    await settle();
    await c.read(provider.notifier).continueWithGoogle();
    expect(c.read(appGateProvider.notifier).holdsInviteCredential, isTrue);
    sub.close();
    await settle();
    expect(h.auth.currentUser, isNull);
    expect(c.read(appGateProvider.notifier).holdsInviteCredential, isFalse);
  });

  group('leaving the page before the answer', () {
    const code = TypedCodeProof(verificationId: 'v', smsCode: '123456');
    const wrongCode = TypedCodeProof(verificationId: 'v', smsCode: '999999');
    late ProviderSubscription<InviteState> page;

    /// The page open on an invitation to a number, or to an email address.
    Future<InviteController> openPage({bool byNumber = true}) async {
      h.server.json('GET', '/invites/$token', byNumber ? inviteJson(email: null, phoneLast4: '4821') : inviteJson());
      c = h.container();
      await startGate(c);
      page = c.listen(provider, (_, _) {});
      await settle();
      return c.read(provider.notifier);
    }

    /// Starts [step], leaves the page while [answer] is awaited, then lets it come.
    Future<void> leaveDuring(Future<Object?> Function() step, Completer<void> answer) async {
      final done = step().then<void>((_) {}, onError: (_) {});
      await settle();
      page.close();
      await settle();
      answer.complete();
      await done;
      await settle();
    }

    Future<void> nothingHeld() async {
      final gate = c.read(appGateProvider.notifier);
      expect(gate.holdsInviteCredential, isFalse);
      expect(h.auth.currentUser, isNull);
      expect(c.read(appGateProvider), isA<GateSignedOut>());
      // The next sign-in is an ordinary one, and an invitation opened and left does not end it.
      h.auth.externalSignIn(meera);
      await settle();
      expect(c.read(appGateProvider), isA<GateReady>());
      final again = c.listen(provider, (_, _) {});
      await settle();
      again.close();
      await settle();
      expect(c.read(appGateProvider), isA<GateReady>());
    }

    for (final (what, byNumber) in [('a code', true), ('Google', false)]) {
      test('$what being checked: the sign-in is dropped when it lands', () async {
        final answer = Completer<void>();
        h.auth
          ..proofAnswered = answer.future
          ..googleUser = const AuthUser(uid: 'g1', email: 'meera.k@acmecollect.in', emailVerified: true);
        final ctl = await openPage(byNumber: byNumber);
        await leaveDuring(() => byNumber ? ctl.submitPhone(code) : ctl.continueWithGoogle(), answer);
        expect(h.server.calls('POST', '/invites/$token/claim'), isEmpty);
        await nothingHeld();
      });
    }

    test('a wrong code: whoever was signed in stays so', () async {
      h.auth.externalSignIn(meera);
      final answer = Completer<void>();
      h.auth.proofAnswered = answer.future;
      final ctl = await openPage();
      await leaveDuring(() => ctl.submitPhone(wrongCode), answer);
      expect(c.read(appGateProvider), isA<GateReady>());
      expect(c.read(appGateProvider.notifier).holdsInviteCredential, isFalse);
      expect(h.auth.signOuts, 0);
    });

    for (final (what, status, body) in [
      ('refused', 409, {'error': 'x', 'message': 'x', 'status': 'phone_required', 'phone_last4': '4821'}),
      ('refused for good', 404, {'error': 'x', 'message': 'x', 'status': 'revoked'}),
      ('failed', 503, {'error': 'x', 'message': 'x'}),
      ('too old', 401, {'code': 'session_too_old', 'message': 'x'}),
    ]) {
      final claim = 'the claim is out, then $what';
      void answersAfter(Completer<void> answer) => h.server.on('POST', '/invites/$token/claim', (_) async {
            await answer.future;
            return jsonResponse(body, status: status);
          });

      test('$claim: a number proved on the page is dropped', () async {
        final answer = Completer<void>();
        answersAfter(answer);
        final ctl = await openPage();
        await leaveDuring(() => ctl.submitPhone(code), answer);
        await nothingHeld();
      });

      test('$claim: whoever accepted as they were signed in stays so', () async {
        h.auth.externalSignIn(h.auth.phoneUser);
        final answer = Completer<void>();
        answersAfter(answer);
        final ctl = await openPage();
        await leaveDuring(() => ctl.acceptSignedIn(h.auth.phoneUser.phoneNumber!), answer);
        expect(c.read(appGateProvider), isA<GateReady>());
        expect(h.auth.signOuts, 0);
      });
    }
  });

  group('left while its step is in flight', () {
    const old = AuthUser(uid: 'fb-old', email: 'old@acme.in', emailVerified: true);
    const invited = AuthUser(uid: 'fb-g', email: 'meera.k@acmecollect.in', emailVerified: true);
    const right = TypedCodeProof(verificationId: 'v', smsCode: '123456');
    const wrong = TypedCodeProof(verificationId: 'v', smsCode: '999999');
    const second = Duration(seconds: 1);
    final never = Completer<void>().future;
    late bool live;

    setUp(() => live = false);

    Map<String, Object?> sessionOf(String userId) => sessionJson(
          tenants: [tenantJson('t1', 'Acme Collections')],
          memberships: [membershipJson('t1', accountId: 'a1')],
          user: userJson(id: userId),
        );

    AppGateNotifier gate() => c.read(appGateProvider.notifier);

    /// The app with [signedIn], and invitations `tok` to a number and `mail` to an address.
    void start(FakeAsync async, AuthUser? signedIn, {bool onDuty = false}) {
      if (signedIn != null) h.auth.externalSignIn(signedIn);
      h.server
        ..json('GET', '/invites/tok', inviteJson(email: null, phoneLast4: '4821'))
        ..json('GET', '/invites/mail', inviteJson());
      c = h.container(extra: [
        stationTeardownProvider.overrideWithValue(() => Future.delayed(second * .5, () => !live)),
      ]);
      c.listen(appGateProvider, (_, _) {});
      async.elapse(second);
      if (onDuty) c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, onBreak: true));
      async.flushMicrotasks();
    }

    /// Opens [token], does [step] a moment later and leaves the page after [stay].
    void visit(
      FakeAsync async,
      String token, [
      Future<Object?> Function(InviteController ctl)? step,
      Duration stay = second,
    ]) {
      final page = c.listen(inviteControllerProvider(token), (_, _) {});
      async.elapse(second);
      step?.call(c.read(inviteControllerProvider(token).notifier)).ignore();
      async.elapse(stay);
      page.close();
      // The page is gone for good, so that opening the link again is a new one.
      async.elapse(Duration.zero);
      expect(c.exists(inviteControllerProvider(token)), isFalse);
    }

    void claimAfter(Duration wait, {String token = 'tok', String userId = 'u1', int status = 200}) =>
        h.server.on('POST', '/invites/$token/claim', (_) async {
          await Future<void>.delayed(wait);
          return status == 200 ? jsonResponse(sessionOf(userId)) : jsonResponse({'message': 'x'}, status: status);
        });

    /// Nobody is signed in, and nothing is left behind that would sign anybody in or out.
    void nobodyIn(FakeAsync async, {String? notice}) {
      async.elapse(const Duration(minutes: 1));
      expect(c.read(appGateProvider), isA<GateSignedOut>().having((g) => g.notice, 'notice', notice));
      expect(h.auth.currentUser, isNull);
      expect((gate().holdsInviteCredential, gate().signOutDeferred), (false, false));
      expect(c.read(idTokenHoldProvider).token, isNull);
      expect(h.server.calls('POST', '/auth/session'), hasLength(1), reason: 'only the start-up one');
      // An ordinary sign-in works, stays, and is not ended by an invitation opened and left.
      h.auth
        ..googleUser = old
        ..proofAnswered = null;
      gate().signInWithGoogle();
      async.elapse(second);
      visit(async, 'mail');
      async.elapse(const Duration(minutes: 1));
      expect(c.read(appGateProvider), isA<GateReady>());
      // And a 401 ends it at once.
      gate().reportUnauthorized();
      async.elapse(second * 2);
      expect(c.read(appGateProvider), const GateSignedOut(notice: sessionExpiredNotice));
    }

    test('a code never answered: their own sign-out goes ahead', () {
      fakeAsync((async) {
        h.auth.proofAnswered = never;
        start(async, old);
        visit(async, 'tok', (ctl) => ctl.submitPhone(right));
        visit(async, 'tok');
        async.elapse(second);
        expect(c.read(appGateProvider), isA<GateReady>(), reason: 'nothing was proved');
        gate().signOut();
        async.elapse(second);
        expect(c.read(appGateProvider), const GateSignedOut());
        nobodyIn(async);
      });
    });

    test('a claim whose token never comes: their own sign-out goes ahead; on the page it is the network', () {
      fakeAsync((async) {
        h = Harness(auth: _StalledRefresh());
        start(async, h.auth.phoneUser);
        visit(async, 'tok', (ctl) => ctl.acceptSignedIn(ravisNumber));
        gate().signOut();
        async.elapse(second);
        expect(c.read(appGateProvider), const GateSignedOut());
        expect(h.auth.currentUser, isNull);

        h.auth.externalSignIn(h.auth.phoneUser);
        async.elapse(second);
        c.listen(provider, (_, _) {});
        async.elapse(second);
        c.read(provider.notifier).acceptSignedIn(ravisNumber);
        async.elapse(AppGateNotifier.claimTokenTimeout);
        expect(c.read(provider).error, 'The server took too long to answer. Check your connection and try again.');
        expect(c.read(provider).busy, InviteBusy.none);
      });
    });

    for (final (what, wait) in [
      ('before their sign-out is done', const Duration(milliseconds: 1200)),
      ('while Firebase signs out', const Duration(seconds: 2)),
      ('after it', const Duration(seconds: 5)),
    ]) {
      test('their own sign-out wins over a right code that lands $what', () {
        fakeAsync((async) {
          h.auth
            ..signOutDelay = second
            ..proofAnswered = Future.delayed(second * 2 + wait);
          start(async, old, onDuty: true);
          visit(async, 'tok', (ctl) => ctl.submitPhone(right));
          expect(h.auth.currentUser, old);
          gate().signOut();
          nobodyIn(async);
          expect(h.server.calls('POST', '/invites/tok/claim'), isEmpty);
        });
      });

      test('their own sign-out wins over a claim that lands $what', () {
        fakeAsync((async) {
          claimAfter(second + wait, userId: 'u2');
          start(async, h.auth.phoneUser);
          visit(async, 'tok', (ctl) => ctl.acceptSignedIn(ravisNumber));
          if (wait < second * 2) async.elapse(wait - second * .3);
          gate().signOut();
          nobodyIn(async);
        });
      });
    }

    for (final what in ['a right code', 'a claim']) {
      test('$what lands while their own sign-out waits for a call: signed out after it', () {
        fakeAsync((async) {
          final byCode = what == 'a right code';
          claimAfter(second * 3);
          if (byCode) h.auth.proofAnswered = Future.delayed(second * 5);
          start(async, byCode ? old : h.auth.phoneUser);
          visit(async, 'tok', (ctl) => byCode ? ctl.submitPhone(right) : ctl.acceptSignedIn(ravisNumber));
          live = true;
          gate().signOut();
          async.elapse(second * 5);
          expect(c.read(appGateProvider), isA<GateReady>().having((g) => g.phone, 'phone', isNull));
          expect(gate().signOutDeferred, isTrue);
          expect(c.read(idTokenHoldProvider).token, byCode ? 'token-fb-old!' : null);
          live = false;
          nobodyIn(async);
        });
      });
    }

    for (final (code, proof) in [('wrong', wrong), ('right', right)]) {
      test('a $code code after the invitation was opened again and left: whoever signed in meanwhile', () {
        fakeAsync((async) {
          h.auth
            ..googleUser = old
            ..proofAnswered = Future.delayed(second * 8);
          start(async, null);
          visit(async, 'tok', (ctl) => ctl.submitPhone(proof));
          visit(async, 'tok');
          h.auth.proofAnswered = null;
          gate().signInWithGoogle();
          async.elapse(second);
          expect(c.read(appGateProvider), isA<GateReady>());
          async.elapse(const Duration(minutes: 1));
          if (code == 'wrong') {
            expect(c.read(appGateProvider), isA<GateReady>());
            expect((h.auth.currentUser, h.auth.signOuts), (old, 0));
            expect((gate().holdsInviteCredential, gate().signOutDeferred), (false, false));
          } else {
            // Firebase has one user: theirs is gone, and they are told so.
            nobodyIn(async, notice: sessionExpiredNotice);
          }
        });
      });
    }

    test('a right code after the same person signed in by themselves: they stay in', () {
      fakeAsync((async) {
        h.auth
          ..googleUser = h.auth.phoneUser
          ..proofAnswered = Future.delayed(second * 8);
        start(async, null);
        visit(async, 'tok', (ctl) => ctl.submitPhone(right));
        h.auth.proofAnswered = null;
        gate().signInWithGoogle();
        async.elapse(const Duration(minutes: 1));
        visit(async, 'tok');
        async.elapse(const Duration(minutes: 1));
        expect(c.read(appGateProvider), isA<GateReady>());
        expect((h.auth.currentUser, h.auth.signOuts), (h.auth.phoneUser, 0));
        expect(gate().holdsInviteCredential, isFalse);
      });
    });

    test('a slow code left behind, then a wrong one typed on the invitation opened again: nobody is signed out', () {
      fakeAsync((async) {
        h.auth.proofAnswered = never;
        start(async, old);
        visit(async, 'tok', (ctl) => ctl.submitPhone(right));
        h.auth.proofAnswered = null;
        visit(async, 'tok', (ctl) => ctl.submitPhone(wrong));
        async.elapse(const Duration(minutes: 1));
        expect(c.read(appGateProvider), isA<GateReady>());
        expect((h.auth.currentUser, h.auth.signOuts), (old, 0));
        expect(gate().holdsInviteCredential, isFalse);
        expect(c.read(idTokenHoldProvider).token, isNull);
      });
    });

    test('left while Google waits for the station, and signed out: Google is not opened', () {
      fakeAsync((async) {
        h.auth.googleUser = invited;
        start(async, old);
        visit(async, 'mail', (ctl) => ctl.continueWithGoogle(), second * .2);
        gate().signOut();
        async.elapse(second);
        expect(h.auth.signOuts, 1, reason: 'only theirs');
        nobodyIn(async);
      });
    });

    test('left while Google waits for the station, and signed out, but a call holds it: signed out after the call', () {
      fakeAsync((async) {
        live = true;
        start(async, old);
        visit(async, 'mail', (ctl) => ctl.continueWithGoogle(), second * .2);
        gate().signOut();
        async.elapse(second);
        expect(c.read(appGateProvider), isA<GateReady>());
        live = false;
        nobodyIn(async);
      });
    });

    test('left while Accept waits for the station, and signed out: nothing is claimed', () {
      fakeAsync((async) {
        claimAfter(second);
        start(async, h.auth.phoneUser, onDuty: true);
        visit(async, 'tok', (ctl) => ctl.acceptSignedIn(ravisNumber), second * .2);
        gate().signOut();
        nobodyIn(async);
        expect(h.server.calls('POST', '/invites/tok/claim'), isEmpty);
      });
    });

    test('a claim is out, and the invitation is opened again and left: signed out, and it changes nothing later', () {
      fakeAsync((async) {
        claimAfter(second * 8);
        start(async, null);
        visit(async, 'tok', (ctl) => ctl.submitPhone(right));
        visit(async, 'tok');
        async.elapse(second);
        expect(h.auth.currentUser, isNull);
        final gates = <AppGate>[];
        c.listen(appGateProvider, (_, gate) => gates.add(gate));
        async.elapse(const Duration(minutes: 1));
        expect(gates, isEmpty);
        expect(gate().holdsInviteCredential, isFalse);
      });
    });

    test('Firebase ends the sign-in while the claim is out: signed out, not into the new session', () {
      fakeAsync((async) {
        claimAfter(second * 3);
        start(async, h.auth.phoneUser);
        visit(async, 'tok', (ctl) => ctl.acceptSignedIn(ravisNumber));
        h.auth.externalSignOut();
        async.elapse(AppGateNotifier.deferredSignOutRecheck + second);
        expect(c.read(appGateProvider), const GateSignedOut(notice: newCodeNotice, opensPhoneSignIn: true));
      });
    });

    test('a slow code left behind lands just before the one typed again: a new one is asked for, not a call finished', () {
      fakeAsync((async) {
        h.auth.proofAnswered = Future.delayed(second * 8);
        start(async, old);
        visit(async, 'tok', (ctl) => ctl.submitPhone(right));
        h.auth.proofAnswered = Future.delayed(second * 5.2);
        c.listen(provider, (_, _) {});
        async.elapse(second);
        String? said;
        c.read(provider.notifier).submitPhone(right).then((again) => said = again);
        async.elapse(const Duration(minutes: 1));
        expect(said, 'Your sign-in has expired. Enter your number again to get a new code.');
        expect(h.auth.currentUser, isNull);
        claimAfter(second);
        c.read(provider.notifier).submitPhone(right);
        async.elapse(const Duration(minutes: 1));
        expect(c.read(appGateProvider), isA<GateReady>());
      });
    });

    test('a slow wrong code left behind, answered while Google claims another invitation: that one joins', () {
      fakeAsync((async) {
        h.auth.proofAnswered = Future.delayed(second * 6);
        start(async, null);
        visit(async, 'tok', (ctl) => ctl.submitPhone(wrong));
        h.auth
          ..proofAnswered = null
          ..googleUser = invited;
        claimAfter(second * 5, token: 'mail');
        visit(async, 'mail', (ctl) => ctl.continueWithGoogle(), second * 30);
        expect(c.read(appGateProvider), isA<GateReady>());
        expect((h.auth.currentUser, h.auth.signOuts), (invited, 0));
      });
    });

    for (final (how, status, signedIn) in [
      ('lands', 200, true),
      ('lands, by a number proved on the page', 200, false),
      ('fails', 503, true),
      ('fails, by a number proved on the page', 503, false),
    ]) {
      test('another invitation with Google while the first claim is out, which then $how: the second one joins', () {
        fakeAsync((async) {
          h.auth.googleUser = invited;
          claimAfter(second * 4, status: status);
          claimAfter(second * 4, token: 'mail', userId: 'u2');
          start(async, signedIn ? h.auth.phoneUser : null);
          visit(async, 'tok', (ctl) => signedIn ? ctl.acceptSignedIn(ravisNumber) : ctl.submitPhone(right));
          final mail = inviteControllerProvider('mail');
          c.listen(mail, (_, _) {});
          async.elapse(second);
          c.read(mail.notifier).continueWithGoogle();
          async.elapse(second * 3);
          expect(c.read(mail).error, isNull);
          expect(c.read(appGateProvider), const GateSignedOut());
          async.elapse(const Duration(minutes: 1));
          expect(c.read(mail).phase, InvitePhase.done);
          expect(c.read(appGateProvider), isA<GateReady>().having((g) => g.userId, 'user', 'u2'));
          expect(h.auth.currentUser, invited);
        });
      });
    }

    test('Firebase never done signing out: the next invitation still opens', () {
      fakeAsync((async) {
        h.auth
          ..googleUser = invited
          ..signOutDelay = const Duration(days: 1);
        claimAfter(second, token: 'mail');
        start(async, old);
        gate().signOut();
        async.elapse(second);
        final mail = inviteControllerProvider('mail');
        c.listen(mail, (_, _) {});
        async.elapse(second);
        c.read(mail.notifier).continueWithGoogle();
        async.elapse(AppGateNotifier.firebaseSignOutTimeout + second);
        expect(c.read(mail).phase, InvitePhase.done);
        expect(c.read(appGateProvider), isA<GateReady>());
      });
    });

    for (final (status, stays) in [(200, true), (503, false)]) {
      test('a 401 while the claim is out, answered $status: ${stays ? 'forgotten' : 'signed out for it after'}', () {
        fakeAsync((async) {
          claimAfter(second * 4, status: status);
          start(async, h.auth.phoneUser);
          visit(async, 'tok', (ctl) => ctl.acceptSignedIn(ravisNumber));
          gate().reportUnauthorized();
          async.elapse(second * 2);
          expect(c.read(appGateProvider), isA<GateReady>());
          expect(gate().signOutDeferred, isTrue);
          async.elapse(AppGateNotifier.deferredSignOutRecheck + second);
          expect(
            c.read(appGateProvider),
            stays ? isA<GateReady>() : const GateSignedOut(notice: newCodeNotice, opensPhoneSignIn: true),
          );
          expect(gate().signOutDeferred, isFalse);
        });
      });
    }
  });

  group('copy rules', () {
    test('assessPassword: floor, own address, then advice', () {
      expect(assessPassword('', 'meera@a.in').blocker, 'Choose a password.');
      expect(assessPassword('Meera1234!', 'meera@a.in').blocker, 'That contains your own address. Pick something unrelated to it.');
      expect(assessPassword('correct horse battery', 'meera@a.in').blocker, isNull);
      expect(assessPassword('Correct-Horse-9', 'meera@a.in').score, 4);
    });

    test('sameAddress is trimmed and case-blind but does not fold Gmail dots', () {
      expect(sameAddress(' Meera@Acme.in ', 'meera@acme.in'), isTrue);
      expect(sameAddress('me.era@gmail.com', 'meera@gmail.com'), isFalse);
      expect(sameAddress(null, 'x'), isFalse);
    });

    test('every unavailable status has its own title; claimed and already-bound offer sign-in', () {
      final titles = {
        for (final s in [InviteStatus.claimed, InviteStatus.expired, InviteStatus.revoked, InviteStatus.notFound, InviteStatus.identityAlreadyBound])
          s: unavailableCopy(s),
      };
      expect(titles.values.map((c) => c.title).toSet(), hasLength(5));
      expect(titles[InviteStatus.claimed]!.offersSignIn, isTrue);
      expect(titles[InviteStatus.identityAlreadyBound]!.offersSignIn, isTrue);
      expect(titles[InviteStatus.expired]!.offersSignIn, isFalse);
      expect(unavailableCopy(InviteStatus.unknown).title, 'We cannot find that invitation');
    });

    test('a used or cut link reads right for an email address and for a mobile number', () {
      expect(
        unavailableCopy(InviteStatus.claimed).body,
        'The organisation is set up and waiting for you. Sign in the same way you joined.',
      );
      expect(
        unavailableCopy(InviteStatus.notFound).body,
        'Links like this are long, and can get cut when they are copied. Go back to the message and copy the whole '
        'link, or ask your supervisor to send it again.',
      );
    });

    test('articles', () {
      expect(withArticle('Agent'), 'an Agent');
      expect(withArticle('Viewer'), 'a Viewer');
    });
  });
}
