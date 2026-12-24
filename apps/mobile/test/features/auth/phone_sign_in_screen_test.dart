import 'package:clock/clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';

import '../../core/auth/support/harness.dart';
import 'phone_harness.dart';

/// Signing in with a mobile number: the option, the number and the code
/// (docs/mobile-number-sign-in.md).
void main() {
  late Harness h;

  void config(Map<String, Object?>? phone) => h.server.json('GET', '/client-config', clientConfigJson(phone: phone));

  setUpAll(loadAppFonts);

  setUp(() {
    h = Harness();
    config(phoneOn());
    h.server.json(
      'POST',
      '/auth/session',
      sessionJson(
        tenants: [tenantJson('t1', 'Acme Collections')],
        memberships: [membershipJson('t1', accountId: 'a1')],
        user: phoneUserJson(),
      ),
    );
  });

  testWidgets('a code that fails for no known reason is logged, by its kind only (MN11); a wrong one is not', (tester) async {
    List<String> errors() => [for (final r in Log.recent()) if (r.level == LogLevel.error) '$r'];
    await openPhoneApp(tester, h);
    await askForCode(tester);
    Log.clear();
    await tester.enterText(codeField, '999999');
    await tester.pumpAndSettle();
    expect(errors(), isEmpty);

    h.auth.proofAnswered = Future.error(StateError('123456 for $ravisNumber'))..ignore();
    await tester.enterText(codeField, '123456');
    await tester.pumpAndSettle();
    expect(find.text('That did not work. Try again.'), findsOneWidget);
    expect(errors().single, contains('error=StateError'));
    expect(errors().single, isNot(anyOf(contains('123456'), contains('4821'), contains('tel'))));
  });

  group('the option on the sign-in screen (MN9)', () {
    final option = find.text('Sign in with mobile number');

    testWidgets('shown when the server says so, and opens the number step', (tester) async {
      await openPhoneApp(tester, h, location: Routes.signIn);
      await tapVisible(tester, option);
      await tester.pumpAndSettle();
      expect(numberField, findsOneWidget);
      expect(focused(tester, numberField), isTrue);
      await tapVisible(tester, find.text('Back to sign in'));
      await tester.pumpAndSettle();
      expect(find.text('Continue with Google'), findsOneWidget);
    });

    testWidgets('hidden when switched off, with no country, and on an older server', (tester) async {
      for (final phone in [{'enabled': false, 'calling_codes': ['91']}, phoneOn(const []), null]) {
        config(phone);
        await openPhoneApp(tester, h, location: Routes.signIn);
        expect(find.text('Continue with Google'), findsOneWidget);
        expect(option, findsNothing, reason: '$phone');
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('a slow network at start-up: it appears once the server answers', (tester) async {
      h.server.offline('GET', '/client-config');
      await openPhoneApp(tester, h, location: Routes.signIn);
      expect(option, findsNothing);
      config(phoneOn());
      await tester.pump(const Duration(seconds: 7));
      await tester.pumpAndSettle();
      expect(option, findsOneWidget);
    });
  });

  group('the number', () {
    testWidgets('a wrong one is refused beside the field, in the shared words, and no code is sent', (tester) async {
      await openPhoneApp(tester, h);
      final button = tester.getTopLeft(find.text('Send code'));
      for (final (typed, said) in [
        ('', 'Enter a mobile number.'),
        ('98765', 'This number is too short. Enter the full mobile number.'),
        ('022 2345 6789', 'This looks like a landline. Enter a mobile number that can receive an SMS.'),
        ('+971 50 123 4567', 'We cannot send a code to numbers in this country. Use another number.'),
      ]) {
        await askForCode(tester, typed);
        expect(find.descendant(of: numberField, matching: find.text(said)), findsOneWidget, reason: typed);
        expect(tester.getTopLeft(find.text('Send code')), button, reason: 'the button does not move');
        expect(
          tester.getBottomLeft(find.text(said)).dy,
          lessThanOrEqualTo(tester.getTopLeft(find.widgetWithText(FilledButton, 'Send code')).dy),
          reason: 'both lines of it are above the button',
        );
        expect(focused(tester, numberField), isTrue);
      }
      expect(h.auth.codeRequests, isEmpty);
      await tester.enterText(numberField, '9');
      await tester.pumpAndSettle();
      expect(find.textContaining('We cannot send a code'), findsNothing);
    });

    testWidgets('one country: +91 before the number and no picker', (tester) async {
      await openPhoneApp(tester, h);
      expect(find.byKey(const Key('phone-country')), findsNothing);
      expect(find.text('+91 '), findsOneWidget);
      final field = tester.widget<TextField>(numberField);
      expect(field.keyboardType, TextInputType.phone);
      expect(field.autofillHints, [AutofillHints.telephoneNumber]);
      await tester.enterText(numberField, '+91 98765 44821');
      await tester.pump();
      expect(find.text('+91 '), findsNothing, reason: 'the number brings its own');
    });

    testWidgets('more than one country: the picked one is used', (tester) async {
      config(phoneOn(const ['91', '971']));
      await openPhoneApp(tester, h);
      await tapVisible(tester, find.text('Country: India +91'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('phone-country-971')));
      await tester.pumpAndSettle();
      expect(find.text('Country: United Arab Emirates +971'), findsOneWidget);
      await askForCode(tester, '50 123 4567');
      expect(h.auth.codeRequests.single.e164, '+971501234567');
    });

    testWidgets('Firebase refusing it: what to do, on this step', (tester) async {
      await openPhoneApp(tester, h);
      h.auth.failNext('too-many-requests');
      await askForCode(tester);
      expect(find.text('Too many tries. Wait for some time, then try again.'), findsOneWidget);
      expect(find.text('Send code'), findsOneWidget);
    });

    testWidgets('no word for a minute: says so; a late code is still taken', (tester) async {
      h.auth.sendsCodes = false;
      await openPhoneApp(tester, h);
      await tester.enterText(numberField, '9876544821');
      await tapVisible(tester, find.text('Send code'));
      await tester.pump(const Duration(seconds: 59));
      expect(find.text('Sending code…'), findsOneWidget);
      await tester.pump(const Duration(seconds: 2));
      expect(find.text('This is taking too long. Check your connection and try again.'), findsOneWidget);
      h.auth.codeSent();
      await tester.pumpAndSettle();
      expect(codeField, findsOneWidget);
    });

    testWidgets('Android needed no SMS: straight in', (tester) async {
      h.auth.sendsCodes = false;
      await openPhoneApp(tester, h);
      await tester.enterText(numberField, '9876544821');
      await tapVisible(tester, find.text('Send code'));
      await tester.pump();
      h.auth.autoVerify();
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });
  });

  group('the code', () {
    testWidgets('the number in full; six digits sign in by themselves', (tester) async {
      await openPhoneApp(tester, h);
      await askForCode(tester);
      expect(h.auth.codeRequests, [(e164: ravisNumber, resendToken: null)]);
      expect(find.text('Enter the 6-digit code we sent to $shownNumber.'), findsOneWidget);
      final field = tester.widget<TextField>(codeField);
      expect(field.autofillHints, [AutofillHints.oneTimeCode]);
      expect(field.keyboardType, TextInputType.number);
      expect(focused(tester, codeField), isTrue);
      await tester.enterText(codeField, '123456');
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('too few digits, then a wrong code: said by the field, which is ready again', (tester) async {
      await openPhoneApp(tester, h);
      await askForCode(tester);
      final button = tester.getTopLeft(find.widgetWithText(FilledButton, 'Sign in'));
      await tester.enterText(codeField, '123');
      await tapVisible(tester, find.widgetWithText(FilledButton, 'Sign in'));
      await tester.pumpAndSettle();
      expect(find.text('Enter the 6-digit code from the SMS.'), findsOneWidget);
      await tester.enterText(codeField, '999999');
      await tester.pumpAndSettle();
      expect(
        find.descendant(of: codeField, matching: find.text('This code is not right. Check the SMS and enter it again.')),
        findsOneWidget,
      );
      expect(textIn(tester, codeField), isEmpty);
      expect(focused(tester, codeField), isTrue);
      expect(tester.getTopLeft(find.widgetWithText(FilledButton, 'Sign in')), button);
      await tester.enterText(codeField, '123456');
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('a failure that is not the code\'s keeps it: one tap sends it again', (tester) async {
      await openPhoneApp(tester, h);
      await askForCode(tester);
      for (final (failure, said) in [
        ('network-request-failed', 'We could not connect. Check your internet and try again.'),
        ('too-many-requests', 'Too many tries. Wait for some time, then try again.'),
      ]) {
        h.auth.failNext(failure);
        if (textIn(tester, codeField).isEmpty) {
          await tester.enterText(codeField, '123456');
        } else {
          await tapVisible(tester, find.widgetWithText(FilledButton, 'Sign in'));
        }
        await tester.pumpAndSettle();
        expect(find.descendant(of: codeField, matching: find.text(said)), findsOneWidget);
        expect(textIn(tester, codeField), '123456', reason: failure);
      }
      await tapVisible(tester, find.widgetWithText(FilledButton, 'Sign in'));
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
      expect(h.auth.codeRequests, hasLength(1));
    });

    testWidgets('the phone reads the SMS by itself while the screen is open: the code is filled in', (tester) async {
      h.server.on('POST', '/auth/session', (_) async {
        await Future<void>.delayed(const Duration(seconds: 2));
        return jsonResponse(sessionJson(
          tenants: [tenantJson('t1', 'Acme Collections')],
          memberships: [membershipJson('t1', accountId: 'a1')],
          user: phoneUserJson(),
        ));
      });
      await openPhoneApp(tester, h);
      await askForCode(tester);
      await tester.enterText(codeField, '12');
      h.auth.autoVerify(code: '123456');
      await tester.pump();
      expect(find.text('123456'), findsOneWidget);
      expect(find.text('Signing in…'), findsOneWidget);
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('Send again: after 30 seconds, by the clock, with the token of the last code', (tester) async {
      var now = DateTime.utc(2026, 12, 22, 9);
      await withClock(Clock(() => now), () async {
        await openPhoneApp(tester, h);
        await askForCode(tester);
        expect(find.text('Send again in 30 s'), findsOneWidget);
        await tapVisible(tester, find.text('Send again in 30 s'));
        expect(h.auth.codeRequests, hasLength(1));
        // In the background no timer ran; the clock did.
        now = now.add(const Duration(seconds: 31));
        await tester.pump(const Duration(seconds: 1));
        await tapVisible(tester, find.text('Send again'));
        await tester.pumpAndSettle();
        expect(h.auth.codeRequests.last, (e164: ravisNumber, resendToken: 1));
        expect(find.text('We sent a new code.'), findsOneWidget);
        expect(find.text('Send again in 30 s'), findsOneWidget);
      });
    });

    testWidgets('an expired code: Send again need not wait', (tester) async {
      await openPhoneApp(tester, h);
      await askForCode(tester);
      h.auth.failNext('session-expired');
      await tester.enterText(codeField, '123456');
      await tester.pumpAndSettle();
      expect(find.text('This code has expired. Send a new one.'), findsOneWidget);
      expect(textIn(tester, codeField), isEmpty);
      await tapVisible(tester, find.text('Send again'));
      await tester.pumpAndSettle();
      expect(h.auth.codeRequests, hasLength(2));
    });

    testWidgets('Change, and the back button, return to the number and give the code up', (tester) async {
      await openPhoneApp(tester, h);
      await askForCode(tester);
      await tapVisible(tester, find.text('Change'));
      await tester.pumpAndSettle();
      expect(textIn(tester, numberField), '98765 44821');
      expect(focused(tester, numberField), isTrue);
      expect(h.auth.verifyingPhone, isFalse);
      expect(h.store.values, isEmpty);
      await askForCode(tester);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(numberField, findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('Continue with Google'), findsOneWidget);
    });

    testWidgets('the server refuses the sign-in: back to the number, with the reason', (tester) async {
      h.server.json('POST', '/auth/session', {'error': 'Bad Request', 'message': 'Sign in again.'}, status: 400);
      await openPhoneApp(tester, h);
      await askForCode(tester);
      await tester.enterText(codeField, '123456');
      await tester.pumpAndSettle();
      expect(find.descendant(of: numberField, matching: find.text('Sign in again.')), findsOneWidget);
    });
  });

  testWidgets('the app was stopped while the agent read the SMS: it opens where the code is typed', (tester) async {
    await SessionStore(h.store).writePhoneCode(
      PendingPhoneCode(e164: ravisNumber, verificationId: 'v', sentAt: clock.now().subtract(const Duration(minutes: 1))),
    );
    final c = await openPhoneApp(tester, h, location: Routes.splash);
    expect(find.text('Enter the 6-digit code we sent to $shownNumber.'), findsOneWidget);
    expect(find.text('Send again'), findsOneWidget);
    await tester.enterText(codeField, '123456');
    await tester.pumpAndSettle();
    expect(c.read(appGateProvider), isA<GateReady>());
  });

  testWidgets('switched off, or no network: says so instead of a form', (tester) async {
    config(null);
    await openPhoneApp(tester, h);
    expect(find.text('Signing in with a mobile number is not available right now. Ask your supervisor.'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    h.server.offline('GET', '/client-config');
    await openPhoneApp(tester, h);
    expect(find.text('We could not reach the network. Check your connection. We will keep trying.'), findsOneWidget);
    expect(numberField, findsNothing);
    config(phoneOn());
    await tester.pump(const Duration(seconds: 7));
    await tester.pumpAndSettle();
    expect(numberField, findsOneWidget);
  });

  group('large text on a small phone, with the keyboard open', () {
    testWidgets('both steps scroll and nothing overflows; the main button can be reached', (tester) async {
      config(phoneOn(const ['91', '971']));
      await openPhoneApp(tester, h, textScale: 2);
      tester.view.viewInsets = const FakeViewPadding(bottom: 280 * 2);
      await tester.pumpAndSettle();
      await askForCode(tester, '98765');
      expect(find.text('This number is too short. Enter the full mobile number.'), findsOneWidget);
      await askForCode(tester);
      expect(codeField, findsOneWidget);
      await tester.enterText(codeField, '999999');
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.widgetWithText(FilledButton, 'Sign in'));
      expect(tester.takeException(), isNull);
    });
  });

  testWidgets('TalkBack hears where the code went, and every target is big enough', (tester) async {
    final semantics = tester.ensureSemantics();
    await openPhoneApp(tester, h);
    await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
    await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
    await askForCode(tester);
    expect(
      tester.getSemantics(find.text('Enter the 6-digit code we sent to $shownNumber.')),
      isSemantics(isLiveRegion: true),
    );
    expect(find.bySemanticsLabel('Change the number'), findsOneWidget);
    await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
    await expectLater(tester, meetsGuideline(textContrastGuideline));
    semantics.dispose();
  });
}
