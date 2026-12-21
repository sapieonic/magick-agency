import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/softphone/softphone_host.dart';
import 'package:magick_agency_agent/core/softphone/softphone_view.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/calls/my_calls_controller.dart';
import 'package:magick_agency_agent/features/calls/my_calls_copy.dart';
import 'package:magick_agency_agent/features/calls/my_calls_sheets.dart';
import 'package:magick_agency_agent/features/calls/recordings.dart';
import 'package:magick_agency_agent/features/missed/missed_on_duty.dart';

import '../../core/auth/support/harness.dart' show testSignalsProvider;
import '../../core/softphone/fake_softphone_host.dart' show FakeSoftphoneHost;
import '../softphone/softphone_harness.dart' show FakeSoftphoneActions;
import '../station/station_harness.dart' as st;
import 'support.dart';

/// My calls where the tab cannot go (QA, 21 Dec 2026: "My calls isn't visible in the APK"; "agents
/// can't see details of previous calls or call recordings"): the whole of My calls over the
/// station, one customer's calls from My customers (CL64), and Play on a call's card (CL62).
void main() {
  const asha = MyCallsCustomer(contactId: 'k-asha', label: 'Asha Rao');
  const ashaContact = MyCallsContact(
    contactId: 'k-asha',
    campaignId: 'camp-1',
    campaignName: 'Diwali EMI Collections',
    name: 'Asha Rao',
    phone: '97••• ••004',
    phoneMasked: true,
  );

  late FakeMyCallsApi api;
  late FakeMissedCallsApi missed;
  late FakeRecordingsApi recordings;
  late List<FakeRecordingEngine> engines;
  late ProviderContainer container;
  late NotifierProvider<st.ViewHolder, StationView?> holder;
  late List<BuildContext> missedOpened;
  late FakeSoftphoneActions actions;
  late FakeSoftphoneHost host;

  final played = myCall('d1', {'can_play': true, 'customer_name': 'Asha Rao', 'contact_id': 'k-asha'});
  final second = myCall('d2', {'can_play': true, 'customer_name': 'Asha Rao', 'contact_id': 'k-asha'});
  final unrecorded = myCall('d3', {'can_play': false});

  setUp(() {
    api = FakeMyCallsApi()
      ..auto = (q) => q.contactId == null
          ? myCallsPage([played, unrecorded])
          : MyCallsPage(rows: [played, second], limit: myCallsPageSize, contact: ashaContact);
    missed = missedInStep();
    recordings = FakeRecordingsApi();
    engines = [];
    missedOpened = [];
    actions = FakeSoftphoneActions();
    host = FakeSoftphoneHost();
  });

  /// A station screen with a button that opens [open] over it, on duty on camp-1. With
  /// [realMissed], the Missed list's own sheet opens for real.
  Future<void> pumpOver(WidgetTester tester, void Function(BuildContext) open, {StationView? view, bool realMissed = false}) async {
    await setPhoneSize(tester);
    tester.view.physicalSize = const Size(1080, 4000);
    holder = NotifierProvider<st.ViewHolder, StationView?>(() => st.ViewHolder(view ?? st.station()));
    container = ProviderContainer.test(overrides: [
      ...myCallsOverrides(api, missed),
      stationViewProvider.overrideWith((ref) => ref.watch(holder)),
      stationSignalsProvider.overrideWith((ref) => ref.watch(testSignalsProvider)),
      softphoneAvailabilityProvider.overrideWithValue(st.softphoneOn),
      softphoneActionsProvider.overrideWithValue(actions),
      softphoneHostActionsProvider.overrideWithValue(host),
      softphoneViewProvider.overrideWithValue(const SoftphoneView()),
      myRecordingsApiProvider.overrideWithValue(recordings),
      recordingEngineFactoryProvider.overrideWithValue(() {
        final e = FakeRecordingEngine();
        recordingsEngineHook?.call(e);
        engines.add(e);
        return e;
      }),
      if (!realMissed) missedOnDutyOpenerProvider.overrideWithValue(missedOpened.add),
    ]);
    container.read(testSignalsProvider.notifier).set(const StationSignals(onDuty: true, campaignId: 'camp-1'));
    final router = GoRouter(
      initialLocation: Routes.station('camp-1'),
      routes: [
        GoRoute(
          path: Routes.stationPattern,
          builder: (context, s) => Scaffold(
            body: Column(
              children: [
                Text('at ${s.uri}'),
                Builder(
                  builder: (context) => TextButton(
                    key: const Key('open'),
                    onPressed: () => open(context),
                    child: const Text('open'),
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
    addTearDown(router.dispose);
    await tester.pumpWidget(UncontrolledProviderScope(
      container: container,
      child: MaterialApp.router(theme: buildTheme(activePalette, Brightness.dark), routerConfig: router),
    ));
    await tester.tap(find.byKey(const Key('open')));
    await tester.pumpAndSettle();
  }

  Future<void> setView(WidgetTester tester, StationView? v) async {
    container.read(holder.notifier).set(v);
    await tester.pumpAndSettle();
  }

  group('My calls over the station', () {
    final sheet = find.byKey(const Key('my-calls-on-duty-sheet'));

    testWidgets('the whole list, with its chips; the station stays underneath; Close closes it', (tester) async {
      await pumpOver(tester, showMyCallsOnDuty);
      expect(sheet, findsOneWidget);
      expect(find.text(MyCallsCopy.title), findsOneWidget);
      expect(find.byKey(const Key('calls-chips')), findsOneWidget);
      expect(find.byKey(const Key('my-call-type-d1')), findsOneWidget);
      expect(api.queries.first.contactId, isNull, reason: 'every call of the agent\'s');
      expect(find.text('at /home/station/camp-1'), findsOneWidget);
      await tester.tap(find.byKey(const Key('calls-sheet-close')));
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      expect(find.text('at /home/station/camp-1'), findsOneWidget);
    });

    testWidgets('a call reaching the agent closes it: the call takes the screen', (tester) async {
      await pumpOver(tester, showMyCallsOnDuty);
      await setView(tester, st.station(phase: AgentPhase.reserved, call: st.call()));
      expect(sheet, findsNothing);
    });

    testWidgets('a recording playing goes with it when a call arrives', (tester) async {
      await pumpOver(tester, showMyCallsOnDuty);
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      expect(engines.single.started, isTrue);
      await setView(tester, st.station(phase: AgentPhase.reserved, call: st.call()));
      expect(engines.single.disposed, isTrue);
    });

    testWidgets('its Missed calls list gives way to the Missed list\'s own sheet', (tester) async {
      await pumpOver(tester, showMyCallsOnDuty);
      await tester.tap(find.byKey(const Key('calls-chip-to_follow_up')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('calls-open-missed-list')).first);
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      expect(missedOpened, hasLength(1));
    });

    testWidgets('with the real Missed sheet: My calls is gone from under it, not stacked', (tester) async {
      missed.autoPage = missedPage([missed_('m1')]);
      await pumpOver(tester, showMyCallsOnDuty, realMissed: true);
      await tester.tap(find.byKey(const Key('calls-chip-to_follow_up')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('calls-open-missed-list')).first);
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 200));
      }
      expect(find.byKey(const Key('missed-on-duty-sheet')), findsOneWidget);
      expect(sheet, findsNothing);
      await tester.tap(find.byKey(const Key('missed-on-duty-close')));
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 200));
      }
      expect(find.byKey(const Key('missed-on-duty-sheet')), findsNothing);
      expect(sheet, findsNothing, reason: 'back on the station, not on My calls');
      expect(find.text('at /home/station/camp-1'), findsOneWidget);
    });

    testWidgets('Call back from To follow up closes it, switches to the soft phone, and stays on the station', (tester) async {
      api.auto = (q) => q.type == MyCallsTypeFilter.toFollowUp
          ? myCallsPage([missedRow('m1', {'phone': '+918765432109', 'phone_masked': false})])
          : myCallsPage([played]);
      missed.oneAnswer = missed_('m1');
      await pumpOver(tester, showMyCallsOnDuty);
      await tester.tap(find.byKey(const Key('calls-chip-to_follow_up')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('my-call-back-m1')));
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      expect(actions.calls, ['callBack']);
      expect(host.log, ['switch']);
      expect(find.text('at /home/station/camp-1'), findsOneWidget);
    });
  });

  group('one customer\'s calls (See calls, CL64)', () {
    final sheet = find.byKey(const Key('customer-calls-sheet'));
    void openAsha(BuildContext c) => unawaited(showCustomerCalls(c, asha));

    testWidgets('asks for that customer by id, titled by the server\'s name for them', (tester) async {
      await pumpOver(tester, openAsha);
      expect(sheet, findsOneWidget);
      expect(api.queries.first.toQuery()['contact_id'], 'k-asha');
      expect(find.text('Calls with Asha Rao'), findsOneWidget);
      expect(find.byKey(const Key('my-call-type-d1')), findsOneWidget);
      expect(find.byKey(const Key('my-call-type-d2')), findsOneWidget);
      // The agent's whole debt is no customer's: no badge on their list.
      expect(find.byKey(const Key('calls-follow-up-badge')), findsNothing);
    });

    testWidgets('To follow up offers no Missed calls list: that list is every missed call, not theirs', (tester) async {
      await pumpOver(tester, openAsha);
      await tester.tap(find.byKey(const Key('calls-chip-to_follow_up')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('calls-open-missed-list')), findsNothing);
    });

    testWidgets('a call reaching the agent closes it, as the on-duty sheet does', (tester) async {
      await pumpOver(tester, openAsha);
      expect(sheet, findsOneWidget);
      await setView(tester, st.station(phase: AgentPhase.reserved, call: st.call()));
      expect(sheet, findsNothing);
    });

    testWidgets('a masked customer with no name is titled by the number as it arrived', (tester) async {
      api.auto = (q) => MyCallsPage(
            rows: const [],
            limit: myCallsPageSize,
            contact: const MyCallsContact(contactId: 'k-asha', campaignId: 'camp-1', phone: '97••• ••004', phoneMasked: true),
          );
      await pumpOver(tester, openAsha);
      expect(find.text('Calls with 97••• ••004'), findsOneWidget);
      expect(find.text('No calls with this customer yet'), findsOneWidget);
    });

    testWidgets('every chip and page keeps the customer', (tester) async {
      api.auto = (q) => MyCallsPage(
            rows: [played],
            nextCursor: q.cursor == null ? 'next' : null,
            limit: myCallsPageSize,
            contact: ashaContact,
          );
      await pumpOver(tester, openAsha);
      await tester.tap(find.byKey(const Key('calls-chip-dialler')));
      await tester.pumpAndSettle();
      expect(api.queries.map((q) => q.contactId).toSet(), {'k-asha'});
      expect(api.queries.any((q) => q.cursor != null), isTrue, reason: 'the next page was read too');
      expect(api.queries.where((q) => q.includeCounts), isEmpty,
          reason: 'the counts are every call the agent owes, not this customer\'s, and the sheet shows none');
    });

    testWidgets('the customer leaving the agent\'s list between pages: the rows shown go too', (tester) async {
      api.auto = (q) {
        if (q.cursor != null) {
          throw const ApiHttpError(
              status: 404, code: 'contact_not_found', message: 'This customer is not in your list.', body: {}, requestId: null);
        }
        return MyCallsPage(rows: [played], nextCursor: 'next', limit: myCallsPageSize, contact: ashaContact);
      };
      await pumpOver(tester, openAsha);
      await tester.pumpAndSettle();
      expect(api.queries.any((q) => q.cursor != null), isTrue);
      expect(find.byKey(const Key('calls-customer-refused')), findsOneWidget);
      expect(find.byKey(const Key('my-call-type-d1')), findsNothing);
    });

    for (final (what, refusal) in [
      (
        'no longer theirs (404)',
        const ApiHttpError(status: 404, code: 'contact_not_found', message: 'This customer is not in your list.', body: {}, requestId: null),
      ),
      (
        'an id the server would not read (400 on contact_id)',
        const ApiHttpError(
          status: 400,
          code: 'validation_error',
          message: 'Invalid query',
          body: {
            'details': [
              {'param': 'contact_id', 'message': 'Choose a customer from My customers.'},
            ],
          },
          requestId: null,
        ),
      ),
    ]) {
      testWidgets('a customer $what: says so, with no chips and no retry', (tester) async {
        api.auto = null;
        await pumpOver(tester, openAsha);
        api.fail(0, refusal);
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('calls-customer-refused')), findsOneWidget);
        expect(find.text(MyCallsCopy.customerNotYours), findsOneWidget);
        expect(find.byKey(const Key('calls-chips')), findsNothing);
        expect(find.text('Try again'), findsNothing);
      });
    }

    testWidgets('the whole My calls is not touched by it', (tester) async {
      await pumpOver(tester, openAsha);
      final whole = container.read(myCallsControllerProvider);
      expect(whole.rows, isEmpty, reason: 'nothing asked for the tab\'s list');
      expect(api.queries.every((q) => q.contactId == 'k-asha'), isTrue);
    });
  });

  group('Play (CL62)', () {
    void openAsha(BuildContext c) => unawaited(showCustomerCalls(c, asha));

    testWidgets('only where the row says the agent may play it', (tester) async {
      await pumpOver(tester, showMyCallsOnDuty);
      expect(find.byKey(const Key('my-call-play-d1')), findsOneWidget);
      expect(find.byKey(const Key('my-call-play-d3')), findsNothing);
    });

    testWidgets('fetched on the press through the agent\'s own route, then played at once', (tester) async {
      await pumpOver(tester, openAsha);
      expect(recordings.fetched, isEmpty, reason: 'nothing is fetched until Play is pressed');
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      expect(recordings.fetched, [(CallLogType.dialler, 'd1')]);
      expect(MyRecordingsApi.path(CallLogType.dialler, 'd1'), '/proxy/agency/my-recordings/dialler/d1');
      expect(MyRecordingsApi.path(CallLogType.softPhone, 's 1'), '/proxy/agency/my-recordings/soft_phone/s%201');
      final engine = engines.single;
      expect(engine.started, isTrue);
      expect(engine.mimeType, 'audio/mpeg', reason: 'the content-type without its parameters');
      expect(find.byKey(const Key('my-call-player-d1')), findsOneWidget);
      engine.emit(playing: true, duration: const Duration(minutes: 3, seconds: 34), position: const Duration(seconds: 42));
      await tester.pump(); // the events land
      await tester.pump(); // and are drawn
      expect(tester.widget<Text>(find.byKey(const Key('my-call-play-time-d1'))).data, '0:42 / 3:34');
      await tester.tap(find.byKey(const Key('my-call-play-toggle-d1')));
      await tester.pump();
      expect(engine.log, contains('pause'));
    });

    testWidgets('one at a time: starting another pauses the first', (tester) async {
      await pumpOver(tester, openAsha);
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      engines.first.emit(playing: true);
      await tester.pump();
      await tester.pump();
      await tester.tap(find.byKey(const Key('my-call-play-d2')));
      await tester.pumpAndSettle();
      expect(engines.first.log, contains('pause'));
      expect(engines.last.started, isTrue);
    });

    for (final (code, status, words) in [
      ('recording_not_allowed', 403, RecordingCopy.notAllowed),
      ('no_recording', 404, RecordingCopy.notRecorded),
      ('capability_disabled', 403, RecordingCopy.recordingOff),
      ('call_purged', 404, RecordingCopy.gone),
      ('recording_unavailable', 404, RecordingCopy.cannotPlayHere),
      (null, 404, RecordingCopy.notRecorded),
      // No membership any more: the console's "could not be loaded", not "not allowed".
      (null, 403, RecordingCopy.failed),
    ]) {
      testWidgets('refused $status ${code ?? 'with no code'}: says why in place, and Play stays', (tester) async {
        recordings.refusal = ApiHttpError(status: status, code: code, message: 'x', body: const {}, requestId: null);
        await pumpOver(tester, openAsha);
        await tester.tap(find.byKey(const Key('my-call-play-d1')));
        await tester.pumpAndSettle();
        expect(tester.widget<Text>(find.byKey(const Key('my-call-play-error-d1'))).data, words);
        expect(find.byKey(const Key('my-call-play-d1')), findsOneWidget);
        expect(engines, isEmpty);
      });
    }

    test('offline is the connection\'s words; anything else, try again', () {
      expect(RecordingCopy.refusal(const ApiNetworkError('x')), const ApiNetworkError('x').userMessage);
      expect(RecordingCopy.refusal(const ApiHttpError(status: 500, code: null, message: '', body: {}, requestId: null)),
          RecordingCopy.failed);
    });

    Future<FakeRecordingEngine> playD1(WidgetTester tester) async {
      await pumpOver(tester, openAsha);
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      final engine = engines.single;
      engine.emit(playing: true);
      await tester.pump();
      await tester.pump();
      return engine;
    }

    testWidgets('the app going to the background pauses it', (tester) async {
      addTearDown(() => tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));
      final engine = await playD1(tester);
      expect(engine.log, isNot(contains('pause')));
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      expect(engine.log, contains('pause'));
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(engine.log.where((l) => l == 'resume'), isEmpty, reason: 'the agent resumes it, not the app');
    });

    testWidgets('the player stopping by itself (another app took the sound) shows Resume', (tester) async {
      final engine = await playD1(tester);
      engine.emit(playing: false);
      await tester.pump();
      await tester.pump();
      expect(find.byTooltip(RecordingCopy.resume), findsOneWidget);
      await tester.tap(find.byKey(const Key('my-call-play-toggle-d1')));
      await tester.pump();
      expect(engine.log, contains('resume'));
    });

    testWidgets('an error from the player mid-play says it cannot play, and Play comes back', (tester) async {
      final engine = await playD1(tester);
      engine.fail();
      await tester.pumpAndSettle();
      expect(find.text(RecordingCopy.cannotPlay), findsOneWidget);
      expect(engine.disposed, isTrue);
      expect(find.byKey(const Key('my-call-play-d1')), findsOneWidget);
    });

    testWidgets('pressed, then the app went to the background before it landed: loaded, not played', (tester) async {
      addTearDown(() => tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));
      recordings.gate = Completer<void>();
      await pumpOver(tester, openAsha);
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pump();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      recordings.gate!.complete();
      await tester.pump();
      await tester.pump();
      expect(engines.single.log, ['load'], reason: 'nothing sounds in the background');
      expect(container.read(playingRecordingProvider), isNull);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(engines.single.log, ['load'], reason: 'the agent presses play; the app does not');
      expect(find.byTooltip(RecordingCopy.resume), findsOneWidget);
    });

    testWidgets('a player that read as paused (a brief focus loss) is paused for real when the app goes', (tester) async {
      addTearDown(() => tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));
      final engine = await playD1(tester);
      engine.emit(playing: false);
      await tester.pump();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();
      expect(engine.log, contains('pause'), reason: 'the plugin would start again by itself when focus comes back');
    });

    testWidgets('a player that could not be released still says it cannot play', (tester) async {
      await pumpOver(tester, openAsha);
      FakeRecordingEngine.failNext = true;
      addTearDown(() => FakeRecordingEngine.failNext = false);
      recordingsEngineHook = (e) => e.disposeThrows = true;
      addTearDown(() => recordingsEngineHook = null);
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      expect(find.text(RecordingCopy.cannotPlay), findsOneWidget);
      expect(find.byKey(const Key('my-call-play-d1')), findsOneWidget);
    });

    testWidgets('a recording the phone cannot play says so', (tester) async {
      await pumpOver(tester, openAsha);
      FakeRecordingEngine.failNext = true;
      addTearDown(() => FakeRecordingEngine.failNext = false);
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      expect(find.text(RecordingCopy.cannotPlay), findsOneWidget);
      expect(engines.single.disposed, isTrue);
    });
  });
}

InboundMissedCall missed_(String id) => InboundMissedCall.fromJson(missedJson(id));

/// Changes each fake engine as it is made.
void Function(FakeRecordingEngine engine)? recordingsEngineHook;
