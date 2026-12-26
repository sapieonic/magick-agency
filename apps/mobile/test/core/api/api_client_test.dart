import 'dart:convert';
import 'dart:typed_data';

import 'package:agency_wire/agency_wire.dart' show SessionEndedCode;
import 'package:firebase_auth/firebase_auth.dart' show FirebaseAuthException;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:magick_agency_agent/core/api/api_client.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/api/client_identity.dart';
import 'package:magick_agency_agent/core/env.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';

class _Tokens implements IdTokenSource {
  int calls = 0;
  int forced = 0;
  String? token = 't1';
  Object? throws;

  @override
  Future<String?> idToken({bool forceRefresh = false}) async {
    calls++;
    final e = throws;
    if (e != null) throw e;
    if (forceRefresh) {
      forced++;
      token = 't2';
    }
    return token;
  }
}

const _env = Env(
  flavor: 'test',
  apiOrigin: 'https://api.test',
  firebaseApiKey: '',
  firebaseProjectId: '',
  firebaseAppIdAndroid: '',
  firebaseAppIdIos: '',
  firebaseMessagingSenderId: '',
  googleIosClientId: '',
  googleServerClientId: '',
  posthogKey: '',
  posthogHost: '',
);

http.Response _json(int status, Object body, {Map<String, String> headers = const {}}) =>
    http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json', ...headers});

void main() {
  late _Tokens tokens;
  late RequestScope scope;

  setUp(() {
    tokens = _Tokens();
    scope = RequestScope()
      ..tenantId = 'ten-1'
      ..accountId = 'acc-1';
  });

  ApiClient client(MockClientHandler handler) => ApiClient(
        http: MockClient(handler),
        env: _env,
        tokens: tokens,
        identity: ClientIdentity.test,
        scope: scope,
      );

  test('sends bearer, tenant scope, X-Client and a request id', () async {
    late http.Request seen;
    final api = client((req) async {
      seen = req;
      return _json(200, {'ok': true});
    });
    final body = await api.get('/proxy/agency/my-assignments', query: {'a': 'b'});

    expect(body, {'ok': true});
    expect(seen.url.toString(), 'https://api.test/proxy/agency/my-assignments?a=b');
    expect(seen.headers['authorization'], 'Bearer t1');
    expect(seen.headers['x-tenant-id'], 'ten-1');
    expect(seen.headers['x-account-id'], 'acc-1');
    expect(seen.headers['x-client'], startsWith('magick-agency-mobile/0.1.0+1 '));
    expect(seen.headers['x-request-id'], matches(RegExp(r'^[0-9a-f]{32}$')));
  });

  test('POST encodes JSON and sets content-type', () async {
    late http.Request seen;
    final api = client((req) async {
      seen = req;
      return http.Response('', 204);
    });
    final body = await api.post('/proxy/agency/sessions', body: {'campaign_id': 'c'});
    expect(body, isNull);
    expect(seen.headers['content-type'], startsWith('application/json'));
    expect(jsonDecode(seen.body), {'campaign_id': 'c'});
  });

  test('POST of a Uint8List sends raw octets, not JSON', () async {
    late http.Request seen;
    final api = client((req) async {
      seen = req;
      return _json(200, {'received_bytes': 3});
    });
    await api.post('/client-config/uplink-probe', body: Uint8List.fromList([1, 2, 255]));
    expect(seen.headers['content-type'], startsWith('application/octet-stream'));
    expect(seen.bodyBytes, [1, 2, 255]);
    expect(seen.headers['authorization'], startsWith('Bearer '));
  });

  test('a held token is used, the retry included, until it is let go', () async {
    final hold = IdTokenHold();
    final held = HeldIdTokens(tokens, hold);
    hold.token = 'old';
    expect([await held.idToken(), await held.idToken(forceRefresh: true)], ['old', 'old']);
    hold.token = null;
    expect(await held.idToken(), 't1');
  });

  test('a 401 is retried once with a forced token refresh', () async {
    var n = 0;
    final api = client((req) async {
      n++;
      return req.headers['authorization'] == 'Bearer t2' ? _json(200, {'n': n}) : _json(401, {'error': 'Unauthorized'});
    });
    expect(await api.get('/auth/me'), {'n': 2});
    expect(tokens.forced, 1);
  });

  test('a second 401 becomes ApiUnauthorized', () async {
    final api = client((req) async => _json(401, {'error': 'Unauthorized'}));
    await expectLater(api.get('/auth/me'), throwsA(isA<ApiUnauthorized>()));
  });

  test('a 401 carries why the session rules ended the sign-in (SEC21–SEC24)', () async {
    for (final (body, code) in [
      ({'error': 'Unauthorized', 'code': 'session_revoked', 'message': 'x'}, SessionEndedCode.sessionRevoked),
      ({'error': 'Unauthorized', 'code': 'session_too_old', 'message': 'x'}, SessionEndedCode.sessionTooOld),
      ({'error': 'Unauthorized', 'code': 'phone_sign_in_required', 'message': 'x'}, SessionEndedCode.phoneSignInRequired),
      ({'error': 'Unauthorized', 'code': 'email_sign_in_required', 'message': 'x'}, SessionEndedCode.emailSignInRequired),
      ({'error': 'Unauthorized'}, SessionEndedCode.unknown),
      ({'error': 'Unauthorized', 'code': 42}, SessionEndedCode.unknown),
    ]) {
      final api = client((req) async => _json(401, body));
      await expectLater(
        api.get('/auth/me'),
        throwsA(isA<ApiUnauthorized>().having((e) => e.code, 'code', code)),
        reason: '$body',
      );
    }
    final garbled = client((req) async => http.Response('{not json', 401, headers: {'content-type': 'application/json'}));
    await expectLater(garbled.get('/auth/me'), throwsA(isA<ApiUnauthorized>().having((e) => e.code, 'code', SessionEndedCode.unknown)));
    expect(const ApiUnauthorized(code: SessionEndedCode.sessionRevoked).userMessage, 'You have been signed out. Please sign in again.');
    expect(const ApiUnauthorized(code: SessionEndedCode.sessionTooOld).userMessage, 'Your sign-in has expired. Please sign in again.');
  });

  test('no signed-in user means ApiUnauthorized without a request', () async {
    tokens.token = null;
    var requests = 0;
    final api = client((req) async {
      requests++;
      return _json(200, {});
    });
    await expectLater(api.get('/auth/me'), throwsA(isA<ApiUnauthorized>()));
    expect(requests, 0);
  });

  test('Firebase failing to mint a token is an ApiNetworkError, sent nowhere', () async {
    var requests = 0;
    final api = client((req) async {
      requests++;
      return _json(200, {});
    });
    tokens.throws = FirebaseAuthException(code: 'network-request-failed');
    await expectLater(api.post('/proxy/agency/attempts/a1/disposition', body: {}), throwsA(isA<ApiNetworkError>()));
    // Whatever the token source throws, never past the client.
    tokens.throws = StateError('token refresh stalled');
    await expectLater(api.get('/x'), throwsA(isA<ApiNetworkError>()));
    expect(requests, 0);
  });

  test('a refusal keeps its code, message and body fields', () async {
    final api = client(
      (req) async => _json(
        409,
        {'error': 'Conflict', 'code': 'session_on_other_campaign', 'message': 'You are at another station.', 'campaign_id': 'c9'},
        headers: {'x-request-id': 'rid-1'},
      ),
    );
    try {
      await api.post('/proxy/agency/sessions', body: {});
      fail('expected a refusal');
    } on ApiHttpError catch (e) {
      expect(e.status, 409);
      expect(e.code, 'session_on_other_campaign');
      expect(e.userMessage, 'You are at another station.');
      expect(e.body['campaign_id'], 'c9');
      expect(e.requestId, 'rid-1');
    }
  });

  test('a masked 5xx without a message quotes the request id', () async {
    final api = client((req) async => _json(500, {'error': 'Internal Server Error'}, headers: {'x-request-id': 'abcdef1234'}));
    await expectLater(
      api.get('/x'),
      throwsA(isA<ApiHttpError>().having((e) => e.userMessage, 'userMessage', contains('ref abcdef12'))),
    );
  });

  test('public calls send neither bearer nor scope', () async {
    late http.Request seen;
    final api = client((req) async {
      seen = req;
      return _json(200, {});
    });
    await api.getPublic('/client-config');
    expect(seen.headers.containsKey('authorization'), isFalse);
    expect(seen.headers.containsKey('x-tenant-id'), isFalse);
    expect(tokens.calls, 0);
  });

  test('transport failures become ApiNetworkError', () async {
    final api = client((req) async => throw http.ClientException('reset'));
    await expectLater(api.get('/x'), throwsA(isA<ApiNetworkError>()));
  });

  test('a timeout becomes a timed-out ApiNetworkError', () async {
    final api = ApiClient(
      http: MockClient((req) => Future<http.Response>.delayed(const Duration(seconds: 1), () => _json(200, {}))),
      env: _env,
      tokens: tokens,
      identity: ClientIdentity.test,
      scope: scope,
      defaultTimeout: const Duration(milliseconds: 20),
    );
    await expectLater(api.get('/x'), throwsA(isA<ApiNetworkError>().having((e) => e.timedOut, 'timedOut', true)));
  });

  test('malformed JSON is a decode error, not a crash', () async {
    final api = client((req) async => http.Response('{nope', 200, headers: {'content-type': 'application/json'}));
    await expectLater(api.get('/x'), throwsA(isA<ApiDecodeError>()));
  });

  test('an invitation token never reaches the exportable log', () async {
    Log.clear();
    final api = client((req) async => switch (req.url.path) {
          '/invites/secret-tok' => _json(200, {'status': 'pending'}),
          '/invites/secret-tok/claim' => _json(503, {'message': 'down'}),
          _ => http.Response('{nope', 200, headers: {'content-type': 'application/json'}),
        });
    await api.getPublic('/invites/secret-tok');
    await expectLater(api.post('/invites/secret-tok/claim', authenticated: false), throwsA(isA<ApiHttpError>()));
    final lines = Log.recent().map((r) => r.toString()).join('\n');
    expect(lines, contains('GET /invites/<token> → 200'));
    expect(lines, contains('POST /invites/<token>/claim failed'));
    expect(lines, isNot(contains('secret-tok')));
    expect(const ApiDecodeError('/invites/secret-tok', FormatException('x')).toString(), isNot(contains('secret-tok')));
    expect(loggableApiPath('/proxy/agency/my-assignments'), '/proxy/agency/my-assignments');
  });

  group('getBytes: a recording (CL62)', () {
    final audio = Uint8List.fromList([0x49, 0x44, 0x33, 0, 0xff]);

    test('asks for any type and gives the bytes back with their content-type', () async {
      late http.Request seen;
      final api = client((req) async {
        seen = req;
        return http.Response.bytes(audio, 200, headers: {'content-type': 'audio/mpeg'});
      });
      final got = await api.getBytes('/proxy/agency/my-recordings/dialler/d1');
      expect(seen.headers['accept'], '*/*');
      expect(seen.headers['authorization'], 'Bearer t1');
      expect(seen.headers['x-tenant-id'], 'ten-1');
      expect(got.bytes, audio);
      expect(got.contentType, 'audio/mpeg');
    });

    test('a 401 is retried once with a forced refresh, never handed back as bytes', () async {
      final api = client((req) async => req.headers['authorization'] == 'Bearer t2'
          ? http.Response.bytes(audio, 200, headers: {'content-type': 'audio/wav'})
          : _json(401, {'error': 'Unauthorized'}));
      expect((await api.getBytes('/proxy/agency/my-recordings/dialler/d1')).bytes, audio);
      expect(tokens.forced, 1);
      final refused = client((req) async => _json(401, {'error': 'Unauthorized'}));
      await expectLater(refused.getBytes('/proxy/agency/my-recordings/dialler/d1'), throwsA(isA<ApiUnauthorized>()));
    });

    test('a refusal is the JSON ApiHttpError any route gives, with its code', () async {
      final api = client((req) async => _json(404, {'code': 'no_recording', 'message': 'No recording'}));
      await expectLater(
        api.getBytes('/proxy/agency/my-recordings/dialler/d1'),
        throwsA(isA<ApiHttpError>().having((e) => e.status, 'status', 404).having((e) => e.code, 'code', 'no_recording')),
      );
    });

    test('the tenant access header on the bytes is still reported', () async {
      final seen = <TenantAccessSeen>[];
      final api = ApiClient(
        http: MockClient((req) async => http.Response.bytes(audio, 200,
            headers: {'content-type': 'audio/mpeg', tenantAccessHeader: 'read_only'})),
        env: _env,
        tokens: tokens,
        identity: ClientIdentity.test,
        scope: scope,
        onTenantAccess: seen.add,
      );
      await api.getBytes('/proxy/agency/my-recordings/dialler/d1');
      expect(seen, [const TenantAccessSeen(tenantId: 'ten-1', header: 'read_only')]);
    });
  });
}
