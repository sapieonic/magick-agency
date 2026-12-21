import 'dart:async';
import 'dart:typed_data';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:magick_agency_agent/core/api/api_client.dart' show ApiBytes;
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/features/calls/my_calls_controller.dart';
import 'package:magick_agency_agent/features/calls/recordings.dart';

import '../missed/support.dart';

export '../missed/support.dart';

/// Test doubles for My calls.

/// One row of `GET /proxy/agency/my-calls` as the server sends it: a dialler
/// call that connected, on a campaign that shows numbers; [over] replaces fields.
Map<String, Object?> myCallJson(String id, [Map<String, Object?> over = const {}]) => {
      'type': 'dialler',
      'id': id,
      'created_at': '2026-10-14T04:40:00.000Z',
      'campaign_id': 'camp-1',
      'campaign_name': 'Diwali EMI Collections',
      'contact_id': 'k-$id',
      'customer_name': 'Anjali Verma',
      'phone': '+919840010001',
      'phone_masked': false,
      'state': 'ended',
      'outcome': 'connected',
      'disposition_code': 'call_later',
      'disposition_label': 'Call later',
      'auto_disposition_code': null,
      'callback_at': null,
      'promise_date': null,
      'promise_amount': null,
      'talk_seconds': 182,
      'notes': null,
      'attempt_number': 1,
      'redial': false,
      'dialed_at': '2026-10-14T04:40:02.000Z',
      'requires_disposition': false,
      'callback_of': null,
      'wait_seconds': null,
      'queued': false,
      'voicemail_seconds': null,
      'follow_up': null,
      'called_back': null,
      ...over,
    };

MyCallRow myCall(String id, [Map<String, Object?> over = const {}]) => MyCallRow.fromJson(myCallJson(id, over));

/// A missed call still to follow up, on a campaign that hides numbers.
MyCallRow missedRow(String id, [Map<String, Object?> over = const {}]) => myCall(id, {
      'type': 'inbound',
      'customer_name': null,
      'contact_id': null,
      'campaign_id': 'camp-2',
      'campaign_name': 'General enquiries',
      'phone': '98••• ••730',
      'phone_masked': true,
      'outcome': 'overflow',
      'disposition_code': null,
      'disposition_label': null,
      'talk_seconds': null,
      'attempt_number': null,
      'dialed_at': null,
      'wait_seconds': 100,
      'queued': true,
      'follow_up': {'status': 'open', 'reason': 'overflow', 'closed_cause': null, 'handled_reason': null},
      ...over,
    });

MyCallbackDue callbackDue(String contact, DateTime dueAt, {String? name = 'Anjali Verma'}) => MyCallbackDue(
      contactId: contact,
      campaignId: 'camp-1',
      campaignName: 'Diwali EMI Collections',
      customerName: name,
      dueAt: dueAt,
      overdue: dueAt.isBefore(fixedNow),
    );

MyCallsPage myCallsPage(
  List<MyCallRow> rows, {
  String? next,
  MyCallsCounts? counts = const MyCallsCounts(toFollowUp: 0, missedOpen: 0, callbacksDue: 0),
  List<MyCallbackDue>? callbacks,
}) =>
    MyCallsPage(rows: rows, nextCursor: next, limit: myCallsPageSize, counts: counts, callbacksDue: callbacks);

/// A scripted `/my-calls`: every request waits until the test answers it,
/// unless [auto] answers by chip.
class FakeMyCallsApi implements MyCallsApi {
  final List<MyCallsQuery> queries = [];
  final List<Completer<MyCallsPage>> pending = [];

  /// When set, every request answers at once with what it returns.
  MyCallsPage Function(MyCallsQuery query)? auto;

  @override
  Future<MyCallsPage> myCalls(MyCallsQuery query) {
    queries.add(query);
    final answer = auto;
    if (answer != null) return Future.value(answer(query));
    final c = Completer<MyCallsPage>();
    pending.add(c);
    return c.future;
  }

  Map<String, String> q(int i) => queries[i].toQuery();

  void answer(int i, MyCallsPage p) => pending[i].complete(p);

  void fail(int i, [ApiError e = const ApiNetworkError('offline')]) => pending[i].completeError(e);
}

/// My calls' providers over [api], with the Missed list's over [missed].
List<Override> myCallsOverrides(FakeMyCallsApi api, FakeMissedCallsApi missed, {bool inboundOn = true}) => [
      ...missedOverrides(missed, inboundOn: inboundOn),
      myCallsApiProvider.overrideWithValue(api),
    ];

/// A Missed list whose badge starts at none, as [myCallsPage]'s counts do.
/// My calls reads what is owed again whenever the badge moves to a number its
/// own counts do not hold (`MyCallsController.missedCountChanged`); a test
/// that is not about that starts with the two in step, so it sees no extra read.
FakeMissedCallsApi missedInStep() => FakeMissedCallsApi()..countAnswer = countOf(0, hasRows: true);

/// `GET /proxy/agency/my-recordings/...`: three bytes of audio, or [refusal].
class FakeRecordingsApi implements MyRecordingsApi {
  final List<(CallLogType, String)> fetched = [];
  ApiError? refusal;

  /// When set, a fetch waits for it.
  Completer<void>? gate;

  @override
  Future<ApiBytes> fetch(CallLogType type, String callId) async {
    fetched.add((type, callId));
    await gate?.future;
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

  /// Whether start was asked to play, not only to load.
  bool? startedPlaying;

  /// The plugin cannot release a player that never came up.
  bool disposeThrows = false;

  /// A native error: the plugin's event stream, surfacing on duration and completion.
  void fail() => _duration.addError(Exception('decoder'));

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
  Future<void> start(Uint8List bytes, {String? mimeType, bool play = true}) async {
    if (failNext) throw Exception('unsupported');
    started = true;
    startedPlaying = play;
    this.mimeType = mimeType;
    log.add(play ? 'start' : 'load');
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
    if (disposeThrows) throw StateError('never created');
  }
}
