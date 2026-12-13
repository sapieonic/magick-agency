import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/api_error.dart';
import '../auth/app_gate.dart' show reportToGate;
import '../lifecycle/app_lifecycle.dart';
import '../session/session_api.dart';
import '../session/session_store.dart';
import '../telemetry/log.dart';

/// The organisation's account on hold (docs/tenant-access.md): what the app
/// knows of it and how that stays current.
///
/// * The session's `access` map is the truth ([sessionAccessProvider]): the
///   app gate adopts it at sign-in, and [TenantAccessSync] replaces it from
///   `GET /auth/me`.
/// * The station's `tenant_access` frame applies at once, for the workspace
///   the agent is in ([TenantAccessSync.applyStationFrame]); null is restored.
/// * Every tenant-scoped answer's `x-tenant-access` header that disagrees with
///   what the app holds, and every 423 `tenant_read_only`, reads the session
///   again (TA16). There is no socket of its own and no polling; coming back
///   to the app while on hold reads it once ([tenantAccessResumeProvider]), so
///   a restore made while the phone was away is caught.
///
/// Screens read only [tenantAccessProvider] (the banner) and
/// [tenantOnHoldProvider] (the controls the hold turns off).

/// The hold on the workspace the agent is in, as they are shown it (the agent
/// view for an agent, TA13), or null while its account is active.
final tenantAccessProvider = Provider<TenantAccessView?>((ref) => ref.watch(sessionAccessProvider.select((s) => s.current)));

/// Whether the workspace the agent is in is on hold: the controls that would
/// start work are off, with "Not available while on hold" beside them. Decided
/// by the hold's level ([levelBlocksWrites]), as the console decides it.
final tenantOnHoldProvider = Provider<bool>((ref) {
  final view = ref.watch(tenantAccessProvider);
  return view != null && levelBlocksWrites(view.level);
});

/// Whether a hold at [level] turns the controls off. Exhaustive, so a new
/// level is a decision here. A level this build does not know fails open:
/// the controls stay on and the server, which knows it, still refuses what
/// the level forbids (423 `tenant_read_only`, shown as its message).
bool levelBlocksWrites(TenantAccessLevel level) => switch (level) {
      TenantAccessLevel.readOnly => true,
      TenantAccessLevel.active => false,
      TenantAccessLevel.unknown => false,
    };

/// The `x-tenant-access` header, read (the contract's `parseTenantAccessHeader`).
@immutable
class TenantAccessHeader {
  const TenantAccessHeader(this.level, this.version);

  final TenantAccessLevel level;

  /// The hold's version (epoch ms, the view's [TenantAccessView.version]);
  /// null for `active`.
  final int? version;

  @override
  bool operator ==(Object other) => other is TenantAccessHeader && other.level == level && other.version == version;
  @override
  int get hashCode => Object.hash(level, version);
  @override
  String toString() => 'TenantAccessHeader(${level.wire}, $version)';
}

final _versionPart = RegExp(r'^v=(\d{1,16})$');

/// `active` → active; `read_only; v=<digits>` → on hold at that version;
/// anything else (or null) → null, which the app ignores. The grammar is the
/// contract's, exactly.
TenantAccessHeader? parseTenantAccessHeader(String? value) {
  if (value == null) return null;
  final parts = value.split(';').map((s) => s.trim()).toList(growable: false);
  final level = TenantAccessLevel.fromWire(parts.first);
  switch (level) {
    case TenantAccessLevel.active:
      return parts.length == 1 ? const TenantAccessHeader(TenantAccessLevel.active, null) : null;
    case TenantAccessLevel.readOnly:
      if (parts.length != 2) return null;
      final m = _versionPart.firstMatch(parts[1]);
      return m == null ? null : TenantAccessHeader(TenantAccessLevel.readOnly, int.parse(m[1]!));
    case TenantAccessLevel.unknown:
      return null;
  }
}

/// Whether [header] says what [view] says: both active, or the same level at
/// the same version.
bool tenantAccessAgrees(TenantAccessHeader header, TenantAccessView? view) => switch (header.level) {
      TenantAccessLevel.active => view == null,
      TenantAccessLevel.readOnly => view != null && view.level == TenantAccessLevel.readOnly && view.version == header.version,
      TenantAccessLevel.unknown => true,
    };

/// Keeps [sessionAccessProvider] current from what the API and the station
/// say. One per app.
class TenantAccessSync {
  TenantAccessSync(this._ref);

  final Ref _ref;
  static final _log = Log('access');

  /// The last header seen per workspace: only a change is looked at, so a
  /// header the session read does not settle is not chased on every answer.
  /// A failed read forgets them all, so the same header asks again.
  final Map<String, String> _lastHeader = {};

  Future<void>? _inFlight;
  bool _again = false;

  /// Bumped by every frame applied and by [reset]: a read of the session that
  /// started before it is older than it and is dropped (the read the frame
  /// asks for follows).
  int _generation = 0;

  SessionAccessStore get _store => _ref.read(sessionAccessProvider.notifier);

  /// From the API client: an answer's header, or a 423 refusal.
  void observe(TenantAccessSeen seen) {
    if (seen.refused) {
      _log.info('write refused: account on hold');
      if (seen.header != null) _lastHeader[seen.tenantId] = seen.header!;
      unawaited(refresh());
      return;
    }
    final raw = seen.header;
    if (raw == null || _lastHeader[seen.tenantId] == raw) return;
    _lastHeader[seen.tenantId] = raw;
    final header = parseTenantAccessHeader(raw);
    if (header == null) {
      _log.debug('unreadable tenant access header');
      return;
    }
    if (tenantAccessAgrees(header, _ref.read(sessionAccessProvider).byTenant[seen.tenantId])) return;
    unawaited(refresh());
  }

  /// The station's `tenant_access` frame (always the agent view, TA14): it
  /// applies at once to the workspace the agent is in, then the session is
  /// read again so a user who is staff there gets their own view (R3).
  void applyStationFrame(TenantAccessView? view) {
    final tenantId = _ref.read(sessionAccessProvider).tenantId;
    if (tenantId == null) return;
    _generation++;
    _store.put(tenantId, view);
    unawaited(refresh());
  }

  /// Signed out, or a new session or workspace adopted: a session read still
  /// out belongs to what came before and is dropped when it lands, and every
  /// header is looked at afresh.
  void reset() {
    _generation++;
    _again = false;
    _lastHeader.clear();
  }

  /// The app is on screen again: while the workspace is on hold, the session
  /// is read once, so a restore made while the phone was away shows.
  void onResumed() {
    if (_ref.read(sessionAccessProvider).current == null) return;
    unawaited(refresh());
  }

  /// Reads `GET /auth/me` and adopts its `access`. Calls while one is out
  /// share it and run once more after it; failures are logged and dropped
  /// (the next header, refusal or frame tries again).
  Future<void> refresh() {
    final running = _inFlight;
    if (running != null) {
      _again = true;
      return running;
    }
    return _inFlight = _run();
  }

  Future<void> _run() async {
    try {
      do {
        _again = false;
        final generation = _generation;
        try {
          final me = await _ref.read(sessionApiProvider).me();
          if (!_ref.mounted) return;
          if (generation == _generation) _store.adopt(me.access);
        } catch (e) {
          if (!_ref.mounted) return;
          // The header that asked for this read is forgotten, or the same one
          // would never ask again and the hold shown would stay stale.
          _lastHeader.clear();
          _log.warn('reading the session for tenant access failed', {'error': e.runtimeType.toString()});
          if (e is ApiUnauthorized) reportToGate(_ref, e);
          return;
        }
      } while (_again);
    } finally {
      _inFlight = null;
    }
  }
}

final tenantAccessSyncProvider = Provider<TenantAccessSync>(TenantAccessSync.new);

/// The sync's own app-lifecycle source: one source keeps one listener.
final tenantAccessLifecycleSourceProvider = Provider<AppLifecycleSource>((ref) => FlutterAppLifecycleSource());

/// Coming back to the app tells the sync ([TenantAccessSync.onResumed]).
/// Watched by the root widget for the app's life.
final tenantAccessResumeProvider = Provider<void>((ref) {
  final source = ref.watch(tenantAccessLifecycleSourceProvider);
  source.attach(onHide: () {}, onShow: () => ref.read(tenantAccessSyncProvider).onResumed());
  ref.onDispose(source.detach);
});

/// The API client's [TenantAccessSink]: every [TenantAccessSeen] to the sync.
final tenantAccessSinkProvider = Provider<TenantAccessSink>(
  (ref) => (seen) => ref.read(tenantAccessSyncProvider).observe(seen),
);
