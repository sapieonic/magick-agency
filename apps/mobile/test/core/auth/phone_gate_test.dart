import 'package:agency_wire/agency_wire.dart';
import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart';
import 'package:magick_agency_agent/core/session/client_config.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';
import 'package:magick_agency_agent/core/telemetry/telemetry.dart';
import 'package:magick_agency_agent/features/station/station_providers.dart';

import '../telemetry/fake_telemetry_sink.dart';
import 'support/harness.dart';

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

  group('the app stopped while a code was on its way', () {
    final at = DateTime.utc(2026, 12, 22, 9);
    final code = PendingPhoneCode(e164: ravisNumber, verificationId: 'v', sentAt: at);

    test('start-up says so, for ten minutes', () async {
      await SessionStore(h.store).writePhoneCode(code);
      await withClock(Clock.fixed(at.add(const Duration(minutes: 9))), () async {
        expect(await startGate(h.container()), const GateSignedOut(codeWaiting: true));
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
