import 'package:agency_wire/agency_wire.dart' show TenantAccessAudience, TenantAccessView;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/station/parts/banners.dart';
import 'package:magick_agency_agent/features/station/widgets/action_buttons.dart';

import '../../support/tenant_access_support.dart';
import 'station_harness.dart';

/// The organisation's account on hold on the station (docs/tenant-access.md): the banner, and the
/// ready controls off with "Not available while on hold".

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
