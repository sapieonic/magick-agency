import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/fake_auth_service.dart';
import 'package:magick_agency_agent/core/session/account_choice.dart';
import 'package:magick_agency_agent/core/session/local_preferences.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/core/telemetry/log.dart';
import 'package:magick_agency_agent/features/settings/me_screen.dart';
import 'package:magick_agency_agent/features/settings/notification_preferences.dart';

import '../../core/auth/support/harness.dart';
import '../../support/tenant_access_support.dart';

Map<String, Object?> event(String key, {bool enabled = true, String cadence = 'immediate', String? frequency}) => {
      'key': key,
      'label': key == 'agency.campaign.completed' ? 'Campaign finished' : 'Weekly summary',
      'description': 'When it happens.',
      'category': key.startsWith('agency') ? 'agency' : 'digests',
      'cadence': cadence,
      'channel': 'email',
      'enabled': enabled,
      'frequency': frequency,
      'default_enabled': true,
      'default_frequency': cadence == 'digest' ? 'weekly' : null,
      'is_default': true,
    };

/// The Me list is lazy: lower sections are built once scrolled to.
Future<void> scrollTo(WidgetTester tester, Finder finder) =>
    tester.scrollUntilVisible(finder, 200, scrollable: find.byType(Scrollable).first);

void main() {
  late Harness h;

  Future<ProviderContainer> started(WidgetTester tester) async {
    final c = ProviderContainer.test(overrides: h.overrides);
    await tester.runAsync(() => startGate(c));
    return c;
  }

  setUp(() {
    h = Harness(auth: FakeAuthService(signedIn: meera));
    h.server.json('GET', '/notifications/preferences', {
      'events': [event('agency.campaign.completed')],
    });
    h.server.json('PUT', '/notifications/preferences', {'preferences': <Object?>[]});
  });

  testWidgets('the organisation’s account on hold: the banner, gone once restored (docs/tenant-access.md)', (tester) async {
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
    await setHold(tester, c, heldView());
    expect(find.text(agentLine), findsOneWidget);
    await setHold(tester, c, null);
    expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
  });

  group('a person who signs in with a mobile number (docs/mobile-number-sign-in.md)', () {
    Future<void> open(WidgetTester tester, {String? name = 'Ravi K'}) async {
      h = Harness(auth: FakeAuthService()..externalSignIn(FakeAuthService().phoneUser), server: h.server);
      h.server.json(
        'POST',
        '/auth/session',
        sessionJson(
          tenants: [tenantJson('t1', 'Acme Collections')],
          memberships: [membershipJson('t1', accountId: 'a1')],
          user: phoneUserJson(name: name),
        ),
      );
      final c = await started(tester);
      await pumpScreen(tester, c, const MeScreen());
    }

    testWidgets('sees their own number in full, and is told that no email is sent (MN11, MN15)', (tester) async {
      await open(tester);
      expect(find.text('Ravi K'), findsOneWidget);
      expect(find.text('+91 98765 44821'), findsOneWidget);
      expect(find.text('You have no email address here, so we do not send you any emails.'), findsOneWidget);
      expect(h.server.calls('GET', '/notifications/preferences'), isEmpty);
    });

    testWidgets('without a name: the ending, then the number', (tester) async {
      await open(tester, name: null);
      expect(find.text('Mobile ending 4821'), findsOneWidget);
      expect(find.text('+91 98765 44821'), findsOneWidget);
    });

    testWidgets('signing out says what they need to come back', (tester) async {
      await open(tester);
      await scrollTo(tester, find.text('Sign out'));
      await tapVisible(tester, find.text('Sign out'));
      await tester.pumpAndSettle();
      expect(find.text('You’ll need your mobile number and a new code to sign in again on this phone.'), findsOneWidget);
    });
  });

  testWidgets('who and where: name, address, account', (tester) async {
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    expect(find.text('Meera K'), findsOneWidget);
    expect(find.text('meera.k@acmecollect.in'), findsOneWidget);
    expect(find.text('Chennai'), findsOneWidget);
    expect(find.text('Acme Collections'), findsOneWidget);
    // One account: nothing to switch to.
    expect(find.text('Switch account'), findsNothing);
  });

  testWidgets('several accounts: Switch account opens the switcher', (tester) async {
    h.server.standard(
      memberships: [membershipJson('t1', accountId: 'a1'), membershipJson('t1', accountId: 'a2')],
      accounts: {'t1': [accountJson('a1', 'Chennai', 't1'), accountJson('a2', 'Pune', 't1')]},
    );
    await tester.runAsync(() => SessionStore(h.store).writeLastAccount(const LastAccount(tenantId: 't1', accountId: 'a1')));
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    await tapVisible(tester, find.text('Switch account'));
    await tester.pumpAndSettle();
    expect(find.text('Pune'), findsOneWidget);
  });

  testWidgets('an email preference saves at once, as a one-entry patch', (tester) async {
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    expect(find.text('Agency dialer'), findsOneWidget);
    expect(find.text('Campaign finished'), findsOneWidget);
    await tapVisible(tester, find.byType(Switch).first);
    await tester.pumpAndSettle();
    final put = h.server.calls('PUT', '/notifications/preferences').single;
    expect(jsonDecode(put.body), {
      'preferences': [
        {'event_key': 'agency.campaign.completed', 'enabled': false, 'channel': 'email'},
      ],
    });
    expect(put.headers['x-tenant-id'], 't1');
    expect(c.read(notificationPreferencesProvider(c.read(agentWorkspaceProvider)!)).value!.single.enabled, isFalse);
  });

  testWidgets('a refused save puts the switch back and says why', (tester) async {
    h.server.offline('PUT', '/notifications/preferences');
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    await tapVisible(tester, find.byType(Switch).first);
    await tester.pumpAndSettle();
    expect(c.read(notificationPreferencesProvider(c.read(agentWorkspaceProvider)!)).value!.single.enabled, isTrue);
    expect(find.byType(SnackBar), findsOneWidget);
  });

  group('switching account', () {
    const pune = AccountChoice(tenantId: 't1', tenantName: 'Acme Collections', accountId: 'a2', accountName: 'Pune');

    Future<ProviderContainer> onChennaiWithPuneFailing(WidgetTester tester) async {
      h.server.standard(
        memberships: [membershipJson('t1', accountId: 'a1'), membershipJson('t1', accountId: 'a2')],
        accounts: {'t1': [accountJson('a1', 'Chennai', 't1'), accountJson('a2', 'Pune', 't1')]},
      );
      h.server.on('GET', '/notifications/preferences', (req) => req.headers['x-account-id'] == 'a1'
          ? jsonResponse({'events': [event('agency.campaign.completed')]})
          : jsonResponse({'message': 'Settings are unavailable right now.'}, status: 500));
      await tester.runAsync(() => SessionStore(h.store).writeLastAccount(const LastAccount(tenantId: 't1', accountId: 'a1')));
      return started(tester);
    }

    testWidgets('the new account\'s settings failing shows that failure, never the old account\'s list', (tester) async {
      final c = await onChennaiWithPuneFailing(tester);
      await pumpScreen(tester, c, const MeScreen());
      expect(find.text('Campaign finished'), findsOneWidget);

      await tester.runAsync(() => c.read(appGateProvider.notifier).switchAccount(pune));
      await tester.pump();
      // The first frame on the new account: not Chennai's list.
      expect(find.text('Campaign finished'), findsNothing);
      await tester.runAsync(settle);
      await tester.pumpAndSettle();
      expect(find.text('Settings are unavailable right now.'), findsOneWidget);
      expect(find.text('Campaign finished'), findsNothing);
      expect(h.server.calls('PUT', '/notifications/preferences'), isEmpty);
    });

    testWidgets('a save from the old account\'s list after the switch sends nothing', (tester) async {
      final c = await onChennaiWithPuneFailing(tester);
      final chennai = c.read(agentWorkspaceProvider)!;
      c.listen(notificationPreferencesProvider(chennai), (_, _) {});
      await tester.runAsync(settle);
      final old = c.read(notificationPreferencesProvider(chennai).notifier);

      await tester.runAsync(() => c.read(appGateProvider.notifier).switchAccount(pune));
      expect(c.read(agentWorkspaceProvider), isNot(chennai));
      final error = await tester.runAsync(() => old.setEnabled('agency.campaign.completed', false));
      expect(error, isNull);
      expect(h.server.calls('PUT', '/notifications/preferences'), isEmpty);
    });
  });

  testWidgets('a digest offers its frequency', (tester) async {
    h.server.json('GET', '/notifications/preferences', {
      'events': [event('usage.digest', cadence: 'digest', frequency: 'weekly')],
    });
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    expect(find.text('Summaries'), findsOneWidget);
    await tapVisible(tester, find.text('Every day'));
    await tester.pumpAndSettle();
    final body = jsonDecode(h.server.calls('PUT', '/notifications/preferences').single.body) as Map<String, Object?>;
    expect((body['preferences']! as List<Object?>).single, {
      'event_key': 'usage.digest',
      'enabled': true,
      'channel': 'email',
      'frequency': 'daily',
    });
  });

  testWidgets('no events: nothing to configure', (tester) async {
    h.server.json('GET', '/notifications/preferences', {'events': <Object?>[]});
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    expect(find.text('Nothing to configure'), findsOneWidget);
  });

  testWidgets('sound and vibration are kept on the phone', (tester) async {
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    await scrollTo(tester, find.text('Vibration'));
    // A supervisor's message buzzes too (LF39).
    expect(find.text('A buzz when a call arrives, when it connects and when your supervisor sends a message'), findsOneWidget);
    await tapVisible(tester, find.text('Vibration'));
    await tester.pumpAndSettle();
    expect(c.read(localPreferencesProvider).haptics, isFalse);
    expect(h.store.values[LocalPreferencesNotifier.hapticsKey], false);
    expect(h.server.calls('PUT', '/notifications/preferences'), isEmpty);
  });

  testWidgets('the theme switch starts light, even on a dark phone (AS14), and is kept on the phone', (tester) async {
    tester.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
    addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    final darkSwitch = find.widgetWithText(SwitchListTile, 'Dark theme');
    await scrollTo(tester, darkSwitch);
    expect(c.read(localPreferencesProvider).darkTheme, isNull);
    expect(tester.widget<SwitchListTile>(darkSwitch).value, isFalse);

    await tapVisible(tester, find.text('Dark theme'));
    await tester.pumpAndSettle();
    expect(c.read(localPreferencesProvider).darkTheme, isTrue);
    expect(h.store.values[LocalPreferencesNotifier.darkThemeKey], true);
    expect(tester.widget<SwitchListTile>(darkSwitch).value, isTrue);

    await tapVisible(tester, find.text('Dark theme'));
    await tester.pumpAndSettle();
    expect(c.read(localPreferencesProvider).darkTheme, isFalse);
    expect(h.store.values[LocalPreferencesNotifier.darkThemeKey], false);
    expect(tester.widget<SwitchListTile>(darkSwitch).value, isFalse);
    expect(h.server.calls('PUT', '/notifications/preferences'), isEmpty);
  });

  testWidgets('a saved theme choice is read back on the next start', (tester) async {
    h.store.values[LocalPreferencesNotifier.darkThemeKey] = true;
    final c = await started(tester);
    c.read(localPreferencesProvider);
    await tester.runAsync(settle);
    expect(c.read(localPreferencesProvider).darkTheme, isTrue);
  });

  testWidgets('diagnostics: version, X-Client, and recent logs to the clipboard', (tester) async {
    String? copied;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copied = (call.arguments as Map<Object?, Object?>)['text'] as String?;
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
    Log('test').info('call to +91 98400 12345 ended');
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    await scrollTo(tester, find.text('Copy recent logs'));
    expect(find.text('1.4.0 (42)'), findsOneWidget);
    expect(find.text(testIdentity.header), findsOneWidget);
    await tapVisible(tester, find.text('Copy recent logs'));
    await tester.pumpAndSettle();
    expect(copied, contains('call to <tel …45> ended'));
    // The number itself, not a fragment of it: a random hex request id can hold '98400'.
    expect(copied, isNot(contains('98400 12345')));
    expect(copied, isNot(contains('9840012345')));
    expect(find.textContaining('log lines'), findsOneWidget);
  });

  testWidgets('sign out asks first, then signs out', (tester) async {
    final c = await started(tester);
    await pumpScreen(tester, c, const MeScreen());
    await scrollTo(tester, find.widgetWithText(OutlinedButton, 'Sign out'));
    await tapVisible(tester, find.widgetWithText(OutlinedButton, 'Sign out'));
    await tester.pumpAndSettle();
    expect(find.text('Sign out?'), findsOneWidget);
    await tester.tap(find.widgetWithText(TextButton, 'Cancel'));
    await tester.pumpAndSettle();
    expect(c.read(appGateProvider), isA<GateReady>());
    await tapVisible(tester, find.widgetWithText(OutlinedButton, 'Sign out'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(TextButton, 'Sign out'));
    await tester.pumpAndSettle();
    expect(c.read(appGateProvider), const GateSignedOut());
  });

  testWidgets('sign out is blocked on duty, with the reason', (tester) async {
    final c = await started(tester);
    c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, campaignId: 'c1'));
    await pumpScreen(tester, c, const MeScreen());
    await scrollTo(tester, find.widgetWithText(OutlinedButton, 'Sign out'));
    final button = tester.widget<OutlinedButton>(find.widgetWithText(OutlinedButton, 'Sign out'));
    expect(button.onPressed, isNull);
    expect(find.text('Your station is still open on this phone — leave the station first, then sign out.'), findsOneWidget);
  });

  testWidgets('on a break: still blocked while the station is open here, and it says so', (tester) async {
    final c = ProviderContainer.test(overrides: [
      ...h.overrides,
      stationViewProvider.overrideWithValue(const StationView(campaignId: 'c1', campaignName: 'Q4 Card Renewals', phase: AgentPhase.onBreak)),
    ]);
    await tester.runAsync(() => startGate(c));
    c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, campaignId: 'c1'));
    await pumpScreen(tester, c, const MeScreen());
    await scrollTo(tester, find.widgetWithText(OutlinedButton, 'Sign out'));
    expect(tester.widget<OutlinedButton>(find.widgetWithText(OutlinedButton, 'Sign out')).onPressed, isNull);
    expect(
      find.text('You’re on a break, but your station is still open on this phone — leave the station first, then sign out.'),
      findsOneWidget,
    );
  });

  test('signOutBlockedReason: the console\'s Exit wording; the call wording wins', () {
    expect(signOutBlockedReason(const StationSignals()), isNull);
    expect(signOutBlockedReason(const StationSignals(onDuty: true, callActive: true), phase: AgentPhase.onCall),
        'Finish this call first — this call is still on your screen.'); // EXIT_BLOCKED_COPY
    // EXIT_AVAILABLE_BLOCKED_COPY, without "or go on break": a break does not end the station here.
    expect(signOutBlockedReason(const StationSignals(onDuty: true), phase: AgentPhase.available),
        'You’re still in the dialling pool — leave the station first, or a call could be sent to an empty screen.');
    final onBreak = signOutBlockedReason(const StationSignals(onDuty: true), phase: AgentPhase.onBreak)!;
    expect(onBreak, contains('on a break'));
    expect(onBreak, isNot(contains('dialling pool')));
  });

  test('signOutBlockedReason: the soft phone\'s own sentences; an owed outcome before the open session', () {
    const softphone = StationSessionKind.softphone;
    expect(
      signOutBlockedReason(const StationSignals(onDuty: true, onBreak: true, sessionKind: softphone)),
      'Your soft phone is still open on this phone — close the soft phone first, then sign out.',
    );
    expect(
      signOutBlockedReason(const StationSignals(onDuty: true, onBreak: true, sessionKind: softphone, outcomeOwed: true)),
      'Save this call’s outcome first — then close the soft phone and sign out.',
    );
    expect(
      signOutBlockedReason(const StationSignals(onDuty: true, onBreak: true, sessionKind: softphone, callActive: true)),
      signOutBlockedOnCall,
    );
    // A campaign station on the soft phone owing an outcome.
    expect(
      signOutBlockedReason(const StationSignals(onDuty: true, onBreak: true, campaignId: 'c1', onSoftphone: true, outcomeOwed: true),
          phase: AgentPhase.onBreak),
      'Save this call’s outcome first — then leave the station and sign out.',
    );
  });

  test('categoryLabel: known names, else title-cased', () {
    expect(categoryLabel('agency'), 'Agency dialer');
    expect(categoryLabel('team_updates'), 'Team updates');
  });
}
