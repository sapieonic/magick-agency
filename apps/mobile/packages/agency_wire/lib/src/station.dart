/// The station socket: server frames, client frames, close codes and intervals.
///
/// Contract: `packages/contracts/src/agency/station.ts` (and the console's
/// reading of it in `api/agency/agency.ts`).
///
/// One socket carries three multiplexed streams: agency control frames, the
/// heartbeat, and media. The bridge also writes its own `status` / `ended`
/// frames onto it, so a consumer's switch must not assume only agency frames
/// arrive; everything this build does not recognise is an [UnknownFrame].
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:meta/meta.dart';

import 'agent_station.dart';
import 'enums.dart';
import 'equality.dart';
import 'floor_assist.dart';
import 'inbound.dart';
import 'json.dart';
import 'platform.dart';
import 'softphone.dart';

/// The `event` discriminant of a server frame.
///
/// Contract: the members of `AgencyStationServerFrame`.
enum StationEvent implements WireEnum {
  ready('ready'),
  reserved('reserved'),
  countdown('countdown'),
  bridged('bridged'),
  released('released'),
  wrapup('wrapup'),
  agentState('agent_state'),
  campaignState('campaign_state'),
  pong('pong'),
  error('error'),
  status('status'),
  ended('ended'),
  media('media'),
  manualCall('manual_call'),

  /// Contact assignment: this agent's own queue changed (strict / preferred).
  queue('queue'),

  /// Late binding: a dial for this agent that they are not shown unless it is
  /// answered started or ended unanswered. See [DialActivityFrame].
  dialActivity('dial_activity'),

  /// Ring first (AS21): a predictive campaign's dials ringing for the whole
  /// team, no agent's yet. See [TeamDialActivityFrame].
  teamDialActivity('team_dial_activity'),

  /// Inbound calls: sent only to a station that declared [StationCapability.inbound]
  /// on its upgrade (`caps=inbound`). See [InboundCallFrame].
  inboundCall('inbound_call'),

  /// A caller sticky to this agent waits for them. See [CustomerWaitingFrame].
  customerWaiting('customer_waiting'),

  /// Floor assist: sent only to a station that declared [StationCapability.floorAssist]
  /// on its upgrade. A supervisor's message; see [SupervisorMessageFrame].
  supervisorMessage('supervisor_message'),

  /// A supervisor answered the agent's Need help. See [HelpAnsweredFrame].
  helpAnswered('help_answered'),

  /// The agent's Need help ended. See [HelpClearedFrame].
  helpCleared('help_cleared'),

  /// The organisation's account went on hold, changed, or was restored. Sent
  /// to every station (no capability). See [TenantAccessFrame].
  tenantAccess('tenant_access'),
  unknown('');

  const StationEvent(this.wire);
  @override
  final String wire;

  static final _byWire = wireIndex(values);
  static StationEvent fromWire(String? raw) => _byWire[raw] ?? unknown;
}

// ─── Server frames ──────────────────────────────────────────────────────────

/// A frame the server sent on the station socket.
///
/// Contract: `AgencyStationServerFrame`.
@immutable
sealed class StationFrame {
  const StationFrame();

  StationEvent get event;

  /// Decodes one text frame. **Never throws**: an unknown `event`, a payload
  /// that is not JSON, or one missing a required field is an [UnknownFrame]
  /// carrying the reason.
  static StationFrame decode(String text) {
    final media = _mediaFastPath(text);
    if (media != null) return media;

    final Object? decoded;
    try {
      decoded = jsonDecode(text);
    } on FormatException catch (e) {
      return UnknownFrame(raw: text, reason: 'not JSON: ${e.message}');
    }
    if (decoded is! Map<String, Object?>) {
      return UnknownFrame(raw: text, reason: 'not a JSON object');
    }
    final event = decoded['event'];
    if (event is! String) {
      return UnknownFrame(raw: text, reason: 'no string `event`');
    }
    try {
      return switch (event) {
        'pong' => PongFrame.fromJson(decoded),
        'agent_state' => AgentStateFrame.fromJson(decoded),
        'media' => MediaFrame.fromJson(decoded),
        'ready' => ReadyFrame.fromJson(decoded),
        'reserved' => ReservedFrame.fromJson(decoded),
        'countdown' => CountdownFrame.fromJson(decoded),
        'bridged' => BridgedFrame.fromJson(decoded),
        'released' => ReleasedFrame.fromJson(decoded),
        'wrapup' => WrapupFrame.fromJson(decoded),
        'campaign_state' => CampaignStateFrame.fromJson(decoded),
        'error' => StationErrorFrame.fromJson(decoded),
        'status' => BridgeStatusFrame.fromJson(decoded),
        'ended' => BridgeEndedFrame.fromJson(decoded),
        'manual_call' => ManualCallFrame.fromJson(decoded),
        'queue' => QueueFrame.fromJson(decoded),
        'dial_activity' => DialActivityFrame.fromJson(decoded),
        'team_dial_activity' => TeamDialActivityFrame.fromJson(decoded),
        'inbound_call' => InboundCallFrame.fromJson(decoded),
        'customer_waiting' => CustomerWaitingFrame.fromJson(decoded),
        'supervisor_message' => SupervisorMessageFrame.fromJson(decoded),
        'help_answered' => HelpAnsweredFrame.fromJson(decoded),
        'help_cleared' => HelpClearedFrame.fromJson(decoded),
        'tenant_access' => TenantAccessFrame.fromJson(decoded),
        _ => UnknownFrame(raw: text, eventRaw: event, reason: 'unknown event'),
      };
      // Any failure, including a TypeError this package did not anticipate,
      // must not take the socket's listener down with it.
    } catch (e) {
      return UnknownFrame(raw: text, eventRaw: event, reason: e.toString());
    }
  }

  /// Wraps one binary frame: raw A-law media under `media=alaw8`. No JSON,
  /// and no copy when [bytes] is already a [Uint8List] (as `dart:io` delivers).
  static BinaryMediaFrame decodeBinary(List<int> bytes) =>
      BinaryMediaFrame(bytes is Uint8List ? bytes : Uint8List.fromList(bytes));

  /// The server serialises media as exactly this (`JSON.stringify` of
  /// `{event:'media', media:{payload}}`), 50 times a second under `pcm16`, so
  /// it is read by slicing rather than through a JSON tree. Anything that does
  /// not match byte for byte takes the general path.
  static const _mediaPrefix = '{"event":"media","media":{"payload":"';
  static const _mediaSuffix = '"}}';

  static MediaFrame? _mediaFastPath(String text) {
    if (!text.startsWith(_mediaPrefix) || !text.endsWith(_mediaSuffix)) return null;
    final end = text.length - _mediaSuffix.length;
    if (end < _mediaPrefix.length) return null;
    // Base64 has neither; either one means the general path must decide.
    final quote = text.indexOf('"', _mediaPrefix.length);
    if (quote != end) return null;
    if (text.indexOf(r'\', _mediaPrefix.length) != -1) return null;
    return MediaFrame(text.substring(_mediaPrefix.length, end));
  }
}

/// A frame this build could not read: an unknown `event`, or a known one
/// whose payload did not decode. The station ignores it; [reason] is for logs.
final class UnknownFrame extends StationFrame {
  const UnknownFrame({required this.raw, this.eventRaw, required this.reason});

  /// The frame's text, unchanged. May hold contact data: do not log it whole.
  final String raw;

  /// The frame's `event`, when it had a string one.
  final String? eventRaw;
  final String reason;

  @override
  StationEvent get event => StationEvent.fromWire(eventRaw);

  @override
  bool operator ==(Object other) =>
      other is UnknownFrame && other.raw == raw && other.eventRaw == eventRaw && other.reason == reason;

  @override
  int get hashCode => Object.hash(raw, eventRaw, reason);

  @override
  String toString() => 'UnknownFrame(event: $eventRaw, reason: $reason)';
}

/// Sent once, on socket open, after rehydration: how a reconnect is explained.
///
/// [activeAttempt] set ⇒ resumed onto a live attempt (the server does NOT
/// re-emit `bridged`; `activeAttempt.bridgedAt` is the authority).
/// [missedRelease] set ⇒ the attempt ended while the socket was away; it is
/// consumed on read server-side, so this is the only time it is offered.
///
/// Contract: `AgencyStationReadyFrame`.
final class ReadyFrame extends StationFrame {
  ReadyFrame({
    required this.sessionId,
    required this.state,
    String? stateRaw,
    this.breakReason,
    this.activeAttempt,
    this.activeWrapup,
    this.missedRelease,
    this.pendingState,
    String? pendingStateRaw,
    this.pendingBreakReason,
    this.queue,
    this.dialActivity,
    this.teamDialActivity,
    this.help,
  }) : stateRaw = stateRaw ?? state.wire,
       pendingStateRaw = pendingStateRaw ?? pendingState?.wire;

  factory ReadyFrame.fromJson(Map<String, Object?> j) {
    final state = j.str('state');
    final pending = j.strOrNull('pending_state');
    final active = j.objOrNull('active_attempt');
    final wrapup = j.objOrNull('active_wrapup');
    final missed = j.objOrNull('missed_release');
    final queue = j.objOrNull('queue');
    return ReadyFrame(
      sessionId: j.str('session_id'),
      state: AgentState.fromWire(state),
      stateRaw: state,
      breakReason: j.strOrNull('break_reason'),
      activeAttempt: active == null ? null : ActiveAttempt.fromJson(active),
      activeWrapup: wrapup == null ? null : WrapupState.fromJson(wrapup),
      missedRelease: missed == null ? null : MissedRelease.fromJson(missed),
      pendingState: pending == null ? null : AgentState.fromWire(pending),
      pendingStateRaw: pending,
      pendingBreakReason: j.strOrNull('pending_break_reason'),
      queue: queue == null ? null : QueueState.fromJson(queue),
      dialActivity: DialActivity.tryFromJson(j['dial_activity']),
      teamDialActivity: TeamDialActivity.tryFromJson(j['team_dial_activity']),
      help: SessionHelp.tryFromJson(j['help']),
    );
  }

  final String sessionId;
  final AgentState state;
  final String stateRaw;

  /// This agent's own queue now, on a `strict` or `preferred` campaign;
  /// null otherwise (and from a server older than contact assignment).
  final QueueState? queue;

  /// The hidden dials for this agent now (late binding): present when one is
  /// ringing or the unanswered count is above 0. Null reads as not ringing,
  /// count 0. Never set beside [activeAttempt]. Read leniently: a malformed
  /// one is null here, never the whole snapshot lost to an [UnknownFrame].
  final DialActivity? dialActivity;

  /// Ring first (AS21): present exactly when the session's campaign is
  /// predictive, ringing or not; null on a power campaign, a soft-phone
  /// session, and from a server older than the field. Its presence is how the
  /// station knows the campaign's calls ring for the team. Read leniently, as
  /// [dialActivity].
  final TeamDialActivity? teamDialActivity;

  /// The break's code when [state] is `break` (e.g. `device_away`: the app was
  /// paused for leaving the foreground). Null when not on break, on a break
  /// with no recorded reason, or from a server older than the field.
  final String? breakReason;
  final ActiveAttempt? activeAttempt;
  final WrapupState? activeWrapup;
  final MissedRelease? missedRelease;

  /// A queued transition (a break asked for mid-call). Null clears any badge.
  final AgentState? pendingState;
  final String? pendingStateRaw;

  /// Present when [pendingState] is `break`.
  final String? pendingBreakReason;

  /// The session's open Need help request (floor assist), so a relaunched app
  /// still shows "Help requested"; null when none is open (or from a server
  /// older than the field, or to a station that did not declare
  /// [StationCapability.floorAssist]). Read leniently, as [dialActivity].
  final SessionHelp? help;

  @override
  StationEvent get event => StationEvent.ready;

  @override
  bool operator ==(Object other) =>
      other is ReadyFrame &&
      other.sessionId == sessionId &&
      other.stateRaw == stateRaw &&
      other.breakReason == breakReason &&
      other.activeAttempt == activeAttempt &&
      other.activeWrapup == activeWrapup &&
      other.missedRelease == missedRelease &&
      other.pendingStateRaw == pendingStateRaw &&
      other.pendingBreakReason == pendingBreakReason &&
      other.queue == queue &&
      other.dialActivity == dialActivity &&
      other.teamDialActivity == teamDialActivity &&
      other.help == help;

  @override
  int get hashCode => Object.hash(
    sessionId,
    stateRaw,
    breakReason,
    activeAttempt,
    activeWrapup,
    missedRelease,
    pendingStateRaw,
    pendingBreakReason,
    queue,
    dialActivity,
    teamDialActivity,
    help,
  );

  @override
  String toString() =>
      'ReadyFrame($stateRaw${breakReason == null ? '' : '/$breakReason'}, active: ${activeAttempt?.attemptId}, '
      'wrapup: ${activeWrapup != null}, missed: ${missedRelease?.attemptId}, pending: $pendingStateRaw'
      '${help == null ? '' : ', help: ${help!.raisedAt.toIso8601String()}'})';
}

/// The context push: a contact is reserved for this agent and is about to be
/// dialled. Arrives before the carrier can answer; render the panel at once.
///
/// Contract: `AgencyStationReservedFrame`.
final class ReservedFrame extends StationFrame {
  const ReservedFrame(this.attempt);

  factory ReservedFrame.fromJson(Map<String, Object?> j) => ReservedFrame(ReservedAttempt.fromJson(j.obj('attempt')));

  final ReservedAttempt attempt;

  @override
  StationEvent get event => StationEvent.reserved;

  @override
  bool operator ==(Object other) => other is ReservedFrame && other.attempt == attempt;

  @override
  int get hashCode => attempt.hashCode;

  @override
  String toString() => 'ReservedFrame(${attempt.attemptId})';
}

/// The 3-2-1 auto-connect countdown, once per remaining second.
///
/// Contract: `AgencyStationCountdownFrame`.
final class CountdownFrame extends StationFrame {
  const CountdownFrame({required this.attemptId, required this.secondsRemaining});

  factory CountdownFrame.fromJson(Map<String, Object?> j) =>
      CountdownFrame(attemptId: j.str('attempt_id'), secondsRemaining: j.integer('seconds_remaining'));

  final String attemptId;
  final int secondsRemaining;

  @override
  StationEvent get event => StationEvent.countdown;

  @override
  bool operator ==(Object other) =>
      other is CountdownFrame && other.attemptId == attemptId && other.secondsRemaining == secondsRemaining;

  @override
  int get hashCode => Object.hash(attemptId, secondsRemaining);

  @override
  String toString() => 'CountdownFrame($attemptId, $secondsRemaining)';
}

/// Audio is live; the talk timer counts from [bridgedAt].
///
/// Contract: `AgencyStationBridgedFrame`.
final class BridgedFrame extends StationFrame {
  const BridgedFrame({required this.attemptId, required this.bridgedAt});

  factory BridgedFrame.fromJson(Map<String, Object?> j) =>
      BridgedFrame(attemptId: j.str('attempt_id'), bridgedAt: j.time('bridged_at'));

  final String attemptId;
  final DateTime bridgedAt;

  @override
  StationEvent get event => StationEvent.bridged;

  @override
  bool operator ==(Object other) =>
      other is BridgedFrame && other.attemptId == attemptId && other.bridgedAt == bridgedAt;

  @override
  int get hashCode => Object.hash(attemptId, bridgedAt);

  @override
  String toString() => 'BridgedFrame($attemptId, $bridgedAt)';
}

/// The attempt is over and the agent is free. Always carries a [reason];
/// for a reason this build does not know, show [message].
///
/// Contract: `AgencyStationReleasedFrame`.
final class ReleasedFrame extends StationFrame {
  ReleasedFrame({
    required this.attemptId,
    required this.reason,
    String? reasonRaw,
    required this.requiresDisposition,
    required this.message,
  }) : reasonRaw = reasonRaw ?? reason.wire;

  factory ReleasedFrame.fromJson(Map<String, Object?> j) {
    final reason = j.str('reason');
    return ReleasedFrame(
      attemptId: j.str('attempt_id'),
      reason: ReleaseReason.fromWire(reason),
      reasonRaw: reason,
      requiresDisposition: j.boolean('requires_disposition'),
      message: j.str('message'),
    );
  }

  final String attemptId;
  final ReleaseReason reason;
  final String reasonRaw;

  /// True only when the call reached the agent: keep the panel up and prompt.
  final bool requiresDisposition;

  /// The server's fallback sentence.
  final String message;

  @override
  StationEvent get event => StationEvent.released;

  @override
  bool operator ==(Object other) =>
      other is ReleasedFrame &&
      other.attemptId == attemptId &&
      other.reasonRaw == reasonRaw &&
      other.requiresDisposition == requiresDisposition &&
      other.message == message;

  @override
  int get hashCode => Object.hash(attemptId, reasonRaw, requiresDisposition, message);

  @override
  String toString() => 'ReleasedFrame($attemptId, $reasonRaw, requiresDisposition: $requiresDisposition)';
}

/// The agent entered wrap-up or their wrap-up changed. Idempotent: replace
/// the whole wrap-up state with [wrapup]. Wrap-up *ending* arrives as an
/// [AgentStateFrame], never here.
///
/// Contract: `AgencyStationWrapupFrame`.
final class WrapupFrame extends StationFrame {
  const WrapupFrame(this.wrapup);

  factory WrapupFrame.fromJson(Map<String, Object?> j) => WrapupFrame(WrapupState.fromJson(j.obj('wrapup')));

  final WrapupState wrapup;

  @override
  StationEvent get event => StationEvent.wrapup;

  @override
  bool operator ==(Object other) => other is WrapupFrame && other.wrapup == wrapup;

  @override
  int get hashCode => wrapup.hashCode;

  @override
  String toString() => 'WrapupFrame(${wrapup.attemptId}, ends: ${wrapup.endsAt}, held: ${wrapup.heldReasonRaw})';
}

/// The authoritative agent-state transition. The app must not infer state.
///
/// Contract: `AgencyStationAgentStateFrame`.
final class AgentStateFrame extends StationFrame {
  AgentStateFrame({
    required this.state,
    String? stateRaw,
    this.breakReason,
    required this.since,
    this.pendingState,
    String? pendingStateRaw,
    this.pendingBreakReason,
  }) : stateRaw = stateRaw ?? state.wire,
       pendingStateRaw = pendingStateRaw ?? pendingState?.wire;

  factory AgentStateFrame.fromJson(Map<String, Object?> j) {
    final state = j.str('state');
    final pending = j.strOrNull('pending_state');
    return AgentStateFrame(
      state: AgentState.fromWire(state),
      stateRaw: state,
      breakReason: j.strOrNull('break_reason'),
      since: j.time('since'),
      pendingState: pending == null ? null : AgentState.fromWire(pending),
      pendingStateRaw: pending,
      pendingBreakReason: j.strOrNull('pending_break_reason'),
    );
  }

  final AgentState state;
  final String stateRaw;

  /// Present when [state] is `break`.
  final String? breakReason;
  final DateTime since;

  /// A queued transition; null means nothing is queued (clear any badge).
  final AgentState? pendingState;
  final String? pendingStateRaw;

  /// Present when [pendingState] is `break`.
  final String? pendingBreakReason;

  @override
  StationEvent get event => StationEvent.agentState;

  @override
  bool operator ==(Object other) =>
      other is AgentStateFrame &&
      other.stateRaw == stateRaw &&
      other.breakReason == breakReason &&
      other.since == since &&
      other.pendingStateRaw == pendingStateRaw &&
      other.pendingBreakReason == pendingBreakReason;

  @override
  int get hashCode => Object.hash(stateRaw, breakReason, since, pendingStateRaw, pendingBreakReason);

  @override
  String toString() =>
      'AgentStateFrame($stateRaw${breakReason == null ? '' : '/$breakReason'}, since: $since, '
      'pending: $pendingStateRaw)';
}

/// The campaign this agent works changed state. Drive the idle screen from
/// [dialing], not from [status].
///
/// Contract: `AgencyStationCampaignStateFrame`.
final class CampaignStateFrame extends StationFrame {
  CampaignStateFrame({
    required this.campaignId,
    required this.status,
    String? statusRaw,
    required this.reason,
    String? reasonRaw,
    required this.dialing,
    required this.message,
    this.diallingMode,
  }) : statusRaw = statusRaw ?? status.wire,
       reasonRaw = reasonRaw ?? reason.wire;

  factory CampaignStateFrame.fromJson(Map<String, Object?> j) {
    final status = j.str('status');
    final reason = j.str('reason');
    // Optional and never fatal: absent (an older server) or not a string is null, and the frame's
    // other fields still apply.
    final mode = j['dialling_mode'];
    return CampaignStateFrame(
      campaignId: j.str('campaign_id'),
      status: CampaignStatus.fromWire(status),
      statusRaw: status,
      reason: CampaignChangeReason.fromWire(reason),
      reasonRaw: reason,
      dialing: j.boolean('dialing'),
      message: j.str('message'),
      diallingMode: mode is String ? DiallingMode.fromWire(mode) : null,
    );
  }

  final String campaignId;
  final CampaignStatus status;
  final String statusRaw;
  final CampaignChangeReason reason;
  final String reasonRaw;

  /// Whether the engine will produce further calls for this agent.
  final bool dialing;

  /// Fallback copy for a reason this build does not recognise.
  final String message;

  /// The campaign's mode now (AS21), null from an older server. A switch
  /// (only while paused) is first said by the resume's frame: `power` clears
  /// the team's words, `predictive` starts them.
  final DiallingMode? diallingMode;

  @override
  StationEvent get event => StationEvent.campaignState;

  @override
  bool operator ==(Object other) =>
      other is CampaignStateFrame &&
      other.campaignId == campaignId &&
      other.statusRaw == statusRaw &&
      other.reasonRaw == reasonRaw &&
      other.dialing == dialing &&
      other.message == message &&
      other.diallingMode == diallingMode;

  @override
  int get hashCode => Object.hash(campaignId, statusRaw, reasonRaw, dialing, message, diallingMode);

  @override
  String toString() => 'CampaignStateFrame($campaignId, $statusRaw, $reasonRaw, dialing: $dialing)';
}

/// The answer to a `ping`. Clock offset is `serverTs - (ts + rtt / 2)`;
/// [serverTs] is stamped when the ping arrived.
///
/// Contract: `AgencyStationPongFrame`.
final class PongFrame extends StationFrame {
  const PongFrame({this.ts, required this.serverTs});

  factory PongFrame.fromJson(Map<String, Object?> j) =>
      PongFrame(ts: j.epochMsOrNull('ts'), serverTs: j.epochMs('server_ts'));

  /// The client's `ping.ts`, echoed (epoch ms).
  final int? ts;

  /// Server clock at the ping's arrival (epoch ms).
  final int serverTs;

  @override
  StationEvent get event => StationEvent.pong;

  @override
  bool operator ==(Object other) => other is PongFrame && other.ts == ts && other.serverTs == serverTs;

  @override
  int get hashCode => Object.hash(ts, serverTs);

  @override
  String toString() => 'PongFrame(ts: $ts, serverTs: $serverTs)';
}

/// A control frame was rejected. Never fatal; the socket stays open.
///
/// Contract: `AgencyStationErrorFrame`.
final class StationErrorFrame extends StationFrame {
  StationErrorFrame({required this.code, String? codeRaw, required this.message}) : codeRaw = codeRaw ?? code.wire;

  factory StationErrorFrame.fromJson(Map<String, Object?> j) {
    final code = j.str('code');
    return StationErrorFrame(code: StationErrorCode.fromWire(code), codeRaw: code, message: j.str('message'));
  }

  final StationErrorCode code;
  final String codeRaw;
  final String message;

  @override
  StationEvent get event => StationEvent.error;

  @override
  bool operator ==(Object other) => other is StationErrorFrame && other.codeRaw == codeRaw && other.message == message;

  @override
  int get hashCode => Object.hash(codeRaw, message);

  @override
  String toString() => 'StationErrorFrame($codeRaw, $message)';
}

/// Bridge-originated media-leg status, relayed unchanged. **Diagnostic only**:
/// `bridged` / `released` are the authoritative agency signals.
///
/// Contract: `AgencyStationBridgeStatusFrame`.
final class BridgeStatusFrame extends StationFrame {
  BridgeStatusFrame({required this.status, String? statusRaw}) : statusRaw = statusRaw ?? status.wire;

  factory BridgeStatusFrame.fromJson(Map<String, Object?> j) {
    final status = j.str('status');
    return BridgeStatusFrame(status: BridgeStatus.fromWire(status), statusRaw: status);
  }

  final BridgeStatus status;
  final String statusRaw;

  @override
  StationEvent get event => StationEvent.status;

  @override
  bool operator ==(Object other) => other is BridgeStatusFrame && other.statusRaw == statusRaw;

  @override
  int get hashCode => statusRaw.hashCode;

  @override
  String toString() => 'BridgeStatusFrame($statusRaw)';
}

/// Bridge-originated media teardown. Diagnostic only, like [BridgeStatusFrame].
///
/// Contract: `AgencyStationBridgeEndedFrame`.
final class BridgeEndedFrame extends StationFrame {
  const BridgeEndedFrame(this.reason);

  factory BridgeEndedFrame.fromJson(Map<String, Object?> j) => BridgeEndedFrame(j.str('reason'));

  /// Free text from the bridge.
  final String reason;

  @override
  StationEvent get event => StationEvent.ended;

  @override
  bool operator ==(Object other) => other is BridgeEndedFrame && other.reason == reason;

  @override
  int get hashCode => reason.hashCode;

  @override
  String toString() => 'BridgeEndedFrame($reason)';
}

/// Inbound audio under `media=pcm16`: base64 PCM16LE at 16 kHz.
///
/// Contract: `AgencyStationMediaFrame`.
final class MediaFrame extends StationFrame {
  const MediaFrame(this.payload);

  factory MediaFrame.fromJson(Map<String, Object?> j) => MediaFrame(j.obj('media').str('payload'));

  /// Base64. Decode with [decodePayload] only where the bytes are consumed.
  final String payload;

  Uint8List decodePayload() => base64.decode(payload);

  @override
  StationEvent get event => StationEvent.media;

  @override
  bool operator ==(Object other) => other is MediaFrame && other.payload == payload;

  @override
  int get hashCode => payload.hashCode;

  @override
  String toString() => 'MediaFrame(${payload.length} chars)';
}

/// Inbound audio under `media=alaw8`: one binary frame of raw G.711 A-law,
/// 8 kHz mono (160 bytes per 20 ms). Never JSON.
///
/// A hot audio path may skip this wrapper and hand the socket's bytes
/// straight to the player; it exists so a consumer's switch over
/// [StationFrame] can be exhaustive.
final class BinaryMediaFrame extends StationFrame {
  const BinaryMediaFrame(this.bytes);

  final Uint8List bytes;

  @override
  StationEvent get event => StationEvent.media;

  // Identity equality on purpose: comparing audio byte by byte is never what
  // a caller wants on this path.
  @override
  bool operator ==(Object other) => other is BinaryMediaFrame && identical(other.bytes, bytes);

  @override
  int get hashCode => identityHashCode(bytes);

  @override
  String toString() => 'BinaryMediaFrame(${bytes.length} bytes)';
}

/// A soft-phone call's state change: the whole `AgencyManualCall` row, sent on
/// every change and once more after a reconnect re-attaches an unsettled call.
///
/// The row is kept raw in [call] and decoded once, **tolerantly**, into
/// [manualCall]: a row this build cannot read gives a frame with a null
/// [manualCall] (which the station ignores), never an [UnknownFrame], so one
/// server-side field change cannot silence the soft phone's frames. The
/// lenient getters below read [call] directly for logs.
///
/// Contract: `AgencyStationManualCallFrame` (`agency/softphone.ts`).
final class ManualCallFrame extends StationFrame {
  ManualCallFrame(Map<String, Object?> call) : call = frozenMap(call), manualCall = ManualCall.tryFromJson(call);

  factory ManualCallFrame.fromJson(Map<String, Object?> j) => ManualCallFrame(j.obj('call'));

  /// The `AgencyManualCall` row, unchanged and unmodifiable.
  final Map<String, Object?> call;

  /// [call] decoded, or null when it does not read as a manual call.
  final ManualCall? manualCall;

  String? get id => _string('id');
  String? get sessionId => _string('session_id');
  String? get destinationE164 => _string('destination_e164');
  AttemptState get state => AttemptState.fromWire(_string('state'));
  bool get requiresDisposition => call['requires_disposition'] == true;
  DateTime? get bridgedAt {
    final v = _string('bridged_at');
    return v == null ? null : DateTime.tryParse(v)?.toUtc();
  }

  String? _string(String k) {
    final v = call[k];
    return v is String ? v : null;
  }

  @override
  StationEvent get event => StationEvent.manualCall;

  @override
  bool operator ==(Object other) => other is ManualCallFrame && jsonEquals(other.call, call);

  @override
  int get hashCode => jsonHash(call);

  @override
  String toString() => 'ManualCallFrame($id, ${call['state']})';
}

/// This agent's own queue changed between due and nothing due (or the reason
/// changed). Sent only on `strict` and `preferred` campaigns, only on a
/// change; the bootstrap's and the `ready` frame's `queue` carry the state at
/// join and at reconnect.
///
/// Contract: `AgencyStationQueueFrame` (`agency/station.ts`).
final class QueueFrame extends StationFrame {
  const QueueFrame({required this.campaignId, required this.queue});

  factory QueueFrame.fromJson(Map<String, Object?> j) =>
      QueueFrame(campaignId: j.str('campaign_id'), queue: QueueState.fromJson(j));

  final String campaignId;
  final QueueState queue;

  @override
  StationEvent get event => StationEvent.queue;

  @override
  bool operator ==(Object other) => other is QueueFrame && other.campaignId == campaignId && other.queue == queue;

  @override
  int get hashCode => Object.hash(campaignId, queue);

  @override
  String toString() => 'QueueFrame($campaignId, $queue)';
}

/// Late binding: a campaign dial placed for this agent, which they are shown
/// only if the customer answers (the `reserved` frame), started ringing
/// ([DialActivity.ringing] true) or ended unanswered (false). Sent to this
/// agent's socket only, two frames at most per dial; the `ready` frame's
/// [ReadyFrame.dialActivity] carries the same state at reconnect. Carries no
/// contact, number or attempt id on purpose.
///
/// Contract: `AgencyStationDialActivityFrame` (`agency/station.ts`).
final class DialActivityFrame extends StationFrame {
  const DialActivityFrame({required this.campaignId, required this.activity});

  factory DialActivityFrame.fromJson(Map<String, Object?> j) =>
      DialActivityFrame(campaignId: j.str('campaign_id'), activity: DialActivity.fromJson(j));

  final String campaignId;
  final DialActivity activity;

  @override
  StationEvent get event => StationEvent.dialActivity;

  @override
  bool operator ==(Object other) =>
      other is DialActivityFrame && other.campaignId == campaignId && other.activity == activity;

  @override
  int get hashCode => Object.hash(campaignId, activity);

  @override
  String toString() => 'DialActivityFrame($campaignId, $activity)';
}

/// Ring first (AS21): whether a predictive campaign's dials ring for the team
/// changed. Sent on a change, at most once a second, only to the campaign's
/// agents who are `available`; one entering `available` is sent the value
/// once. The `ready` frame's [ReadyFrame.teamDialActivity] carries it at
/// reconnect. Carries no contact, number or attempt id.
///
/// A new event rather than a new meaning of `dial_activity`: a build from
/// before it decodes it as an [UnknownFrame] and ignores it.
///
/// Contract: `AgencyStationTeamDialActivityFrame` (`agency/station.ts`).
final class TeamDialActivityFrame extends StationFrame {
  const TeamDialActivityFrame({required this.campaignId, required this.activity});

  factory TeamDialActivityFrame.fromJson(Map<String, Object?> j) =>
      TeamDialActivityFrame(campaignId: j.str('campaign_id'), activity: TeamDialActivity.fromJson(j));

  final String campaignId;
  final TeamDialActivity activity;

  @override
  StationEvent get event => StationEvent.teamDialActivity;

  @override
  bool operator ==(Object other) =>
      other is TeamDialActivityFrame && other.campaignId == campaignId && other.activity == activity;

  @override
  int get hashCode => Object.hash(campaignId, activity);

  @override
  String toString() => 'TeamDialActivityFrame($campaignId, $activity)';
}

/// An inbound call offered to or connected with this station changed: the
/// whole call, on every change, and once more right after `ready` on a
/// reconnect. Play the inbound chime once per call id, on `offered`.
///
/// The call is kept raw in [call] and decoded once, **tolerantly**, into
/// [inboundCall]: a call this build cannot read gives a frame with a null
/// [inboundCall] (which the station ignores), never an [UnknownFrame], so one
/// server-side field change cannot silence inbound calls. The lenient getters
/// read [call] directly for logs.
///
/// Contract: `AgencyStationInboundCallFrame` (`agency/inbound.ts`).
final class InboundCallFrame extends StationFrame {
  InboundCallFrame(Map<String, Object?> call) : call = frozenMap(call), inboundCall = InboundCall.tryFromJson(call);

  factory InboundCallFrame.fromJson(Map<String, Object?> j) => InboundCallFrame(j.obj('call'));

  /// The `AgencyInboundCall`, unchanged and unmodifiable.
  final Map<String, Object?> call;

  /// [call] decoded, or null when it does not read as an inbound call.
  final InboundCall? inboundCall;

  String? get id => _string('id');
  String? get sessionId => _string('session_id');
  InboundCallState get state => InboundCallState.fromWire(_string('state'));

  String? _string(String k) {
    final v = call[k];
    return v is String ? v : null;
  }

  @override
  StationEvent get event => StationEvent.inboundCall;

  @override
  bool operator ==(Object other) => other is InboundCallFrame && jsonEquals(other.call, call);

  @override
  int get hashCode => jsonHash(call);

  @override
  String toString() => 'InboundCallFrame($id, ${call['state']})';
}

/// "Your customer is waiting": a caller sticky to this agent is queued while
/// the agent is reserved, on a call or in wrap-up; they are offered the call
/// when they free, ahead of the team. Re-sent after a reconnect while the
/// caller still waits. [cleared] retires the notice for [inboundCallId] (taken,
/// overflowed or hung up).
///
/// Contract: `AgencyStationCustomerWaitingFrame` (`agency/inbound.ts`).
final class CustomerWaitingFrame extends StationFrame {
  const CustomerWaitingFrame({
    required this.inboundCallId,
    this.fromE164,
    this.matchName,
    required this.waitingSince,
    this.cleared = false,
  });

  factory CustomerWaitingFrame.fromJson(Map<String, Object?> j) => CustomerWaitingFrame(
    inboundCallId: j.str('inbound_call_id'),
    fromE164: j.strOrNull('from_e164'),
    matchName: j.strOrNull('match_name'),
    waitingSince: j.time('waiting_since'),
    cleared: j.boolOrNull('cleared') ?? false,
  );

  final String inboundCallId;

  /// E.164; null when withheld.
  final String? fromE164;

  /// The matched contact's display name, when the roster has one.
  final String? matchName;

  /// When the caller started waiting.
  final DateTime waitingSince;

  /// The caller no longer waits for this agent: remove the notice.
  final bool cleared;

  @override
  StationEvent get event => StationEvent.customerWaiting;

  @override
  bool operator ==(Object other) =>
      other is CustomerWaitingFrame &&
      other.inboundCallId == inboundCallId &&
      other.fromE164 == fromE164 &&
      other.matchName == matchName &&
      other.waitingSince == waitingSince &&
      other.cleared == cleared;

  @override
  int get hashCode => Object.hash(inboundCallId, fromE164, matchName, waitingSince, cleared);

  @override
  String toString() => 'CustomerWaitingFrame($inboundCallId, cleared: $cleared)';
}

/// A supervisor's message to this agent (floor assist: Talk to agent, Send
/// reminder). Plain text, never markup; show each [id] once.
///
/// Contract: `AgencyStationSupervisorMessageFrame` (`agency/floor-assist.ts`).
final class SupervisorMessageFrame extends StationFrame {
  const SupervisorMessageFrame({required this.id, required this.text, this.fromName, required this.sentAt});

  factory SupervisorMessageFrame.fromJson(Map<String, Object?> j) => SupervisorMessageFrame(
    id: j.str('id'),
    text: j.str('text'),
    fromName: j.strOrNull('from_name'),
    sentAt: j.time('sent_at'),
  );

  final String id;

  /// Trimmed, 1 to 500 characters.
  final String text;

  /// The sender's display name; null when the server could not read it (say
  /// "Your supervisor").
  final String? fromName;

  /// Server clock.
  final DateTime sentAt;

  @override
  StationEvent get event => StationEvent.supervisorMessage;

  @override
  bool operator ==(Object other) =>
      other is SupervisorMessageFrame &&
      other.id == id &&
      other.text == text &&
      other.fromName == fromName &&
      other.sentAt == sentAt;

  @override
  int get hashCode => Object.hash(id, text, fromName, sentAt);

  /// Never the text: it may hold a customer's details.
  @override
  String toString() => 'SupervisorMessageFrame($id, ${text.length} chars)';
}

/// A supervisor answered this agent's Need help: they are listening to the
/// call, or sent a message. `help_cleared` with reason `answered` follows at
/// once and is what ends the request on screen; this one says who and how.
///
/// Contract: `AgencyStationHelpAnsweredFrame` (`agency/floor-assist.ts`).
final class HelpAnsweredFrame extends StationFrame {
  HelpAnsweredFrame({required this.raisedAt, this.byName, required this.how, String? howRaw})
    : howRaw = howRaw ?? how.wire;

  factory HelpAnsweredFrame.fromJson(Map<String, Object?> j) {
    final how = j.str('how');
    return HelpAnsweredFrame(
      raisedAt: j.time('raised_at'),
      byName: j.strOrNull('by_name'),
      how: HelpAnswerHow.fromWire(how),
      howRaw: how,
    );
  }

  /// The request answered: its [SessionHelp.raisedAt].
  final DateTime raisedAt;

  /// Who answered; null when their name could not be read.
  final String? byName;
  final HelpAnswerHow how;
  final String howRaw;

  @override
  StationEvent get event => StationEvent.helpAnswered;

  @override
  bool operator ==(Object other) =>
      other is HelpAnsweredFrame && other.raisedAt == raisedAt && other.byName == byName && other.howRaw == howRaw;

  @override
  int get hashCode => Object.hash(raisedAt, byName, howRaw);

  @override
  String toString() => 'HelpAnsweredFrame(${raisedAt.toIso8601String()}, $howRaw)';
}

/// This agent's Need help ended. Clear it only when [raisedAt] is the request
/// on screen: a late frame about an earlier request never clears a newer one.
///
/// Contract: `AgencyStationHelpClearedFrame` (`agency/floor-assist.ts`).
final class HelpClearedFrame extends StationFrame {
  HelpClearedFrame({required this.raisedAt, required this.reason, String? reasonRaw})
    : reasonRaw = reasonRaw ?? reason.wire;

  factory HelpClearedFrame.fromJson(Map<String, Object?> j) {
    final reason = j.str('reason');
    return HelpClearedFrame(
      raisedAt: j.time('raised_at'),
      reason: HelpClearedReason.fromWire(reason),
      reasonRaw: reason,
    );
  }

  /// The request that ended: its [SessionHelp.raisedAt].
  final DateTime raisedAt;
  final HelpClearedReason reason;
  final String reasonRaw;

  @override
  StationEvent get event => StationEvent.helpCleared;

  @override
  bool operator ==(Object other) =>
      other is HelpClearedFrame && other.raisedAt == raisedAt && other.reasonRaw == reasonRaw;

  @override
  int get hashCode => Object.hash(raisedAt, reasonRaw);

  @override
  String toString() => 'HelpClearedFrame(${raisedAt.toIso8601String()}, $reasonRaw)';
}

// ─── Payload types ──────────────────────────────────────────────────────────

/// An agent's own queue on a `strict` or `preferred` campaign: something is
/// due now, or nothing is and why.
///
/// A [reason] this build does not know is [QueueIdleReason.unknown], with the
/// wire string kept in [reasonRaw]: the station still says "Nothing due now".
///
/// Contract: `AgencyQueueState` (`agency/station.ts`).
@immutable
final class QueueState {
  QueueState({required this.due, this.reason, String? reasonRaw, this.nextDueAt})
    : reasonRaw = reasonRaw ?? reason?.wire;

  factory QueueState.fromJson(Map<String, Object?> j) {
    final reason = j.strOrNull('reason');
    return QueueState(
      due: j.boolean('due'),
      reason: reason == null ? null : QueueIdleReason.fromWire(reason),
      reasonRaw: reason,
      nextDueAt: j.timeOrNull('next_due_at'),
    );
  }

  /// Something is due for this agent now. When `true`, [reason] is null.
  final bool due;

  /// Why nothing is due; null when [due].
  final QueueIdleReason? reason;
  final String? reasonRaw;

  /// When this agent's next contact falls due; null when none is scheduled.
  final DateTime? nextDueAt;

  Map<String, Object?> toJson() => <String, Object?>{
    'due': due,
    'reason': reasonRaw,
    'next_due_at': nextDueAt == null ? null : isoUtc(nextDueAt!),
  };

  @override
  bool operator ==(Object other) =>
      other is QueueState && other.due == due && other.reasonRaw == reasonRaw && other.nextDueAt == nextDueAt;

  @override
  int get hashCode => Object.hash(due, reasonRaw, nextDueAt);

  @override
  String toString() => due ? 'QueueState(due)' : 'QueueState($reasonRaw, next: $nextDueAt)';
}

/// What the dialer is doing for this agent that their screen cannot otherwise
/// show (late binding): whether a hidden dial is ringing now, and how many in a
/// row ended unanswered since the last campaign call they were shown
/// (`reserved`). A `reserved` frame resets the count server-side; the client
/// clears it there. An inbound or soft-phone call does not reset it.
///
/// Contract: `AgencyDialActivity` (`agency/station.ts`).
@immutable
final class DialActivity {
  const DialActivity({required this.ringing, required this.unansweredInARow});

  factory DialActivity.fromJson(Map<String, Object?> j) {
    final unanswered = j.integer('unanswered_in_a_row');
    // A count, as the console's `parseDialActivity` holds it: never below 0.
    if (unanswered < 0) throw FormatException('unanswered_in_a_row must not be negative: $unanswered');
    return DialActivity(ringing: j.boolean('ringing'), unansweredInARow: unanswered);
  }

  /// [value] as dial activity, or null when absent or unreadable. For the
  /// optional `ready.dial_activity`: a cosmetic field this build cannot read
  /// must never cost the agent the reconnect snapshot it rides on. The
  /// `dial_activity` frame itself stays strict ([DialActivityFrame.fromJson]).
  static DialActivity? tryFromJson(Object? value) {
    if (value is! Map<String, Object?>) return null;
    try {
      return DialActivity.fromJson(value);
    } on FormatException {
      return null;
    }
  }

  /// A hidden dial for this agent is ringing now.
  final bool ringing;

  /// Hidden dials in a row that ended unanswered, since the last campaign
  /// call the agent was shown (`reserved`); an inbound or soft-phone call does
  /// not reset it.
  final int unansweredInARow;

  Map<String, Object?> toJson() => <String, Object?>{'ringing': ringing, 'unanswered_in_a_row': unansweredInARow};

  @override
  bool operator ==(Object other) =>
      other is DialActivity && other.ringing == ringing && other.unansweredInARow == unansweredInARow;

  @override
  int get hashCode => Object.hash(ringing, unansweredInARow);

  @override
  String toString() => 'DialActivity(ringing: $ringing, unanswered: $unansweredInARow)';
}

/// Ring first (AS21): whether any of a predictive campaign's dials, which ring
/// with no agent until the customer answers, is ringing now. A yes or no, not
/// a count.
///
/// Contract: `AgencyTeamDialActivity` (`agency/station.ts`).
@immutable
final class TeamDialActivity {
  const TeamDialActivity({required this.ringing});

  factory TeamDialActivity.fromJson(Map<String, Object?> j) => TeamDialActivity(ringing: j.boolean('ringing'));

  /// [value] as team dial activity, or null when absent or unreadable (the
  /// optional `ready.team_dial_activity`; the frame itself stays strict).
  static TeamDialActivity? tryFromJson(Object? value) {
    if (value is! Map<String, Object?>) return null;
    try {
      return TeamDialActivity.fromJson(value);
    } on FormatException {
      return null;
    }
  }

  /// At least one of the campaign's ring-first dials is ringing now.
  final bool ringing;

  Map<String, Object?> toJson() => <String, Object?>{'ringing': ringing};

  @override
  bool operator ==(Object other) => other is TeamDialActivity && other.ringing == ringing;

  @override
  int get hashCode => ringing.hashCode;

  @override
  String toString() => 'TeamDialActivity(ringing: $ringing)';
}

/// The contact handed to the agent at reservation.
///
/// Contract: `AgencyReservedAttempt`.
@immutable
class ReservedAttempt {
  ReservedAttempt({
    required this.attemptId,
    required this.campaignId,
    required this.campaignName,
    required this.contactId,
    required this.phoneE164,
    required this.callerId,
    required this.attemptNumber,
    required Map<String, Object?> context,
    required List<PriorAttempt> priorAttempts,
    this.redial,
    this.promise,
    this.callback,
    this.facts,
  }) : context = frozenMap(context),
       priorAttempts = List.unmodifiable(priorAttempts);

  factory ReservedAttempt.fromJson(Map<String, Object?> j) => ReservedAttempt(
    attemptId: j.str('attempt_id'),
    campaignId: j.str('campaign_id'),
    campaignName: j.str('campaign_name'),
    contactId: j.str('contact_id'),
    phoneE164: j.str('phone_e164'),
    callerId: j.str('caller_id'),
    attemptNumber: j.integer('attempt_number'),
    context: j.obj('context'),
    priorAttempts: j.list('prior_attempts', PriorAttempt.fromJson),
    redial: RedialInfo.tryFromJson(j['redial']),
    promise: ContactPromise.tryFromJson(j['promise']),
    callback: AttemptCallback.tryFromJson(j['callback']),
    facts: CustomerFacts.tryFromJson(j['facts']),
  );

  final String attemptId;
  final String campaignId;
  final String campaignName;
  final String contactId;

  /// E.164, as dialled.
  final String phoneE164;

  /// The caller ID this attempt dials from.
  final String callerId;

  /// 1-based, per roster row; resets in every retry campaign.
  final int attemptNumber;

  /// Every non-phone CSV column, original headers as keys, in CSV order.
  /// Untrusted display text; render through `ContextDisplay.resolve`.
  final Map<String, Object?> context;

  /// Earlier dials of this person across the retry lineage, newest first.
  final List<PriorAttempt> priorAttempts;

  /// Set when this call is a wrap-up redial (`POST /sessions/:id/redial`);
  /// null on a call the pacing engine placed.
  final RedialInfo? redial;

  /// The contact's latest promise to pay (PT9), shown as the agent reaches
  /// them; null when there is none (or from a server that predates it).
  final ContactPromise? promise;

  /// Set when this dial is a booked call-later coming due (BE-4): "Call later
  /// · You said you will call at 3:00 PM" when [AttemptCallback.bookedByMe].
  /// Null on every other dial, or from an older server.
  final AttemptCallback? callback;

  /// The customer's name, place and fact tiles, parsed by the server (BE-6);
  /// null from an older server: read [context] through `ContextDisplay`.
  final CustomerFacts? facts;

  @override
  bool operator ==(Object other) =>
      other is ReservedAttempt &&
      other.runtimeType == runtimeType &&
      other.attemptId == attemptId &&
      other.campaignId == campaignId &&
      other.campaignName == campaignName &&
      other.contactId == contactId &&
      other.phoneE164 == phoneE164 &&
      other.callerId == callerId &&
      other.attemptNumber == attemptNumber &&
      jsonEquals(other.context, context) &&
      listEquals(other.priorAttempts, priorAttempts) &&
      other.redial == redial &&
      other.promise == promise &&
      other.callback == callback &&
      other.facts == facts;

  @override
  int get hashCode => Object.hash(
    attemptId,
    campaignId,
    campaignName,
    contactId,
    phoneE164,
    callerId,
    attemptNumber,
    jsonHash(context),
    listHash(priorAttempts),
    redial,
    promise,
    callback,
    facts,
  );
}

/// A contact's latest promise to pay (PT6, PT7).
///
/// Contract: `AgencyContactPromise` (`agency/promise.ts`).
@immutable
final class ContactPromise {
  ContactPromise({required this.date, this.amount, required this.state, String? stateRaw})
    : stateRaw = stateRaw ?? state.wire;

  /// Null when [raw] is absent or not an object, or lacks a date: an older
  /// server, or no promise.
  static ContactPromise? tryFromJson(Object? raw) {
    if (raw is! Map<String, Object?>) return null;
    final date = raw['date'];
    if (date is! String || date.isEmpty) return null;
    final amount = raw['amount'];
    final state = raw['state'];
    return ContactPromise(
      date: date,
      amount: amount is String && amount.isNotEmpty ? amount : null,
      state: PromiseState.fromWire(state is String ? state : null),
      stateRaw: state is String ? state : null,
    );
  }

  /// The promised payment date, `YYYY-MM-DD` on the customer's calendar.
  final String date;

  /// A two-place decimal string (`"12500.00"`), or null when none was given.
  /// No currency: none is configured.
  final String? amount;
  final PromiseState state;
  final String? stateRaw;

  @override
  bool operator ==(Object other) =>
      other is ContactPromise && other.date == date && other.amount == amount && other.stateRaw == stateRaw;

  @override
  int get hashCode => Object.hash(date, amount, stateRaw);
}

/// A wrap-up redial, as the reserved (or active) attempt carries it: the
/// attempt it redials, which redial this is, and how many are left after it.
///
/// Contract: `AgencyRedialInfo`.
@immutable
final class RedialInfo {
  const RedialInfo({required this.ofAttemptId, required this.number, required this.remaining});

  factory RedialInfo.fromJson(Map<String, Object?> j) =>
      RedialInfo(ofAttemptId: j.str('of_attempt_id'), number: j.integer('number'), remaining: j.integer('remaining'));

  /// [value] as a redial, or null when absent or unreadable. An optional
  /// add-on to the attempt: one this build cannot read must never cost the
  /// agent the call it rides on (the frame would be an [UnknownFrame]).
  static RedialInfo? tryFromJson(Object? value) {
    if (value is! Map<String, Object?>) return null;
    try {
      return RedialInfo.fromJson(value);
    } on FormatException {
      return null;
    }
  }

  /// The attempt this call redials (closed with the system code `redialed`).
  final String ofAttemptId;

  /// 1 for the first redial of a call, 2 for the second.
  final int number;

  /// Redials left after this one.
  final int remaining;

  /// How many redials the call allows in all: this one, those before it and
  /// those left ("Redial 1 of 2").
  int get limit => number + remaining;

  @override
  bool operator ==(Object other) =>
      other is RedialInfo && other.ofAttemptId == ofAttemptId && other.number == number && other.remaining == remaining;

  @override
  int get hashCode => Object.hash(ofAttemptId, number, remaining);

  @override
  String toString() => 'RedialInfo($number of ${number + remaining}, of: $ofAttemptId)';
}

/// An attempt a reconnecting socket found still live.
///
/// Contract: `AgencyActiveAttempt`.
final class ActiveAttempt extends ReservedAttempt {
  ActiveAttempt({
    required super.attemptId,
    required super.campaignId,
    required super.campaignName,
    required super.contactId,
    required super.phoneE164,
    required super.callerId,
    required super.attemptNumber,
    required super.context,
    required super.priorAttempts,
    super.redial,
    super.promise,
    super.callback,
    super.facts,
    required this.bridgedAt,
    required this.state,
    String? stateRaw,
  }) : stateRaw = stateRaw ?? state.wire;

  factory ActiveAttempt.fromJson(Map<String, Object?> j) {
    final base = ReservedAttempt.fromJson(j);
    final state = j.str('state');
    return ActiveAttempt(
      attemptId: base.attemptId,
      campaignId: base.campaignId,
      campaignName: base.campaignName,
      contactId: base.contactId,
      phoneE164: base.phoneE164,
      callerId: base.callerId,
      attemptNumber: base.attemptNumber,
      context: base.context,
      priorAttempts: base.priorAttempts,
      redial: base.redial,
      promise: base.promise,
      callback: base.callback,
      facts: base.facts,
      bridgedAt: j.timeOrNull('bridged_at'),
      state: AttemptState.fromWire(state),
      stateRaw: state,
    );
  }

  /// Null while still pre-answer; set ⇒ the customer may already be speaking.
  final DateTime? bridgedAt;
  final AttemptState state;
  final String stateRaw;

  bool get isLive => bridgedAt != null;

  @override
  bool operator ==(Object other) =>
      super == other && other is ActiveAttempt && other.bridgedAt == bridgedAt && other.stateRaw == stateRaw;

  @override
  int get hashCode => Object.hash(super.hashCode, bridgedAt, stateRaw);
}

/// One earlier dial of the same person.
///
/// Contract: `AgencyPriorAttempt`. `dispositionCode` may come from a parent
/// campaign's catalog: fall back to the raw code beside [campaignName].
@immutable
final class PriorAttempt {
  PriorAttempt({
    required this.attemptNumber,
    this.outcome,
    String? outcomeRaw,
    this.dispositionCode,
    this.notes,
    this.endedAt,
    required this.campaignId,
    required this.campaignName,
    this.dialedAt,
    this.promiseDate,
    this.promiseAmount,
    this.attemptId,
    this.callType,
    this.agentName,
    this.byMe = false,
    this.canPlay = false,
  }) : outcomeRaw = outcomeRaw ?? outcome?.wire;

  factory PriorAttempt.fromJson(Map<String, Object?> j) {
    final outcome = j.strOrNull('outcome');
    return PriorAttempt(
      attemptNumber: j.integer('attempt_number'),
      outcome: outcome == null ? null : AttemptOutcome.fromWire(outcome),
      outcomeRaw: outcome,
      dispositionCode: j.strOrNull('disposition_code'),
      notes: j.strOrNull('notes'),
      endedAt: j.timeOrNull('ended_at'),
      campaignId: j.str('campaign_id'),
      campaignName: j.str('campaign_name'),
      dialedAt: j.timeOrNull('dialed_at'),
      promiseDate: j.strOrNull('promise_date'),
      promiseAmount: j.strOrNull('promise_amount'),
      // What agents can see (AV4, AV6): all optional, absent from an older server.
      attemptId: j.strOrNull('attempt_id'),
      callType: j.strOrNull('call_type'),
      agentName: j.strOrNull('agent_name'),
      byMe: j.boolOrNull('by_me') ?? false,
      canPlay: j.boolOrNull('can_play') ?? false,
    );
  }

  final int attemptNumber;
  final AttemptOutcome? outcome;
  final String? outcomeRaw;
  final String? dispositionCode;
  final String? notes;
  final DateTime? endedAt;
  final String campaignId;
  final String campaignName;
  final DateTime? dialedAt;

  /// The promise to pay recorded on this attempt (PT9): `YYYY-MM-DD` and a
  /// two-place decimal string; null without one.
  final String? promiseDate;
  final String? promiseAmount;

  /// What agents can see (AV4): the attempt's id, the call's type (`dialler`
  /// today), who took it and whether that was this agent ("You"). Null or
  /// false from an older server.
  final String? attemptId;
  final String? callType;
  final String? agentName;
  final bool byMe;

  /// AV6: the campaign lets this agent play the recording
  /// (`GET /proxy/agency/my-recordings/dialler/:attempt_id`). The app does
  /// not play it yet.
  final bool canPlay;

  @override
  bool operator ==(Object other) =>
      other is PriorAttempt &&
      other.attemptId == attemptId &&
      other.callType == callType &&
      other.agentName == agentName &&
      other.byMe == byMe &&
      other.canPlay == canPlay &&
      other.attemptNumber == attemptNumber &&
      other.outcomeRaw == outcomeRaw &&
      other.dispositionCode == dispositionCode &&
      other.notes == notes &&
      other.endedAt == endedAt &&
      other.campaignId == campaignId &&
      other.campaignName == campaignName &&
      other.dialedAt == dialedAt &&
      other.promiseDate == promiseDate &&
      other.promiseAmount == promiseAmount;

  @override
  int get hashCode => Object.hash(
    attemptNumber,
    outcomeRaw,
    dispositionCode,
    notes,
    endedAt,
    campaignId,
    campaignName,
    dialedAt,
    promiseDate,
    promiseAmount,
    attemptId,
    callType,
    agentName,
    byMe,
    canPlay,
  );
}

/// A `released` the socket was away for. History, not a live transition: do
/// not feed it through the live `released` handler.
///
/// Contract: `AgencyMissedRelease`.
@immutable
final class MissedRelease {
  MissedRelease({
    required this.attemptId,
    required this.reason,
    String? reasonRaw,
    required this.requiresDisposition,
    required this.message,
    required this.endedAt,
  }) : reasonRaw = reasonRaw ?? reason.wire;

  factory MissedRelease.fromJson(Map<String, Object?> j) {
    final reason = j.str('reason');
    return MissedRelease(
      attemptId: j.str('attempt_id'),
      reason: ReleaseReason.fromWire(reason),
      reasonRaw: reason,
      requiresDisposition: j.boolean('requires_disposition'),
      message: j.str('message'),
      endedAt: j.time('ended_at'),
    );
  }

  final String attemptId;
  final ReleaseReason reason;
  final String reasonRaw;
  final bool requiresDisposition;
  final String message;
  final DateTime endedAt;

  @override
  bool operator ==(Object other) =>
      other is MissedRelease &&
      other.attemptId == attemptId &&
      other.reasonRaw == reasonRaw &&
      other.requiresDisposition == requiresDisposition &&
      other.message == message &&
      other.endedAt == endedAt;

  @override
  int get hashCode => Object.hash(attemptId, reasonRaw, requiresDisposition, message, endedAt);
}

/// The whole of a wrap-up, as one value. The countdown is `endsAt - now`,
/// re-synced on every `wrapup` frame.
///
/// Contract: `AgencyWrapupState`.
@immutable
final class WrapupState {
  WrapupState({
    required this.attemptId,
    this.endsAt,
    required this.secondsTotal,
    required this.autoReturn,
    required this.requiresDisposition,
    required this.dispositionSubmitted,
    this.heldReason,
    String? heldReasonRaw,
    this.redialRemaining,
  }) : heldReasonRaw = heldReasonRaw ?? heldReason?.wire;

  factory WrapupState.fromJson(Map<String, Object?> j) {
    final held = j.strOrNull('held_reason');
    return WrapupState(
      attemptId: j.str('attempt_id'),
      endsAt: j.timeOrNull('ends_at'),
      secondsTotal: j.integer('seconds_total'),
      autoReturn: j.boolean('auto_return'),
      requiresDisposition: j.boolean('requires_disposition'),
      dispositionSubmitted: j.boolean('disposition_submitted'),
      heldReason: held == null ? null : WrapupHoldReason.fromWire(held),
      heldReasonRaw: held,
      redialRemaining: _redialRemaining(j),
    );
  }

  final String attemptId;

  /// When wrap-up returns the agent to the pool. **Null means no deadline**
  /// (auto-return off, or held): it ends when the agent acts. Never "expired".
  final DateTime? endsAt;

  /// The campaign's `wrapup_seconds`. Zero means no timer, not no wrap-up.
  final int secondsTotal;
  final bool autoReturn;
  final bool requiresDisposition;
  final bool dispositionSubmitted;

  /// Why an expired (or timerless) wrap-up did not return the agent. Null
  /// while it is simply running.
  final WrapupHoldReason? heldReason;
  final String? heldReasonRaw;

  /// Lenient, as [RedialInfo.tryFromJson]: an unreadable count reads as "not
  /// offered" rather than costing the agent the wrap-up frame.
  static int? _redialRemaining(Map<String, Object?> j) {
    try {
      final n = j.integerOrNull('redial_remaining');
      return n == null || n < 0 ? null : n;
    } on FormatException {
      return null;
    }
  }

  /// Wrap-up redial: how many more times the agent may redial this customer
  /// from this wrap-up. **Null: redial is not offered** (hide it); `0`: the
  /// limit is used up (show it disabled); more: offer it.
  final int? redialRemaining;

  @override
  bool operator ==(Object other) =>
      other is WrapupState &&
      other.attemptId == attemptId &&
      other.endsAt == endsAt &&
      other.secondsTotal == secondsTotal &&
      other.autoReturn == autoReturn &&
      other.requiresDisposition == requiresDisposition &&
      other.dispositionSubmitted == dispositionSubmitted &&
      other.heldReasonRaw == heldReasonRaw &&
      other.redialRemaining == redialRemaining;

  @override
  int get hashCode => Object.hash(
    attemptId,
    endsAt,
    secondsTotal,
    autoReturn,
    requiresDisposition,
    dispositionSubmitted,
    heldReasonRaw,
    redialRemaining,
  );
}

/// Timing the client must obey rather than hardcode.
///
/// Contract: `AgencyStationIntervals` (`agency/session.ts`; milliseconds on the
/// wire). [deferredHangup] is optional as in the console's reading
/// (`api/agency/agency.ts`), so a payload without it degrades to a default.
@immutable
final class StationIntervals {
  const StationIntervals({
    required this.heartbeat,
    required this.heartbeatGrace,
    required this.reservationLease,
    required this.countdown,
    this.deferredHangup,
  });

  factory StationIntervals.fromJson(Map<String, Object?> j) {
    final deferred = j.integerOrNull('deferred_hangup_ms');
    return StationIntervals(
      heartbeat: Duration(milliseconds: j.integer('heartbeat_ms')),
      heartbeatGrace: Duration(milliseconds: j.integer('heartbeat_grace_ms')),
      reservationLease: Duration(milliseconds: j.integer('reservation_lease_ms')),
      countdown: Duration(milliseconds: j.integer('countdown_ms')),
      deferredHangup: deferred == null ? null : Duration(milliseconds: deferred),
    );
  }

  /// How often to send `ping` (design: 10 s).
  final Duration heartbeat;

  /// Silence after which the server closes with 4408.
  final Duration heartbeatGrace;

  /// The `reserved` → dial lease. Informational.
  final Duration reservationLease;

  /// The auto-connect countdown before audio bridges.
  final Duration countdown;

  /// How long a live call is held for this session to reconnect.
  final Duration? deferredHangup;

  Map<String, Object?> toJson() {
    final json = <String, Object?>{
      'heartbeat_ms': heartbeat.inMilliseconds,
      'heartbeat_grace_ms': heartbeatGrace.inMilliseconds,
      'reservation_lease_ms': reservationLease.inMilliseconds,
      'countdown_ms': countdown.inMilliseconds,
    };
    putIfSet(json, 'deferred_hangup_ms', deferredHangup?.inMilliseconds);
    return json;
  }

  @override
  bool operator ==(Object other) =>
      other is StationIntervals &&
      other.heartbeat == heartbeat &&
      other.heartbeatGrace == heartbeatGrace &&
      other.reservationLease == reservationLease &&
      other.countdown == countdown &&
      other.deferredHangup == deferredHangup;

  @override
  int get hashCode => Object.hash(heartbeat, heartbeatGrace, reservationLease, countdown, deferredHangup);
}

// ─── Close codes ────────────────────────────────────────────────────────────

/// What the station socket's close code tells the client to do.
///
/// Contract: `AGENCY_STATION_CLOSE`. A code not listed here (or none) is an
/// ordinary drop: retry with a fresh token.
///
/// Three outcomes: [isTerminal] (stop: no retry on this socket's session or
/// upgrade), [boundsRetries] (retry, but give up after a few in a row), and
/// otherwise retry like any drop.
enum StationCloseCode {
  /// Token missing, expired, used or wrong. Re-mint and retry.
  tokenRejected(4401),

  /// Session unknown or left. Terminal: re-bootstrap, never retry this session.
  sessionGone(4404),

  /// No `ping` within the grace window. Re-mint and retry.
  heartbeatTimeout(4408),

  /// Another socket took over this session. Terminal: do not retry.
  superseded(4409),

  /// 1008: the upgrade itself was refused (an unknown `client=` or `media=`,
  /// or a bad session id; the close reason says which). Terminal: the same
  /// upgrade is refused again and a fresh token does not change it. This
  /// build sends something this server does not speak.
  invalidUpgrade(1008),

  /// 1011: the server could not run the station handler. Retryable, but
  /// [boundsRetries]: a server that is up and broken, not a network drop.
  internalError(1011);

  const StationCloseCode(this.code);
  final int code;

  static StationCloseCode? fromCode(int? code) => switch (code) {
    4401 => tokenRejected,
    4404 => sessionGone,
    4408 => heartbeatTimeout,
    4409 => superseded,
    1008 => invalidUpgrade,
    1011 => internalError,
    _ => null,
  };

  /// Whether to stop: no retry on this socket's session or upgrade.
  bool get isTerminal => this == sessionGone || this == superseded || this == invalidUpgrade;

  /// Whether a retry is in order but must be capped: give up after a few of
  /// these in a row rather than retrying forever.
  bool get boundsRetries => this == internalError;
}

// ─── Client frames ──────────────────────────────────────────────────────────

/// A frame the app sends on the station socket. Only `ping` and `media` are
/// read by the server (`hangup` is withdrawn: use the HTTP route).
///
/// Contract: `AgencyStationClientFrame`.
@immutable
sealed class StationClientFrame {
  const StationClientFrame();

  /// The frame's JSON text.
  String encode();

  Map<String, Object?> toJson();

  /// Reads a client frame back (tests, and logs of what was sent). Null when
  /// [text] is not a `ping` or `media` frame.
  static StationClientFrame? decode(String text) {
    try {
      final j = jsonDecode(text);
      if (j is! Map<String, Object?>) return null;
      return switch (j['event']) {
        'ping' => PingFrame(ts: j.epochMsOrNull('ts')),
        'media' => MediaClientFrame(j.obj('media').str('payload')),
        _ => null,
      };
    } on FormatException {
      return null;
    }
  }
}

/// Liveness: renews the agent's lease; the server echoes [ts] in `pong`.
///
/// Contract: `AgencyStationPingFrame`.
final class PingFrame extends StationClientFrame {
  const PingFrame({this.ts});

  /// Client clock, epoch ms.
  final int? ts;

  /// The ping's text without building a frame object or a map.
  static String encodeTs(int? ts) => ts == null ? '{"event":"ping"}' : '{"event":"ping","ts":$ts}';

  @override
  String encode() => encodeTs(ts);

  @override
  Map<String, Object?> toJson() => <String, Object?>{'event': 'ping', if (ts != null) 'ts': ts};

  @override
  bool operator ==(Object other) => other is PingFrame && other.ts == ts;

  @override
  int get hashCode => ts.hashCode;
}

/// Outbound audio under `media=pcm16`: base64 PCM16LE at 16 kHz. Under
/// `media=alaw8` audio goes as binary frames instead and never as this.
///
/// Contract: `AgencyStationMediaFrame`.
final class MediaClientFrame extends StationClientFrame {
  const MediaClientFrame(this.payload);

  /// Base64 of one PCM16LE frame.
  final String payload;

  /// The frame's text from an already-encoded payload: one string, no map.
  /// Base64 needs no JSON escaping, so it is interpolated as is.
  static String encodePayload(String base64Payload) => '{"event":"media","media":{"payload":"$base64Payload"}}';

  /// The frame's text from raw PCM16LE bytes.
  static String encodePcm(Uint8List pcm) => encodePayload(base64.encode(pcm));

  @override
  String encode() => encodePayload(payload);

  @override
  Map<String, Object?> toJson() => <String, Object?>{
    'event': 'media',
    'media': <String, Object?>{'payload': payload},
  };

  @override
  bool operator ==(Object other) => other is MediaClientFrame && other.payload == payload;

  @override
  int get hashCode => payload.hashCode;
}

/// The organisation's account went on hold, its hold changed, or it was
/// restored ([access] null). Always the agent's view (docs/tenant-access.md
/// TA13, TA14): the agent message, never the reason.
///
/// Contract: `AgencyStationTenantAccessFrame` (`agency/station.ts`).
final class TenantAccessFrame extends StationFrame {
  const TenantAccessFrame({this.access});

  factory TenantAccessFrame.fromJson(Map<String, Object?> j) {
    final raw = j.objOrNull('access');
    return TenantAccessFrame(access: raw == null ? null : TenantAccessView.fromJson(raw));
  }

  /// Null: the account is active again.
  final TenantAccessView? access;

  @override
  StationEvent get event => StationEvent.tenantAccess;

  @override
  bool operator ==(Object other) => other is TenantAccessFrame && other.access == access;

  @override
  int get hashCode => access.hashCode;

  @override
  String toString() => 'TenantAccessFrame(${access?.levelRaw ?? 'active'})';
}
