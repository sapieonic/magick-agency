import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/station/station_copy.dart';

import 'station_harness.dart';

/// Ring first on the waiting screen ([StationView.teamCalls], AS21): on a predictive campaign a
/// line under the headline says the calls ring for the whole team and the customer shows when they
/// answer; while one rings the headline says so. A power campaign keeps today's words. The frames that set
/// `teamCalls` are driven in `test/core/station/station_team_dial_activity_test.dart`.
void main() {
  group('the waiting screen on a predictive campaign', () {
    testWidgets('calls ringing for the team: the headline and its line say so, nothing about any customer', (tester) async {
      await pumpStation(tester, station(teamCalls: TeamCalls.ringing));
      expect(find.byKey(const Key('band-ready')), findsOneWidget);
      expect(find.byKey(const Key('team-ringing-card')), findsOneWidget);
      expect(find.text(StationCopy.teamRingingHeadline), findsOneWidget);
      expect(find.text(StationCopy.teamRingingLine), findsOneWidget);
      expect(find.text(StationCopy.readySubtitle), findsOneWidget);
      expect(find.text(StationCopy.nextCallComing), findsNothing);
      expect(find.byKey(const Key('take-break')), findsOneWidget);
    });

    testWidgets('nothing ringing: the usual headline, and the line says how calls come', (tester) async {
      await pumpStation(tester, station(teamCalls: TeamCalls.quiet));
      expect(find.byKey(const Key('waiting-card')), findsOneWidget);
      expect(find.text(StationCopy.nextCallComing), findsOneWidget);
      expect(find.text(StationCopy.teamQuietLine), findsOneWidget);
    });

    testWidgets('ringing wins over "Nothing due now"; a paused campaign keeps its words', (tester) async {
      const nothing = QueueView(due: false, reason: QueueIdle.queueEmpty);
      await pumpStation(tester, station(queue: nothing, teamCalls: TeamCalls.ringing));
      expect(find.text(StationCopy.teamRingingHeadline), findsOneWidget);
      expect(find.text(StationCopy.noCallsNow), findsNothing);

      await pumpStation(tester, station(dialing: false, teamCalls: TeamCalls.ringing));
      expect(find.text(StationCopy.callsStoppedBySupervisor), findsOneWidget);
      expect(find.text(StationCopy.teamRingingHeadline), findsNothing);
    });

    testWidgets('a hidden dial of its own (a 1:1 fall back) is said ahead of the team', (tester) async {
      await pumpStation(
        tester,
        station(teamCalls: TeamCalls.ringing, dialActivity: const DialActivityView(dialling: true, unansweredInARow: 0)),
      );
      expect(find.text(StationCopy.diallingHeadline), findsOneWidget);
      expect(find.text(StationCopy.teamRingingHeadline), findsNothing);
      expect(find.byKey(const Key('team-line')), findsNothing);
    });

    testWidgets('a power campaign: exactly today’s screen', (tester) async {
      await pumpStation(tester, station());
      expect(find.text(StationCopy.nextCallComing), findsOneWidget);
      expect(find.text(StationCopy.readySubtitle), findsOneWidget);
      expect(find.byKey(const Key('team-line')), findsNothing);
      expect(find.text(StationCopy.teamRingingHeadline), findsNothing);
    });

    testWidgets('fits a 360×640 phone at 200% text, ringing and quiet', (tester) async {
      final h = await pumpStation(tester, station(phaseSince: t0), size: const Size(360, 640), textScale: 2);
      for (final team in TeamCalls.values) {
        final errors = <FlutterErrorDetails>[];
        final old = FlutterError.onError;
        FlutterError.onError = errors.add;
        await h.setView(station(phaseSince: t0, teamCalls: team));
        await tester.pump();
        FlutterError.onError = old;
        expect(errors, isEmpty, reason: errors.map((e) => e.toString()).join('\n'));
        expect(tester.takeException(), isNull);
        for (final key in [find.byKey(const Key('team-line')), find.byKey(const Key('state-headline'))]) {
          await tester.ensureVisible(key);
          await tester.pump();
          final r = tester.getRect(key);
          expect(r.top >= 0 && r.bottom <= 640 && r.left >= 0 && r.right <= 360, isTrue, reason: '$team $r');
        }
        // Under the headline, whole.
        expect(
          tester.getRect(find.byKey(const Key('team-line'))).top,
          greaterThan(tester.getRect(find.byKey(const Key('state-headline'))).top),
        );
      }
    });
  });
}
