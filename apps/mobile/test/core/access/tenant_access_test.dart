import 'dart:async';
import 'dart:convert';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:magick_agency_agent/app/providers.dart';
import 'package:magick_agency_agent/core/access/tenant_access.dart';
import 'package:magick_agency_agent/core/access/tenant_access_copy.dart';
import 'package:magick_agency_agent/core/api/api_client.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/api/client_identity.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart' show AuthUser;
import 'package:magick_agency_agent/core/auth/fake_auth_service.dart';
import 'package:magick_agency_agent/core/session/session_api.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';

import '../auth/support/harness.dart';
import '../station/controller_harness.dart' show FakeLifecycle;

/// The organisation's account on hold (docs/tenant-access.md): the refusal, the header, the
/// session's `access`, and the sync that keeps [tenantAccessProvider] current.

const _refusal = 'Not available while your organisation’s account is on hold.';
const _agentLine = 'Your organisation’s account is on hold. Please speak to your supervisor.';

Map<String, Object?> viewJson({int version = 1796099400000, String audience = 'agent', String message = _agentLine}) => {
      'level': 'read_only',
      'since': '2026-12-01T04:30:00.000Z',
      'message': message,
      'reason': audience == 'agent' ? null : 'payment_due',
      'audience': audience,
      'version': version,
    };

TenantAccessView view({int version = 1796099400000, String audience = 'agent', String message = _agentLine}) =>
    TenantAccessView.fromJson(viewJson(version: version, audience: audience, message: message));

Map<String, Object?> meJson(Map<String, Object?> access) => {
      'user': userJson(),
      'tenants': <Object?>[],
      'memberships': <Object?>[],
      'settings': <String, Object?>{},
      'access': access,
    };

http.Response _json(int status, Object body, {Map<String, String> headers = const {}}) =>
    http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json', ...headers});

void main() {
  group('ApiHttpError.isTenantReadOnly', () {
    ApiHttpError err(int status, String? code, [String message = _refusal]) =>
        ApiHttpError(status: status, code: code, message: message, body: const {}, requestId: null);

    test('423 tenant_read_only only, and its message is the server’s', () {
      expect(err(423, 'tenant_read_only').isTenantReadOnly, isTrue);
      expect(err(423, 'tenant_read_only').userMessage, _refusal);
      expect(err(423, 'locked').isTenantReadOnly, isFalse);
      expect(err(403, 'tenant_read_only').isTenantReadOnly, isFalse);
      expect(err(423, null).isTenantReadOnly, isFalse);
    });

    test('onHoldRefusal: the server’s sentence for a hold, null for anything else', () {
      expect(onHoldRefusal(err(423, 'tenant_read_only')), _refusal);
      expect(onHoldRefusal(err(409, 'state_changing', 'Busy')), isNull);
      expect(onHoldRefusal(const ApiNetworkError('offline')), isNull);
      expect(onHoldRefusal(null), isNull);
    });
  });

  group('the API client tells the sync', () {
    late List<TenantAccessSeen> seen;
    setUp(() => seen = []);

    ApiClient client(MockClientHandler handler, {String? tenantId = 'ten-1'}) => ApiClient(
          http: MockClient(handler),
          env: testEnv,
          tokens: FakeAuthService(signedIn: meera),
          identity: ClientIdentity.test,
          scope: RequestScope()
            ..tenantId = tenantId
            ..accountId = 'acc-1',
          onTenantAccess: seen.add,
        );

    test('each scoped answer’s header, for the workspace it was sent for', () async {
      final api = client((_) async => _json(200, {'ok': true}, headers: {'x-tenant-access': 'read_only; v=5'}));
      await api.get('/proxy/agency/my-assignments');
      expect(seen, [const TenantAccessSeen(tenantId: 'ten-1', header: 'read_only; v=5')]);
    });

    test('a 423 tenant_read_only is a refusal, and still throws for the caller', () async {
      final api = client((_) async => _json(423, {'error': 'Locked', 'code': 'tenant_read_only', 'message': _refusal},
          headers: {'x-tenant-access': 'read_only; v=5'}));
      await expectLater(
        api.post('/proxy/agency/sessions/s1/available'),
        throwsA(isA<ApiHttpError>().having((e) => e.isTenantReadOnly, 'on hold', isTrue).having((e) => e.userMessage, 'message', _refusal)),
      );
      expect(seen, [const TenantAccessSeen(tenantId: 'ten-1', header: 'read_only; v=5', refused: true)]);
    });

    test('nothing without a header, nor for an unscoped route', () async {
      final api = client((_) async => _json(200, {'ok': true}));
      await api.get('/proxy/agency/my-assignments');
      final unscoped = client((_) async => _json(200, {'ok': true}, headers: {'x-tenant-access': 'active'}));
      await unscoped.get('/auth/me', scoped: false);
      final noTenant = client((_) async => _json(200, {'ok': true}, headers: {'x-tenant-access': 'active'}), tenantId: null);
      await noTenant.get('/accounts/mine');
      expect(seen, isEmpty);
    });

    test('a sink that throws never fails the request', () async {
      final api = ApiClient(
        http: MockClient((_) async => _json(200, {'ok': true}, headers: {'x-tenant-access': 'active'})),
        env: testEnv,
        tokens: FakeAuthService(signedIn: meera),
        identity: ClientIdentity.test,
        scope: RequestScope()..tenantId = 'ten-1',
        onTenantAccess: (_) => throw StateError('boom'),
      );
      expect(await api.get('/x'), {'ok': true});
    });
  });

  test('the header grammar is the contract’s, exactly', () {
    expect(parseTenantAccessHeader('active'), const TenantAccessHeader(TenantAccessLevel.active, null));
    expect(parseTenantAccessHeader('read_only; v=1796099400000'), const TenantAccessHeader(TenantAccessLevel.readOnly, 1796099400000));
    expect(parseTenantAccessHeader('read_only;v=7'), const TenantAccessHeader(TenantAccessLevel.readOnly, 7));
    for (final bad in [null, '', 'active; v=1', 'read_only', 'read_only; v=', 'read_only; v=x', 'locked; v=1', 'read_only; v=1; x', 'read_only; v=12345678901234567']) {
      expect(parseTenantAccessHeader(bad), isNull, reason: '$bad');
    }
  });

  test('a header agrees with the view at its level and version', () {
    const active = TenantAccessHeader(TenantAccessLevel.active, null);
    const v5 = TenantAccessHeader(TenantAccessLevel.readOnly, 5);
    expect(tenantAccessAgrees(active, null), isTrue);
    expect(tenantAccessAgrees(active, view(version: 5)), isFalse);
    expect(tenantAccessAgrees(v5, view(version: 5)), isTrue);
    expect(tenantAccessAgrees(v5, view(version: 6)), isFalse);
    expect(tenantAccessAgrees(v5, null), isFalse);
  });

  group('on hold is decided by the hold’s level', () {
    test('read_only turns the controls off; active and a level this build does not know do not', () {
      expect(levelBlocksWrites(TenantAccessLevel.readOnly), isTrue);
      expect(levelBlocksWrites(TenantAccessLevel.active), isFalse);
      expect(levelBlocksWrites(TenantAccessLevel.unknown), isFalse);
    });

    test('a hold at an unknown level shows its banner but leaves the controls on (the server still refuses)', () {
      final c = ProviderContainer.test();
      final future = TenantAccessView.fromJson({...viewJson(), 'level': 'suspended'});
      expect(future.level, TenantAccessLevel.unknown);
      c.read(sessionAccessProvider.notifier)
        ..enter('t1')
        ..put('t1', future);
      expect(c.read(tenantAccessProvider), future);
      expect(c.read(tenantOnHoldProvider), isFalse);

      c.read(sessionAccessProvider.notifier).put('t1', view());
      expect(c.read(tenantOnHoldProvider), isTrue);
    });
  });

  group('the app’s tenant access', () {
    late Harness h;
    late ProviderContainer c;

    /// The standard sign-in, with [access] on the session.
    Future<void> signIn({Map<String, Object?> access = const {}, FakeServer? server}) async {
      h = Harness(auth: FakeAuthService(signedIn: meera), server: server);
      final t = [tenantJson('t1', 'Acme Collections')];
      final m = [membershipJson('t1', accountId: 'a1')];
      h.server.json('POST', '/auth/session', {...sessionJson(tenants: t, memberships: m), 'access': access});
      c = h.container();
      expect(await startGate(c), isA<GateReady>());
    }

    TenantAccessView? current() => c.read(tenantAccessProvider);

    test('from the session: the workspace’s hold, in the agent’s view', () async {
      await signIn(access: {'t1': viewJson()});
      expect(current(), view());
      expect(c.read(tenantOnHoldProvider), isTrue);
      expect(c.read(sessionAccessProvider).tenantId, 't1');
    });

    test('a session with every workspace active holds nothing', () async {
      await signIn();
      expect(current(), isNull);
      expect(c.read(tenantOnHoldProvider), isFalse);
    });

    test('another workspace’s hold is not this one’s; switching to it shows it', () async {
      final server = FakeServer()
        ..standard(
          tenants: [tenantJson('t1', 'Acme Collections'), tenantJson('t2', 'Bharat Recoveries')],
          memberships: [membershipJson('t1', accountId: 'a1'), membershipJson('t2', accountId: 'b1')],
          accounts: {'t1': [accountJson('a1', 'Chennai', 't1')], 't2': [accountJson('b1', 'Pune', 't2')]},
        );
      h = Harness(auth: FakeAuthService(signedIn: meera), server: server, store: MemoryStore({SessionStore.tenantKey: 't1', SessionStore.accountKey: 'a1'}));
      h.server.json('POST', '/auth/session', {
        ...sessionJson(
          tenants: [tenantJson('t1', 'Acme Collections'), tenantJson('t2', 'Bharat Recoveries')],
          memberships: [membershipJson('t1', accountId: 'a1'), membershipJson('t2', accountId: 'b1')],
        ),
        'access': {'t2': viewJson()},
      });
      c = h.container();
      final gate = await startGate(c) as GateReady;
      expect(gate.tenantId, 't1');
      expect(current(), isNull);
      await c.read(appGateProvider.notifier).switchAccount(gate.accounts.firstWhere((a) => a.tenantId == 't2'));
      await settle();
      expect(current(), view());
    });

    test('signing out forgets it', () async {
      await signIn(access: {'t1': viewJson()});
      await c.read(appGateProvider.notifier).signOut();
      await settle();
      expect(current(), isNull);
      expect(c.read(sessionAccessProvider), const SessionAccess());
    });

    test('a header that disagrees reads the session again; one that agrees, or repeats, does not', () async {
      await signIn();
      var header = 'active';
      h.server.on('GET', '/proxy/agency/my-assignments', (_) => _json(200, {'assignments': <Object?>[]}, headers: {'x-tenant-access': header}));
      h.server.json('GET', '/auth/me', meJson({'t1': viewJson(version: 9)}));
      final api = c.read(apiClientProvider);

      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), isEmpty, reason: 'active agrees with nothing held');

      header = 'read_only; v=9';
      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(1));
      expect(current(), view(version: 9));
      // /auth/me is not tenant-scoped.
      expect(h.server.calls('GET', '/auth/me').single.headers.containsKey('x-tenant-id'), isFalse);

      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(1), reason: 'the same header again');

      // Restored: the next answer says active, the session says so too.
      header = 'active';
      h.server.json('GET', '/auth/me', meJson({}));
      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(2));
      expect(current(), isNull);
    });

    test('a 423 refusal reads the session again, and the caller still gets the server’s message', () async {
      await signIn();
      h.server.on('POST', '/proxy/agency/sessions', (_) => _json(423, {'error': 'Locked', 'code': 'tenant_read_only', 'message': _refusal}));
      h.server.json('GET', '/auth/me', meJson({'t1': viewJson()}));
      final api = c.read(apiClientProvider);
      await expectLater(
        api.post('/proxy/agency/sessions', body: {'campaign_id': 'c1'}),
        throwsA(isA<ApiHttpError>().having((e) => e.userMessage, 'message', _refusal)),
      );
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(1));
      expect(current(), view());
    });

    test('a failed read after a header change forgets the header, so the same header asks again', () async {
      await signIn();
      h.server.on('GET', '/proxy/agency/my-assignments',
          (_) => _json(200, {'assignments': <Object?>[]}, headers: {'x-tenant-access': 'read_only; v=9'}));
      h.server.json('GET', '/auth/me', {'error': 'boom'}, status: 500);
      final api = c.read(apiClientProvider);

      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(1));
      expect(current(), isNull, reason: 'the read failed');

      h.server.json('GET', '/auth/me', meJson({'t1': viewJson(version: 9)}));
      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(2), reason: 'the same header asks again');
      expect(current(), view(version: 9));

      await api.get('/proxy/agency/my-assignments');
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(2), reason: 'settled: the header is not chased');
    });

    test('coming back to the app while on hold reads the session, so a restore shows', () async {
      final lifecycle = FakeLifecycle();
      h = Harness(auth: FakeAuthService(signedIn: meera));
      h.server.json('POST', '/auth/session', {
        ...sessionJson(tenants: [tenantJson('t1', 'Acme Collections')], memberships: [membershipJson('t1', accountId: 'a1')]),
        'access': {'t1': viewJson()},
      });
      c = h.container(extra: [tenantAccessLifecycleSourceProvider.overrideWithValue(lifecycle)]);
      expect(await startGate(c), isA<GateReady>());
      c.listen(tenantAccessResumeProvider, (_, _) {});
      expect(current(), view());

      h.server.json('GET', '/auth/me', meJson({}));
      lifecycle
        ..hide()
        ..show();
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(1));
      expect(current(), isNull);

      // Active now: coming back again reads nothing.
      lifecycle
        ..hide()
        ..show();
      await settle();
      expect(h.server.calls('GET', '/auth/me'), hasLength(1));
    });

    test('a session read out at sign-out never brings the old holds back', () async {
      await signIn(access: {'t1': viewJson()});
      final me = Completer<http.Response>();
      h.server.on('GET', '/auth/me', (_) => me.future);
      unawaited(c.read(tenantAccessSyncProvider).refresh());
      await settle();
      await c.read(appGateProvider.notifier).signOut();
      await settle();
      me.complete(_json(200, meJson({'t1': viewJson()})));
      await settle();
      expect(c.read(sessionAccessProvider), const SessionAccess());
    });

    test('a session read started before sign-out that lands after the next sign-in leaves the new session’s access', () async {
      await signIn(access: {'t1': viewJson()});
      final me = Completer<http.Response>();
      h.server.on('GET', '/auth/me', (_) => me.future);
      unawaited(c.read(tenantAccessSyncProvider).refresh());
      await settle();
      await c.read(appGateProvider.notifier).signOut();
      await settle();

      // Someone else signs in on this phone; their workspace is active.
      h.auth.googleUser = const AuthUser(uid: 'fb-u2', email: 'ravi@acmecollect.in', emailVerified: true);
      h.server.json('POST', '/auth/session', {
        ...sessionJson(tenants: [tenantJson('t1', 'Acme Collections')], memberships: [membershipJson('t1', accountId: 'a1')]),
        'access': <String, Object?>{},
      });
      await c.read(appGateProvider.notifier).signInWithGoogle();
      await settle();
      expect(c.read(appGateProvider), isA<GateReady>());
      expect(current(), isNull);

      me.complete(_json(200, meJson({'t1': viewJson()})));
      await settle();
      expect(current(), isNull, reason: 'the old read is dropped');
      expect(c.read(tenantOnHoldProvider), isFalse);
    });

    test('a failed read changes nothing and is tried again on the next signal', () async {
      await signIn(access: {'t1': viewJson()});
      h.server.json('GET', '/auth/me', {'error': 'boom'}, status: 500);
      await c.read(tenantAccessSyncProvider).refresh();
      expect(current(), view());
      h.server.json('GET', '/auth/me', meJson({}));
      await c.read(tenantAccessSyncProvider).refresh();
      expect(current(), isNull);
    });
  });

  group('the station frame', () {
    late Harness h;
    late ProviderContainer c;
    late Completer<http.Response> me;

    setUp(() async {
      h = Harness(auth: FakeAuthService(signedIn: meera));
      c = h.container();
      expect(await startGate(c), isA<GateReady>());
      me = Completer();
      h.server.on('GET', '/auth/me', (_) => me.future);
    });

    test('applies at once to the workspace the agent is in; null is restored', () async {
      final sync = c.read(tenantAccessSyncProvider);
      sync.applyStationFrame(view(version: 3));
      expect(c.read(tenantAccessProvider), view(version: 3));
      expect(c.read(tenantOnHoldProvider), isTrue);
      me.complete(_json(200, meJson({'t1': viewJson(version: 3)})));
      await settle();
      expect(c.read(tenantAccessProvider), view(version: 3));

      me = Completer();
      sync.applyStationFrame(null);
      expect(c.read(tenantAccessProvider), isNull);
      expect(c.read(tenantOnHoldProvider), isFalse);
      me.complete(_json(200, meJson({})));
      await settle();
      expect(c.read(tenantAccessProvider), isNull);
    });

    test('the session read after it brings a staff user their own view', () async {
      c.read(tenantAccessSyncProvider).applyStationFrame(view());
      expect(c.read(tenantAccessProvider)!.audience, TenantAccessAudience.agent);
      me.complete(_json(200, meJson({'t1': viewJson(audience: 'staff', message: 'Payment is due.')})));
      await settle();
      expect(c.read(tenantAccessProvider)!.audience, TenantAccessAudience.staff);
      expect(c.read(tenantAccessProvider)!.message, 'Payment is due.');
    });

    test('a session read that started before the frame never undoes it', () async {
      final sync = c.read(tenantAccessSyncProvider);
      final first = me;
      unawaited(sync.refresh()); // out, and will answer "active" from before the hold
      await settle();
      me = Completer();
      sync.applyStationFrame(view(version: 4));
      first.complete(_json(200, meJson({})));
      await settle();
      expect(c.read(tenantAccessProvider), view(version: 4), reason: 'the older read is dropped');
      expect(h.server.calls('GET', '/auth/me'), hasLength(2), reason: 'and the frame’s own read follows');
      me.complete(_json(200, meJson({'t1': viewJson(version: 4)})));
      await settle();
      expect(c.read(tenantAccessProvider), view(version: 4));
    });

    test('with no workspace picked it does nothing', () async {
      final c2 = ProviderContainer.test();
      c2.read(tenantAccessSyncProvider).applyStationFrame(view());
      expect(c2.read(tenantAccessProvider), isNull);
    });
  });

  test('SessionApi.me decodes the access map', () async {
    final h = Harness(auth: FakeAuthService(signedIn: meera));
    h.server.json('GET', '/auth/me', meJson({'t1': viewJson()}));
    final me = await h.container().read(sessionApiProvider).me();
    expect(me.access, {'t1': view()});
  });

  test('On hold since: d MMM yyyy, h:mm a in the phone’s zone', () {
    expect(formatOnHoldSince(DateTime(2026, 12, 13, 15, 0)), '13 Dec 2026, 3:00 PM');
    expect(formatOnHoldSince(DateTime(2026, 1, 2, 0, 5)), '2 Jan 2026, 12:05 AM');
    expect(TenantAccessCopy.onHoldSince(DateTime(2026, 12, 1, 10, 30)), 'On hold since 1 Dec 2026, 10:30 AM');
  });
}
