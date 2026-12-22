import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';

import '../../core/auth/support/harness.dart';
import 'phone_harness.dart';

/// What the server may answer a proved number with, besides letting it in
/// (docs/mobile-number-sign-in.md MN6, MN12).
void main() {
  late Harness h;

  setUpAll(loadAppFonts);

  setUp(() {
    h = Harness();
    h.server.json('GET', '/client-config', clientConfigJson(phone: phoneOn()));
  });

  void refuse(String code, [List<Map<String, Object?>>? invitations]) => h.server.json(
        'POST',
        '/auth/session',
        {'code': code, 'message': 'x', 'invitations': ?invitations},
        status: 403,
      );

  void letIn({bool paused = false}) => h.server.json(
        'POST',
        '/auth/session',
        sessionJson(
          tenants: paused ? [] : [tenantJson('t1', 'Acme Collections')],
          memberships: paused ? [] : [membershipJson('t1', accountId: 'a1')],
          user: phoneUserJson(),
          accessPaused: paused,
        ),
      );

  Future<void> signIn(WidgetTester tester, {double textScale = 1}) async {
    await openPhoneApp(tester, h, textScale: textScale);
    await askForCode(tester);
    await tester.enterText(codeField, '123456');
    await tester.pumpAndSettle();
  }

  Map<String, Object?> from(String? org, String? by) => {'tenant_name': org, 'inviter_name': by, 'role': 'agent'};

  group('an invitation to accept', () {
    testWidgets('names the organisation and the inviter; Accept opens the app', (tester) async {
      refuse('invite_pending', [from('Acme Collections', 'Rahul Menon')]);
      await signIn(tester);
      expect(find.text('You have an invitation'), findsOneWidget);
      expect(find.text('Rahul Menon invited you to join Acme Collections as an agent.'), findsOneWidget);
      expect(find.text('You signed in with $shownNumber.'), findsOneWidget);
      letIn();
      await tapVisible(tester, find.text('Accept'));
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('Not now signs out, with nothing accepted', (tester) async {
      refuse('invite_pending', [from('Acme Collections', 'Rahul Menon')]);
      await signIn(tester);
      await tapVisible(tester, find.text('Not now'));
      await tester.pumpAndSettle();
      expect(find.text('Continue with Google'), findsOneWidget);
      expect(h.auth.signOuts, 1);
      expect(h.server.calls('POST', '/auth/session'), hasLength(1));
    });

    testWidgets('no network on Accept: said above the buttons, and Accept works again', (tester) async {
      refuse('invite_pending', [from('Acme Collections', null)]);
      await signIn(tester);
      expect(find.text('You are invited to join Acme Collections as an agent.'), findsOneWidget);
      h.server.offline('POST', '/auth/session');
      await tapVisible(tester, find.text('Accept'));
      await tester.pumpAndSettle();
      expect(find.textContaining('connection'), findsOneWidget);
      letIn();
      await tapVisible(tester, find.text('Accept'));
      await tester.pumpAndSettle();
      expect(find.text('at /home'), findsOneWidget);
    });

    testWidgets('several: each named, accepted together; fits at large text', (tester) async {
      refuse('invite_pending', [from('Acme Collections', 'Rahul Menon'), from(null, 'Meera Joshi'), from(null, null)]);
      await signIn(tester, textScale: 2);
      expect(find.text('You have 3 invitations'), findsOneWidget);
      expect(find.text('Meera Joshi invited you to work as an agent.'), findsOneWidget);
      expect(find.text('You are invited to work as an agent.'), findsOneWidget);
      await tester.ensureVisible(find.text('Accept all'));
      expect(tester.takeException(), isNull);
    });
  });

  group('waiting for a supervisor', () {
    for (final (name, title, answer) in [
      ('expired', 'Your invitation has expired', () => refuse('invite_expired')),
      ('paused', 'Your access is paused', () => letIn(paused: true)),
      ('not known', 'This number is not invited', () => refuse('no_membership')),
    ]) {
      testWidgets('$name: Check again opens the app once it is put right, with no new code', (tester) async {
        answer();
        await signIn(tester, textScale: 2);
        expect(tester.takeException(), isNull);
        expect(find.text(title), findsOneWidget);
        expect(find.textContaining('supervisor'), findsOneWidget);
        expect(find.textContaining(shownNumber), findsOneWidget);
        await tapVisible(tester, find.text('Check again'));
        await tester.pumpAndSettle();
        expect(find.text('Nothing has changed yet. Ask your supervisor, then check again.'), findsOneWidget);
        letIn();
        await tapVisible(tester, find.text('Check again'));
        await tester.pumpAndSettle();
        expect(find.text('at /home'), findsOneWidget);
        expect(h.auth.codeRequests, hasLength(1));
      });

      testWidgets('$name: Use a different number signs out', (tester) async {
        answer();
        await signIn(tester);
        await tapVisible(tester, find.text('Use a different number'));
        await tester.pumpAndSettle();
        expect(find.text('Continue with Google'), findsOneWidget);
        expect(h.auth.signOuts, 1);
      });
    }
  });

  group('the code was typed too long ago (401 session_too_old): signed out, and a new code gets in', () {
    for (final (name, button, answer) in [
      ('Accept', 'Accept', () => refuse('invite_pending', [from('Acme Collections', 'Rahul Menon')])),
      ('Check again, expired', 'Check again', () => refuse('invite_expired')),
      ('Check again, paused', 'Check again', () => letIn(paused: true)),
      ('Check again, not known', 'Check again', () => refuse('no_membership')),
    ]) {
      testWidgets(name, (tester) async {
        answer();
        await signIn(tester);
        // The screen is gone before Firebase has signed out.
        h.auth.signOutDelay = const Duration(seconds: 1);
        h.server.json('POST', '/auth/session', {'code': 'session_too_old', 'message': 'x'}, status: 401);
        await tapVisible(tester, find.text(button));
        await tester.pumpAndSettle();
        await tester.pump(const Duration(seconds: 2));
        expect(tester.takeException(), isNull);
        expect(find.text('Your sign-in has ended. Please sign in again with a new code.'), findsOneWidget);
        expect(numberField, findsOneWidget, reason: 'where a new code is asked for, not the email page');
        expect(h.auth.currentUser, isNull);

        letIn();
        await askForCode(tester);
        await tester.enterText(codeField, '123456');
        await tester.pumpAndSettle();
        expect(find.text('at /home'), findsOneWidget);
        expect(h.auth.codeRequests, hasLength(2));
      });
    }
  });

  testWidgets('sent for a new code: email and Google are one tap or back away, and a wrong code is said once', (tester) async {
    final notice = find.text('Your sign-in has ended. Please sign in again with a new code.');
    h.auth.externalSignIn(h.auth.phoneUser);
    h.server.json('POST', '/auth/session', {'code': 'session_revoked', 'message': 'x'}, status: 401);
    final c = await openPhoneApp(tester, h, location: Routes.splash);
    expect(notice, findsOneWidget);
    await tapVisible(tester, find.text('Back to sign in'));
    await tester.pumpAndSettle();
    expect(find.text('Continue with Google'), findsOneWidget);
    await tapVisible(tester, find.text('Sign in with mobile number'));
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('Continue with Google'), findsOneWidget);

    // The server refuses the new sign-in too: said beside the number, not above it as well.
    await tapVisible(tester, find.text('Sign in with mobile number'));
    await tester.pumpAndSettle();
    await askForCode(tester);
    await tester.enterText(codeField, '123456');
    await tester.pumpAndSettle();
    expect(find.descendant(of: numberField, matching: notice), findsOneWidget);
    expect(notice, findsOneWidget);

    letIn();
    await askForCode(tester);
    await tester.enterText(codeField, '123456');
    await tester.pumpAndSettle();
    expect(c.read(appGateProvider), isA<GateReady>());
  });

  testWidgets('not known: names the number, and what to ask for', (tester) async {
    refuse('no_membership');
    await signIn(tester);
    expect(
      find.text('Nobody has invited $shownNumber yet. If your supervisor invited another number, use that one. If not, '
          'ask them to invite this number. Then tap “Check again”.'),
      findsOneWidget,
    );
  });

  testWidgets('paused: what to do, and no reason, which the app does not know', (tester) async {
    letIn(paused: true);
    await signIn(tester);
    expect(
      find.text('Ask your supervisor to turn it back on. Then tap “Check again”.'),
      findsOneWidget,
    );
    expect(find.textContaining('long time'), findsNothing);
  });

  testWidgets('an email address that is not known keeps its own screen', (tester) async {
    refuse('no_membership');
    h.auth.googleUser = meera;
    final c = await openPhoneApp(tester, h, location: '/sign-in');
    await tapVisible(tester, find.text('Continue with Google'));
    await tester.pumpAndSettle();
    expect(c.read(appGateProvider), isA<GateNoMembership>());
    expect(find.text('We don’t recognise that account'), findsOneWidget);
    expect(find.text('Try a different account'), findsOneWidget);
  });
}
