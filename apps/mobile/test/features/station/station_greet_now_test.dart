import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/station/parts/on_call_view.dart';
import 'package:magick_agency_agent/features/station/station_copy.dart';

import 'station_harness.dart';

/// AS22: on a predictive campaign ([StationView.teamCalls] non-null) the customer answered before
/// the agent was picked, so the call screen says "The customer is already on the line. Greet them
/// now." for the call's first seconds, then the line goes. Never on a power campaign. The frames
/// that keep `teamCalls` through a call are driven in
/// `test/core/station/station_team_dial_activity_test.dart`.
void main() {
  group('the greet line on a predictive call', () {
    testWidgets('shown from the bridge, then gone after the first seconds', (tester) async {
      final h = await pumpStation(
        tester,
        station(phase: AgentPhase.onCall, call: call(bridgedAt: t0), teamCalls: TeamCalls.quiet),
        now: t0.add(const Duration(seconds: 1)),
      );
      expect(find.byKey(const Key('greet-now')), findsOneWidget);
      expect(find.text(StationCopy.greetNow), findsOneWidget);
      expect(StationCopy.greetNow, 'The customer is already on the line. Greet them now.');

      h.clock.now = t0.add(greetLineDuration);
      await tester.pump(greetLineDuration);
      expect(find.byKey(const Key('greet-now')), findsNothing);
    });

    testWidgets('not once the first seconds have passed (a reconnect mid-call)', (tester) async {
      await pumpStation(
        tester,
        station(phase: AgentPhase.onCall, call: call(bridgedAt: t0), teamCalls: TeamCalls.ringing),
        now: t0.add(const Duration(seconds: 30)),
      );
      expect(find.byKey(const Key('greet-now')), findsNothing);
    });

    testWidgets('never on a power campaign', (tester) async {
      await pumpStation(tester, station(phase: AgentPhase.onCall, call: call(bridgedAt: t0)), now: t0);
      expect(find.byKey(const Key('band-on-call')), findsOneWidget);
      expect(find.byKey(const Key('greet-now')), findsNothing);
    });

    testWidgets('fits a 360×640 phone at 200% text, whole and on screen', (tester) async {
      final errors = <FlutterErrorDetails>[];
      final old = FlutterError.onError;
      FlutterError.onError = errors.add;
      await pumpStation(
        tester,
        station(phase: AgentPhase.onCall, call: call(bridgedAt: t0), teamCalls: TeamCalls.quiet),
        now: t0,
        size: const Size(360, 640),
        textScale: 2,
      );
      FlutterError.onError = old;
      expect(errors, isEmpty, reason: errors.map((e) => e.toString()).join('\n'));
      expect(tester.takeException(), isNull);
      final line = find.byKey(const Key('greet-now'));
      await tester.ensureVisible(line);
      await tester.pump();
      final r = tester.getRect(line);
      expect(r.top >= 0 && r.bottom <= 640 && r.left >= 0 && r.right <= 360, isTrue, reason: '$r');
    });
  });
}
