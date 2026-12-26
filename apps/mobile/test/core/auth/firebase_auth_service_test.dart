import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_sign_in/google_sign_in.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart';
import 'package:magick_agency_agent/core/auth/firebase_auth_service.dart';
import 'package:magick_agency_agent/core/auth/firebase_token_source.dart';
import 'package:mocktail/mocktail.dart';

import 'support/harness.dart';

class _Auth extends Mock implements FirebaseAuth {}

class _User extends Mock implements User {}

class _Credential extends Mock implements UserCredential {}

class _Google extends Mock implements GoogleSignIn {}

/// The gate reads ID tokens through [FirebaseAuthService], not the API
/// client: what it answers decides between "signed out" and "offline, retry".
void main() {
  setUpAll(() {
    registerFallbackValue(PhoneAuthProvider.credential(verificationId: 'v', smsCode: '0'));
    registerFallbackValue(Duration.zero);
  });

  late _Auth auth;
  late _User user;
  late FirebaseAuthService service;

  setUp(() {
    auth = _Auth();
    user = _User();
    when(() => auth.currentUser).thenReturn(user);
    service = FirebaseAuthService(auth, _Google(), testEnv);
  });

  test('a signed-in user gives its token; nobody signed in gives none', () async {
    when(() => user.getIdToken(false)).thenAnswer((_) async => 'tok');
    expect(await service.idToken(), 'tok');
    when(() => auth.currentUser).thenReturn(null);
    expect(await service.idToken(), isNull);
  });

  for (final code in FirebaseIdTokenSource.signInEndedCodes) {
    test('$code: the sign-in is over, so no token (the gate signs out)', () async {
      when(() => user.getIdToken(true)).thenThrow(FirebaseAuthException(code: code));
      expect(await service.idToken(forceRefresh: true), isNull);
    });
  }

  test('offline (network-request-failed) is a network error, never "signed out"', () async {
    when(() => user.getIdToken(false)).thenThrow(FirebaseAuthException(code: 'network-request-failed'));
    await expectLater(service.idToken(), throwsA(isA<ApiNetworkError>()));
  });

  test('any other failure to mint is a network error too', () async {
    when(() => user.getIdToken(false)).thenThrow(FirebaseException(plugin: 'firebase_auth', code: 'internal-error'));
    await expectLater(service.idToken(), throwsA(isA<ApiNetworkError>()));
  });

  group('a mobile number', () {
    late void Function(PhoneAuthCredential) completed;
    late void Function(FirebaseAuthException) failed;
    late void Function(String, int?) sent;

    Future<void> verifyCall() => auth.verifyPhoneNumber(
          phoneNumber: any(named: 'phoneNumber'),
          verificationCompleted: any(named: 'verificationCompleted'),
          verificationFailed: any(named: 'verificationFailed'),
          codeSent: any(named: 'codeSent'),
          codeAutoRetrievalTimeout: any(named: 'codeAutoRetrievalTimeout'),
          timeout: any(named: 'timeout'),
          forceResendingToken: any(named: 'forceResendingToken'),
        );
    When<Future<void>> verifyPhoneNumber() => when(verifyCall);

    setUp(() => verifyPhoneNumber().thenAnswer((call) async {
          completed = call.namedArguments[#verificationCompleted] as void Function(PhoneAuthCredential);
          failed = call.namedArguments[#verificationFailed] as void Function(FirebaseAuthException);
          sent = call.namedArguments[#codeSent] as void Function(String, int?);
        }));

    test('the code is sent, then read by the phone itself; the stream ends there', () async {
      final events = <PhoneAuthEvent>[];
      var done = false;
      service.verifyPhone('+919876544821').listen(events.add, onDone: () => done = true);
      await settle();
      sent('v1', 7);
      final credential = PhoneAuthProvider.credential(verificationId: 'v1', smsCode: '123456');
      completed(credential);
      await settle();
      final code = (events.first as PhoneCodeSentEvent).code;
      expect((code.verificationId, code.resendToken), ('v1', 7));
      final verified = events.last as PhoneVerifiedEvent;
      expect(verified.smsCode, '123456');
      expect((verified.proof as AutomaticProof).credential, same(credential));
      expect(done, isTrue);
    });

    test('send again uses the token of the last code', () async {
      service.verifyPhone('+919876544821', resendToken: 7).listen((_) {});
      await settle();
      expect(_askedWith(auth), ['+919876544821', 7]);
    });

    test('given up (Change, or the page closed): nothing later is heard', () async {
      final events = <Object>[];
      final sub = service.verifyPhone('+919876544821').listen(events.add, onError: events.add);
      await settle();
      await sub.cancel();
      sent('v1', 7);
      failed(FirebaseAuthException(code: 'network-request-failed'));
      await settle();
      expect(events, isEmpty);
    });

    test('a refusal ends the stream with its code; so does the call itself failing', () async {
      final refused = expectLater(
        service.verifyPhone('+919876544821'),
        emitsInOrder([emitsError(const AuthFailure('too-many-requests')), emitsDone]),
      );
      await settle();
      failed(FirebaseAuthException(code: 'too-many-requests'));
      await refused;

      verifyPhoneNumber().thenThrow(FirebaseAuthException(code: 'network-request-failed'));
      await expectLater(
        service.verifyPhone('+919876544821'),
        emitsInOrder([emitsError(const AuthFailure('network-request-failed')), emitsDone]),
      );
    });

    test('iOS with no client id: Firebase, which would stop the app, is never asked', () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      await expectLater(
        service.verifyPhone('+919876544821'),
        emitsInOrder([emitsError(const AuthFailure(AuthFailure.notConfigured)), emitsDone]),
      );
      verifyNever(verifyCall);

      FirebaseAuthService(auth, _Google(), testEnvIosClient).verifyPhone('+919876544821').listen((_) {});
      await settle();
      verify(verifyCall).called(1);
    });

    test('a country not switched on, and a project with no billing, are told apart from the provider being off', () {
      const region = 'SMS unable to be sent until this region enabled by the app developer.';
      expect(authFailureCode('operation-not-allowed', region), AuthFailure.regionNotEnabled);
      expect(authFailureCode('operation-not-allowed', 'This operation is not allowed.'), 'operation-not-allowed');
      expect(authFailureCode('internal-error', 'An internal error has occurred. [ BILLING_NOT_ENABLED ]'), AuthFailure.smsUnavailable);
      expect(authFailureCode('internal-error', null), 'internal-error');
    });

    test('signs in with the typed code, or with what the phone answered', () async {
      final result = _Credential();
      when(() => result.user).thenReturn(user);
      when(() => user.uid).thenReturn('fb-u1');
      when(() => user.email).thenReturn(null);
      when(() => user.phoneNumber).thenReturn('+919876544821');
      when(() => user.displayName).thenReturn(null);
      when(() => user.emailVerified).thenReturn(false);
      when(() => user.providerData).thenReturn([]);
      final used = <AuthCredential>[];
      when(() => auth.signInWithCredential(any())).thenAnswer((call) async {
        used.add(call.positionalArguments.single as AuthCredential);
        return result;
      });
      final who = await service.signInWithPhone(const TypedCodeProof(verificationId: 'v1', smsCode: '123456'));
      expect(who, const AuthUser(uid: 'fb-u1', phoneNumber: '+919876544821'));
      expect(who.toString(), isNot(contains('4821')));
      final typed = used.single as PhoneAuthCredential;
      expect((typed.verificationId, typed.smsCode), ('v1', '123456'));

      final automatic = PhoneAuthProvider.credential(verificationId: 'v2', smsCode: '1');
      await service.signInWithPhone(AutomaticProof(automatic));
      expect(used.last, same(automatic));
    });
  });
}

/// The number and the token `verifyPhoneNumber` was last asked with.
List<Object?> _askedWith(_Auth auth) => verify(() => auth.verifyPhoneNumber(
      phoneNumber: captureAny(named: 'phoneNumber'),
      verificationCompleted: any(named: 'verificationCompleted'),
      verificationFailed: any(named: 'verificationFailed'),
      codeSent: any(named: 'codeSent'),
      codeAutoRetrievalTimeout: any(named: 'codeAutoRetrievalTimeout'),
      timeout: any(named: 'timeout'),
      forceResendingToken: captureAny(named: 'forceResendingToken'),
    )).captured;
