import 'package:agency_wire/agency_wire.dart' show TenantAccessAudience, TenantAccessView;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/station/parts/banners.dart';
import 'package:magick_agency_agent/features/station/widgets/action_buttons.dart';
import 'package:magick_agency_agent/features/station/widgets/state_band.dart';

import '../../support/tenant_access_support.dart';
import 'station_harness.dart';

/// The organisation's account on hold on the station (docs/tenant-access.md): the banner, the
/// ready controls and Call again off with "Not available while on hold", and the hold's line on
/// No calls right now.

MainActionButton mainAction(WidgetTester tester, String key) => tester.widget<MainActionButton>(find.byKey(Key(key)));

void main() {
  group('the banner', () {
    Future<void> pumpCard(WidgetTester tester, TenantAccessView view) => tester.pumpWidget(
          MaterialApp(
            theme: buildTheme(AppTokens.light, Brightness.light),
            home: Scaffold(body: TenantAccessCard(view: view)),
          ),
        );

    testWidgets('an agent sees their line only: no reason, no date', (tester) async {
      await pumpCard(tester, heldView());
      expect(find.text(agentLine), findsOneWidget);
      expect(find.byKey(const Key('tenant-access-since')), findsNothing);
    });

    testWidgets('staff see the super admin’s message, then since when', (tester) async {
      await pumpCard(tester, heldView(audience: TenantAccessAudience.staff, message: staffLine));
      expect(find.text(staffLine), findsOneWidget);
      expect(find.text('On hold since 13 Dec 2026, 3:00 PM'), findsOneWidget);
    });

    testWidgets('it is a live region, and nothing dismisses it', (tester) async {
      await pumpCard(tester, heldView());
      final node = tester.getSemantics(find.byKey(const Key('tenant-access-banner')));
      expect(node.getSemanticsData().flagsCollection.isLiveRegion, isTrue);
      expect(find.descendant(of: find.byKey(const Key('tenant-access-banner')), matching: find.byType(IconButton)), findsNothing);
    });
  });

  group('the station', () {
    testWidgets('Start of day: the banner first, Start work off and says why; restored, it works again', (tester) async {
      final h = await pumpStation(tester, station(phase: AgentPhase.offline));
      expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
      expect(find.byKey(const Key('on-hold-note')), findsNothing);

      await setHold(tester, h.container, heldView());
      expect(find.text(agentLine), findsOneWidget);
      expect(mainAction(tester, 'go-available').onPressed, isNull);
      expect(find.text(onHoldNote), findsOneWidget);
      await tester.tap(find.byKey(const Key('go-available')), warnIfMissed: false);
      await tester.pump();
      expect(h.actions.calls, isEmpty);

      await setHold(tester, h.container, null);
      expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
      expect(find.byKey(const Key('on-hold-note')), findsNothing);
      await tester.tap(find.byKey(const Key('go-available')));
      expect(h.actions.calls, ['goAvailable']);
    });

    testWidgets('On break: Start calls again is off; Finish work for today still works', (tester) async {
      final h = await pumpStation(
        tester,
        station(phase: AgentPhase.onBreak, onBreak: BreakInfo(code: 'tea', label: 'Tea break', since: t0.subtract(const Duration(minutes: 2)))),
      );
      await setHold(tester, h.container, heldView());
      expect(mainAction(tester, 'end-break').onPressed, isNull);
      expect(find.byKey(const Key('on-hold-note')), findsOneWidget);
      await tester.tap(find.byKey(const Key('end-break')), warnIfMissed: false);
      await tester.pump();
      expect(h.actions.calls, isEmpty);
      expect(find.byKey(const Key('leave')), findsOneWidget);
    });

    testWidgets('What happened?: Call again is off and says why; Save still works; restored, it calls again', (tester) async {
      final h = await pumpStation(
        tester,
        station(
          phase: AgentPhase.wrapup,
          call: call(bridgedAt: t0.subtract(const Duration(minutes: 3))),
          release: hungUpRelease,
          wrapup: WrapupView(
            endsAt: t0.add(const Duration(seconds: 30)),
            secondsTotal: 30,
            hold: WrapupHold.none,
            dispositionSubmitted: false,
            autoReturn: true,
            redialRemaining: 2,
          ),
        ),
      );
      SecondaryActionButton redial() => tester.widget<SecondaryActionButton>(find.byKey(const Key('redial')));
      await setHold(tester, h.container, heldView());
      expect(find.text(agentLine), findsOneWidget);
      expect(redial().onPressed, isNull);
      expect(find.text(onHoldNote), findsOneWidget);
      await tester.tap(find.byKey(const Key('redial')), warnIfMissed: false);
      await tester.pump();
      expect(h.actions.count('redial'), 0);
      expect(mainAction(tester, 'save-outcome').onPressed, isNotNull, reason: 'finishing the call is allowed (TA3)');

      await setHold(tester, h.container, null);
      expect(find.byKey(const Key('on-hold-note')), findsNothing);
      await tester.tap(find.byKey(const Key('redial')));
      await tester.pump();
      expect(h.actions.count('redial'), 1);
    });

    group('No calls right now while on hold (TA50)', () {
      String? subtitle(WidgetTester tester) =>
          tester.widget<StateBand>(find.byKey(const Key('band-no-calls'))).subtitle;

      testWidgets('the hold paused the campaign (auto_paused): the hold’s line, not "for a short while"', (tester) async {
        final h = await pumpStation(tester, station(dialing: false, stopped: CallsStopped.autoPaused));
        expect(subtitle(tester), 'Calls are paused for a short while. Stay on this screen.');
        await setHold(tester, h.container, heldView());
        expect(subtitle(tester), 'Calls are paused while your organisation’s account is on hold.');
        await setHold(tester, h.container, null);
        expect(subtitle(tester), 'Calls are paused for a short while. Stay on this screen.');
      });

      testWidgets('no reason yet (a station rejoined on hold): the hold’s line, not "have not started yet"', (tester) async {
        final h = await pumpStation(tester, station(dialing: false, stopped: null));
        await setHold(tester, h.container, heldView());
        expect(subtitle(tester), 'Calls are paused while your organisation’s account is on hold.');
      });

      testWidgets('a supervisor’s stop and a finished list still say theirs', (tester) async {
        final h = await pumpStation(tester, station(dialing: false, stopped: CallsStopped.bySupervisor));
        await setHold(tester, h.container, heldView());
        expect(subtitle(tester), 'Your supervisor has stopped calls. Stay on this screen.');
        await tester.pumpWidget(const SizedBox());
        final f = await pumpStation(tester, station(dialing: false, stopped: CallsStopped.listFinished));
        await setHold(tester, f.container, heldView());
        expect(subtitle(tester), 'Every customer on this list has been called.');
      });
    });

    testWidgets('Paused (left the app): Start calls again is off', (tester) async {
      final h = await pumpStation(
        tester,
        station(phase: AgentPhase.onBreak, onBreak: BreakInfo(code: 'device_away', label: 'Away', since: t0)),
      );
      await setHold(tester, h.container, heldView());
      expect(mainAction(tester, 'resume').onPressed, isNull);
      expect(find.byKey(const Key('on-hold-note')), findsOneWidget);
    });
  });
}
