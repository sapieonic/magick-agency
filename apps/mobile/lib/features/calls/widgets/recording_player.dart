import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/theme/tokens.dart';
import '../../../core/api/api_client.dart' show ApiBytes;
import '../../../core/api/api_error.dart' show ApiUnauthorized;
import '../../../core/auth/app_gate.dart' show appGateProvider;
import '../../station/logic/format.dart' show formatClock;
import '../recordings.dart';

enum _Stage { idle, loading, ready, unavailable }

/// A call's **Play recording** on its card (CL62): fetched on the press
/// (the route judges again and logs the play), then played at once, with
/// pause, a position bar and the time. Loading, and why it cannot play, are
/// said in place. One recording plays at a time across the list
/// ([playingRecordingProvider]). The bytes and the player go with the card.
class RecordingPlayer extends ConsumerStatefulWidget {
  const RecordingPlayer({super.key, required this.row});

  final MyCallRow row;

  @override
  ConsumerState<RecordingPlayer> createState() => _RecordingPlayerState();
}

class _RecordingPlayerState extends ConsumerState<RecordingPlayer> {
  _Stage _stage = _Stage.idle;
  String? _error;
  RecordingEngine? _engine;
  final List<StreamSubscription<Object?>> _subs = [];
  bool _playing = false;
  late final PlayingRecording _mark;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;

  String get _key => recordingKey(widget.row);
  String get _id => widget.row.id;

  @override
  void initState() {
    super.initState();
    // Read while the widget is alive: dispose uses it.
    _mark = ref.read(playingRecordingProvider.notifier);
    // Another recording started: this one pauses.
    ref.listenManual<String?>(playingRecordingProvider, (_, playing) {
      if (playing != _key && _playing) unawaited(_engine?.pause());
    });
  }

  Future<void> _load() async {
    if (_stage == _Stage.loading) return;
    setState(() {
      _stage = _Stage.loading;
      _error = null;
    });
    // The press claims the list's mark at once, so any other recording pauses.
    _mark.claim(_key);
    final ApiBytes recording;
    try {
      recording = await ref.read(myRecordingsApiProvider).fetch(widget.row.type, _id);
    } on Exception catch (e) {
      if (!mounted) return;
      // A 401 is the end of the sign-in, as anywhere (the gate keeps it through a live call).
      if (e is ApiUnauthorized) ref.read(appGateProvider.notifier).reportError(e);
      _fail(RecordingCopy.refusal(e));
      return;
    }
    if (!mounted) return;
    final engine = ref.read(recordingEngineFactoryProvider)();
    _engine = engine;
    _subs
      ..add(engine.playing.listen((p) {
        if (!mounted) return;
        setState(() => _playing = p);
        if (p) _mark.claim(_key);
      }))
      ..add(engine.position.listen((d) {
        if (mounted) setState(() => _position = d);
      }))
      ..add(engine.duration.listen((d) {
        if (mounted) setState(() => _duration = d);
      }))
      ..add(engine.completed.listen((_) {
        if (!mounted) return;
        setState(() {
          _playing = false;
          _position = Duration.zero;
        });
        _mark.release(_key);
      }));
    setState(() => _stage = _Stage.ready);
    try {
      await engine.start(recording.bytes, mimeType: _mimeType(recording.contentType));
    } on Object {
      if (!mounted) return;
      await _drop();
      _fail(RecordingCopy.cannotPlay);
    }
  }

  void _fail(String message) {
    _mark.release(_key);
    setState(() {
      _stage = _Stage.unavailable;
      _error = message;
    });
  }

  /// `audio/mpeg; charset=…` → `audio/mpeg`; anything not audio is no hint.
  static String? _mimeType(String? contentType) {
    final type = contentType?.split(';').first.trim().toLowerCase();
    return type != null && type.startsWith('audio/') ? type : null;
  }

  Future<void> _toggle() async {
    final engine = _engine;
    if (engine == null) return;
    if (_playing) {
      await engine.pause();
      _mark.release(_key);
    } else {
      _mark.claim(_key);
      await engine.resume();
    }
  }

  Future<void> _drop() async {
    for (final s in _subs) {
      unawaited(s.cancel());
    }
    _subs.clear();
    final engine = _engine;
    _engine = null;
    _playing = false;
    if (engine != null) await engine.dispose();
  }

  @override
  void dispose() {
    unawaited(_drop());
    // Not while the tree is being torn down: on the next microtask.
    final mark = _mark;
    final key = _key;
    Future.microtask(() => mark.release(key));
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    if (_stage == _Stage.ready) {
      final total = _duration > Duration.zero ? _duration : null;
      final at = total != null && _position > total ? total : _position;
      return Row(
        key: Key('my-call-player-$_id'),
        children: [
          IconButton(
            key: Key('my-call-play-toggle-$_id'),
            tooltip: _playing ? RecordingCopy.pause : RecordingCopy.resume,
            icon: Icon(_playing ? Icons.pause_circle_outline : Icons.play_circle_outline),
            onPressed: () => unawaited(_toggle()),
          ),
          Expanded(
            child: Slider(
              key: Key('my-call-play-position-$_id'),
              semanticFormatterCallback: (_) => '${formatClock(at, padMinutes: false)} of '
                  '${total == null ? '…' : formatClock(total, padMinutes: false)}',
              value: total == null ? 0 : at.inMilliseconds.toDouble(),
              max: total == null ? 1 : total.inMilliseconds.toDouble(),
              onChanged: total == null
                  ? null
                  : (v) => unawaited(_engine?.seek(Duration(milliseconds: v.round()))),
            ),
          ),
          Text(
            '${formatClock(at, padMinutes: false)} / ${total == null ? '–:––' : formatClock(total, padMinutes: false)}',
            key: Key('my-call-play-time-$_id'),
            style: text.labelMedium!.copyWith(fontFeatures: const [FontFeature.tabularFigures()]),
          ),
        ],
      );
    }
    final loading = _stage == _Stage.loading;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        OutlinedButton.icon(
          key: Key('my-call-play-$_id'),
          onPressed: loading ? null : () => unawaited(_load()),
          icon: const Icon(Icons.play_arrow, size: 18),
          label: Text(loading ? RecordingCopy.loading : RecordingCopy.play),
        ),
        if (_error != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _error!,
              key: Key('my-call-play-error-$_id'),
              style: text.bodySmall!.copyWith(color: t.danger),
            ),
          ),
      ],
    );
  }
}
