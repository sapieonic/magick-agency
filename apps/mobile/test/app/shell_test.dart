import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/app.dart';
import 'package:magick_agency_agent/app/router.dart';
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/app/shell.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/core/station/station_view_mapper.dart';
import 'package:magick_agency_agent/features/calls/my_calls_copy.dart';
import 'package:magick_agency_agent/features/calls/my_calls_sheets.dart';
import 'package:magick_agency_agent/features/missed/missed_access.dart';

import '../core/auth/support/harness.dart';
import '../features/softphone/softphone_harness.dart' show setPhoneInsets;
import 'shell_harness.dart';

const available = StationSignals(onDuty: true, campaignId: 'c1');
const onBreak = StationSignals(onDuty: true, onBreak: true, campaignId: 'c1');

void main() {
  late ProviderContainer c;

  setUp(() {
    c = shellContainer();
  });

  group('the tab bar while on duty', () {
    testWidgets('available on the station: the other tabs are disabled and a tap goes nowhere', (tester) async {
      c.read(testSignalsProvider.notifier).set(available);
      await pumpShell(tester, c, initial: Routes.station('c1'));

      expect(tabEnabled(tester, 'Station'), isTrue);
      // My calls opens over the station instead ("My calls on duty" below).
      expect(tabEnabled(tester, 'My calls'), isTrue);
      for (final label in ['Performance', 'Me']) {
        expect(tabEnabled(tester, label), isFalse, reason: label);
      }
      await tester.tap(find.text('Me'), warnIfMissed: false);
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('on a break: every tab is open', (tester) async {
      c.read(testSignalsProvider.notifier).set(onBreak);
      await pumpShell(tester, c, initial: Routes.station('c1'));

      for (final label in ['Station', 'Performance', 'My calls', 'Me']) {
        expect(tabEnabled(tester, label), isTrue, reason: label);
      }
      await tester.tap(find.text('Me'));
      await tester.pumpAndSettle();
      expect(find.text('at /me'), findsOneWidget);
    });

    testWidgets('off duty (never joined, or left the station): every tab is open', (tester) async {
      await pumpShell(tester, c);
      for (final label in ['Station', 'Performance', 'My calls', 'Me']) {
        expect(tabEnabled(tester, label), isTrue, reason: label);
      }
    });

    testWidgets('a break ending while on another tab brings the agent back to the station', (tester) async {
      c.read(testSignalsProvider.notifier).set(onBreak);
      await pumpShell(tester, c, initial: Routes.me);
      expect(find.text('at /me'), findsOneWidget);

      c.read(testSignalsProvider.notifier).set(available);
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
      expect(tabEnabled(tester, 'Me'), isFalse);
    });

    testWidgets('leaving the station frees the tabs again', (tester) async {
      c.read(testSignalsProvider.notifier).set(available);
      await pumpShell(tester, c, initial: Routes.station('c1'));
      expect(tabEnabled(tester, 'Me'), isFalse);

      c.read(testSignalsProvider.notifier).set(const StationSignals());
      await tester.pumpAndSettle();
      expect(tabEnabled(tester, 'Me'), isTrue);
    });
  });

  group('the station rules hold on every route', () {
    const onCall = StationSignals(onDuty: true, callActive: true, campaignId: 'c1');
    final invite = Routes.invite('tok');

    testWidgets('an invite link while on a call opens the call, with the tab bar hidden', (tester) async {
      c.read(testSignalsProvider.notifier).set(onCall);
      final router = await pumpShell(tester, c, initial: Routes.station('c1'));
      router.go(invite);
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
      expect(find.byType(NavigationBar), findsNothing);
    });

    testWidgets('an invite link while available keeps the agent on the station', (tester) async {
      c.read(testSignalsProvider.notifier).set(available);
      final router = await pumpShell(tester, c, initial: Routes.station('c1'));
      router.go(invite);
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('an invite link on a break opens the invitation', (tester) async {
      c.read(testSignalsProvider.notifier).set(onBreak);
      final router = await pumpShell(tester, c, initial: Routes.station('c1'));
      router.go(invite);
      await tester.pumpAndSettle();
      expect(find.text('at /agency/join/tok'), findsOneWidget);
    });

    testWidgets('a call already live when the shell is built: straight to the call', (tester) async {
      c.read(testSignalsProvider.notifier).set(onCall);
      await pumpShell(tester, c);
      expect(find.text('at /home/station/c1'), findsOneWidget);
      expect(find.byType(NavigationBar), findsNothing);
    });

    testWidgets('back to the campaign list while on a call goes back to the call', (tester) async {
      c.read(testSignalsProvider.notifier).set(onCall);
      final router = await pumpShell(tester, c, initial: Routes.station('c1'));
      router.go(Routes.home);
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('a call arriving while the agent is on another tab takes the screen', (tester) async {
      c.read(testSignalsProvider.notifier).set(onBreak);
      await pumpShell(tester, c, initial: Routes.performance);
      expect(find.text('at /performance'), findsOneWidget);
      c.read(testSignalsProvider.notifier).set(onCall);
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
      expect(find.byType(NavigationBar), findsNothing);
    });

    testWidgets('on a break, the Station tab opens the station, not the campaign list', (tester) async {
      c.read(testSignalsProvider.notifier).set(onBreak);
      await pumpShell(tester, c, initial: Routes.me);
      await tester.tap(find.text('Station'));
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('pre-flight finishing the join stays open; any other pre-flight does not', (tester) async {
      c.read(testSignalsProvider.notifier).set(const StationSignals());
      final router = await pumpShell(tester, c, initial: Routes.preflight('c1'));
      c.read(testSignalsProvider.notifier).set(available);
      await tester.pumpAndSettle();
      expect(find.text('at /preflight/c1'), findsOneWidget);
      router.go(Routes.preflight('c2'));
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('the disabled tabs say why', (tester) async {
      c.read(testSignalsProvider.notifier).set(available);
      await pumpShell(tester, c, initial: Routes.station('c1'));
      // Performance and Me; My calls opens over the station.
      expect(find.byTooltip(AppShell.heldReason), findsNWidgets(2));
      c.read(testSignalsProvider.notifier).set(onBreak);
      await tester.pumpAndSettle();
      expect(find.byTooltip(AppShell.heldReason), findsNothing);
    });

    test('appRedirect: the gate\'s own screens come first; the station only once ready', () {
      expect(appRedirect(const GateUpdateRequired(storeUrl: null, minSupported: '9.0.0'), onCall, Routes.home), Routes.updateRequired);
      expect(appRedirect(const GateUpdateRequired(storeUrl: null, minSupported: '9.0.0'), onCall, Routes.updateRequired), isNull);
      expect(appRedirect(const GateSignedOut(), available, Routes.signIn), isNull);
      expect(appRedirect(ready, available, Routes.signIn), Routes.station('c1'));
      expect(appRedirect(ready, available, Routes.station('c1')), isNull);
      expect(appRedirect(ready, onBreak, Routes.me), isNull);
      expect(appRedirect(ready, const StationSignals(), Routes.me), isNull);
      expect(appRedirect(ready, onCall, Routes.preflight('c1')), Routes.station('c1'));
    });
  });

  group('signalsOf', () {
    StationView view(AgentPhase phase, {StationLink link = StationLink.open}) =>
        StationView(campaignId: 'c1', campaignName: 'Q4 Card Renewals', phase: phase, link: link);

    test('available: on duty, not on a break, so the station is held', () {
      final s = signalsOf(view(AgentPhase.available));
      expect((s.onDuty, s.onBreak, s.holdsStation), (true, false, true));
    });

    test('on a break: on duty, and the tabs are free', () {
      final s = signalsOf(view(AgentPhase.onBreak));
      expect((s.onDuty, s.onBreak, s.holdsStation), (true, true, false));
    });

    test('a session the server ended holds nothing', () {
      final s = signalsOf(view(AgentPhase.available, link: StationLink.sessionGone));
      expect(s.holdsStation, isFalse);
    });
  });

  test('themeModeFor: the agent\'s choice, else light (AS14), never the phone\'s', () {
    expect(themeModeFor(true), ThemeMode.dark);
    expect(themeModeFor(false), ThemeMode.light);
    expect(themeModeFor(null), ThemeMode.light);
  });
  group('tab labels never wrap', () {
    // The test font draws every glyph one em wide, so a label is its length ×
    // 11.5 dp (labelSmall) wide: "Performance" 126.5, "My calls" 92, "Station" 80.5.
    Future<void> pumpAt(WidgetTester tester, double width, {double textScale = 1}) async {
      tester.view.physicalSize = Size(width, 900);
      tester.view.devicePixelRatio = 1;
      tester.platformDispatcher.textScaleFactorTestValue = textScale;
      addTearDown(tester.view.reset);
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      c.read(testAvailabilityProvider.notifier).set(phoneShown);
      await pumpShell(tester, c);
    }

    void expectOneLineEach(WidgetTester tester, double textScale) {
      for (final label in tabLabels(tester)) {
        final paragraph = tester.renderObject<RenderParagraph>(find.text(label));
        expect(paragraph.size.height, lessThan(2 * 11.5 * 1.2 * textScale), reason: '$label wraps');
      }
    }

    testWidgets('five tabs on a narrow screen: a label that would wrap takes its short name', (tester) async {
      await pumpAt(tester, 500); // 100 dp a tab
      expect(tabLabels(tester), ['Station', 'Phone', 'Stats', 'My calls', 'Me']);
      expectOneLineEach(tester, 1);
    });

    testWidgets('room enough: the full names', (tester) async {
      await pumpAt(tester, 800); // 160 dp a tab
      expect(tabLabels(tester), ['Station', 'Phone', 'Performance', 'My calls', 'Me']);
      expectOneLineEach(tester, 1);
    });

    testWidgets('larger text counts, up to the bar\'s own 1.3× cap', (tester) async {
      await pumpAt(tester, 800, textScale: 2);
      expect(tabLabels(tester), ['Station', 'Phone', 'Stats', 'My calls', 'Me']);
      expectOneLineEach(tester, 1.3);
    });
  });

  group('a tab and the on-screen keyboard', () {
    // The shell's Scaffold ends its body at the keyboard's top and takes the keyboard (and the
    // bottom inset its tab bar covers) out of its body's MediaQuery; the tab must get that
    // MediaQuery, or every Scaffold in a tab makes room for the keyboard a second time.
    Future<Finder> pumpOn(WidgetTester tester, {StationSignals signals = available}) async {
      tester.view.devicePixelRatio = 3;
      tester.view.physicalSize = const Size(411, 917) * 3;
      setPhoneInsets(tester, statusBar: 24, navBar: 24);
      addTearDown(tester.view.reset);
      c.read(testSignalsProvider.notifier).set(signals);
      await pumpShell(tester, c, initial: Routes.station('c1'));
      return find.ancestor(of: find.text('at /home/station/c1'), matching: find.byKey(tabPage));
    }

    testWidgets('the tab ends at the keyboard\'s top, however far up it has slid, and no lower', (tester) async {
      final page = await pumpOn(tester);
      final bar = tester.getRect(find.byType(NavigationBar));
      expect(tester.getRect(page).bottom, bar.top, reason: 'keyboard down: the tab ends at the tab bar');
      expect(MediaQuery.paddingOf(tester.element(page)).bottom, 0,
          reason: 'the gesture bar is under the tab bar: a SafeArea in the tab adds nothing above it');
      for (final keyboard in [110.0, 220.0, 330.0]) {
        setPhoneInsets(tester, statusBar: 24, keyboard: keyboard, navBar: 24);
        await tester.pump();
        expect(tester.getRect(page).bottom, moreOrLessEquals(917 - keyboard, epsilon: 0.5),
            reason: 'a $keyboard dp keyboard: the tab ends at its top, not a keyboard\'s height above it');
        expect(MediaQuery.viewInsetsOf(tester.element(page)).bottom, 0);
      }
      setPhoneInsets(tester, statusBar: 24, navBar: 24);
      await tester.pump();
      expect(tester.getRect(page).bottom, bar.top, reason: 'keyboard down again: back on the tab bar');
    });

    testWidgets('with the tab bar hidden (a call on screen) the tab keeps the gesture bar\'s inset for its SafeArea', (tester) async {
      final page = await pumpOn(tester, signals: const StationSignals(onDuty: true, callActive: true, campaignId: 'c1'));
      expect(find.byType(NavigationBar), findsNothing);
      expect(tester.getRect(page).bottom, 917);
      expect(MediaQuery.paddingOf(tester.element(page)).bottom, 24);
      setPhoneInsets(tester, statusBar: 24, keyboard: 330, navBar: 24);
      await tester.pump();
      expect(tester.getRect(page).bottom, moreOrLessEquals(917 - 330, epsilon: 0.5));
      expect(MediaQuery.paddingOf(tester.element(page)).bottom, 0, reason: 'the keyboard covers the gesture bar');
    });
  });

  group('the Missed calls badge', () {
    testWidgets('My calls carries the open count; none, no badge', (tester) async {
      c = shellContainer(extra: [
        missedCallsAccessProvider.overrideWithValue(const MissedCallsAccess(visible: true, inboundOn: true, badge: '100+')),
      ]);
      await pumpShell(tester, c);
      expect(tabLabels(tester), ['Station', 'Performance', 'My calls', 'Me'], reason: 'no sixth tab');
      final badge = tester.widget<Badge>(find.byKey(const Key('tab-missed-badge')).first);
      expect((badge.label! as Text).data, '100+');
    });

    testWidgets('no open rows (or the list hidden): no badge', (tester) async {
      c = shellContainer(extra: [
        missedCallsAccessProvider.overrideWithValue(const MissedCallsAccess(visible: true, inboundOn: true)),
      ]);
      await pumpShell(tester, c);
      expect(find.byKey(const Key('tab-missed-badge')), findsNothing);
    });
  });

  group('My calls on duty (M4 amended 2026-12-21; IQ48 before it)', () {
    late List<BuildContext> opened;
    ProviderContainer withMissed(MissedCallsAccess access) {
      opened = [];
      return shellContainer(extra: [
        missedCallsAccessProvider.overrideWithValue(access),
        myCallsOnDutyOpenerProvider.overrideWithValue(opened.add),
      ]);
    }

    testWidgets('held on the station: My calls opens over it, says so, and moves the agent nowhere', (tester) async {
      c = withMissed(const MissedCallsAccess(visible: true, inboundOn: true, badge: '3'));
      c.read(testSignalsProvider.notifier).set(available);
      await pumpShell(tester, c, initial: Routes.station('c1'));
      expect(tabEnabled(tester, 'My calls'), isTrue);
      for (final label in ['Performance', 'Me']) {
        expect(tabEnabled(tester, label), isFalse, reason: label);
      }
      expect(find.byTooltip(MyCallsCopy.onDutyTab), findsOneWidget);
      await tester.tap(find.text('My calls'));
      await tester.pumpAndSettle();
      expect(opened, hasLength(1));
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('without Missed calls too: My calls is never closed on duty (the report of 21 Dec 2026)',
        (tester) async {
      c = withMissed(MissedCallsAccess.hidden);
      c.read(testSignalsProvider.notifier).set(available);
      await pumpShell(tester, c, initial: Routes.station('c1'));
      expect(tabEnabled(tester, 'My calls'), isTrue);
      await tester.tap(find.text('My calls'));
      await tester.pumpAndSettle();
      expect(opened, hasLength(1));
      expect(find.text('at /home/station/c1'), findsOneWidget);
    });

    testWidgets('on a break: My calls is the tab itself, every segment', (tester) async {
      c = withMissed(const MissedCallsAccess(visible: true, inboundOn: true, badge: '3'));
      c.read(testSignalsProvider.notifier).set(onBreak);
      await pumpShell(tester, c, initial: Routes.station('c1'));
      await tester.tap(find.text('My calls'));
      await tester.pumpAndSettle();
      expect(opened, isEmpty);
      expect(find.text('at /calls'), findsOneWidget);
    });

    testWidgets('a call on screen: no tab bar at all', (tester) async {
      c = withMissed(const MissedCallsAccess(visible: true, inboundOn: true, badge: '3'));
      c.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, callActive: true, campaignId: 'c1'));
      await pumpShell(tester, c, initial: Routes.station('c1'));
      expect(find.byType(NavigationBar), findsNothing);
    });
  });
}
