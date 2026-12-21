import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:agency_wire/agency_wire.dart';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/providers.dart';
import '../../core/api/api_client.dart';
import '../../core/api/api_error.dart';

/// Playing one of the agent's own calls' recordings (CL62, `decisions.md`
/// AV6), on My calls and on one customer's calls.
///
/// The row's `can_play` is only a hint. The recording is fetched on the press
/// through the agent's own route, `GET /proxy/agency/my-recordings/:type/:id`,
/// which judges every play again (the campaign's "Playing recordings", the
/// call was recorded, the account allows recording), writes one audit row and
/// streams the bytes through the authenticated proxy: no link to the
/// carrier's file ever reaches the app. The bytes are held while the card
/// holds its player and dropped with it: on Android they are played from
/// memory; on iOS from a file of their own in the app's temporary folder,
/// deleted with the player (the plugin's own copy for bytes is never deleted,
/// and is named by a short hash that two recordings can share).

/// The route's refusals, in the console's words (`api/myRecordings.ts`).
abstract final class RecordingCopy {
  static const play = 'Play recording';
  static const loading = 'Loading…';
  static const pause = 'Pause recording';
  static const resume = 'Play recording';
  static const seek = 'Recording position';

  static const notAllowed = 'Your supervisor has not allowed you to play this recording.';
  static const recordingOff = 'Recording is turned off for this account.';
  static const gone = 'This recording is no longer available.';
  static const notRecorded = 'This recording is not ready, or the call was not recorded.';
  static const neverPlaced = 'This call was not placed, so it has no recording.';
  static const cannotPlayHere = 'This recording cannot be played here. Ask your supervisor.';
  static const failed = 'The recording could not be loaded. Try again.';
  static const cannotPlay = 'This recording could not be played on this phone.';

  static const _byCode = <String, String>{
    'recording_not_allowed': notAllowed,
    'call_purged': gone,
    'call_not_found': gone,
    'capability_disabled': recordingOff,
    'no_recording': notRecorded,
    'call_never_placed': neverPlaced,
    'recording_unavailable': cannotPlayHere,
  };

  /// Why a recording cannot be had: the route's code in its own words; a 404
  /// with no code of ours (an older server's proxy: no recording for this
  /// call) as not recorded; offline, a timeout or anything else (a 403 with no
  /// code too: the membership checks, not the recording's rule), as the
  /// connection's or [failed], as the console says them.
  static String refusal(Object error) {
    if (error is ApiHttpError) {
      final byCode = error.code == null ? null : _byCode[error.code];
      if (byCode != null) return byCode;
      if (error.status == 404) return notRecorded;
      return failed;
    }
    if (error is ApiNetworkError) return error.userMessage;
    return failed;
  }
}

/// `GET /proxy/agency/my-recordings/:callType/:callId`.
class MyRecordingsApi {
  MyRecordingsApi(this._api);

  final ApiClient _api;

  /// A recording can be several megabytes on a slow phone network.
  static const timeout = Duration(seconds: 60);

  static String path(CallLogType type, String callId) =>
      '/proxy/agency/my-recordings/${type.wire}/${Uri.encodeComponent(callId)}';

  Future<ApiBytes> fetch(CallLogType type, String callId) => _api.getBytes(path(type, callId), timeout: timeout);
}

final myRecordingsApiProvider = Provider<MyRecordingsApi>((ref) => MyRecordingsApi(ref.watch(apiClientProvider)));

/// Plays one recording: a seam over the audio plugin, so the player's widget
/// is tested without a platform.
abstract interface class RecordingEngine {
  /// Playing (true) or not (paused, stopped, finished).
  Stream<bool> get playing;
  Stream<Duration> get position;
  Stream<Duration> get duration;

  /// Played to its end.
  Stream<void> get completed;

  /// Loads [bytes] and, with [play], plays them from the start.
  Future<void> start(Uint8List bytes, {String? mimeType, bool play = true});
  Future<void> resume();
  Future<void> pause();
  Future<void> seek(Duration to);
  Future<void> dispose();
}

/// The app's [RecordingEngine]: `audioplayers`, with its default audio
/// context. It is never given one of ours: setting a context sets Android's
/// audio mode and speakerphone for the whole phone, which belong to the
/// station's call audio (`agent_audio`).
///
/// So it asks for media audio focus (`AUDIOFOCUS_GAIN`) when it plays, and
/// holds that request until it is stopped or released (a pause keeps it). On
/// duty, the station's prepared session holds focus: it is told of a lasting
/// loss and holds "another app" as its interruption (shown only on a call)
/// until its engine starts for the next call and asks for focus again. Not yet
/// checked on a phone, nor whether a phone in communication mode plays it on
/// the earpiece (`docs/mobile.md` "Not verified yet").
///
/// The plugin pauses natively when it loses focus and tells Dart nothing; its
/// state still says playing. [playing] therefore also reads a position that
/// has stopped moving as paused ([StallWatch]), so the card never shows Pause
/// over silence. After a brief loss the plugin starts again by itself when
/// focus comes back; the moving position reads as playing again.
class AudioplayersRecordingEngine implements RecordingEngine {
  AudioplayersRecordingEngine() {
    _subs
      ..add(_player.onPlayerStateChanged.listen((s) => _watch.reported(s == PlayerState.playing), onError: _watch.addError))
      ..add(_player.onPositionChanged.listen(_watch.moved, onError: (Object _) {}));
  }

  final AudioPlayer _player = AudioPlayer();
  final StallWatch _watch = StallWatch();
  final List<StreamSubscription<Object?>> _subs = [];

  /// iOS's copy of the bytes, deleted with the player.
  Directory? _file;

  @override
  Stream<bool> get playing => _watch.playing;

  @override
  Stream<Duration> get position => _player.onPositionChanged;

  @override
  Stream<Duration> get duration => _player.onDurationChanged;

  @override
  Stream<void> get completed => _player.onPlayerComplete;

  @override
  Future<void> start(Uint8List bytes, {String? mimeType, bool play = true}) async {
    // Kept after the end, so Play plays it again without another fetch.
    await _player.setReleaseMode(ReleaseMode.stop);
    if (Platform.isIOS) {
      final dir = _file = await Directory.systemTemp.createTemp('recording-');
      final file = File('${dir.path}/recording');
      await file.writeAsBytes(bytes, flush: true);
      await _player.setSource(DeviceFileSource(file.path, mimeType: mimeType));
    } else {
      await _player.setSource(BytesSource(bytes, mimeType: mimeType));
    }
    if (play) await _player.resume();
  }

  @override
  Future<void> resume() async {
    // Paused silently by a focus loss, the plugin still thinks it plays and
    // would skip a plain resume: pause it first, for real.
    if (_watch.stalled) await _player.pause();
    _watch.resumed();
    await _player.resume();
  }

  @override
  Future<void> pause() => _player.pause();

  @override
  Future<void> seek(Duration to) => _player.seek(to);

  @override
  Future<void> dispose() async {
    for (final s in _subs) {
      await s.cancel();
    }
    _watch.dispose();
    try {
      await _player.dispose();
    } on Object {
      // A player that never came up has nothing to release.
    }
    final file = _file;
    if (file != null) {
      try {
        await file.delete(recursive: true);
      } on FileSystemException {
        // Gone already: the system empties its temporary folder too.
      }
    }
  }
}

/// Playing, as the plugin says it and as its position shows it: a position
/// that has not moved for [stalledAfter] ticks of [tick] while the plugin
/// says playing reads as paused, and moving again as playing. The ticks run
/// only while the plugin says playing. No clock: a count of ticks, so a test
/// drives it with fake time.
class StallWatch {
  StallWatch({this.tick = const Duration(milliseconds: 500), this.stalledAfter = 3});

  final Duration tick;

  /// Ticks without a move before playing reads as paused (1.5 s by default).
  final int stalledAfter;

  final _out = StreamController<bool>.broadcast();
  Timer? _timer;
  bool _reported = false;
  bool? _said;
  int _still = 0;
  Duration? _last;

  Stream<bool> get playing => _out.stream;

  /// The plugin says playing, but the position has stood still.
  bool get stalled => _reported && _said == false;

  /// The plugin's state: playing or not.
  void reported(bool playing) {
    _reported = playing;
    _still = 0;
    _timer?.cancel();
    _timer = playing ? Timer.periodic(tick, (_) => _onTick()) : null;
    _emit(playing);
  }

  /// A position from the plugin; the same one again (it repeats it while
  /// stalled) is not a move.
  void moved(Duration at) {
    if (at == _last) return;
    _last = at;
    _still = 0;
    if (_reported) _emit(true);
  }

  /// The agent pressed play: news even if the plugin's state never moved.
  void resumed() {
    _still = 0;
    _said = null;
  }

  void addError(Object error) => _out.addError(error);

  void _onTick() {
    if (++_still >= stalledAfter) _emit(false);
  }

  void _emit(bool playing) {
    if (_said == playing) return;
    _said = playing;
    _out.add(playing);
  }

  void dispose() {
    _timer?.cancel();
    _timer = null;
    unawaited(_out.close());
  }
}

/// Makes a [RecordingEngine] for each player. Overridden in tests.
final recordingEngineFactoryProvider = Provider<RecordingEngine Function()>((ref) => AudioplayersRecordingEngine.new);

/// The player playing now, so recordings play one at a time across every
/// list on screen: starting another pauses this one. By the player itself,
/// not the call: the same call can have a player in the tab and in a sheet.
/// Null: none.
class PlayingRecording extends Notifier<Object?> {
  @override
  Object? build() => null;

  void claim(Object owner) => state = owner;

  void release(Object owner) {
    // A player's last release comes a microtask after it is gone, by then maybe after this.
    if (!ref.mounted) return;
    if (identical(state, owner)) state = null;
  }
}

final playingRecordingProvider = NotifierProvider<PlayingRecording, Object?>(PlayingRecording.new);
