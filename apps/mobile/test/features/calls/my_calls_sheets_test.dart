import 'dart:async';
import 'dart:typed_data';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/core/api/api_client.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/softphone/softphone_view.dart';
import 'package:magick_agency_agent/core/station/station_signals.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/calls/my_calls_controller.dart';
import 'package:magick_agency_agent/features/calls/my_calls_copy.dart';
import 'package:magick_agency_agent/features/calls/my_calls_sheets.dart';
import 'package:magick_agency_agent/features/calls/recordings.dart';
import 'package:magick_agency_agent/features/missed/missed_on_duty.dart';

import '../../core/auth/support/harness.dart' show testSignalsProvider;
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
  });

  /// A station screen with a button that opens [open] over it, on duty on camp-1.
  Future<void> pumpOver(WidgetTester tester, void Function(BuildContext) open, {StationView? view}) async {
    await setPhoneSize(tester);
    tester.view.physicalSize = const Size(1080, 4000);
    holder = NotifierProvider<st.ViewHolder, StationView?>(() => st.ViewHolder(view ?? st.station()));
    container = ProviderContainer.test(overrides: [
      ...myCallsOverrides(api, missed),
      stationViewProvider.overrideWith((ref) => ref.watch(holder)),
      stationSignalsProvider.overrideWith((ref) => ref.watch(testSignalsProvider)),
      softphoneAvailabilityProvider.overrideWithValue(st.softphoneOn),
      softphoneActionsProvider.overrideWithValue(FakeSoftphoneActions()),
      softphoneViewProvider.overrideWithValue(const SoftphoneView()),
      myRecordingsApiProvider.overrideWithValue(recordings),
      recordingEngineFactoryProvider.overrideWithValue(() {
        final e = FakeRecordingEngine();
        engines.add(e);
        return e;
      }),
      missedOnDutyOpenerProvider.overrideWithValue(missedOpened.add),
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
    ]) {
      testWidgets('refused ${code ?? 'with no code'}: says why in place, and Play stays', (tester) async {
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

class FakeRecordingsApi implements MyRecordingsApi {
  final List<(CallLogType, String)> fetched = [];
  ApiError? refusal;

  @override
  Future<ApiBytes> fetch(CallLogType type, String callId) async {
    fetched.add((type, callId));
    final r = refusal;
    if (r != null) throw r;
    return ApiBytes(Uint8List.fromList([1, 2, 3]), contentType: 'audio/mpeg; charset=binary');
  }
}

class FakeRecordingEngine implements RecordingEngine {
  static bool failNext = false;

  final _playing = StreamController<bool>.broadcast();
  final _position = StreamController<Duration>.broadcast();
  final _duration = StreamController<Duration>.broadcast();
  final _completed = StreamController<void>.broadcast();
  final List<String> log = [];
  bool started = false;
  bool disposed = false;
  String? mimeType;

  void fail() => _position.addError(Exception('decoder'));

  void emit({bool? playing, Duration? duration, Duration? position}) {
    if (playing != null) _playing.add(playing);
    if (duration != null) _duration.add(duration);
    if (position != null) _position.add(position);
  }

  @override
  Stream<bool> get playing => _playing.stream;

  @override
  Stream<Duration> get position => _position.stream;

  @override
  Stream<Duration> get duration => _duration.stream;

  @override
  Stream<void> get completed => _completed.stream;

  @override
  Future<void> start(Uint8List bytes, {String? mimeType}) async {
    if (failNext) throw Exception('unsupported');
    started = true;
    this.mimeType = mimeType;
    log.add('start');
  }

  @override
  Future<void> resume() async => log.add('resume');

  @override
  Future<void> pause() async => log.add('pause');

  @override
  Future<void> seek(Duration to) async => log.add('seek $to');

  @override
  Future<void> dispose() async {
    disposed = true;
    await _playing.close();
    await _position.close();
    await _duration.close();
    await _completed.close();
  }
}
