import 'dart:async';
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
/// carrier's file ever reaches the app. The bytes are held in memory while the
/// card shows its player (on Android they are played from memory; the
/// plugin writes iOS's copy to the app's temporary folder) and dropped with it.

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
  /// call) as not recorded; offline, a timeout or anything else, as the
  /// connection's or [failed].
  static String refusal(Object error) {
    if (error is ApiHttpError) {
      final byCode = error.code == null ? null : _byCode[error.code];
      if (byCode != null) return byCode;
      if (error.status == 404) return notRecorded;
      if (error.status == 403) return notAllowed;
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

  /// Loads [bytes] and plays them from the start.
  Future<void> start(Uint8List bytes, {String? mimeType});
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
/// So it asks for media audio focus (`AUDIOFOCUS_GAIN`) when it plays. On
/// duty, the station's prepared session holds focus: it is told of a lasting
/// loss and holds "another app" as its interruption (shown only on a call)
/// until its engine starts for the next call and asks for focus again. A call
/// reaching the agent closes the list the player is on, which disposes it. Not
/// yet checked on a phone, nor whether a phone in communication mode plays it
/// on the earpiece (`docs/mobile.md` "Not verified yet").
///
/// The plugin pauses natively when it loses focus (the station's session
/// asking for it back) and tells Dart nothing; its state still says playing.
/// [playing] therefore also reads a position that has stopped moving for
/// [stalledAfter] as paused, so the card never shows Pause over silence.
class AudioplayersRecordingEngine implements RecordingEngine {
  AudioplayersRecordingEngine() {
    _subs
      ..add(_player.onPlayerStateChanged.listen((s) {
        _reported = s == PlayerState.playing;
        _lastMove = DateTime.now();
        _emit(_reported);
      }, onError: _playing.addError))
      ..add(_player.onPositionChanged.listen((d) {
        if (d != _lastPosition) {
          _lastPosition = d;
          _lastMove = DateTime.now();
          if (_reported) _emit(true);
        }
      }, onError: (Object _) {}));
    _watch = Timer.periodic(const Duration(milliseconds: 500), (_) {
      if (_reported && DateTime.now().difference(_lastMove) > stalledAfter) _emit(false);
    });
  }

  /// How long a playing position may stand still before it reads as paused.
  static const stalledAfter = Duration(milliseconds: 1500);

  final AudioPlayer _player = AudioPlayer();
  final _playing = StreamController<bool>.broadcast();
  final List<StreamSubscription<Object?>> _subs = [];
  late final Timer _watch;
  bool _reported = false;
  bool? _said;
  Duration? _lastPosition;
  DateTime _lastMove = DateTime.now();

  void _emit(bool playing) {
    if (_said == playing) return;
    _said = playing;
    _playing.add(playing);
  }

  @override
  Stream<bool> get playing => _playing.stream;

  @override
  Stream<Duration> get position => _player.onPositionChanged;

  @override
  Stream<Duration> get duration => _player.onDurationChanged;

  @override
  Stream<void> get completed => _player.onPlayerComplete;

  @override
  Future<void> start(Uint8List bytes, {String? mimeType}) async {
    // Kept after the end, so Play plays it again without another fetch.
    await _player.setReleaseMode(ReleaseMode.stop);
    await _player.play(BytesSource(bytes, mimeType: mimeType));
  }

  @override
  Future<void> resume() {
    _lastMove = DateTime.now();
    _said = null; // a resume after a silent native pause is news even if the state never moved
    return _player.resume();
  }

  @override
  Future<void> pause() => _player.pause();

  @override
  Future<void> seek(Duration to) => _player.seek(to);

  @override
  Future<void> dispose() async {
    _watch.cancel();
    for (final s in _subs) {
      await s.cancel();
    }
    await _playing.close();
    await _player.dispose();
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
    if (identical(state, owner)) state = null;
  }
}

final playingRecordingProvider = NotifierProvider<PlayingRecording, Object?>(PlayingRecording.new);
