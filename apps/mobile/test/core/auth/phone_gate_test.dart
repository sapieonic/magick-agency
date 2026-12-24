import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/providers.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart';
import 'package:magick_agency_agent/core/auth/fake_auth_service.dart';
import 'package:magick_agency_agent/core/session/client_config.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';
import 'package:magick_agency_agent/core/telemetry/telemetry.dart';
import 'package:magick_agency_agent/features/station/station_providers.dart';

import '../telemetry/fake_telemetry_sink.dart';
import 'support/harness.dart';

/// Runs [onRemove] whenever something is forgotten.
class _StoreClearing extends MemoryStore {
  _StoreClearing(this.onRemove);
  final void Function() onRemove;

  @override
  Future<void> remove(String key) {
    onRemove();
    return super.remove(key);
  }
}

/// Firebase never answers a refresh.
class _StalledRefresh extends FakeAuthService {
  @override
  Future<String?> idToken({bool forceRefresh = false}) =>
      forceRefresh ? Completer<String?>().future : super.idToken();
}

/// A proved mobile number through the gate (docs/mobile-number-sign-in.md).
void main() {
  late Harness h;
  const proof = TypedCodeProof(verificationId: 'v', smsCode: '123456');

  setUp(() => h = Harness());

  void session({String? name = 'Ravi K', bool? paused}) => h.server.json(
        'POST',
        '/auth/session',
        sessionJson(
          tenants: paused ?? false ? [] : [tenantJson('t1', 'Acme Collections')],
          memberships: paused ?? false ? [] : [membershipJson('t1', accountId: 'a1')],
          user: phoneUserJson(name: name),
          accessPaused: paused,
        ),
      );

  void refuse(String code, {List<Map<String, Object?>>? invitations}) => h.server.json(
        'POST',
        '/auth/session',
        {'error': 'Forbidden', 'code': code, 'message': 'x', 'invitations': ?invitations},
        status: 403,
      );

  test('signs in; the person is known by name, with their own number and no email address', () async {
    session();
    final c = h.container();
    await startGate(c);
    await c.read(appGateProvider.notifier).signInWithPhone(proof);
    final gate = c.read(appGateProvider) as GateReady;
    expect((gate.displayName, gate.email, gate.phone), ('Ravi K', null, ravisNumber));
    expect(c.read(stationAgentNameProvider), 'Ravi K');
  });

  test('a person with no name is "Mobile ending 4821", and is greeted without one (MN7)', () async {
    session(name: null);
    final c = h.container();
    await startGate(c);
    await c.read(appGateProvider.notifier).signInWithPhone(proof);
    expect((c.read(appGateProvider) as GateReady).displayName, 'Mobile ending 4821');
    expect(c.read(stationAgentNameProvider), isNull);
  });

  test('a wrong code is thrown to the screen and asks the server nothing', () async {
    final c = h.container();
    await startGate(c);
    await expectLater(
      c.read(appGateProvider.notifier).signInWithPhone(const TypedCodeProof(verificationId: 'v', smsCode: '000000')),
      throwsA(const AuthFailure('invalid-verification-code')),
    );
    expect(c.read(appGateProvider), const GateSignedOut());
    expect(h.server.calls('POST', '/auth/session'), isEmpty);
  });

  test('invited: asked first, by name; Accept sends the same sign-in with accept_invitations (MN6)', () async {
    refuse('invite_pending', invitations: [
      {'tenant_name': 'Acme Collections', 'inviter_name': 'Rahul Menon', 'role': 'agent'},
    ]);
    final c = h.container();
    await startGate(c);
    await c.read(appGateProvider.notifier).signInWithPhone(proof);
    expect(
      c.read(appGateProvider),
      GateInvitePending(phone: ravisNumber, invitations: [
        PendingPhoneInvitation(tenantName: 'Acme Collections', inviterName: 'Rahul Menon', role: Role.agent),
      ]),
    );
    expect(h.server.calls('POST', '/auth/session').single.body, isNot(contains('accept_invitations')));

    session();
    await c.read(appGateProvider.notifier).acceptInvitations();
    expect(c.read(appGateProvider), isA<GateReady>());
    expect(h.server.calls('POST', '/auth/session').last.body, contains('"accept_invitations":true'));
  });

  test('Accept with no network: the invitation stays, and the screen is told', () async {
    refuse('invite_pending', invitations: const []);
    final c = h.container();
    await startGate(c);
    await c.read(appGateProvider.notifier).signInWithPhone(proof);
    h.server.offline('POST', '/auth/session');
    await expectLater(c.read(appGateProvider.notifier).acceptInvitations(), throwsA(isA<ApiNetworkError>()));
    expect(c.read(appGateProvider), isA<GateInvitePending>());
  });

  test('expired, never invited and paused each have their own state; Check again costs no new code', () async {
    final c = h.container();
    await startGate(c);
    final gate = c.read(appGateProvider.notifier);
    refuse('invite_expired');
    await gate.signInWithPhone(proof);
    expect(c.read(appGateProvider), const GateInviteExpired(phone: ravisNumber));

    refuse('no_membership');
    await gate.checkAgain();
    expect(c.read(appGateProvider), const GateNoMembership(email: null, phone: ravisNumber));

    session(paused: true);
    await gate.checkAgain();
    expect(c.read(appGateProvider), const GateAccessPaused(phone: ravisNumber));
    expect(h.server.calls('GET', '/accounts/mine'), isEmpty);

    session();
    await gate.checkAgain();
    expect(c.read(appGateProvider), isA<GateReady>());
    expect(h.auth.codeRequests, isEmpty);
  });

  test('no network after the code: start-up keeps trying, and the code is not asked for again', () {
    fakeAsync((async) {
      h.server.offline('POST', '/auth/session');
      final c = h.container();
      c.listen(appGateProvider, (_, _) {});
      async.flushMicrotasks();
      async.elapse(Duration.zero);
      c.read(appGateProvider.notifier).signInWithPhone(proof);
      async.elapse(Duration.zero);
      expect(c.read(appGateProvider), isA<GateLoading>());
      session();
      async.elapse(const Duration(seconds: 3));
      expect(c.read(appGateProvider), isA<GateReady>());
    });
  });

  group('a sign-in the server or Firebase ended sends them for a new code, not to the email page', () {
    const ended = GateSignedOut(notice: newCodeNotice, opensPhoneSignIn: true);

    void over([String? code]) =>
        h.server.json('POST', '/auth/session', {'code': ?code, 'message': 'x'}, status: 401);

    for (final code in ['session_too_old', 'session_revoked', null]) {
      test('Check again, 401 $code', () async {
        session(paused: true);
        final c = h.container();
        await startGate(c);
        await c.read(appGateProvider.notifier).signInWithPhone(proof);
        over(code);
        await c.read(appGateProvider.notifier).checkAgain();
        expect(c.read(appGateProvider), ended);
        expect(h.auth.currentUser, isNull);
      });
    }

    test('a password or Google account left on the number: asked for the number (MN18)', () async {
      h.auth.externalSignIn(meera);
      over('phone_sign_in_required');
      expect(
        await startGate(h.container()),
        const GateSignedOut(notice: ApiUnauthorized.usePhoneMessage, opensPhoneSignIn: true),
      );
    });

    test('a number on the account of somebody with a proved address: asked for the address (MN18)', () async {
      h.auth.externalSignIn(h.auth.phoneUser);
      over('email_sign_in_required');
      expect(await startGate(h.container()), const GateSignedOut(notice: ApiUnauthorized.useEmailMessage));
    });

    test('at start-up', () async {
      h.auth.externalSignIn(h.auth.phoneUser);
      over('session_too_old');
      expect(await startGate(h.container()), ended);
    });

    test('a 401 anywhere once in, after the call it waited for', () async {
      session();
      final c = h.container();
      await startGate(c);
      await c.read(appGateProvider.notifier).signInWithPhone(proof);
      final signals = c.read(testSignalsProvider.notifier)
        ..set(const StationSignals(onDuty: true, callActive: true, campaignId: 'c1'));
      c.read(appGateProvider.notifier).reportUnauthorized();
      await settle();
      expect(c.read(appGateProvider), isA<GateReady>());
      signals.set(const StationSignals());
      await settle();
      expect(c.read(appGateProvider), ended);
    });

    test('Firebase dropping them', () async {
      session();
      final c = h.container();
      await startGate(c);
      await c.read(appGateProvider.notifier).signInWithPhone(proof);
      h.auth.externalSignOut();
      await settle();
      expect(c.read(appGateProvider), ended);
    });

    test('Firebase dropping them, found by Check again before Firebase says so', () async {
      session(paused: true);
      final c = h.container();
      await startGate(c);
      await c.read(appGateProvider.notifier).signInWithPhone(proof);
      h.auth.externalSignOut();
      await c.read(appGateProvider.notifier).checkAgain();
      expect(c.read(appGateProvider), ended);
    });

    test('any other refusal at start-up: the same screen, in the server\'s words', () async {
      h.auth.externalSignIn(h.auth.phoneUser);
      h.server.json('POST', '/auth/session', {'error': 'Bad Request', 'message': 'Not today.'}, status: 400);
      expect(await startGate(h.container()), const GateSignedOut(notice: 'Not today.', opensPhoneSignIn: true));
    });

    test('their own sign-out, and a person with an email address, go where they went', () async {
      session();
      final c = h.container();
      await startGate(c);
      final gate = c.read(appGateProvider.notifier);
      await gate.signInWithPhone(proof);
      await gate.signOut();
      expect(c.read(appGateProvider), const GateSignedOut());

      h.auth.googleUser = meera;
      over('session_too_old');
      await gate.signInWithGoogle();
      expect(c.read(appGateProvider), const GateSignedOut(notice: sessionExpiredNotice));
    });
  });

  group('an invitation to a number, opened by somebody signed in', () {
    const wrong = InviteViaPhone(TypedCodeProof(verificationId: 'v', smsCode: '000000'));
    const right = InviteViaPhone(proof);
    const old = AuthUser(uid: 'fb-old', email: 'old@acme.in', emailVerified: true);

    test('a wrong code leaves everything as it was', () async {
      h.auth.externalSignIn(old);
      var teardowns = 0;
      final c = h.container(extra: [
        stationTeardownProvider.overrideWithValue(() async {
          teardowns++;
          return true;
        }),
      ]);
      final before = await startGate(c);
      expect(before, isA<GateReady>());
      final kept = {...h.store.values};
      final gate = c.read(appGateProvider.notifier);
      await expectLater(gate.establishInviteCredential(wrong), throwsA(const AuthFailure('invalid-verification-code')));
      await settle();
      expect(c.read(appGateProvider), before);
      expect(h.auth.currentUser, old);
      expect((teardowns, h.auth.signOuts, gate.holdsInviteCredential), (0, 0, false));
      expect(c.read(requestScopeProvider).isSet, isTrue);
      expect(h.store.values, kept);
      expect(c.read(idTokenHoldProvider).token, isNull);
      // Firebase is listened to again.
      h.auth.externalSignOut();
      await settle();
      expect(c.read(appGateProvider), isA<GateSignedOut>());
    });

    test('a right one: the old session is left with its own token, and the new person is not signed in yet', () async {
      // Firebase's word of the new person may come late, while the phone forgets the old one.
      h = Harness(store: _StoreClearing(() => h.auth.externalSignIn(h.auth.phoneUser)));
      h.auth.externalSignIn(old);
      final sent = <String?>[];
      h.server.on('POST', '/bye', (req) {
        sent.add(req.headers['authorization']);
        return jsonResponse({});
      });
      late ProviderContainer c;
      Future<bool> bye() async {
        await c.read(apiClientProvider).post('/bye');
        return true;
      }

      c = h.container(extra: [
        stationTeardownProvider.overrideWithValue(bye),
        pushDeviceTeardownProvider.overrideWithValue(bye),
      ]);
      await startGate(c);
      final gate = c.read(appGateProvider.notifier);
      await gate.establishInviteCredential(right);
      await settle();
      expect(sent, ['Bearer token-fb-old!', 'Bearer token-fb-old!'], reason: 'fresh: it cannot be refreshed later');
      expect(c.read(appGateProvider), const GateSignedOut());
      expect(c.read(requestScopeProvider).isSet, isFalse);
      expect(h.store.values, isEmpty);
      expect((h.auth.currentUser, h.auth.signOuts), (h.auth.phoneUser, 0));
      expect(gate.holdsInviteCredential, isTrue);
      expect(h.server.calls('POST', '/auth/session'), hasLength(1), reason: 'only the start-up one');
      await c.read(apiClientProvider).post('/bye');
      expect(sent.last, 'Bearer token-fb-u1');
    });

    test('claiming as the person signed in: an open soft phone is left first, and a call on it stops the claim', () async {
      h.auth.externalSignIn(h.auth.phoneUser);
      session();
      h.server.json(
        'POST',
        '/invites/tok/claim',
        sessionJson(
          tenants: [tenantJson('t1', 'Acme Collections')],
          memberships: [membershipJson('t1', accountId: 'a1')],
          user: phoneUserJson(),
        ),
      );
      final claimed = <int>[];
      final answers = [false, true];
      final c = h.container(extra: [
        stationTeardownProvider.overrideWithValue(() async {
          claimed.add(h.server.calls('POST', '/invites/tok/claim').length);
          return answers.removeAt(0);
        }),
      ]);
      await startGate(c);
      final gate = c.read(appGateProvider.notifier);
      expect(gate.signedInNumber, ravisNumber);
      c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, onBreak: true));
      await expectLater(gate.claimInvite('tok'), throwsA(const InviteHeldByCall()));
      // A call that owes its outcome: the server would let the station go, and the outcome lapse.
      c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, onBreak: true, outcomeOwed: true));
      await expectLater(gate.claimInvite('tok'), throwsA(const InviteHeldByCall()));
      expect(claimed, [0], reason: 'not asked to leave again');
      expect(h.server.calls('POST', '/invites/tok/claim'), isEmpty);
      expect((gate.signOutDeferred, h.auth.signOuts), (false, 0));
      c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, onBreak: true));
      await gate.claimInvite('tok');
      expect(claimed, [0, 0]);
      expect(h.server.calls('POST', '/invites/tok/claim'), hasLength(1));
    });

    test('a start-up still retrying for the old person never signs the new one in', () {
      fakeAsync((async) {
        h.auth.externalSignIn(old);
        h.server.offline('POST', '/auth/session');
        final c = h.container(extra: [
          stationTeardownProvider.overrideWithValue(() => Future.delayed(const Duration(seconds: 5), () => true)),
        ]);
        c.listen(appGateProvider, (_, _) {});
        async.elapse(const Duration(seconds: 1));
        expect(c.read(appGateProvider), isA<GateLoading>());
        session();
        c.read(appGateProvider.notifier).establishInviteCredential(right);
        async.elapse(const Duration(minutes: 1));
        expect(c.read(appGateProvider), const GateSignedOut());
        expect(h.server.calls('POST', '/auth/session'), hasLength(1));
      });
    });

    test('a call that went live first keeps the old session until it ends; then nobody is signed in', () async {
      h.auth.externalSignIn(old);
      var teardowns = 0;
      final c = h.container(extra: [
        stationTeardownProvider.overrideWithValue(() async => ++teardowns > 1),
      ]);
      final before = await startGate(c);
      final gate = c.read(appGateProvider.notifier);
      final signals = c.read(testSignalsProvider.notifier);
      await SessionStore(h.store).writePhoneCode(
        PendingPhoneCode(e164: ravisNumber, verificationId: 'v', sentAt: clock.now()),
      );
      await expectLater(gate.establishInviteCredential(right), throwsA(const InviteHeldByCall()));
      expect(await SessionStore(h.store).readPhoneCode(), isNull, reason: 'the code is used up');
      // Through the call and what it owes, whatever is pressed: another code, or leaving the page.
      for (final on in const [
        StationSignals(onDuty: true, callActive: true),
        StationSignals(onDuty: true, outcomeOwed: true),
      ]) {
        signals.set(on);
        await settle();
        await expectLater(gate.establishInviteCredential(right), throwsA(const InviteHeldByCall()));
        await gate.abandonInvite();
        expect(c.read(appGateProvider), before);
        expect(c.read(idTokenHoldProvider).token, 'token-fb-old!');
        expect((teardowns, h.auth.signOuts), (1, 0));
      }
      signals.set(const StationSignals());
      await settle();
      expect(c.read(appGateProvider), const GateSignedOut());
      expect(h.auth.currentUser, isNull);
      expect(c.read(idTokenHoldProvider).token, isNull);
      expect((gate.holdsInviteCredential, gate.signOutDeferred), (false, false));
      // The next sign-in is an ordinary one.
      session();
      await gate.signInWithPhone(proof);
      expect((c.read(appGateProvider) as GateReady).phone, ravisNumber);
    });

    for (final (what, request) in [
      ('Google', const InviteViaGoogle()),
      ('a new password', const InviteCreatePassword('new@acme.in', 'a long enough one')),
      ('their password', const InviteSignInPassword('new@acme.in', 'a long enough one')),
    ]) {
      test('$what during a call: nobody new is signed in under it, also after a code was proved', () async {
        h.auth
          ..externalSignIn(old)
          ..googleUser = meera;
        if (request is InviteSignInPassword) h.auth.addPasswordAccount(request.email, request.password);
        var live = true;
        final c = h.container(extra: [stationTeardownProvider.overrideWithValue(() async => !live)]);
        final before = await startGate(c);
        final gate = c.read(appGateProvider.notifier);
        await expectLater(gate.establishInviteCredential(request), throwsA(const InviteHeldByCall()));
        expect((c.read(appGateProvider), h.auth.currentUser), (before, old));
        expect((gate.holdsInviteCredential, gate.signOutDeferred), (false, false), reason: 'nothing has changed for them');

        await expectLater(gate.establishInviteCredential(right), throwsA(const InviteHeldByCall()));
        await expectLater(gate.establishInviteCredential(request), throwsA(const InviteHeldByCall()));
        expect((c.read(appGateProvider), h.auth.currentUser), (before, h.auth.phoneUser));
        expect(gate.signOutDeferred, isTrue, reason: 'the proved number has replaced them');

        live = false;
        await gate.establishInviteCredential(request);
        expect(c.read(appGateProvider), const GateSignedOut());
        expect((gate.holdsInviteCredential, gate.signOutDeferred), (true, false));
      });
    }
  });

  group('a sign-out already held for a call, and an invitation', () {
    const old = AuthUser(uid: 'fb-old', email: 'old@acme.in', emailVerified: true);

    test('refused again: the sign-out stays held, and says why it was forced', () async {
      h.auth.externalSignIn(old);
      var live = true;
      final c = h.container(extra: [stationTeardownProvider.overrideWithValue(() async => !live)]);
      await startGate(c);
      final gate = c.read(appGateProvider.notifier)..reportUnauthorized();
      await settle();
      await expectLater(gate.establishInviteCredential(const InviteViaGoogle()), throwsA(const InviteHeldByCall()));
      expect(gate.signOutDeferred, isTrue);
      live = false;
      // Any change with no call on it.
      c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, onBreak: true));
      await settle();
      expect(c.read(appGateProvider), const GateSignedOut(notice: sessionExpiredNotice));
    });

    test('a 401 while a wrong code is checked: signed out for it afterwards, not under the check', () {
      fakeAsync((async) {
        h.auth.externalSignIn(old);
        h.auth.proofAnswered = Future.delayed(const Duration(seconds: 2));
        final c = h.container();
        c.listen(appGateProvider, (_, _) {});
        async.elapse(const Duration(seconds: 1));
        final gate = c.read(appGateProvider.notifier);
        Object? refused;
        gate
            .establishInviteCredential(const InviteViaPhone(TypedCodeProof(verificationId: 'v', smsCode: '000000')))
            .then<void>((_) {}, onError: (Object e) => refused = e);
        async.elapse(const Duration(milliseconds: 500));
        gate.reportUnauthorized();
        async.elapse(const Duration(milliseconds: 500));
        expect(c.read(appGateProvider), isA<GateReady>());
        async.elapse(AppGateNotifier.deferredSignOutRecheck * 2);
        expect(refused, const AuthFailure('invalid-verification-code'));
        expect(c.read(appGateProvider), const GateSignedOut(notice: sessionExpiredNotice));
        expect((h.auth.currentUser, gate.holdsInviteCredential), (null, false));
      });
    });

    test('no fresh token to hold: the one Firebase has', () async {
      h.auth.externalSignIn(old);
      final c = h.container(extra: [stationTeardownProvider.overrideWithValue(() async => false)]);
      await startGate(c);
      h.auth.idTokenErrors.add(const ApiNetworkError('offline'));
      await expectLater(
        c.read(appGateProvider.notifier).establishInviteCredential(const InviteViaPhone(proof)),
        throwsA(const InviteHeldByCall()),
      );
      expect(c.read(idTokenHoldProvider).token, 'token-fb-old');
    });

    test('a refresh that never answers does not hold up the code', () {
      fakeAsync((async) {
        h = Harness(auth: _StalledRefresh());
        h.auth.externalSignIn(old);
        final c = h.container(extra: [stationTeardownProvider.overrideWithValue(() async => false)]);
        c.listen(appGateProvider, (_, _) {});
        async.elapse(const Duration(seconds: 1));
        Object? refused;
        c
            .read(appGateProvider.notifier)
            .establishInviteCredential(const InviteViaPhone(proof))
            .then<void>((_) {}, onError: (Object e) => refused = e);
        async.elapse(AppGateNotifier.lastTokenTimeout);
        expect(refused, const InviteHeldByCall());
        expect(c.read(idTokenHoldProvider).token, 'token-fb-old');
      });
    });

    test('nobody signed in: no token is waited for', () {
      fakeAsync((async) {
        h = Harness(auth: _StalledRefresh());
        final c = h.container();
        c.listen(appGateProvider, (_, _) {});
        async.elapse(const Duration(seconds: 1));
        AuthUser? user;
        c
            .read(appGateProvider.notifier)
            .establishInviteCredential(const InviteViaPhone(proof))
            .then((u) => user = u);
        async.flushMicrotasks();
        expect(user, h.auth.phoneUser);
      });
    });
  });

  group('the app stopped while a code was on its way', () {
    final at = DateTime.utc(2026, 12, 22, 9);
    final code = PendingPhoneCode(e164: ravisNumber, verificationId: 'v', sentAt: at);

    test('start-up says so, for ten minutes', () async {
      await SessionStore(h.store).writePhoneCode(code);
      await withClock(Clock.fixed(at.add(const Duration(minutes: 9))), () async {
        expect(await startGate(h.container()), const GateSignedOut(opensPhoneSignIn: true));
      });
      await withClock(Clock.fixed(at.add(const Duration(minutes: 11))), () async {
        expect(await startGate(h.container()), const GateSignedOut());
      });
      expect(h.store.values, isEmpty, reason: 'an old number is not kept');
    });

    test('forgotten once signed in, and on signing out', () async {
      session();
      final store = SessionStore(h.store);
      final c = h.container();
      await startGate(c);
      await withClock(Clock.fixed(at), () async {
        await store.writePhoneCode(code);
        await c.read(appGateProvider.notifier).signInWithPhone(proof);
        expect(await store.readPhoneCode(), isNull);
        await store.writePhoneCode(code);
        await c.read(appGateProvider.notifier).signOut();
        expect(await store.readPhoneCode(), isNull);
      });
    });
  });

  group('whether it is offered (MN9)', () {
    test('never on iOS with no client id: Firebase would stop the app', () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      h.server.json('GET', '/client-config', clientConfigJson(phone: phoneOn()));
      final c = h.container();
      await startGate(c);
      c.listen(phoneSignInOfferProvider, (_, _) {});
      await settle();
      expect(c.read(phoneSignInOfferProvider), const PhoneSignInOffer(config: PhoneSignInConfig.off));

      h.env = testEnvIosClient;
      final withId = h.container();
      await startGate(withId);
      withId.listen(phoneSignInOfferProvider, (_, _) {});
      await settle();
      expect(withId.read(phoneSignInOfferProvider).offered, isTrue);
    });

    test('off when the server says off, and when it is too old to say', () async {
      for (final phone in [{'enabled': false, 'calling_codes': ['91']}, null]) {
        h.server.json('GET', '/client-config', clientConfigJson(phone: phone));
        final c = h.container();
        await startGate(c);
        expect(c.read(phoneSignInOfferProvider).offered, isFalse);
        expect(c.read(phoneSignInOfferProvider).config, isNotNull);
      }
    });

    test('start-up could not read it: a screen that watches asks again until answered', () {
      fakeAsync((async) {
        h.server.offline('GET', '/client-config');
        final c = h.container();
        c.listen(appGateProvider, (_, _) {});
        async.elapse(Duration.zero);
        final seen = <PhoneSignInOffer>[];
        c.listen(phoneSignInOfferProvider, (_, next) => seen.add(next));
        async.elapse(const Duration(seconds: 1));
        expect(seen.last.unreachable, isTrue);
        h.server.json('GET', '/client-config', clientConfigJson(phone: phoneOn()));
        async.elapse(const Duration(seconds: 3));
        expect(seen.last.offered, isTrue);
        final asked = h.server.calls('GET', '/client-config').length;
        async.elapse(const Duration(minutes: 5));
        expect(h.server.calls('GET', '/client-config'), hasLength(asked));
      });
    });
  });

  test('the number never reaches telemetry or the log, whatever goes wrong (MN11)', () async {
    final sink = installFakeTelemetry();
    addTearDown(Telemetry.uninstall);
    Log.clear();
    final c = h.container();
    await startGate(c);
    final gate = c.read(appGateProvider.notifier);
    for (final code in ['invite_pending', 'invite_expired', 'no_membership', 'something_new']) {
      refuse(code, invitations: const []);
      await gate.signInWithPhone(proof);
    }
    session();
    await gate.signInWithPhone(proof);
    await gate.signOut();
    // What a careless line would do: the warning goes to telemetry, masked.
    Log('test').warn('Signing in $ravisNumber', {'phone': ravisNumber});
    expect(sink.events, isNotEmpty);
    final sent = [for (final e in sink.events) '${e.$1} ${e.$2}', ...sink.identified, ...sink.registered.map((r) => '$r')];
    for (final line in [...sent, ...Log.recent().map((r) => '$r')]) {
      expect(line.replaceAll(RegExp(r'\s'), ''), isNot(contains('9876544821')));
    }
  });
}
