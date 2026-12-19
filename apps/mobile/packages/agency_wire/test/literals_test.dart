// Every string literal the TypeScript contract declares for a vocabulary the
// app switches on must be a value a Dart enum here knows. literals.json is
// extracted from packages/contracts/src by tooling/contracts-literals.mjs
// (`--check` fails when it is stale), so a literal added on the TypeScript
// side fails this suite instead of decoding as `unknown` on an agent's phone.
//
// And the other way: a value the app SENDS (`client=mobile`, `media=alaw8`, a
// DNC `scope`, a stats `bucket`, an `outcome` filter, `device_away`) or a
// value of an enum that mirrors its vocabulary one to one must still be a
// TypeScript literal, so a rename on that side fails here rather than as a
// 1008 or a 400 in production.

import 'package:agency_wire/agency_wire.dart';
import 'package:test/test.dart';

import 'support/fixtures.dart';

/// Each vocabulary in literals.json and the Dart enum that must know it. A
/// vocabulary added to the extractor without an entry here fails the suite.
final Map<String, List<WireEnum>> dartVocabularies = {
  'agent_states': AgentState.values,
  'attempt_states': AttemptState.values,
  'attempt_outcomes': AttemptOutcome.values,
  'contact_states': ContactState.values,
  'campaign_statuses': CampaignStatus.values,
  'release_reasons': ReleaseReason.values,
  'campaign_change_reasons': CampaignChangeReason.values,
  'station_error_codes': StationErrorCode.values,
  'bridge_statuses': BridgeStatus.values,
  'station_server_events': StationEvent.values,
  'wrapup_hold_reasons': WrapupHoldReason.values,
  'dnc_scopes': DncScope.values,
  'session_kinds': SessionKind.values,
  'reserved_break_codes': ReservedBreakCode.values,
  'action_error_codes': AgencyErrorCode.values,
  'roles': Role.values,
  'invite_unavailable_statuses': InviteStatus.values,
  'invite_claim_refusal_statuses': InviteStatus.values,
  'client_kinds': ClientKind.values,
  'station_media_formats': MediaFormat.values,
  'stats_bucket_units': StatsBucketUnit.values,
  'session_refusal_codes': SessionRefusalCode.values,
  'session_ended_codes': SessionEndedCode.values,
  'user_statuses': UserStatus.values,
  'tenant_statuses': TenantStatus.values,
  'membership_statuses': MembershipStatus.values,
  'notification_cadences': NotificationCadence.values,
  'notification_frequencies': NotificationFrequency.values,
  // The soft phone. A manual call's state and outcome ARE the attempt unions.
  'softphone_error_codes': SoftphoneErrorCode.values,
  'manual_call_states': AttemptState.values,
  'manual_call_outcomes': AttemptOutcome.values,
  'manual_call_end_reasons': ManualCallEndReason.values,
  'manual_call_disposition_sources': DispositionSource.values,
  'call_field_types': CallFieldType.values,
  'dnc_entry_scopes': DncEntryScope.values,
  'manual_call_list_statuses': ManualCallListStatus.values,
  'hours_timezone_sources': HoursTimezoneSource.values,
  'hours_limits': HoursLimit.values,
  'destination_refusal_reasons': DestinationRefusalReason.values,
  'call_availabilities': CallAvailability.values,
  // Contact assignment: the agent's queue, own contacts and retry.
  'assignment_modes': AssignmentMode.values,
  'queue_idle_reasons': QueueIdleReason.values,
  'override_kinds': OverrideKind.values,
  'my_contact_buckets': MyContactBucket.values,
  'agent_retry_blocks': AgentRetryBlock.values,
  'agent_retry_error_codes': AgentRetryErrorCode.values,
  // Customer history.
  'customer_search_bys': CustomerSearchBy.values,
  'customer_timeline_channels': CustomerTimelineChannel.values,
  'customer_timeline_kinds': CustomerTimelineKind.values,
  'customer_recording_states': CustomerRecordingState.values,
  'customer_callback_statuses': CustomerCallbackStatus.values,
  'customer_search_number_errors': CustomerSearchNumberError.values,
  'customer_history_error_codes': CustomerHistoryErrorCode.values,
  // The station upgrade's `caps=` (`agency/station.ts#AGENCY_STATION_CAPABILITIES`).
  'station_capabilities': StationCapability.values,
  // Inbound calls (`agency/inbound.ts`, `errors.ts` and `api/agency/inbound.ts`).
  'inbound_call_states': InboundCallState.values,
  'inbound_call_outcomes': InboundCallOutcome.values,
  'inbound_sticky_reasons': InboundStickyReason.values,
  'inbound_catalog_sources': InboundCatalogSource.values,
  'inbound_missed_reasons': InboundMissedReason.values,
  // My calls (docs/call-log.md §7): a row's type, and the chips sent as `type=`.
  'call_log_types': CallLogType.values,
  'my_calls_type_filters': MyCallsTypeFilter.values,
  'inbound_follow_up_statuses': InboundFollowUpStatus.values,
  'inbound_handled_reasons': InboundHandledReason.values,
  'inbound_closed_causes': InboundClosedCause.values,
  'inbound_error_codes': InboundErrorCode.values,
  'inbound_disposition_rules': InboundDispositionRule.values,
  // Mode B: ringing an away agent's phone (`agency/inbound.ts`, `agency/push-devices.ts`).
  'inbound_offer_channels': InboundOfferChannel.values,
  'caller_id_verifications': CallerIdVerification.values,
  'inbound_ring_results': InboundRingResult.values,
  'inbound_ring_decline_reasons': InboundRingDeclineReason.values,
  'push_platforms': PushPlatform.values,
  'push_failure_reasons': PushFailureReason.values,
  'ring_push_types': RingPushType.values,
  'ring_off_reasons': RingOffReason.values,
  'away_ring_refusal_codes': AwayRingRefusalCode.values,
  // Promise to pay (`agency/promise.ts`).
  'promise_states': PromiseState.values,
  // Floor assist (`agency/floor-assist.ts`, `errors.ts`).
  'help_answer_hows': HelpAnswerHow.values,
  'help_cleared_reasons': HelpClearedReason.values,
  'floor_assist_error_codes': FloorAssistErrorCode.values,
  // The agent station redesign (`agency/tile-icons.ts`, `agency/session.ts`, `agency/station.ts`,
  // `agency/customer-facts.ts`, `agency/agent-script.ts`, `api/agency/my-day.ts`).
  'tile_icons': TileIcon.values,
  'phone_displays': PhoneDisplay.values,
  'attempt_callback_sources': AttemptCallbackSource.values,
  'context_roles': ContextRole.values,
  'context_field_types': ContextFieldType.values,
  'fact_tile_roles': FactTileRole.values,
  'script_placeholders': ScriptPlaceholder.values,
  'script_fixed_placeholders': scriptFixedPlaceholders,
  'my_day_target_metrics': MyDayTargetMetric.values,
  'my_call_later_left_goes_to': CallLaterLeftGoesTo.values,
  // A campaign's mode on the station's `campaign_state` (AS21).
  'dialling_modes': DiallingMode.values,
  // Tenant access (`api/platform/tenant-access.ts`, `errors.ts`; docs/tenant-access.md).
  'tenant_access_levels': TenantAccessLevel.values,
  'tenant_access_reasons': TenantAccessReason.values,
  'tenant_access_audiences': TenantAccessAudience.values,
  'tenant_access_error_codes': TenantAccessErrorCode.values,
};

/// The vocabularies whose Dart enum is NOT a one-to-one mirror, so the
/// Dart → TypeScript direction is checked by its own test below instead.
const notOneToOne = {
  // `AgencyErrorCode` adds the soft-phone join refusal `session_on_softphone`.
  'action_error_codes',
  // `InviteStatus` is `pending` plus both of these.
  'invite_unavailable_statuses',
  'invite_claim_refusal_statuses',
};

/// Every value the app puts on the wire, by the vocabulary that must still
/// declare it. A TypeScript rename of any of these is a refused upgrade (1008)
/// or a 400 on a phone, so it must fail here.
final Map<String, List<WireEnum>> appSends = {
  'client_kinds': [ClientKind.mobile],
  'station_media_formats': [MediaFormat.alaw8],
  'dnc_scopes': [DncScope.account],
  'stats_bucket_units': [
    for (final u in StatsBucketUnit.values)
      if (!u.isUnknown) u,
  ],
  // `AttemptsQuery.outcomes` can filter on any of them.
  'attempt_outcomes': [
    for (final o in AttemptOutcome.values)
      if (!o.isUnknown) o,
  ],
  'reserved_break_codes': [ReservedBreakCode.deviceAway, ReservedBreakCode.phoneCall, ReservedBreakCode.awayRing],
  // `ManualCallsQuery.status` can filter on any of them.
  'manual_call_list_statuses': [
    for (final s in ManualCallListStatus.values)
      if (!s.isUnknown) s,
  ],
  // `ManualCallsQuery.outcome` too.
  'manual_call_outcomes': [
    for (final o in AttemptOutcome.values)
      if (!o.isUnknown) o,
  ],
  // `MyContactsQuery.buckets` can filter on any of them.
  'my_contact_buckets': [
    for (final b in MyContactBucket.values)
      if (!b.isUnknown) b,
  ],
  // The customer search's `by`, and the timeline's `channel` filter. Its
  // `outcomes` filter is any attempt outcome (`attempt_outcomes` above).
  'customer_search_bys': [CustomerSearchBy.phone],
  'customer_timeline_channels': [
    for (final c in CustomerTimelineChannel.values)
      if (!c.isUnknown) c,
  ],
  // The station upgrade's `caps=`, and the Missed list's `status=` and
  // `reason=` filters.
  'station_capabilities': [StationCapability.inbound, StationCapability.floorAssist, StationCapability.queuePool],
  'inbound_follow_up_statuses': [
    for (final v in InboundFollowUpStatus.values)
      if (!v.isUnknown) v,
  ],
  'inbound_missed_reasons': [
    for (final v in InboundMissedReason.values)
      if (!v.isUnknown) v,
  ],
  // My calls: every chip is sent as `type=` (All as no `type`).
  'my_calls_type_filters': MyCallsTypeFilter.values,
  // Mode B: the register's `platform` and the ring decline's `reason`.
  'push_platforms': [PushPlatform.android, PushPlatform.ios],
  'inbound_ring_decline_reasons': [InboundRingDeclineReason.declined, InboundRingDeclineReason.busyOnPhone],
};

String _camel(String screaming) {
  final parts = screaming.toLowerCase().split('_');
  return parts.first + parts.skip(1).map((p) => p[0].toUpperCase() + p.substring(1)).join();
}

void main() {
  final doc = loadFixtureFile('literals.json');
  final vocabularies = {
    for (final e in doc.entries)
      if (e.value is Map<String, Object?>) e.key: e.value! as Map<String, Object?>,
  };

  test('literals.json has the vocabularies this suite expects', () {
    expect(vocabularies.keys, containsAll(dartVocabularies.keys));
    expect(vocabularies.keys.toSet(), {
      ...dartVocabularies.keys,
      'station_close_codes',
      'help_expiry_ms',
    }, reason: 'a vocabulary was added to tooling/contracts-literals.mjs: map it to a Dart enum here');
  });

  List<String> ts(String name) => (vocabularies[name]!['values']! as List<Object?>).cast<String>();

  final checked = dartVocabularies;

  for (final MapEntry(key: name, value: dartValues) in checked.entries) {
    test('$name: every TypeScript literal is a known Dart value', () {
      final ts = (vocabularies[name]!['values']! as List<Object?>).cast<String>();
      expect(ts, isNotEmpty);
      final known = {for (final v in dartValues) v.wire}..remove('');
      final missing = ts.where((l) => !known.contains(l)).toList();
      expect(
        missing,
        isEmpty,
        reason:
            '${vocabularies[name]!['source']} declares $missing, which ${dartValues.first.runtimeType} '
            'does not know. Add the member, then handle it where the app switches on it.',
      );
    });
  }

  for (final MapEntry(key: name, value: dartValues) in checked.entries) {
    if (notOneToOne.contains(name)) continue;
    test('$name: every Dart value is still a TypeScript literal', () {
      final declared = ts(name).toSet();
      final stale = [
        for (final v in dartValues)
          if (!v.isUnknown && !declared.contains(v.wire)) v.wire,
      ];
      expect(
        stale,
        isEmpty,
        reason: '${dartValues.first.runtimeType} has $stale, which ${vocabularies[name]!['source']} no longer declares',
      );
    });
  }

  for (final MapEntry(key: name, value: sent) in appSends.entries) {
    test('$name: every value the app sends is still declared', () {
      expect(sent, isNotEmpty);
      final declared = ts(name).toSet();
      for (final v in sent) {
        expect(
          declared,
          contains(v.wire),
          reason: 'the app sends "${v.wire}"; ${vocabularies[name]!['source']} must declare it',
        );
      }
    });
  }

  test('AgencyErrorCode: every Dart value is an action or soft-phone code the server declares', () {
    final declared = {...ts('action_error_codes'), ...ts('softphone_error_codes')};
    final stale = [
      for (final v in AgencyErrorCode.values)
        if (!v.isUnknown && !declared.contains(v.wire)) v.wire,
    ];
    expect(stale, isEmpty);
    // The join's soft-phone refusal is the soft phone's, not an action code.
    expect(ts('softphone_error_codes'), contains(AgencyErrorCode.sessionOnSoftphone.wire));
  });

  test('InviteStatus: every Dart value is pending or a declared unavailable/refusal status', () {
    final declared = {'pending', ...ts('invite_unavailable_statuses'), ...ts('invite_claim_refusal_statuses')};
    expect([
      for (final v in InviteStatus.values)
        if (!v.isUnknown && !declared.contains(v.wire)) v.wire,
    ], isEmpty);
  });

  test('station_close_codes: every TypeScript code is a StationCloseCode, by name and number', () {
    final ts = (vocabularies['station_close_codes']!['values']! as Map<String, Object?>).cast<String, int>();
    expect(ts, isNotEmpty);
    for (final MapEntry(key: name, value: code) in ts.entries) {
      final dart = StationCloseCode.fromCode(code);
      expect(dart, isNotNull, reason: 'AGENCY_STATION_CLOSE.$name ($code) is not a StationCloseCode');
      expect(dart!.name, _camel(name));
    }
    // And the other way: every code the app acts on is one the server declares.
    for (final c in StationCloseCode.values) {
      expect(ts.values, contains(c.code), reason: '$c is not in AGENCY_STATION_CLOSE');
    }
  });

  test('help_expiry_ms: the Need help expiry is the contract\'s, in whole minutes', () {
    expect(vocabularies['help_expiry_ms']!['values'], agencyHelpExpiryMs);
    expect(agencyHelpExpiryMs % 60000, 0, reason: 'the app says the expiry in whole minutes');
  });

  test('the Dart enums decode every TypeScript literal to itself', () {
    for (final v in (vocabularies['agent_states']!['values']! as List<Object?>).cast<String>()) {
      expect(AgentState.fromWire(v).wire, v);
    }
    for (final v in (vocabularies['action_error_codes']!['values']! as List<Object?>).cast<String>()) {
      expect(AgencyErrorCode.fromWire(v).wire, v);
    }
    for (final v in (vocabularies['reserved_break_codes']!['values']! as List<Object?>).cast<String>()) {
      expect(ReservedBreakCode.tryFromWire(v)?.wire, v);
    }
    for (final v in ts('softphone_error_codes')) {
      expect(SoftphoneErrorCode.fromWire(v).wire, v);
    }
    for (final v in ts('manual_call_end_reasons')) {
      expect(ManualCallEndReason.fromWire(v).wire, v);
    }
    for (final v in ts('agent_retry_error_codes')) {
      expect(AgentRetryErrorCode.fromWire(v).wire, v);
    }
    for (final v in ts('queue_idle_reasons')) {
      expect(QueueIdleReason.fromWire(v).wire, v);
    }
    for (final v in ts('customer_callback_statuses')) {
      expect(CustomerCallbackStatus.fromWire(v).wire, v);
    }
    for (final v in ts('customer_timeline_kinds')) {
      expect(CustomerTimelineKind.fromWire(v).wire, v);
    }
  });

  test('a manual call\'s state and outcome are the attempt vocabularies, member for member', () {
    expect(ts('manual_call_states'), ts('attempt_states'));
    expect(ts('manual_call_outcomes').toSet(), ts('attempt_outcomes').toSet());
  });

  test('every manual-call end reason is a release reason', () {
    expect(ts('release_reasons'), containsAll(ts('manual_call_end_reasons')));
  });
}
