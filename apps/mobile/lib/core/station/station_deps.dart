import 'dart:async';

import 'package:agency_wire/agency_wire.dart' show StationFrame, TenantAccessView;
import 'package:agent_audio/agent_audio.dart';
import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:flutter/services.dart' show HapticFeedback;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../access/tenant_access.dart' show tenantAccessSyncProvider;
import '../audio/audio_engine.dart';
import '../auth/app_gate.dart';
import '../lifecycle/app_lifecycle.dart';
import '../session/local_preferences.dart';
import 'notes_autosave.dart';
import 'station_transport.dart';

/// The station core's outside world, one provider each, so tests swap any of
/// them for a fake. `main.dart` needs none of these: the defaults are the real ones.

final stationConnectorProvider = Provider<StationConnector>((ref) => const IoStationConnector());

/// The OS network monitor: the current state first, then every change.
abstract interface class NetworkMonitor {
  Stream<List<ConnectivityResult>> changes();
}

final class ConnectivityNetworkMonitor implements NetworkMonitor {
  ConnectivityNetworkMonitor([Connectivity? connectivity]) : _connectivity = connectivity ?? Connectivity();

  final Connectivity _connectivity;

  @override
  Stream<List<ConnectivityResult>> changes() async* {
    try {
      yield await _connectivity.checkConnectivity();
    } catch (_) {
      // No baseline: the first change becomes it.
    }
    yield* _connectivity.onConnectivityChanged;
  }
}

final networkMonitorProvider = Provider<NetworkMonitor>((ref) => ConnectivityNetworkMonitor());

final notesStoreProvider = Provider<NotesStore>((ref) => SecureNotesStore());

final stationNotifierProvider = Provider<StationNotifier>((ref) => LocalStationNotifier());

final wakeLockProvider = Provider<WakeLock>((ref) => const WakelockPlusLock());

final appLifecycleSourceProvider = Provider<AppLifecycleSource>((ref) => FlutterAppLifecycleSource());

/// The one plugin instance for the process: it tracks the native engine's phase, so the
/// station and pre-flight (the loopback test) must share it, never build their own.
final agentAudioPluginProvider = Provider<AgentAudio>((ref) {
  final plugin = AgentAudio();
  ref.onDispose(plugin.dispose);
  return plugin;
});

/// The one voice engine for the process (the plugin keeps native state).
final audioEngineProvider = Provider<AudioEngine>((ref) => PluginAudioEngine(ref.watch(agentAudioPluginProvider)));

/// The present, injectable so timing rules are tested on a fake clock.
final stationNowProvider = Provider<DateTime Function()>((ref) => DateTime.now);

/// The text-frame decoder. Injectable so a test can count calls and prove the
/// binary media path never reaches it.
final stationFrameDecoderProvider = Provider<StationFrame Function(String)>((ref) => StationFrame.decode);

/// Where the station reports a sign-in that has expired: the app gate, which
/// signs out only once no call or wrap-up is live.
final stationUnauthorizedSinkProvider = Provider<void Function(Object error)>(
  (ref) => (error) => ref.read(appGateProvider.notifier).reportError(error),
);

/// Where the station's `tenant_access` frame goes (docs/tenant-access.md TA14): the app's tenant
/// access, which the banner and the controls the hold turns off read. Null is restored.
final stationTenantAccessSinkProvider = Provider<void Function(TenantAccessView? access)>(
  (ref) => (access) => ref.read(tenantAccessSyncProvider).applyStationFrame(access),
);

/// Whether the agent wants sounds on this phone (Me → Sounds: "A tone when a call is coming to
/// you"), read when a campaign call's get-ready tone or the inbound chime is due. Injectable so
/// tests need no stored preferences.
final stationSoundsProvider = Provider<bool Function()>((ref) => () => ref.read(localPreferencesProvider).sounds);

/// Me → Sounds as it changes, for the station to stop (or restart) a ringback at once when the
/// agent turns sounds off (AS25). [stationSoundsProvider] stays the value read when a tone is due.
final stationSoundsOnProvider = Provider<bool>((ref) => ref.watch(localPreferencesProvider.select((p) => p.sounds)));

/// Whether the agent wants the phone to vibrate (Me → Vibration, also ⋮ More → Sound), read when a
/// supervisor's message arrives (LF39). Injectable so tests need no stored preferences.
final stationHapticsProvider = Provider<bool Function()>((ref) => () => ref.read(localPreferencesProvider).haptics);

/// One short vibration, never a sound: a supervisor's message arrived (LF39). A vibration cannot be
/// heard by the customer on a call; a tone could. Injectable so tests count them.
final stationVibrateProvider = Provider<void Function()>((ref) => () => unawaited(HapticFeedback.vibrate()));
