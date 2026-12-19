import 'package:agency_wire/agency_wire.dart' as wire;

import '../inbound/inbound_call_rules.dart';
import '../inbound/inbound_copy.dart';
import '../lifecycle/lifecycle_policy.dart' show isCallPhase;
import '../softphone/call_state.dart' show softphonePhase;
import '../softphone/softphone_view.dart' show SoftphonePhase;

import 'contact_context.dart';
import 'server_clock.dart';
import 'station_copy.dart';
import 'station_signals.dart';
import 'station_state.dart';
import 'station_view.dart';

/// Derives the [StationView] the screens render from the core's state.
///
/// Memoised slice by slice: a slice whose inputs are the same objects as last
/// time is returned as the SAME instance, so `select` on it never rebuilds a
/// widget, and the `==` that filters provider updates short-circuits. The
/// contact panel in particular (regex heuristics over every roster column) is
/// built once per call, not once per heartbeat.
///
/// Every server time is mapped to this device's clock. The offset is applied
/// with a little hysteresis ([offsetStep]): the median moves by a few ms on
/// most pongs, and re-anchoring every timer on screen for that is churn.
class StationViewMapper {
  static const offsetStep = 200;

  int _offset = 0;

  // call
  Object? _callAttempt;
  DateTime? _callBridgedAt;
  int? _callCountdown;
  int _callOffset = 0;
  List<wire.Disposition>? _callCatalog;
  wire.ContextDisplay? _callDisplay;
  bool _callRecording = false;
  bool _callMasked = false;
  CallView? _call;

  // lists
  List<wire.BreakReason>? _breakSource;
  List<BreakOption> _breakOptions = const [];
  List<wire.Disposition>? _dispositionSource;
  List<DispositionOption> _dispositions = const [];

  // release / missed / wrapup
  wire.ReleasedFrame? _releaseSource;
  ReleaseView? _release;
  wire.MissedRelease? _missedSource;
  MissedReleaseView? _missed;
  WrapupAnchor? _wrapupSource;
  bool _wrapupSaved = false;
  ({int? remaining})? _wrapupRedial;
  bool _wrapupRedialPlaced = false;
  WrapupView? _wrapup;

  // inbound
  wire.InboundCall? _inboundSource;
  int _inboundOffset = 0;
  String? _inboundFailure;
  bool _inboundMasked = false;
  InboundCallView? _inbound;
  wire.CustomerWaitingFrame? _waitingSource;
  int _waitingOffset = 0;
  CustomerWaitingView? _waiting;

  // queue
  wire.QueueState? _queueSource;
  int _queueOffset = 0;
  QueueView? _queue;

  /// The offset the view applies now.
  int get appliedOffsetMs => _offset;

  /// Moves the applied offset to [offsetMs] when it has moved by
  /// [offsetStep] or more, and returns the offset applied. [map] does this
  /// itself; a soft-phone session, which has no campaign view, calls it alone
  /// so its timers get the same hysteresis.
  int applyOffset(int offsetMs) {
    if ((offsetMs - _offset).abs() >= offsetStep) _offset = offsetMs;
    return _offset;
  }

  StationView map({
    required String campaignId,
    required String campaignName,
    required String? sessionId,
    required StationState s,
    required wire.SessionBootstrap? bootstrap,
    required List<wire.Disposition> catalog,
    required List<wire.BreakReason> breakReasons,
    required String? pendingBreakCode,
    required AudioView audio,
    required NotesView notes,
    required StationBusy busy,
    required String? actionError,
    required String? fatal,
    required String? dispositionSavedCode,
    required ({String attemptId, int seconds})? countdown,
    required DateTime? reconnectDeadline,
    required Duration? reconnectWindow,
    required String? dncOutcome,
    required bool missedReleaseDismissed,
    required bool awayPauseRequested,
    ({int? remaining})? redialOverride,
    bool redialPlaced = false,
    String? inboundHangupFailure,
    String? inboundNotice,
    bool awayRang = false,
    String? awayNoRing,
    bool dialGapHeld = false,
    HelpView help = const HelpView(),
    int readyCount = 0,
  }) {
    applyOffset(s.clockOffsetMs);
    // The call decides ahead of `agent_state` (`StationState.effectiveState`).
    final shown = s.effectiveState;
    final phase = phaseOf(shown);
    final link = linkOf(s.connection);
    // `since` dates the state `agent_state` stated, not one the call implies.
    final phaseSince = shown == s.agentState ? correctedInstant(s.agentStateSince, _offset) : null;

    BreakInfo? onBreak;
    if (phase == AgentPhase.onBreak) {
      // The server's reason first (it survives the app being killed). Only
      // when it sent none (a server older than the field) is a pause this app
      // asked for while away the honest reading.
      final code = s.breakReasonCode ?? (awayPauseRequested ? wire.ReservedBreakCode.deviceAway.wire : '');
      // Back from the app's own `away_ring`: the server reports `device_away`, but the phone was
      // ringing for inbound calls while the agent was away, and the card says so.
      final rang = awayRang && code == wire.ReservedBreakCode.deviceAway.wire;
      onBreak = BreakInfo(
        code: code,
        label: rang ? awayRingBreakLabel : breakLabel(code, breakReasons),
        since: phaseSince,
        rang: rang,
        // Paused rather than rung, though ringing is on for this phone: why it won't ring.
        noRing: !rang && code == wire.ReservedBreakCode.deviceAway.wire ? awayNoRing : null,
        limitMinutes: breakLimitMinutes(code, breakReasons),
      );
    }
    final queued = pendingBreakCode == null
        ? null
        : BreakInfo(code: pendingBreakCode, label: breakLabel(pendingBreakCode, breakReasons));

    return StationView(
      campaignId: campaignId,
      campaignName: bootstrap?.campaignName ?? campaignName,
      sessionId: sessionId,
      link: link,
      phase: phase,
      phaseSince: phaseSince,
      campaignDialing: s.dialing,
      campaignMessage: s.campaignMessage,
      callsStopped: s.dialing ? null : callsStoppedOf(s.campaignReason),
      onBreak: onBreak,
      queuedBreak: queued,
      breakOptions: _breakOptionsFor(breakReasons),
      call: _callFor(s, bootstrap, catalog, countdown),
      release: _releaseFor(s.release),
      wrapup: _wrapupFor(s.wrapup, dispositionSavedCode != null, redialOverride, redialPlaced),
      dispositions: _dispositionsFor(catalog),
      dispositionSaved: dispositionSavedCode,
      notes: notes,
      audio: audio,
      missedRelease: missedReleaseDismissed ? null : _missedFor(s.missedRelease),
      reconnectDeadline: reconnectDeadline,
      reconnectWindow: reconnectDeadline == null ? null : reconnectWindow,
      dncOutcome: dncOutcome,
      weakConnection: link == StationLink.open && s.missedPings >= 2,
      busy: busy,
      actionError: actionError,
      fatal: fatal,
      queue: _queueFor(s.queue),
      dialActivity: dialActivityOf(s, gapHeld: dialGapHeld),
      teamCalls: teamCallsOf(s),
      myContactsOffered: myContactsOfferedBy(bootstrap),
      assignsContacts: assignsContactsBy(bootstrap),
      inbound: _inboundFor(s.inboundOnScreen, inboundHangupFailure, masked: bootstrap?.masksPhone ?? false),
      customerWaiting: _waitingFor(s.customerWaiting),
      inboundNotice: inboundNotice,
      help: help,
      script: _scriptFor(bootstrap?.script, bootstrap?.contextDisplay),
      maskPhone: bootstrap?.masksPhone ?? false,
      callTonesOff: bootstrap?.callTones == false,
      readyCount: readyCount,
    );
  }

  wire.AgentScript? _scriptSource;
  wire.ContextDisplay? _scriptDisplay;
  ScriptView? _script;

  /// The campaign's script (BE-8), as plain lines, with the `{key}`s it may use (AS19, from the
  /// campaign's `context_display`); null without one.
  ScriptView? _scriptFor(wire.AgentScript? script, wire.ContextDisplay? display) {
    if (identical(script, _scriptSource) && identical(display, _scriptDisplay)) return _script;
    _scriptSource = script;
    _scriptDisplay = display;
    if (script == null) return _script = null;
    return _script = ScriptView(
      opening: script.opening?.trim(),
      steps: List.unmodifiable([for (final s in script.steps) s.text.trim()]),
      placeholders: display == null ? legacyScriptPlaceholders : List.unmodifiable(display.scriptPlaceholders),
      factLabels: factLabelsOf(display),
    );
  }

  /// Each chosen fact's name by its script key (AS19), for "`<name> not given`": its label, trimmed;
  /// a blank one (a hand-edited config: the wire reads it as `''`) falls back to the column, as the
  /// tile does. A fact with no key has no placeholder, so no name here.
  static Map<String, String> factLabelsOf(wire.ContextDisplay? display) => Map.unmodifiable({
        for (final f in display?.facts ?? const <wire.FactField>[])
          if (f.key.isNotEmpty) f.key: f.label.trim().isEmpty ? f.column.trim() : f.label.trim(),
      });

  /// The roster value [f] as Details and the hero fields show it: empty as `''`; a column the
  /// campaign reads as a phone number (`wire.factTypeOf`) hidden by the one phone rule when the
  /// campaign hides numbers ([masked], AS9, AS19 S3), never only on the card.
  static ContactField contactFieldOf(ResolvedField f, wire.ContextDisplay? display, {required bool masked}) {
    final String value;
    if (f.isEmpty) {
      value = '';
    } else if (masked && wire.factTypeOf(f.label, display?.types) == wire.ContextFieldType.phone) {
      value = wire.maskFactPhone(f.value);
    } else {
      value = f.value;
    }
    return ContactField(key: f.label, label: f.label, value: value);
  }

  /// A supervisor's tile picture (BE-13) by its name; null for none.
  static TilePicture? pictureOf(wire.TileIcon? icon) => icon == null ? null : TilePicture.values.asNameMap()[icon.name];

  /// The panel's typed facts (BE-6) as the card shows them; null when the server sent none. A
  /// tile's name is the fact's label, else its column (AS19); a type this build does not know is
  /// text. [chosen]: the campaign's `context_display.facts` is a list (AS19), which alone decides
  /// it; then even a server that sent no panel gets an empty one, so the card draws no tiles
  /// rather than the BE-6 card.
  static FactsView? factsOf(wire.CustomerFacts? facts, {bool chosen = false}) {
    if (facts == null) return chosen ? const FactsView(chosen: true) : null;
    String? clean(String? v) => v == null || v.trim().isEmpty ? null : v.trim();
    FactTileView tileOf(wire.FactTile t) => FactTileView(
      label: t.name,
      column: t.column,
      raw: t.raw,
      kind: switch (t.type) {
        wire.ContextFieldType.money => FactKind.money,
        wire.ContextFieldType.date => FactKind.date,
        wire.ContextFieldType.number => FactKind.number,
        wire.ContextFieldType.phone => FactKind.phone,
        wire.ContextFieldType.yesNo => FactKind.yesNo,
        wire.ContextFieldType.text || wire.ContextFieldType.unknown => FactKind.text,
      },
      parsed: t.value,
      amountDue: t.role == wire.FactTileRole.amountDue,
      dueDate: t.role == wire.FactTileRole.dueDate,
      key: t.key,
      highlight: t.highlight,
    );
    final more = facts.more;
    return FactsView(
      chosen: chosen,
      name: clean(facts.name),
      place: clean(facts.place),
      tiles: List.unmodifiable([for (final t in facts.tiles) tileOf(t)]),
      // AS20: More details, as the server sent it (null from an older server).
      more: more == null ? null : List.unmodifiable([for (final t in more) tileOf(t)]),
    );
  }

  /// The inbound caller on the station, read once per copy of the call (a frame is a new copy;
  /// a pong is not).
  InboundCallView? _inboundFor(wire.InboundCall? call, String? hangupFailure, {required bool masked}) {
    if (identical(call, _inboundSource) &&
        _offset == _inboundOffset &&
        hangupFailure == _inboundFailure &&
        masked == _inboundMasked) {
      return _inbound;
    }
    // The offset the copy on screen was mapped with.
    final previousOffset = _inboundOffset;
    final previousMasked = _inboundMasked;
    _inboundSource = call;
    _inboundOffset = _offset;
    _inboundFailure = hangupFailure;
    _inboundMasked = masked;
    if (call == null) return _inbound = null;
    final stage = switch (inboundPhase(call)) {
      InboundPhase.offered => InboundStage.offered,
      InboundPhase.connected => InboundStage.connected,
      InboundPhase.outcome || null => InboundStage.outcome,
    };
    final match = call.match;
    final display = match?.contextDisplay;
    final resolved = match == null ? null : resolveContextFields(match.context, display);
    // The station's number setting (AS9), as the console's inbound card: a phone-typed column is
    // hidden by the one phone rule in the hero fields, Details and the summary (AS19 S3).
    ContactField field(ResolvedField f) => contactFieldOf(f, display, masked: masked);
    final previous = _inbound;
    // The contact is resolved once per call: later frames of the same call move only its state.
    final same = previous != null && previous.callId == call.id && match != null && previous.matched && previousMasked == masked;
    // The prior attempts' times are mapped with the clock offset: a new offset maps them again.
    final sameTimes = same && previousOffset == _offset;
    return _inbound = InboundCallView(
      callId: call.id,
      stage: stage,
      fromE164: call.fromE164,
      toE164: call.toE164,
      routeName: call.route?.name,
      displayName: same
          ? previous.displayName
          : callerNameOf(match?.context, display, heroKeys: [for (final h in resolved?.hero ?? const <ResolvedField>[]) h.label]),
      sticky: switch (call.sticky?.reason) {
        null => null,
        wire.InboundStickyReason.owner => InboundSticky.owner,
        wire.InboundStickyReason.lastFromNumber => InboundSticky.lastFromNumber,
        wire.InboundStickyReason.lastConnected => InboundSticky.lastConnected,
        wire.InboundStickyReason.lastDialled => InboundSticky.lastDialled,
        wire.InboundStickyReason.unknown => InboundSticky.other,
      },
      stickyIsYou: call.sticky?.isYou ?? false,
      callerDnc: call.callerDnc,
      // SEC95, as the console's `callerNumberUnverified`: a number the carrier did not vouch for.
      numberNotVerified: call.fromE164 != null && !call.isCallerIdVerified,
      recording: call.recording,
      waitedSeconds: call.waitedSeconds,
      campaignName: match?.campaignName,
      campaignId: match?.campaignId,
      contactState: match == null ? null : (inboundContactStateLabels[match.contactState] ?? humaniseCode(match.contactStateRaw)),
      heroFields: same ? previous.heroFields : (resolved == null ? const [] : List.unmodifiable(resolved.hero.map(field))),
      heroesConfigured: heroesWereConfigured(display),
      otherFields: same
          ? previous.otherFields
          : (resolved == null ? const [] : List.unmodifiable([...resolved.fields.map(field), ...resolved.empty.map(field)])),
      priorAttempts: sameTimes
          ? previous.priorAttempts
          : (match == null
              ? const []
              : priorAttemptsFor(
                  match.priorAttempts,
                  campaignId: match.campaignId,
                  catalog: call.catalogSource == wire.InboundCatalogSource.campaign ? call.dispositionCatalog : const [],
                  offsetMs: _offset,
                )),
      catalogKind: switch (call.catalogSource) {
        wire.InboundCatalogSource.campaign => InboundCatalogKind.campaign,
        wire.InboundCatalogSource.route => InboundCatalogKind.route,
        wire.InboundCatalogSource.builtin || wire.InboundCatalogSource.unknown => InboundCatalogKind.standard,
      },
      connectsAt: stage == InboundStage.offered ? correctedInstant(call.connectsAt, _offset) : null,
      bridgedAt: correctedInstant(call.bridgedAt, _offset),
      outcomeDueAt: stage == InboundStage.outcome ? correctedInstant(call.outcomeDueAt, _offset) : null,
      hangupFailure: stage == InboundStage.connected ? hangupFailure : null,
      facts: same ? previous.facts : (match == null ? null : chosenFactsOf(match.context, display)),
    );
  }

  /// A roster row's chosen card (AS19 S3, S6): when [display] chose its facts (a list, even an
  /// empty one), the name ([customerNameOf]), the place (its role only, S2) and the tiles the
  /// domain's one builder makes of the row (`wire.chosenFactTiles`), as [factsOf] reads a campaign
  /// call's; null when the campaign did not choose. For the cards built on the phone: an inbound
  /// caller's matched contact.
  static FactsView? chosenFactsOf(Map<String, Object?> context, wire.ContextDisplay? display, {DateTime? now}) {
    if (display?.facts == null) return null;
    return factsOf(
      wire.CustomerFacts(
        name: customerNameOf(context, display),
        place: wire.customerPlaceFrom(context, display),
        tiles: wire.chosenFactTiles(context, display, now: now),
      ),
      chosen: true,
    );
  }

  CustomerWaitingView? _waitingFor(wire.CustomerWaitingFrame? frame) {
    if (identical(frame, _waitingSource) && _offset == _waitingOffset) return _waiting;
    _waitingSource = frame;
    _waitingOffset = _offset;
    if (frame == null) return _waiting = null;
    final name = frame.matchName?.trim();
    return _waiting = CustomerWaitingView(
      callId: frame.inboundCallId,
      since: correctedInstant(frame.waitingSince, _offset)!,
      name: name == null || name.isEmpty ? null : name,
      fromE164: frame.fromE164,
    );
  }

  /// The console's rule (`AgentConsolePage`): a mode that is not `pool` (an
  /// unknown one included; an absent one reads `pool`), or agent retry on.
  static bool myContactsOfferedBy(wire.SessionBootstrap? bootstrap) =>
      bootstrap != null &&
      (bootstrap.assignmentModeRaw != wire.AssignmentMode.pool.wire || bootstrap.allowAgentRetry);

  /// 02c's reason for a campaign that is not dialling (`campaign_state.reason`).
  static CallsStopped callsStoppedOf(wire.CampaignChangeReason? reason) => switch (reason) {
        wire.CampaignChangeReason.pausedBySupervisor || wire.CampaignChangeReason.stoppedBySupervisor => CallsStopped.bySupervisor,
        wire.CampaignChangeReason.autoPaused => CallsStopped.autoPaused,
        wire.CampaignChangeReason.listExhausted => CallsStopped.listFinished,
        _ => CallsStopped.notStarted,
      };

  /// AS8: the campaign assigns contacts (`strict`, `preferred`, or a mode this build does not
  /// know), so a call-later comes back to the agent who booked it; `pool` (or no mode) does not.
  static bool assignsContactsBy(wire.SessionBootstrap? bootstrap) =>
      bootstrap != null && bootstrap.assignmentModeRaw != wire.AssignmentMode.pool.wire;

  /// Late binding's hidden dials as the waiting screen shows them: only in
  /// [StationState.dialSlotOpen], and only with something to say. [gapHeld]:
  /// the controller holds "dialling" through the gap after a dial ends
  /// unanswered.
  static DialActivityView? dialActivityOf(StationState s, {required bool gapHeld}) {
    final a = s.dialActivity;
    if (a == null || !s.dialSlotOpen) return null;
    final dialling = a.ringing || gapHeld;
    if (!dialling && a.unansweredInARow == 0) return null;
    return DialActivityView(dialling: dialling, unansweredInARow: a.unansweredInARow);
  }

  /// Ring first (AS21): the campaign's calls for the team, when `ready` said
  /// the campaign is predictive; null otherwise.
  static TeamCalls? teamCallsOf(StationState s) {
    final a = s.teamDialActivity;
    if (a == null) return null;
    return a.ringing ? TeamCalls.ringing : TeamCalls.quiet;
  }

  /// The agent's own queue, its next time on this device's clock.
  QueueView? _queueFor(wire.QueueState? queue) {
    if (identical(queue, _queueSource) && _offset == _queueOffset) return _queue;
    _queueSource = queue;
    _queueOffset = _offset;
    if (queue == null) return _queue = null;
    return _queue = QueueView(
      due: queue.due,
      reason: queue.due ? null : queueIdleOf(queue.reason),
      nextDueAt: correctedInstant(queue.nextDueAt, _offset),
    );
  }

  /// The view's words for a wire reason; a reason this build does not know
  /// (or none, while nothing is due) is [QueueIdle.other].
  static QueueIdle queueIdleOf(wire.QueueIdleReason? reason) => switch (reason) {
        wire.QueueIdleReason.queueEmpty => QueueIdle.queueEmpty,
        wire.QueueIdleReason.waitingForRetry => QueueIdle.waitingForRetry,
        wire.QueueIdleReason.callbacksLater => QueueIdle.callbacksLater,
        wire.QueueIdleReason.outsideCallingHours => QueueIdle.outsideCallingHours,
        wire.QueueIdleReason.unknown || null => QueueIdle.other,
      };

  static AgentPhase phaseOf(wire.AgentState state) => switch (state) {
        wire.AgentState.available => AgentPhase.available,
        wire.AgentState.reserved => AgentPhase.reserved,
        wire.AgentState.onCall => AgentPhase.onCall,
        wire.AgentState.wrapup => AgentPhase.wrapup,
        wire.AgentState.onBreak => AgentPhase.onBreak,
        wire.AgentState.offline || wire.AgentState.unknown => AgentPhase.offline,
      };

  static StationLink linkOf(StationConnection c) => switch (c) {
        StationConnection.idle || StationConnection.connecting => StationLink.connecting,
        StationConnection.open => StationLink.open,
        StationConnection.reconnecting => StationLink.reconnecting,
        StationConnection.disconnected => StationLink.disconnected,
        StationConnection.superseded => StationLink.superseded,
        StationConnection.sessionGone => StationLink.sessionGone,
      };

  /// Words for a break code: the campaign's label, the reserved codes' own,
  /// readable words for a code the catalog lost, never the raw code.
  static String breakLabel(String code, List<wire.BreakReason> reasons) {
    if (code == wire.ReservedBreakCode.deviceAway.wire) return deviceAwayBreakLabel;
    if (code == wire.ReservedBreakCode.awayRing.wire) return awayRingBreakLabel;
    if (code == wire.ReservedBreakCode.softPhone.wire) return softPhoneBreakLabel;
    if (code == wire.ReservedBreakCode.phoneCall.wire) return phoneCallBreakLabel;
    if (code.isEmpty) return agentStateLabels[wire.AgentState.onBreak]!;
    for (final r in reasons) {
      if (r.code == code) return r.label;
    }
    return humaniseCode(code);
  }

  /// The limit of the break [code] is (LF6, LF20): the campaign's reason's, found by its code as
  /// its label is. None for a reserved code (the app's own pauses, the soft phone), whatever a
  /// catalog says, nor for a code the catalog does not list.
  static int? breakLimitMinutes(String code, List<wire.BreakReason> reasons) {
    if (code.isEmpty || wire.ReservedBreakCode.tryFromWire(code) != null) return null;
    for (final r in reasons) {
      if (r.code == code) return r.limitMinutes;
    }
    return null;
  }

  List<BreakOption> _breakOptionsFor(List<wire.BreakReason> reasons) {
    if (identical(reasons, _breakSource)) return _breakOptions;
    _breakSource = reasons;
    return _breakOptions = List.unmodifiable(reasons.map((r) => BreakOption(code: r.code, label: r.label, limitMinutes: r.limitMinutes, icon: pictureOf(r.icon))));
  }

  List<DispositionOption> _dispositionsFor(List<wire.Disposition> catalog) {
    if (identical(catalog, _dispositionSource)) return _dispositions;
    _dispositionSource = catalog;
    return _dispositions = List.unmodifiable(catalog.map(
      (d) => DispositionOption(
        code: d.code,
        label: d.label,
        requiresNote: d.noteRequired,
        requiresCallbackTime: d.datetimeRequired,
        isSuccess: d.isSuccess ?? false,
        suppresses: d.suppress ?? false,
        requiresPromise: d.promiseRequired,
        promiseFollowUpDays: d.promiseFollowUpDays,
        icon: pictureOf(d.icon),
      ),
    ));
  }

  CallView? _callFor(
    StationState s,
    wire.SessionBootstrap? bootstrap,
    List<wire.Disposition> catalog,
    ({String attemptId, int seconds})? countdown,
  ) {
    final wire.ReservedAttempt? attempt = s.live?.attempt ?? s.retainedAttempt;
    if (attempt == null) {
      _callAttempt = null;
      return _call = null;
    }
    final bridgedAt = s.live?.bridgedAt;
    final seconds = countdown != null && countdown.attemptId == attempt.attemptId && bridgedAt == null
        ? countdown.seconds
        : null;
    final display = bootstrap?.contextDisplay;
    final recording = bootstrap?.recordCalls ?? false;
    final masked = bootstrap?.masksPhone ?? false;
    if (_call != null &&
        identical(attempt, _callAttempt) &&
        bridgedAt == _callBridgedAt &&
        seconds == _callCountdown &&
        _offset == _callOffset &&
        identical(catalog, _callCatalog) &&
        identical(display, _callDisplay) &&
        recording == _callRecording &&
        masked == _callMasked) {
      return _call;
    }
    final sameAttempt =
        identical(attempt, _callAttempt) && identical(display, _callDisplay) && masked == _callMasked && _call != null;
    _callAttempt = attempt;
    _callBridgedAt = bridgedAt;
    _callCountdown = seconds;
    _callCatalog = catalog;
    _callDisplay = display;
    _callRecording = recording;
    _callMasked = masked;

    // Only the timer-ish fields moved: keep the resolved contact as it is.
    final previous = _call;
    if (sameAttempt && previous != null && _offset == _callOffset) {
      return _call = CallView(
        attemptId: previous.attemptId,
        phoneE164: previous.phoneE164,
        attemptNumber: previous.attemptNumber,
        callerId: previous.callerId,
        campaignName: previous.campaignName,
        displayName: previous.displayName,
        heroFields: previous.heroFields,
        heroesConfigured: previous.heroesConfigured,
        otherFields: previous.otherFields,
        priorAttempts: previous.priorAttempts,
        countdownSeconds: seconds,
        bridgedAt: correctedInstant(bridgedAt, _offset),
        recording: recording,
        redialNumber: previous.redialNumber,
        redialLimit: previous.redialLimit,
        promise: previous.promise,
        callback: previous.callback,
        facts: previous.facts,
        placeColumn: previous.placeColumn,
      );
    }
    _callOffset = _offset;

    final resolved = resolveContextFields(attempt.context, display);
    ContactField field(ResolvedField f) => contactFieldOf(f, display, masked: masked);
    return _call = CallView(
      attemptId: attempt.attemptId,
      phoneE164: attempt.phoneE164,
      attemptNumber: attempt.attemptNumber,
      callerId: attempt.callerId,
      campaignName: attempt.campaignName,
      displayName: displayNameFor(attempt.context, display, heroKeys: [for (final h in resolved.hero) h.label]),
      heroFields: List.unmodifiable(resolved.hero.map(field)),
      heroesConfigured: heroesWereConfigured(display),
      otherFields: List.unmodifiable([...resolved.fields.map(field), ...resolved.empty.map(field)]),
      priorAttempts: priorAttemptsFor(
        attempt.priorAttempts,
        campaignId: bootstrap?.campaignId ?? attempt.campaignId,
        catalog: catalog,
        offsetMs: _offset,
      ),
      countdownSeconds: seconds,
      bridgedAt: correctedInstant(bridgedAt, _offset),
      recording: recording,
      redialNumber: attempt.redial?.number,
      redialLimit: attempt.redial?.limit,
      promise: promiseViewFor(attempt.promise),
      callback: attempt.callback == null
          ? null
          : CallLaterTag(dueAt: correctedInstant(attempt.callback!.dueAt, _offset)!, bookedByMe: attempt.callback!.bookedByMe),
      facts: factsOf(attempt.facts, chosen: display?.facts != null),
      placeColumn: wire.customerPlaceColumn(attempt.context, display),
    );
  }

  ReleaseView? _releaseFor(wire.ReleasedFrame? frame) {
    if (identical(frame, _releaseSource)) return _release;
    _releaseSource = frame;
    if (frame == null) return _release = null;
    final copy = releaseCopy(frame.reason);
    return _release = ReleaseView(
      headline: copy.headline,
      detail: copy.subtext,
      tone: copy.tone,
      requiresDisposition: frame.requiresDisposition,
    );
  }

  MissedReleaseView? _missedFor(wire.MissedRelease? missed) {
    if (identical(missed, _missedSource)) return _missed;
    _missedSource = missed;
    if (missed == null) return _missed = null;
    // One sentence, already saying "while your internet was down": the card adds no prefix.
    return _missed = MissedReleaseView(headline: missedReleaseCopy(missed.reason), detail: '');
  }

  /// [redial]: what a refused redial taught the core about this wrap-up's
  /// redials (used up, or not offered after all), until the next frame states
  /// them. Null: the anchor's own count.
  ///
  /// [redialPlaced]: a redial was placed from this wrap-up and its call is on
  /// its way. The server stopped the wrap-up's clock when it took it, so none
  /// is shown (no digits, no bar, no holding line), never one draining to 0.
  WrapupView? _wrapupFor(WrapupAnchor? anchor, bool savedHere, ({int? remaining})? redial, bool redialPlaced) {
    if (identical(anchor, _wrapupSource) &&
        savedHere == _wrapupSaved &&
        redial == _wrapupRedial &&
        redialPlaced == _wrapupRedialPlaced) {
      return _wrapup;
    }
    _wrapupSource = anchor;
    _wrapupSaved = savedHere;
    _wrapupRedial = redial;
    _wrapupRedialPlaced = redialPlaced;
    if (anchor == null) return _wrapup = null;
    return _wrapup = WrapupView(
      endsAt: redialPlaced ? null : anchor.deadline,
      secondsTotal: anchor.secondsTotal,
      hold: redialPlaced
          ? WrapupHold.none
          : switch (anchor.heldReason) {
              wire.WrapupHoldReason.supervisorHold => WrapupHold.supervisor,
              wire.WrapupHoldReason.dispositionRequired => WrapupHold.dispositionRequired,
              _ => WrapupHold.none,
            },
      dispositionSubmitted: anchor.dispositionSubmitted || savedHere,
      autoReturn: anchor.autoReturn,
      redialRemaining: redial != null ? redial.remaining : anchor.redialRemaining,
    );
  }
}

/// The shell's facts, from the view. A session the server ended (4404),
/// another device took (4409) or that cannot open here ([StationView.fatal])
/// holds nothing: no duty and no call, even when the last phase seen was
/// mid-call (the call moved with the session). The station screen still shows
/// why; the tab bar, sign-out and account switch are free again.
StationSignals signalsOf(StationView? view) {
  if (view == null ||
      view.link == StationLink.sessionGone ||
      view.link == StationLink.superseded ||
      view.fatal != null) {
    return const StationSignals();
  }
  return StationSignals(
    onDuty: true,
    callActive: view.callActive,
    onBreak: view.phase == AgentPhase.onBreak,
    campaignId: view.campaignId,
  );
}

/// A soft-phone call arriving ([callArrivalProvider]): the session's call once it connects
/// (answered or bridged), keyed by its id; null while it dials or rings (the agent placed it, and
/// is watching it), once it ends and with none.
String? softphoneCallArrivalOf(wire.ManualCall? call) =>
    softphonePhase(call) == SoftphonePhase.onCall ? 'softphone:${call!.id}:connected' : null;

/// The shell's facts for the hosted session of either kind, from the station
/// state rather than the campaign view (a soft-phone session has none).
///
/// For a campaign station this is exactly [signalsOf] of its view, plus the
/// soft-phone facts. [over] is the session as this phone no longer holds it: the
/// server ended it (4404), another device took it (4409), or it cannot open
/// here (a fatal message); it holds nothing, as in [signalsOf].
///
/// * [StationSignals.callActive]: a campaign call (reserved, on a call, wrap-up,
///   read off the call itself first: `StationState.effectiveState`) or a
///   soft-phone call on the line (dialing, ringing, on the call).
/// * [StationSignals.outcomeOwed]: the soft-phone call ended and owes its outcome.
/// * [StationSignals.onSoftphone]: a campaign station on the `soft_phone` break.
StationSignals hostSignalsOf({
  required StationSessionKind kind,
  required String? campaignId,
  required StationState state,
  required bool over,
}) {
  if (over) return const StationSignals();
  final call = state.manualCall;
  final shown = state.effectiveState;
  final onBreak = shown == wire.AgentState.onBreak;
  return StationSignals(
    onDuty: true,
    callActive: isCallPhase(shown) || (call?.isLive ?? false),
    onBreak: onBreak,
    campaignId: campaignId,
    sessionKind: kind,
    outcomeOwed: call?.owesOutcome ?? false,
    onSoftphone: kind == StationSessionKind.campaign && onBreak && state.breakReasonCode == wire.softphoneBreakReason,
  );
}
