import 'dart:convert';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/softphone/softphone_host.dart';
import 'package:magick_agency_agent/core/softphone/softphone_view.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/features/missed/missed_calls_copy.dart';
import 'package:magick_agency_agent/features/missed/missed_calls_list.dart';
import 'package:magick_agency_agent/features/missed/missed_count_controller.dart' show missedRereadOnEntryAfter;

import '../../core/auth/support/harness.dart' show testSignalsProvider;
import '../../core/softphone/fake_softphone_host.dart'
    show FakeSoftphoneHost, campaignHost, copyHost, hostView, softphoneCoreOverrides;
import '../../core/softphone/manual_calls.dart' show bootstrapJson, manualCallJson;
import '../../support/tenant_access_support.dart';
import '../softphone/softphone_harness.dart' show FakeSoftphoneActions;
import 'support.dart';

/// The Missed list on screen: each row's words (every reason, a withheld
/// caller, DNC, a voicemail), the notices, Mark handled and Reopen, and Call
/// back handing the number to the soft phone without dialling it.
void main() {
  late FakeMissedCallsApi api;
  late FakeSoftphoneActions actions;

  const phoneOn = SoftphoneAvailability(visible: true, startAllowed: true, loaded: true);

  setUp(() {
    api = FakeMissedCallsApi();
    actions = FakeSoftphoneActions();
  });

  List<Override> overrides({
    SoftphoneAvailability availability = phoneOn,
    bool inboundOn = true,
    SoftphoneView view = const SoftphoneView(),
  }) =>
      [
        ...missedOverrides(api, inboundOn: inboundOn),
        softphoneAvailabilityProvider.overrideWithValue(availability),
        softphoneActionsProvider.overrideWithValue(actions),
        softphoneViewProvider.overrideWithValue(view),
        stationSignalsProvider.overrideWith((ref) => ref.watch(testSignalsProvider)),
      ];

  /// The list at `/calls`, with stand-ins where Call back may go.
  Future<void> open(
    WidgetTester tester,
    List<InboundMissedCall> rows, {
    SoftphoneAvailability availability = phoneOn,
    bool inboundOn = true,
    SoftphoneView view = const SoftphoneView(),
    StationSignals? signals,
  }) async {
    await setPhoneSize(tester);
    tester.view.physicalSize = const Size(1080, 12000); // every row built
    api.autoPage = missedPage(rows);
    final router = GoRouter(
      initialLocation: Routes.calls,
      routes: [
        GoRoute(path: Routes.calls, builder: (_, _) => const Scaffold(body: MissedCallsList())),
        GoRoute(path: Routes.phone, builder: (_, s) => Scaffold(body: Text('at ${s.uri}'))),
        GoRoute(path: Routes.stationPattern, builder: (_, s) => Scaffold(body: Text('at ${s.uri}'))),
      ],
    );
    addTearDown(router.dispose);
    final container = ProviderContainer.test(overrides: overrides(availability: availability, inboundOn: inboundOn, view: view));
    if (signals != null) container.read(testSignalsProvider.notifier).set(signals);
    await tester.pumpWidget(UncontrolledProviderScope(
      container: container,
      child: MaterialApp.router(theme: buildTheme(AppTokens.dark, Brightness.dark), routerConfig: router),
    ));
    await flush(tester);
    await flush(tester);
  }

  Finder inRow(String id, Finder f) => find.descendant(of: find.byKey(ValueKey('missed-row-$id')), matching: f);
  String textOf(WidgetTester tester, String id, String key) =>
      tester.widget<Text>(inRow(id, find.byKey(Key(key)))).data!;

  group('rows', () {
    testWidgets('why each call was missed, in the console’s words', (tester) async {
      await open(tester, [
        missed('hours'),
        missed('off', {'closed_cause': 'switched_off'}),
        missed('noroute', {'closed_cause': 'no_route'}),
        missed('line', {'closed_cause': 'credential_inactive'}),
        missed('queue', {'reason': 'abandoned_in_queue', 'closed_cause': null}),
        missed('free', {'reason': 'overflow', 'closed_cause': null}),
        missed('busy', {'reason': 'overflow_no_capacity', 'closed_cause': null}),
        missed('failed', {'reason': 'failed', 'closed_cause': null}),
        missed('new', {'reason': 'something_new', 'closed_cause': null}),
      ]);
      final reasons = {
        for (final id in ['hours', 'off', 'noroute', 'line', 'queue', 'free', 'busy', 'failed', 'new'])
          id: tester.widget<Text>(find.descendant(of: inRow(id, find.byKey(const Key('missed-reason'))), matching: find.byType(Text))).data,
      };
      expect(reasons, {
        'hours': 'Out of hours',
        'off': 'Inbound switched off',
        'noroute': 'Number not on a route',
        'line': 'Phone line not active',
        'queue': 'Hung up while waiting',
        'free': 'Nobody free to answer',
        'busy': 'All lines busy',
        'failed': 'Couldn’t be answered',
        'new': 'something_new',
      });
    });

    testWidgets('the caller, when and what they rang, the campaign and its booked callback', (tester) async {
      await open(tester, [
        missed('m1', {'callback_due_at': '2026-10-14T06:30:00.000Z'}),
        missed('m2', {'matched_campaign_id': null, 'matched_campaign_name': null, 'route_name': null}),
      ]);
      expect(textOf(tester, 'm1', 'missed-caller'), '+91 87654 32109');
      // Times in this device's zone, as the row reads them.
      final arrived = MissedCopy.whenAt(DateTime.utc(2026, 10, 14, 4, 12, 5), fixedNow);
      final due = MissedCopy.whenAt(DateTime.utc(2026, 10, 14, 6, 30), fixedNow);
      expect(arrived, startsWith('Today, '));
      expect(textOf(tester, 'm1', 'missed-meta'), '$arrived · Rang +91 20712 34500 · Pune customer line');
      expect(textOf(tester, 'm1', 'missed-campaign'), 'Q4 Renewals · Callback booked for $due');
      expect(textOf(tester, 'm2', 'missed-campaign'), 'Not matched');
      expect(textOf(tester, 'm2', 'missed-meta'), '$arrived · Rang +91 20712 34500');
    });

    testWidgets('a withheld caller: "Number withheld", and Call back disabled with the reason', (tester) async {
      await open(tester, [missed('w', {'from_e164': null})]);
      expect(textOf(tester, 'w', 'missed-caller'), 'Number withheld');
      final button = tester.widget<ButtonStyleButton>(inRow('w', find.byKey(const Key('missed-call-back'))));
      expect(button.onPressed, isNull);
      expect(inRow('w', find.text('The caller withheld their number.')), findsOneWidget);
    });

    testWidgets('DNC is badged; a voicemail says so and where to hear it', (tester) async {
      await open(tester, [
        missed('dnc', {'caller_dnc': true}),
        missed('vm', {'has_voicemail': true, 'voicemail_url': '/inbound/missed/vm/voicemail'}),
        missed('plain'),
      ]);
      expect(inRow('dnc', find.byKey(const Key('missed-dnc'))), findsOneWidget);
      expect(inRow('plain', find.byKey(const Key('missed-dnc'))), findsNothing);
      expect(inRow('vm', find.text('Left a voicemail · Listen on the web console')), findsOneWidget);
      expect(inRow('plain', find.byKey(const Key('missed-voicemail'))), findsNothing);
    });

    testWidgets('handled rows: who and when, the reached note, and Reopen (no Call back, no Mark handled)', (tester) async {
      await open(tester, [
        handledCopy(missed('mine')),
        missed('reached', {
          'status': 'handled',
          'handled_reason': 'reached',
          'handled_by_user_id': 'u9',
          'handled_by_name': 'Arjun',
          'handled_at': '2026-10-14T04:40:00.000Z',
        }),
      ]);
      String at(int h, int m) => MissedCopy.whenAt(DateTime.utc(2026, 10, 14, h, m), fixedNow);
      expect(textOf(tester, 'mine', 'missed-handled'), 'You · ${at(4, 30)}');
      expect(textOf(tester, 'reached', 'missed-handled'), 'Customer reached by Arjun · ${at(4, 40)}');
      expect(inRow('reached', find.byKey(const Key('missed-reached'))), findsOneWidget);
      expect(inRow('mine', find.byKey(const Key('missed-reopen'))), findsOneWidget);
      expect(inRow('mine', find.byKey(const Key('missed-call-back'))), findsNothing);
      expect(inRow('mine', find.byKey(const Key('missed-mark-handled'))), findsNothing);
    });
  });

  group('Call back', () {
    testWidgets('hands the number and the matched campaign to the soft phone and opens it', (tester) async {
      await open(tester, [missed('m1')], view: const SoftphoneView(screen: SoftphoneScreenActive()));
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(actions.calls, ['callBack'], reason: 'only the hand-off: the screen dials nothing itself');
      // The row's id goes with the number: the call placed is this missed call's call back (CL1).
      expect(actions.args['callBack'], ['+918765432109', 'camp-1', 'm1']);
      expect(find.text('at /phone'), findsOneWidget);
      expect(find.byType(SnackBar), findsNothing, reason: 'the pad is filled at once');
    });

    testWidgets('with the soft phone not open yet, the agent is told it waits five minutes for it', (tester) async {
      await open(tester, [missed('m1')], view: const SoftphoneView(callBackWaiting: CallBackWaiting.onceOpen));
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.text('at /phone'), findsOneWidget);
      expect(find.byKey(const Key('missed-call-back-waits')), findsOneWidget);
      expect(find.text(MissedCopy.callBackWaits), findsOneWidget);
      expect(MissedCopy.callBackWaits, contains('within 5 minutes'));
    });

    testWidgets('a campaign station on the soft phone (SP7): it goes to the station, where the pad is', (tester) async {
      await open(
        tester,
        [missed('m1')],
        signals: const StationSignals(onDuty: true, onBreak: true, campaignId: 'c1', onSoftphone: true),
      );
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
      expect(find.byType(SnackBar), findsNothing);
    });

    testWidgets('with a soft-phone call on the station, the agent is told the number waits for it', (tester) async {
      await open(
        tester,
        [missed('m1')],
        signals: const StationSignals(onDuty: true, onBreak: true, campaignId: 'c1', onSoftphone: true, outcomeOwed: true),
        view: const SoftphoneView(phase: SoftphonePhase.outcome, callId: 'mc-1', callBackWaiting: CallBackWaiting.afterCall),
      );
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.text('at /home/station/c1'), findsOneWidget);
      expect(find.byKey(const Key('missed-call-back-after-call')), findsOneWidget);
      expect(find.text(MissedCopy.callBackAfterCall), findsOneWidget);
    });

    testWidgets('with the soft phone open on another device, nothing is promised', (tester) async {
      await open(
        tester,
        [missed('m1')],
        view: const SoftphoneView(screen: SoftphoneScreenOtherDevice(), callBackWaiting: CallBackWaiting.notKept),
      );
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.text('at /phone'), findsOneWidget, reason: 'where "Use it on this phone" is');
      expect(find.byKey(const Key('missed-call-back-elsewhere')), findsOneWidget);
      expect(find.byKey(const Key('missed-call-back-waits')), findsNothing);
      expect(MissedCopy.callBackElsewhere, isNot(contains('ready')));
    });

    testWidgets('the soft phone open, its setup still being read: nothing is said, the number lands in a moment',
        (tester) async {
      await open(
        tester,
        [missed('m1')],
        view: const SoftphoneView(screen: SoftphoneScreenActive(), callBackWaiting: CallBackWaiting.setup),
      );
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.byType(SnackBar), findsNothing);
    });

    testWidgets('not offered where the soft phone is not on (hidden, or finish mode), and the note says why', (tester) async {
      await open(tester, [missed('m1')], availability: const SoftphoneAvailability(visible: true, loaded: true));
      expect(find.byKey(const Key('missed-call-back')), findsNothing);
      expect(find.byKey(const Key('missed-no-softphone')), findsOneWidget);
      expect(find.byKey(const Key('missed-mark-handled')), findsOneWidget);
    });
  });

  group('Call back through the real soft phone: the number on its pad, and nothing dialled', () {
    const dialPath = 'POST /proxy/agency/softphone/calls';
    late FakeSoftphoneHost host;
    late List<String> sent;
    late ProviderContainer container;

    Future<http.Response> handle(http.Request r) async {
      final route = '${r.method} ${r.url.path}';
      sent.add(route);
      http.Response json(int status, Object body) =>
          http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});
      return switch (route) {
        'GET /proxy/agency/softphone/bootstrap' => json(200, bootstrapJson()),
        'GET /proxy/agency/softphone/calls' => json(200, {'rows': <Object?>[], 'next_cursor': null, 'limit': 8}),
        dialPath => json(201, manualCallJson()),
        _ => json(404, {'error': 'Not Found', 'message': 'no route'}),
      };
    }

    Future<void> openReal(WidgetTester tester) async {
      await setPhoneSize(tester);
      host = FakeSoftphoneHost();
      sent = [];
      api.autoPage = missedPage([missed('m1')]);
      final router = GoRouter(
        initialLocation: Routes.calls,
        routes: [
          GoRoute(path: Routes.calls, builder: (_, _) => const Scaffold(body: MissedCallsList())),
          GoRoute(path: Routes.phone, builder: (_, s) => Scaffold(body: Text('at ${s.uri}'))),
          GoRoute(path: Routes.stationPattern, builder: (_, s) => Scaffold(body: Text('at ${s.uri}'))),
        ],
      );
      addTearDown(router.dispose);
      container = ProviderContainer.test(overrides: [
        ...softphoneCoreOverrides(host: host, handle: handle, now: () => fixedNow),
        ...missedOverrides(api, base: false),
        stationSignalsProvider.overrideWith((ref) => ref.watch(testSignalsProvider)),
      ]);
      host.bind(container);
      container.read(softphoneAvailabilityProvider);
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: MaterialApp.router(theme: buildTheme(AppTokens.dark, Brightness.dark), routerConfig: router),
      ));
      await flush(tester);
      await flush(tester);
    }

    int dials() => sent.where((r) => r == dialPath).length;

    testWidgets('the soft phone open here: filled at once, Log to the matched campaign, Call focused', (tester) async {
      await openReal(tester);
      host.view = hostView();
      await flush(tester);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      final view = container.read(softphoneViewProvider);
      expect(find.text('at /phone'), findsOneWidget);
      expect(view.number, '+918765432109');
      expect(view.tagCampaignId, 'camp-1');
      expect(view.focusCallToken, 1);
      expect(view.canDial, isTrue, reason: 'the agent may press Call');
      await tester.pump(const Duration(seconds: 30));
      expect(dials(), 0);
    });

    testWidgets('behind a call on the station’s soft phone: told, then on the pad once it settles, never dialled',
        (tester) async {
      await openReal(tester);
      final call = ManualCall.fromJson(manualCallJson({'id': 'mc-9', 'state': 'ringing', 'session_id': 'sess-1'}));
      host.view = campaignHost(call: call);
      container.read(testSignalsProvider.notifier).set(
            const StationSignals(onDuty: true, onBreak: true, campaignId: 'camp-1', onSoftphone: true, callActive: true),
          );
      await flush(tester);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('missed-call-back-after-call')), findsOneWidget);
      expect(container.read(softphoneViewProvider).number, isNot('+918765432109'));

      host.view = copyHost(host.view!, clearCall: true);
      await flush(tester);
      final view = container.read(softphoneViewProvider);
      expect(view.number, '+918765432109');
      expect(view.focusCallToken, 1);
      await tester.pump(const Duration(seconds: 30));
      expect(dials(), 0);
    });

    // IQ48: on duty on a campaign, Call back switches the campaign to the soft phone (SP7) in
    // the same step, so the number lands on the station's pad. It never dials.
    const waiting = StationSignals(onDuty: true, campaignId: 'camp-1');

    testWidgets('on duty and waiting: one step switches the campaign to the soft phone, the number on its pad',
        (tester) async {
      await openReal(tester);
      host.view = campaignHost(onSoftphone: false);
      container.read(testSignalsProvider.notifier).set(waiting);
      await flush(tester);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(host.log, ['switch'], reason: 'the station is switched, no confirmation (as its own button)');
      expect(find.text('at /home/station/camp-1'), findsOneWidget);
      expect(find.byType(SnackBar), findsNothing, reason: 'applied: the number lands on the pad');
      // The `agent_state` frame applying the switch puts the station on the soft phone.
      host.view = campaignHost();
      await flush(tester);
      final view = container.read(softphoneViewProvider);
      expect(view.number, '+918765432109');
      expect(view.tagCampaignId, 'camp-1');
      expect(view.focusCallToken, 1);
      await tester.pump(const Duration(seconds: 30));
      expect(dials(), 0);
    });

    testWidgets('in a wrap-up: the switch is queued behind it and the number waits for it, then lands', (tester) async {
      await openReal(tester);
      host.view = campaignHost(onSoftphone: false);
      host.switchResult = const SoftphoneSwitchQueued();
      container.read(testSignalsProvider.notifier).set(waiting);
      await flush(tester);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(host.log, ['switch']);
      expect(find.byKey(const Key('missed-call-back-switch-queued')), findsOneWidget);
      expect(find.text(MissedCopy.callBackSwitchQueued), findsOneWidget);
      host.view = copyHost(host.view!, switchQueued: true);
      await flush(tester);
      expect(container.read(softphoneViewProvider).callBackWaiting, CallBackWaiting.afterCall);
      // A long wrap-up does not count against the wait: it starts when the switch applies.
      await tester.pump(const Duration(minutes: 6));
      host.view = campaignHost();
      await flush(tester);
      expect(container.read(softphoneViewProvider).number, '+918765432109');
      expect(dials(), 0);
    });

    testWidgets('a refused switch is said, with the number still waiting for a switch', (tester) async {
      await openReal(tester);
      host.view = campaignHost(onSoftphone: false);
      host.switchResult = const SoftphoneSwitchRefused('The soft phone isn’t on for this account');
      container.read(testSignalsProvider.notifier).set(waiting);
      await flush(tester);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('missed-call-back-switch-refused')), findsOneWidget);
      expect(
        find.text('The soft phone isn’t on for this account. ${MissedCopy.callBackWaits}'),
        findsOneWidget,
      );
      expect(container.read(softphoneViewProvider).callBackWaiting, CallBackWaiting.onceOpen);
      expect(dials(), 0);
    });

    testWidgets('off duty, or a campaign already on the soft phone: nothing is switched', (tester) async {
      await openReal(tester);
      host.view = campaignHost();
      container.read(testSignalsProvider.notifier).set(
            const StationSignals(onDuty: true, onBreak: true, campaignId: 'camp-1', onSoftphone: true),
          );
      await flush(tester);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))));
      await tester.pumpAndSettle();
      expect(host.log, isNot(contains('switch')));
    });
  });

  group('the Team view (IQ49)', () {
    testWidgets('Mine / Team: Team lists the unassigned rows, each with Claim alone', (tester) async {
      await open(tester, [missed('t1', {'assignee_user_id': null, 'from_e164': null, 'has_voicemail': true})]);
      expect(find.byKey(const Key('missed-tab-open')), findsOneWidget);
      await tester.tap(find.byKey(const Key('missed-scope-team')));
      await flush(tester);
      expect(api.queries.last.assignee, 'unassigned');
      expect(find.byKey(const Key('missed-team-hint')), findsOneWidget);
      expect(find.byKey(const Key('missed-tab-open')), findsNothing, reason: 'Team is open rows only');
      expect(inRow('t1', find.byKey(const Key('missed-claim'))), findsOneWidget);
      expect(inRow('t1', find.byKey(const Key('missed-call-back'))), findsNothing);
      expect(inRow('t1', find.byKey(const Key('missed-mark-handled'))), findsNothing);
      expect(inRow('t1', find.byKey(const Key('missed-withheld-note'))), findsNothing);
      expect(inRow('t1', find.textContaining(MissedCopy.voicemailOnConsole)), findsOneWidget);
    });

    testWidgets('Claim: the row leaves Team and the badge is re-read', (tester) async {
      await open(tester, [missed('t1', {'assignee_user_id': null})]);
      await tester.tap(find.byKey(const Key('missed-scope-team')));
      await flush(tester);
      api.autoPage = missedPage([]);
      final reads = api.countReads;
      await tester.tap(inRow('t1', find.byKey(const Key('missed-claim'))));
      await flush(tester);
      expect(api.claimed, ['t1']);
      expect(find.byKey(const ValueKey('missed-row-t1')), findsNothing);
      expect(api.countReads, greaterThan(reads));
    });

    testWidgets('someone else took it: said on the row in the console’s words, Claim off', (tester) async {
      await open(tester, [missed('t1', {'assignee_user_id': null})]);
      await tester.tap(find.byKey(const Key('missed-scope-team')));
      await flush(tester);
      api.claimAnswer = inboundRefusal('inbound_missed_call_claimed', status: 409);
      await tester.tap(inRow('t1', find.byKey(const Key('missed-claim'))));
      await flush(tester);
      expect(textOf(tester, 't1', 'missed-row-error'), 'Someone else has already taken this missed call.');
      final claim = tester.widget<ButtonStyleButton>(inRow('t1', find.byKey(const Key('missed-claim'))));
      expect(claim.onPressed, isNull);
    });
  });

  group('kept fresh mid-shift', () {
    testWidgets('My calls coming back to the front after a minute reads the rows and the badge again', (tester) async {
      await setPhoneSize(tester);
      final clock = TestClock();
      api.autoPage = missedPage([missed('m1')]);
      final onScreen = ValueNotifier(true);
      addTearDown(onScreen.dispose);
      final container = ProviderContainer.test(overrides: [
        ...missedOverrides(api, clock: clock),
        softphoneAvailabilityProvider.overrideWithValue(phoneOn),
        softphoneActionsProvider.overrideWithValue(actions),
        stationSignalsProvider.overrideWith((ref) => ref.watch(testSignalsProvider)),
      ]);
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: buildTheme(AppTokens.dark, Brightness.dark),
          // The shell's indexed stack turns a tab's tickers off while another is in front.
          home: ValueListenableBuilder<bool>(
            valueListenable: onScreen,
            builder: (_, on, _) => TickerMode(enabled: on, child: const Scaffold(body: MissedCallsList())),
          ),
        ),
      ));
      await flush(tester);
      await flush(tester);
      expect(api.queries, hasLength(1));
      final reads = api.countReads;

      onScreen.value = false;
      await flush(tester);
      onScreen.value = true;
      await flush(tester);
      expect(api.queries, hasLength(1), reason: 'back within the minute: nothing read');

      onScreen.value = false;
      await flush(tester);
      clock.now = clock.now.add(missedRereadOnEntryAfter);
      api.autoPage = missedPage([]);
      api.countAnswer = countOf(0);
      onScreen.value = true;
      await flush(tester);
      await flush(tester);
      expect(api.queries, hasLength(2));
      expect(api.countReads, reads + 1);
      expect(find.byKey(const Key('missed-row-m1')), findsNothing, reason: 'closed as reached meanwhile');
    });
  });

  testWidgets('inbound switched off: the console’s notice above the rows still to finish', (tester) async {
    await open(tester, [missed('m1')], inboundOn: false);
    expect(find.byKey(const Key('missed-inbound-off')), findsOneWidget);
    expect(find.byKey(const Key('missed-row-m1')), findsOneWidget);
  });

  testWidgets('Mark handled takes the row off the list; a refusal stays on the row', (tester) async {
    await open(tester, [missed('m1'), missed('m2')]);
    await tester.tap(inRow('m1', find.byKey(const Key('missed-mark-handled'))));
    await flush(tester);
    expect(api.handled, ['m1']);
    expect(find.byKey(const Key('missed-row-m1')), findsNothing);

    api.handledAnswer = inboundRefusal('inbound_missed_call_not_found');
    await tester.tap(inRow('m2', find.byKey(const Key('missed-mark-handled'))));
    await flush(tester);
    expect(find.byKey(const Key('missed-row-m2')), findsOneWidget);
    expect(inRow('m2', find.text('This missed call isn’t yours to handle, or it no longer exists.')), findsOneWidget);
  });

  testWidgets('the Handled tab asks for handled rows; Reopen takes one off it', (tester) async {
    await open(tester, [missed('m1')]);
    api.autoPage = missedPage([handledCopy(missed('h1'))]);
    await tester.tap(find.byKey(const Key('missed-tab-handled')));
    await flush(tester);
    expect(api.queries.last.toQuery()['status'], 'handled');
    await tester.tap(inRow('h1', find.byKey(const Key('missed-reopen'))));
    await flush(tester);
    expect(api.reopened, ['h1']);
    expect(find.byKey(const Key('missed-row-h1')), findsNothing);
    expect(find.byKey(const Key('missed-empty')), findsOneWidget);
    expect(find.text('No handled missed calls'), findsOneWidget);
  });

  testWidgets('the reason filter goes on the query', (tester) async {
    await open(tester, [missed('m1')]);
    await tester.tap(find.byKey(const Key('missed-filter-reason')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('All lines busy').last);
    await tester.pumpAndSettle();
    expect(api.queries.last.toQuery(), {'status': 'open', 'assignee': 'me', 'reason': 'overflow_no_capacity', 'limit': '50'});
    await tester.tap(find.byKey(const Key('missed-filter-reason')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Any reason').last);
    await tester.pumpAndSettle();
    expect(api.queries.last.toQuery(), {'status': 'open', 'assignee': 'me', 'limit': '50'});
  });

  group('the account on hold (docs/tenant-access.md)', () {
    const refusal = 'Not available while your organisation’s account is on hold.';
    const held = ApiHttpError(
      status: 423,
      code: 'tenant_read_only',
      message: refusal,
      body: {'error': 'Locked', 'code': 'tenant_read_only', 'message': refusal},
      requestId: null,
    );
    ProviderContainer containerOf(WidgetTester tester) => ProviderScope.containerOf(tester.element(find.byType(MissedCallsList)));

    bool on(WidgetTester tester, String id, String key) =>
        tester.widget<ButtonStyleButton>(inRow(id, find.byKey(Key(key)))).onPressed != null;

    testWidgets('the banner first; Call back and Mark handled off, and the row says why; restored, they work again', (tester) async {
      await open(tester, [missed('m1'), missed('w', {'from_e164': null})]);
      expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
      expect(find.text(onHoldNote), findsNothing);
      await setHold(tester, containerOf(tester), heldView());

      expect(find.byKey(const Key('tenant-access-banner')), findsOneWidget);
      expect(find.text(agentLine), findsOneWidget);
      expect(on(tester, 'm1', 'missed-call-back'), isFalse);
      expect(on(tester, 'm1', 'missed-mark-handled'), isFalse);
      expect(on(tester, 'w', 'missed-mark-handled'), isFalse);
      expect(inRow('m1', find.text(onHoldNote)), findsOneWidget);
      expect(inRow('w', find.text(onHoldNote)), findsOneWidget, reason: 'its Mark handled is off for the hold');
      await tester.tap(inRow('m1', find.byKey(const Key('missed-call-back'))), warnIfMissed: false);
      await tester.tap(inRow('m1', find.byKey(const Key('missed-mark-handled'))), warnIfMissed: false);
      await flush(tester);
      expect(actions.calls, isEmpty);
      expect(api.handled, isEmpty);

      await setHold(tester, containerOf(tester), null);
      expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
      expect(find.text(onHoldNote), findsNothing);
      expect(on(tester, 'm1', 'missed-call-back'), isTrue);
      expect(on(tester, 'm1', 'missed-mark-handled'), isTrue);
    });

    testWidgets('the Handled tab: Reopen off, and the row says why', (tester) async {
      await open(tester, [missed('m1')]);
      api.autoPage = missedPage([handledCopy(missed('h1'))]);
      await tester.tap(find.byKey(const Key('missed-tab-handled')));
      await flush(tester);
      await setHold(tester, containerOf(tester), heldView());
      expect(on(tester, 'h1', 'missed-reopen'), isFalse);
      expect(inRow('h1', find.text(onHoldNote)), findsOneWidget);
      await tester.tap(inRow('h1', find.byKey(const Key('missed-reopen'))), warnIfMissed: false);
      await flush(tester);
      expect(api.reopened, isEmpty);
    });

    testWidgets('the Team view: Claim off, and the row says why', (tester) async {
      await open(tester, [missed('t1', {'assignee_user_id': null})]);
      await tester.tap(find.byKey(const Key('missed-scope-team')));
      await flush(tester);
      await setHold(tester, containerOf(tester), heldView());
      expect(on(tester, 't1', 'missed-claim'), isFalse);
      expect(inRow('t1', find.text(onHoldNote)), findsOneWidget);
      await tester.tap(inRow('t1', find.byKey(const Key('missed-claim'))), warnIfMissed: false);
      await flush(tester);
      expect(api.claimed, isEmpty);
    });

    // The app may not know of the hold yet (no frame, no header seen): the server refuses.
    testWidgets('before the app knows, a refused Mark handled or Reopen says the server’s words on the row', (tester) async {
      await open(tester, [missed('m1')]);
      api.handledAnswer = held;
      await tester.tap(inRow('m1', find.byKey(const Key('missed-mark-handled'))));
      await flush(tester);
      expect(inRow('m1', find.text(refusal)), findsOneWidget);

      api.autoPage = missedPage([handledCopy(missed('h1'))]);
      await tester.tap(find.byKey(const Key('missed-tab-handled')));
      await flush(tester);
      api.reopenAnswer = held;
      await tester.tap(inRow('h1', find.byKey(const Key('missed-reopen'))));
      await flush(tester);
      expect(inRow('h1', find.text(refusal)), findsOneWidget);
    });
  });
}
