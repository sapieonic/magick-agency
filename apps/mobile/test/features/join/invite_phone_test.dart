import 'dart:async';

import 'package:clock/clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/auth_service.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';

import '../../core/auth/support/harness.dart';
import '../auth/phone_harness.dart';

/// A link to an invitation sent to a mobile number (docs/mobile-number-sign-in.md MN5).
void main() {
  late Harness h;

  setUpAll(loadAppFonts);

  setUp(() {
    h = Harness();
    h.server
      ..json('GET', '/client-config', clientConfigJson(phone: phoneOn()))
      ..json('GET', '/invites/tok', inviteJson(email: null, phoneLast4: '4821'));
  });

  void claims() => h.server.json(
        'POST',
        '/invites/tok/claim',
        sessionJson(
          tenants: [tenantJson('t1', 'Acme Collections')],
          memberships: [membershipJson('t1', accountId: 'a1')],
          user: phoneUserJson(),
        ),
      );

  void refuses(String status, {String message = 'Sign in with that number to accept it.', int http = 409}) => h.server.json(
        'POST',
        '/invites/tok/claim',
        {'error': 'x', 'message': message, 'status': status, 'phone_last4': '4821'},
        status: http,
      );

  Future<void> open(WidgetTester tester, {double textScale = 1}) =>
      openPhoneApp(tester, h, location: '/agency/join/tok', textScale: textScale);

  Future<void> enterCode(WidgetTester tester, [String code = '123456']) async {
    await tester.enterText(codeField, code);
    await tester.pumpAndSettle();
  }

  testWidgets('shows the ending and asks for the number, not for Google or a password', (tester) async {
    await open(tester);
    expect(find.text('Mobile number ending 4821'), findsOneWidget);
    expect(find.text('Acme Collections'), findsOneWidget);
    expect(find.text('Confirm your mobile number'), findsOneWidget);
    expect(find.text('Continue with Google'), findsNothing);
    expect(find.text('Create a password'), findsNothing);
    expect(focused(tester, numberField), isFalse, reason: 'the invitation is read first');
  });

  testWidgets('a number with another ending is stopped before a code is sent', (tester) async {
    await open(tester);
    await askForCode(tester, '98765 43210');
    expect(find.text('This invitation is for the mobile number ending 4821. Enter that number.'), findsOneWidget);
    expect(h.auth.codeRequests, isEmpty);
  });

  testWidgets('the invited number: code, claim, and into the app', (tester) async {
    claims();
    await open(tester);
    await askForCode(tester);
    await enterCode(tester);
    expect(find.text('at /home'), findsOneWidget);
    expect(h.server.calls('POST', '/auth/session'), isEmpty, reason: 'the claim is the session');
    expect(h.store.values.keys.where((k) => k.startsWith('sign_in.')), isEmpty);
  });

  testWidgets('a wrong code stays on the code step and claims nothing', (tester) async {
    claims();
    await open(tester);
    await askForCode(tester);
    await enterCode(tester, '999999');
    expect(find.text('This code is not right. Check the SMS and enter it again.'), findsOneWidget);
    expect(h.server.calls('POST', '/invites/tok/claim'), isEmpty);
    await enterCode(tester);
    expect(find.text('at /home'), findsOneWidget);
  });

  testWidgets('“Sign in instead” waits while the code is checked', (tester) async {
    bool canLeave() => tester.widget<TextButton>(find.widgetWithText(TextButton, 'Sign in instead')).enabled;
    final answer = Completer<void>();
    h.auth.proofAnswered = answer.future;
    await open(tester);
    await askForCode(tester);
    expect(canLeave(), isTrue);
    await tester.enterText(codeField, '999999');
    await tester.pump();
    expect(canLeave(), isFalse);
    answer.complete();
    await tester.pumpAndSettle();
    expect(find.text('This code is not right. Check the SMS and enter it again.'), findsOneWidget);
    expect(canLeave(), isTrue);
  });

  testWidgets('phone_required: signed out of it and back to the number; the same ending says why', (tester) async {
    refuses('phone_required');
    await open(tester);
    await askForCode(tester);
    await enterCode(tester);
    expect(
      find.text('This number has the same ending, but it is not the invited number. Check it, or ask your supervisor.'),
      findsOneWidget,
    );
    expect(numberField, findsOneWidget);
    expect(h.auth.currentUser, isNull);

    // Another ending can only come from the phone's own answer; the server's sentence is shown.
    h.auth.phoneUser = const AuthUser(uid: 'fb-u2', phoneNumber: '+919876500000');
    await askForCode(tester);
    await enterCode(tester);
    expect(find.text('Sign in with that number to accept it.'), findsOneWidget);
  });

  testWidgets('no network on the claim: joined on Try again, with no new code', (tester) async {
    h.server.offline('POST', '/invites/tok/claim');
    await open(tester);
    await askForCode(tester);
    await enterCode(tester);
    expect(find.text('Your number is confirmed. You only need to try joining again.'), findsOneWidget);
    claims();
    await tapVisible(tester, find.text('Try again'));
    await tester.pumpAndSettle();
    expect(find.text('at /home'), findsOneWidget);
    expect(h.auth.codeRequests, hasLength(1));
  });

  group('the code was typed too long ago (401 session_too_old)', () {
    void tooOld(String path) =>
        h.server.json('POST', path, {'code': 'session_too_old', 'message': 'x'}, status: 401);
    final askAgain = find.text('Your sign-in has expired. Enter your number again to get a new code.');

    testWidgets('on Try again: signed out, back to the number on the same invitation, and a new code joins', (tester) async {
      h.server.offline('POST', '/invites/tok/claim');
      await open(tester);
      await askForCode(tester);
      await enterCode(tester);
      tooOld('/invites/tok/claim');
      await tapVisible(tester, find.text('Try again'));
      await tester.pumpAndSettle();
      expect(askAgain, findsOneWidget);
      expect(find.text('Try again'), findsNothing);
      expect(find.text('Mobile number ending 4821'), findsOneWidget);
      expect(numberField, findsOneWidget);
      expect(h.auth.currentUser, isNull);

      claims();
      await askForCode(tester);
      await enterCode(tester);
      expect(find.text('at /home'), findsOneWidget);
      expect(h.auth.codeRequests, hasLength(2));
    });

    testWidgets('on the first claim: the same, said beside the number', (tester) async {
      tooOld('/invites/tok/claim');
      await open(tester);
      await askForCode(tester);
      await enterCode(tester);
      expect(find.descendant(of: numberField, matching: askAgain), findsOneWidget);
      expect(h.auth.currentUser, isNull);
    });

    testWidgets('an old sign-in on the phone when the link is opened: signed out, and the link stays open', (tester) async {
      h.auth.externalSignIn(h.auth.phoneUser);
      tooOld('/auth/session');
      claims();
      await open(tester);
      expect(h.auth.currentUser, isNull);
      expect(find.text('Mobile number ending 4821'), findsOneWidget);
      await askForCode(tester);
      await enterCode(tester);
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('joined, then refused before the app opened: to the mobile number screen, not a spinner', (tester) async {
      claims();
      h.server.offline('GET', '/accounts/mine');
      await open(tester);
      await askForCode(tester);
      await tester.enterText(codeField, '123456');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Signing you in…'), findsOneWidget);
      tooOld('/auth/session');
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(find.text('Your sign-in has ended. Please sign in again with a new code.'), findsOneWidget);
      expect(find.text('Sign in with mobile number'), findsOneWidget);
      expect(numberField, findsOneWidget);
    });
  });

  testWidgets('withdrawn meanwhile: its own screen', (tester) async {
    refuses('revoked', http: 404);
    await open(tester);
    await askForCode(tester);
    await enterCode(tester);
    expect(find.text('This invitation is no longer valid'), findsOneWidget);
    expect(h.auth.currentUser, isNull);
  });

  testWidgets('leaving with the number proved and nothing claimed signs out of it', (tester) async {
    h.server.offline('POST', '/invites/tok/claim');
    await open(tester);
    await askForCode(tester);
    await enterCode(tester);
    await tapVisible(tester, find.text('Sign in instead'));
    await tester.pumpAndSettle();
    expect(h.auth.currentUser, isNull);
    expect(find.text('Continue with Google'), findsOneWidget);
  });

  testWidgets('a code already on its way is typed here only if it went to the invited number', (tester) async {
    for (final (number, restored) in [(ravisNumber, true), ('+919876543210', false)]) {
      await SessionStore(h.store).writePhoneCode(
        PendingPhoneCode(e164: number, verificationId: 'v', sentAt: clock.now()),
      );
      await open(tester);
      expect(codeField, restored ? findsOneWidget : findsNothing);
      await tester.pumpWidget(const SizedBox());
    }
  });

  testWidgets('switched off, on this server or on an older one: says so', (tester) async {
    h.server.json('GET', '/client-config', clientConfigJson());
    await open(tester);
    expect(find.text('Signing in with a mobile number is not available right now. Ask your supervisor.'), findsOneWidget);
    expect(numberField, findsNothing);
  });

  testWidgets('an email address is still invited as before', (tester) async {
    h.server.json('GET', '/invites/tok', inviteJson());
    await open(tester);
    expect(find.text('meera.k@acmecollect.in'), findsOneWidget);
    expect(find.text('Continue with Google'), findsOneWidget);
    expect(numberField, findsNothing);
  });

  testWidgets('large text on a small phone', (tester) async {
    h.server.offline('POST', '/invites/tok/claim');
    await open(tester, textScale: 2);
    await askForCode(tester);
    await enterCode(tester);
    await tester.ensureVisible(find.text('Try again'));
    expect(tester.takeException(), isNull);
    expect(find.byType(FilledButton), findsOneWidget);
  });

  testWidgets('someone signed in opens the link: they are signed out only once the new number is proved', (tester) async {
    h.auth.externalSignIn(meera);
    claims();
    final c = await openPhoneApp(tester, h, location: '/agency/join/tok');
    await askForCode(tester);
    expect(c.read(appGateProvider), isA<GateReady>());
    expect(h.auth.signOuts, 0);
    await enterCode(tester);
    expect((c.read(appGateProvider) as GateReady).phone, ravisNumber);
  });

  testWidgets('someone signed in mistypes the code: their own sign-in is untouched, and a right code still joins', (tester) async {
    h.auth.externalSignIn(meera);
    claims();
    final c = await openPhoneApp(tester, h, location: '/agency/join/tok');
    final before = c.read(appGateProvider);
    expect(before, isA<GateReady>());
    await askForCode(tester);
    await enterCode(tester, '999999');
    expect(find.text('This code is not right. Check the SMS and enter it again.'), findsOneWidget);
    expect(c.read(appGateProvider), before);
    expect(h.auth.currentUser, meera);
    expect(h.auth.signOuts, 0);
    await enterCode(tester);
    expect(find.text('at /home'), findsOneWidget);
    expect((c.read(appGateProvider) as GateReady).phone, ravisNumber);
  });

  group('a call the app has not seen yet holds the open soft phone', () {
    final finishFirst = find.text('Finish your call first, then open this invitation again.');
    late bool live;

    setUp(() {
      live = true;
      Log.clear();
      claims();
    });

    /// Opens the invitation as [user], on an idle soft phone.
    Future<ProviderContainer> openOnSoftphone(WidgetTester tester, AuthUser user, {double textScale = 1}) async {
      h.auth.externalSignIn(user);
      if (user.phoneNumber != null) {
        h.server.json(
          'POST',
          '/auth/session',
          sessionJson(
            tenants: [tenantJson('t1', 'Bharat Loans')],
            memberships: [membershipJson('t1', accountId: 'a1')],
            user: phoneUserJson(),
          ),
        );
      }
      final c = await openPhoneApp(
        tester,
        h,
        location: '/agency/join/tok',
        textScale: textScale,
        extra: [stationTeardownProvider.overrideWithValue(() async => !live)],
      );
      c.read(testSignalsProvider.notifier).set(
            const StationSignals(onDuty: true, onBreak: true, sessionKind: StationSessionKind.softphone),
          );
      await tester.pumpAndSettle();
      return c;
    }

    void nothingLogged() => expect(Log.recent().where((r) => r.level == LogLevel.error), isEmpty);

    testWidgets('a right code: said beside the number; after the call the invitation is accepted with a new code',
        (tester) async {
      final c = await openOnSoftphone(tester, meera);
      final before = c.read(appGateProvider);
      expect(before, isA<GateReady>());
      await askForCode(tester);
      await enterCode(tester);
      expect(find.descendant(of: numberField, matching: finishFirst), findsOneWidget);
      expect(codeField, findsNothing, reason: 'the code is used up');
      expect(h.auth.codeRequests, hasLength(1));
      expect(c.read(appGateProvider), before);
      expect(h.auth.signOuts, 0);
      expect(h.server.calls('POST', '/invites/tok/claim'), isEmpty);
      nothingLogged();

      live = false;
      await tester.pump(AppGateNotifier.deferredSignOutRecheck);
      await tester.pumpAndSettle();
      expect(c.read(appGateProvider), const GateSignedOut());
      expect(h.auth.currentUser, isNull);
      expect(h.auth.codeRequests, hasLength(1));

      await askForCode(tester);
      expect(finishFirst, findsNothing);
      await enterCode(tester);
      expect(find.text('at /home'), findsOneWidget);
      expect((c.read(appGateProvider) as GateReady).phone, ravisNumber);
    });

    testWidgets('a right code, and the page is left: the call goes on, and afterwards nobody is signed in', (tester) async {
      final c = await openOnSoftphone(tester, meera);
      final before = c.read(appGateProvider);
      await askForCode(tester);
      await enterCode(tester);
      await tapVisible(tester, find.text('Sign in instead'));
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget, reason: 'still signed in');
      expect(c.read(appGateProvider), before);
      expect(h.auth.signOuts, 0);

      live = false;
      await tester.pump(AppGateNotifier.deferredSignOutRecheck);
      await tester.pumpAndSettle();
      expect(find.text('Continue with Google'), findsOneWidget);
      expect(h.auth.currentUser, isNull);
      expect(c.read(appGateProvider.notifier).holdsInviteCredential, isFalse);
    });

    testWidgets('Accept as the number signed in: said, nobody is signed out, and Accept works after the call',
        (tester) async {
      final c = await openOnSoftphone(tester, h.auth.phoneUser, textScale: 2);
      final before = c.read(appGateProvider);
      final accept = find.text('Accept invitation');
      for (var i = 0; i < 2; i++) {
        await tapVisible(tester, accept);
        await tester.pumpAndSettle();
        expect(finishFirst, findsOneWidget);
        expect(accept, findsOneWidget);
        expect(numberField, findsNothing);
      }
      expect(tester.takeException(), isNull);
      expect(c.read(appGateProvider), before);
      expect(h.server.calls('POST', '/invites/tok/claim'), isEmpty);
      nothingLogged();

      live = false;
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
      expect(h.auth.codeRequests, isEmpty);
      expect(h.auth.signOuts, 0);
    });
  });

  group('already signed in with a number of that ending', () {
    final accept = find.text('Accept invitation');
    final other = find.text('Use a different number');

    /// Signed in with [ravisNumber]; the server answers the session as [answer] says, in if null.
    Future<ProviderContainer> openAsRavi(WidgetTester tester, {(int, String)? answer, double textScale = 1}) {
      h.auth.externalSignIn(h.auth.phoneUser);
      if (answer case (final status, final code)?) {
        h.server.json('POST', '/auth/session', {'code': code, 'message': 'x'}, status: status);
      } else {
        h.server.json(
          'POST',
          '/auth/session',
          sessionJson(
            tenants: [tenantJson('t1', 'Bharat Loans')],
            memberships: [membershipJson('t1', accountId: 'a1')],
            user: phoneUserJson(),
          ),
        );
      }
      return openPhoneApp(tester, h, location: '/agency/join/tok', textScale: textScale);
    }

    testWidgets('accepts at once, with no number typed and no code sent', (tester) async {
      claims();
      await openAsRavi(tester);
      expect(find.text('You are signed in with $shownNumber.'), findsOneWidget);
      expect(numberField, findsNothing);
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
      expect(h.auth.codeRequests, isEmpty);
      expect(h.auth.signOuts, 0);
    });

    testWidgets('so does somebody who has no seat yet; switched off does not matter, as no code is sent', (tester) async {
      claims();
      h.server.json('GET', '/client-config', clientConfigJson());
      await openAsRavi(tester, answer: (403, 'no_membership'));
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('no network: said, and Accept works again', (tester) async {
      h.server.offline('POST', '/invites/tok/claim');
      await openAsRavi(tester, textScale: 2);
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(find.textContaining('connection'), findsOneWidget);
      expect(tester.takeException(), isNull);
      claims();
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('401 session_too_old: signed out and asked for the number, and a new code joins', (tester) async {
      h.server.json('POST', '/invites/tok/claim', {'code': 'session_too_old', 'message': 'x'}, status: 401);
      await openAsRavi(tester);
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(find.text('Your sign-in has expired. Enter your number again to get a new code.'), findsOneWidget);
      expect(numberField, findsOneWidget);
      expect(h.auth.currentUser, isNull);
      claims();
      await askForCode(tester);
      await enterCode(tester);
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('409 phone_required: another number with the same ending; asked for the invited one', (tester) async {
      refuses('phone_required');
      final c = await openAsRavi(tester);
      await tapVisible(tester, accept);
      await tester.pumpAndSettle();
      expect(
        find.text('This number has the same ending, but it is not the invited number. Check it, or ask your supervisor.'),
        findsOneWidget,
      );
      expect(numberField, findsOneWidget);
      expect(accept, findsNothing);
      expect(c.read(appGateProvider), isA<GateReady>(), reason: 'their own sign-in is still good');
    });

    testWidgets('Use a different number: the number step, and nobody is signed out yet', (tester) async {
      final c = await openAsRavi(tester);
      await tapVisible(tester, other);
      await tester.pumpAndSettle();
      expect(numberField, findsOneWidget);
      expect(accept, findsNothing);
      expect(c.read(appGateProvider), isA<GateReady>());
    });

    testWidgets('another ending, or an email address: the number is asked for', (tester) async {
      for (final user in [const AuthUser(uid: 'fb-u3', phoneNumber: '+919876543210'), meera]) {
        h.auth.externalSignIn(user);
        await open(tester);
        expect(accept, findsNothing);
        expect(numberField, findsOneWidget);
        await tester.pumpWidget(const SizedBox());
      }
    });
  });
}
