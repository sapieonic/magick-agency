import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/core/auth/fake_auth_service.dart';
import 'package:magick_agency_agent/core/softphone/softphone_view.dart' show liveCampaignSessionProvider;
import 'package:magick_agency_agent/features/campaigns/campaigns_screen.dart';

import '../../core/auth/support/harness.dart';
import '../../support/tenant_access_support.dart';

/// My campaigns while the organisation's account is on hold (docs/tenant-access.md): the hold
/// comes from the session itself; the banner shows and Enter station is off and says why.
void main() {
  late Harness h;

  Map<String, Object?> assignment(String id, String name, {String status = 'running'}) =>
      {'campaign_id': id, 'campaign_name': name, 'campaign_status': status, 'assigned_at': '2026-10-01T10:00:00.000Z'};

  const held = {
    't1': {
      'level': 'read_only',
      'since': '2026-12-01T04:30:00.000Z',
      'message': agentLine,
      'reason': null,
      'audience': 'agent',
      'version': 1796099400000,
    },
  };

  Future<ProviderContainer> started(
    WidgetTester tester, {
    Map<String, Object?> access = const {},
    String status = 'running',
    String? liveCampaign,
  }) async {
    h.server.json('POST', '/auth/session', {
      ...sessionJson(tenants: [tenantJson('t1', 'Acme Collections')], memberships: [membershipJson('t1', accountId: 'a1')]),
      'access': access,
    });
    h.server.json('GET', '/proxy/agency/my-assignments', {
      'assignments': [assignment('c1', 'Q4 Card Renewals', status: status)],
    });
    final c = ProviderContainer.test(overrides: [...h.overrides, liveCampaignSessionProvider.overrideWithValue(liveCampaign)]);
    await tester.runAsync(() => startGate(c));
    expect(c.read(appGateProvider), isA<GateReady>());
    return c;
  }

  setUp(() => h = Harness(auth: FakeAuthService(signedIn: meera)));

  FilledButton enter(WidgetTester tester) => tester.widget<FilledButton>(find.byKey(const Key('enter-station-c1')));

  testWidgets('a session on hold: the agent’s line, and Enter station off with the reason', (tester) async {
    final c = await started(tester, access: held);
    await pumpScreen(tester, c, const CampaignsScreen());
    expect(find.text(agentLine), findsOneWidget);
    expect(enter(tester).onPressed, isNull);
    expect(find.text(onHoldNote), findsOneWidget);

    // Restored (the station frame or a re-read session): Enter station works again.
    await setHold(tester, c, null);
    expect(find.text(agentLine), findsNothing);
    expect(find.text(onHoldNote), findsNothing);
    expect(enter(tester).onPressed, isNotNull);
  });

  testWidgets('a paused campaign reads "Paused: account on hold" while on hold, not the supervisor (TA50)', (tester) async {
    final c = await started(tester, access: held, status: 'paused');
    await pumpScreen(tester, c, const CampaignsScreen());
    expect(find.text('Paused: account on hold'), findsOneWidget);
    expect(find.text('Paused by your supervisor'), findsNothing);

    await setHold(tester, c, null);
    expect(find.text('Paused: account on hold'), findsNothing);
    expect(find.text('Paused by your supervisor'), findsOneWidget);
  });

  testWidgets('the campaign the agent’s live session is on: Enter station stays on, it rehydrates (TA48)', (tester) async {
    final c = await started(tester, access: held, liveCampaign: 'c1');
    await pumpScreen(tester, c, const CampaignsScreen());
    expect(find.text(agentLine), findsOneWidget);
    expect(enter(tester).onPressed, isNotNull);
    expect(find.text(onHoldNote), findsNothing);
  });

  testWidgets('a live session on another campaign: Enter station is still off here', (tester) async {
    final c = await started(tester, access: held, liveCampaign: 'c9');
    await pumpScreen(tester, c, const CampaignsScreen());
    expect(enter(tester).onPressed, isNull);
    expect(find.text(onHoldNote), findsOneWidget);
  });

  testWidgets('every workspace active: no banner, Enter station on', (tester) async {
    final c = await started(tester);
    await pumpScreen(tester, c, const CampaignsScreen());
    expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
    expect(enter(tester).onPressed, isNotNull);
  });
}
