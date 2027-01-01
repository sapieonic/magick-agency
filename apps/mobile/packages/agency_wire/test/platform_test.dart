import 'package:agency_wire/agency_wire.dart';
import 'package:test/test.dart';

import 'support/fixtures.dart';

void main() {
  test('session response: user, tenancy, memberships and per-account settings', () {
    final s = SessionResponse.fromJson(fixture('platform.json', 'session_response'));
    expect(s.isNew, isFalse);
    expect(s.user.displayName, 'Ravi Kulkarni');
    expect(s.user.status, UserStatus.active);
    expect(s.memberships.single.role, Role.agent);
    expect(s.memberships.single.accountId, 'acc-3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f');
    final settings = s.settings['acc-3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f']!;
    expect(settings.allowRecording, isTrue);
    expect(settings.webrtcMaxDurationSeconds, 1800);
    expect(s, SessionResponse.fromJson(fixture('platform.json', 'session_response')));
  });

  group('tenant access (docs/tenant-access.md TA13, TA14)', () {
    test('a session with every tenant active carries an empty access map', () {
      expect(SessionResponse.fromJson(fixture('platform.json', 'session_response')).access, isEmpty);
      expect(MeResponse.fromJson(fixture('platform.json', 'me_response')).access, isEmpty);
    });

    test('a held tenant is keyed by its id, in the agent view: the standard line, no reason', () {
      final s = SessionResponse.fromJson(fixture('platform.json', 'session_response_on_hold'));
      final v = s.access['t-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d']!;
      expect(v.level, TenantAccessLevel.readOnly);
      expect(v.audience, TenantAccessAudience.agent);
      expect(v.reason, isNull);
      expect(v.message, 'Your organisation’s account is on hold. Please speak to your supervisor.');
      expect(v.since, DateTime.utc(2026, 12, 1, 4, 30));
      expect(v.version, 1796099400000);
      expect(s, SessionResponse.fromJson(fixture('platform.json', 'session_response_on_hold')));
      expect(s, isNot(SessionResponse.fromJson(fixture('platform.json', 'session_response'))));
    });

    test('a body without access (an older server) decodes with an empty map', () {
      final j = Map<String, Object?>.of(fixture('platform.json', 'session_response'))..remove('access');
      expect(SessionResponse.fromJson(j).access, isEmpty);
    });

    test('a staff view carries the reason; a later level or reason is unknown with its raw string', () {
      final v = TenantAccessView.fromJson({
        'level': 'locked', 'since': '2026-12-01T04:30:00.000Z', 'message': 'Payment is overdue.',
        'reason': 'audit', 'audience': 'staff', 'version': 1796099400000,
      });
      expect([v.level, v.levelRaw, v.reason, v.reasonRaw, v.audience], [
        TenantAccessLevel.unknown, 'locked', TenantAccessReason.unknown, 'audit', TenantAccessAudience.staff,
      ]);
      final staff = TenantAccessView.fromJson({
        'level': 'read_only', 'since': '2026-12-01T04:30:00.000Z', 'message': 'Payment is overdue.',
        'reason': 'payment_due', 'audience': 'staff', 'version': 1796099400000,
      });
      expect(staff.reason, TenantAccessReason.paymentDue);
    });

    test('a refused write is a 423 body with the tenant_read_only code', () {
      final e = ErrorBody.fromJson(fixture('platform.json', 'error_tenant_read_only'));
      expect(e.error, 'Locked');
      expect(e.tenantAccessCode, TenantAccessErrorCode.tenantReadOnly);
      expect(e.message, 'Not available while your organisation’s account is on hold.');
    });
  });

  test('me response has no is_new and is not a session response', () {
    final me = MeResponse.fromJson(fixture('platform.json', 'me_response'));
    expect(me.user.displayName, isNull);
    expect(me.settings, isEmpty);
    expect(me, isNot(isA<SessionResponse>()));
  });

  group('mobile number sign-in (docs/mobile-number-sign-in.md)', () {
    test('a person with only a number: no email address, their number in E.164 (MN2)', () {
      final s = SessionResponse.fromJson(fixture('platform.json', 'session_response_phone'));
      expect(s.user.email, isNull);
      expect(s.user.phoneE164, '+919876544821');
      expect(s.accessPaused, isFalse);
      expect(s, isNot(SessionResponse.fromJson(fixture('platform.json', 'session_response'))));
    });

    test('a paused person (MN12); absent, as from an older server, reads as not paused and no number', () {
      final paused = fixture('platform.json', 'me_response_paused');
      expect(MeResponse.fromJson(paused).accessPaused, isTrue);
      final session = SessionResponse.fromJson({...paused, 'is_new': false});
      expect(session.accessPaused, isTrue);
      expect(session, isNot(SessionResponse.fromJson({...paused, 'is_new': false, 'access_paused': false})));
      final older = MeResponse.fromJson(fixture('platform.json', 'me_response'));
      expect(older.accessPaused, isFalse);
      expect(older.user.phoneE164, isNull);
    });

    test('invite_pending names who invited them; the other refusals carry no invitations (MN6)', () {
      final r = SessionRefusal.fromJson(fixture('platform.json', 'session_refusal_invite_pending'));
      expect(r.code, SessionRefusalCode.invitePending);
      expect(r.invitations.single.tenantName, 'Sahyadri Insurance Brokers');
      expect(r.invitations.single.inviterName, 'Meera Joshi');
      expect(r.invitations.single.role, Role.agent);
      final expired = SessionRefusal.fromJson(fixture('platform.json', 'session_refusal_invite_expired'));
      expect(expired.code, SessionRefusalCode.inviteExpired);
      expect(expired.message, 'Your invitation has expired. Ask your supervisor to send it again.');
      expect(expired.invitations, isEmpty);
    });

    test('an invitation whose organisation cannot be named still decodes', () {
      final i = PendingPhoneInvitation.fromJson({'tenant_name': null, 'inviter_name': null, 'role': 'agent'});
      expect([i.tenantName, i.inviterName], [null, null]);
    });

    test('accept_invitations is sent only on Accept', () {
      expect(const SessionRequest(idToken: 't').toJson(), {'id_token': 't'});
      expect(const SessionRequest(idToken: 't', acceptInvitations: true).toJson(), {
        'id_token': 't',
        'accept_invitations': true,
      });
    });

    test('an invitation to a number carries its ending, never an address (MN5)', () {
      final l = InviteLookup.fromJson(fixture('platform.json', 'invite_lookup_pending_phone')) as InvitePending;
      expect([l.invite.email, l.invite.phoneLast4], [null, '4821']);
      final email = InviteLookup.fromJson(fixture('platform.json', 'invite_lookup_pending')) as InvitePending;
      expect(email.invite.phoneLast4, isNull);
    });

    test('phone_required keeps the invitation usable and names the ending', () {
      final r = InviteClaimRefusal.fromJson(fixture('platform.json', 'invite_claim_refusal_phone'));
      expect(r.status, InviteStatus.phoneRequired);
      expect(r.phoneLast4, '4821');
      expect(r.invitationStillUsable, isTrue);
    });

    test('client config: the switch and the countries; absent reads as off (MN9)', () {
      final on = ClientConfig.fromJson(fixture('platform.json', 'client_config')).phoneSignIn;
      expect(on.offered, isTrue);
      expect(on.callingCodes, ['91', '971']);
      final older = Map.of(fixture('platform.json', 'client_config'))..remove('phone_sign_in');
      expect(ClientConfig.fromJson(older).phoneSignIn, PhoneSignInConfig.off);
      expect(PhoneSignInConfig.off.offered, isFalse);
      expect(PhoneSignInConfig(enabled: false, callingCodes: const ['91']).offered, isFalse);
      expect(PhoneSignInConfig(enabled: true, callingCodes: const []).offered, isFalse);
    });
  });

  test('my accounts', () {
    final a = MyAccountsResponse.fromJson(fixture('platform.json', 'my_accounts'));
    expect(a.accounts.map((x) => x.name), ['Pune Branch', 'Nashik Branch']);
  });

  group('invites', () {
    test('a pending lookup carries the invitation', () {
      final l = InviteLookup.fromJson(fixture('platform.json', 'invite_lookup_pending'));
      final invite = (l as InvitePending).invite;
      expect(invite.role, Role.agent);
      expect(invite.tenantName, 'Sahyadri Insurance Brokers');
      expect(invite.requiresMatchingAddress, isFalse);
    });

    test('an unavailable lookup carries only its status', () {
      final l = InviteLookup.fromJson(fixture('platform.json', 'invite_lookup_expired'));
      expect((l as InviteUnavailable).status, InviteStatus.expired);
      expect(
        InviteLookup.fromJson({'status': 'superseded'}),
        InviteUnavailable(status: InviteStatus.unknown, statusRaw: 'superseded'),
      );
    });

    test('a missing requires_matching_address reads as false', () {
      final json = Map.of((fixture('platform.json', 'invite_lookup_pending')['invite']! as Map<String, Object?>))
        ..remove('requires_matching_address');
      expect(AgencyInvite.fromJson(json).requiresMatchingAddress, isFalse);
    });

    test('a claim refusal says whether the invitation is still usable', () {
      final r = InviteClaimRefusal.fromJson(fixture('platform.json', 'invite_claim_refusal'));
      expect(r.status, InviteStatus.addressRequired);
      expect(r.email, 'meera.admin@example.in');
      expect(r.invitationStillUsable, isTrue);
      expect(InviteClaimRefusal.fromJson({'status': 'revoked'}).invitationStillUsable, isFalse);
    });
  });

  group('feature flags', () {
    test('a flag absent from the map is off', () {
      final f = FeatureFlags.fromJson(fixture('platform.json', 'feature_flags'));
      expect(f.isOn(FeatureFlags.dialerEnabled), isTrue);
      expect(f.isOn(FeatureFlags.softphoneEnabled), isFalse);
      expect(f.isOn('agency_late_binding'), isFalse);
    });

    test('contact assignment has its key', () {
      final f = FeatureFlags.fromJson(fixture('platform.json', 'feature_flags'));
      expect(FeatureFlags.contactAssignmentEnabled, 'agency_contact_assignment_enabled');
      expect(f.isOn(FeatureFlags.contactAssignmentEnabled), isTrue);
      expect(FeatureFlags.fromJson(const {}).isOn(FeatureFlags.contactAssignmentEnabled), isFalse);
    });

    test('live call listening has its key, the contract fixture\'s', () {
      final map = fixture('platform.json', 'feature_flags');
      expect(FeatureFlags.liveListenEnabled, 'agency_live_listen_enabled');
      expect(map.containsKey(FeatureFlags.liveListenEnabled), isTrue);
      expect(FeatureFlags.fromJson({FeatureFlags.liveListenEnabled: true}).isOn(FeatureFlags.liveListenEnabled), isTrue);
      expect(FeatureFlags.fromJson(const {}).isOn(FeatureFlags.liveListenEnabled), isFalse);
    });

    test('floor assist has its key, the contract fixture\'s, off there and off when absent', () {
      final map = fixture('platform.json', 'feature_flags');
      expect(FeatureFlags.floorAssistEnabled, 'agency_floor_assist_enabled');
      expect(map[FeatureFlags.floorAssistEnabled], isFalse);
      expect(FeatureFlags.fromJson(map).isOn(FeatureFlags.floorAssistEnabled), isFalse);
      expect(FeatureFlags.fromJson({FeatureFlags.floorAssistEnabled: true}).isOn(FeatureFlags.floorAssistEnabled), isTrue);
      expect(FeatureFlags.fromJson(const {}).isOn(FeatureFlags.floorAssistEnabled), isFalse);
    });

    test('values are booleans, numbers or strings', () {
      expect(FeatureFlags.fromJson({'a': 3, 'b': 'x'}).values, {'a': 3, 'b': 'x'});
      expect(() => FeatureFlags.fromJson({'a': null}), throwsA(isA<WireFormatException>()));
    });
  });

  test('notification preferences', () {
    final n = NotificationPreferencesResponse.fromJson(fixture('platform.json', 'notification_preferences'));
    final e = n.events.single;
    expect(e.cadence, NotificationCadence.immediate);
    expect(e.frequency, isNull);
    expect(e.isDefault, isTrue);
    expect(
      const NotificationPreferenceUpdate(
        eventKey: 'k',
        enabled: true,
        frequency: NotificationFrequency.weekly,
      ).toJson(),
      {'event_key': 'k', 'enabled': true, 'frequency': 'weekly'},
    );
  });

  group('client config (server addition)', () {
    final json = <String, Object?>{
      'mobile': {
        'min_supported': '1.2.0',
        'latest': '1.4.1',
        'store_urls': {'android': 'https://play.google.com/store/apps/details?id=x'},
      },
    };

    test('decodes, with optional store urls', () {
      final c = ClientConfig.fromJson(json);
      expect(c.mobile.storeUrls!.android, startsWith('https://play.google.com'));
      expect(c.mobile.storeUrls!.ios, isNull);
      expect(
        ClientConfig.fromJson({
          'mobile': {'min_supported': '1.0.0', 'latest': '1.0.0'},
        }).mobile.storeUrls,
        isNull,
      );
    });

    test('update gate', () {
      final m = ClientConfig.fromJson(json).mobile;
      expect(m.mustUpdate('1.1.9+40'), isTrue);
      expect(m.mustUpdate('1.2.0+41'), isFalse);
      expect(m.canUpdate('1.4.0'), isTrue);
      expect(m.canUpdate('1.4.1'), isFalse);
      expect(m.canUpdate('2.0.0'), isFalse);
    });

    test('semver comparison', () {
      expect(compareSemver('1.10.0', '1.9.9'), greaterThan(0));
      expect(compareSemver('1.2.0-beta.1', '1.2.0'), lessThan(0));
      expect(compareSemver('1.2', '1.2.0'), 0);
      expect(compareSemver('1.2.0+7', '1.2.0+9'), 0);
    });
  });
}
