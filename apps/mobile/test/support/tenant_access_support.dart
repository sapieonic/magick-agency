import 'package:agency_wire/agency_wire.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';

/// The organisation's account on hold, for screen tests (docs/tenant-access.md).

const agentLine = 'Your organisation’s account is on hold. Please speak to your supervisor.';
const staffLine = 'Your account is on hold because a payment is due. You can still sign in, view and export your data.';
const onHoldNote = 'Not available while on hold';

TenantAccessView heldView({TenantAccessAudience audience = TenantAccessAudience.agent, String message = agentLine, DateTime? since}) =>
    TenantAccessView(
      level: TenantAccessLevel.readOnly,
      since: since ?? DateTime(2026, 12, 13, 15, 0),
      message: message,
      reason: audience == TenantAccessAudience.staff ? TenantAccessReason.paymentDue : null,
      audience: audience,
      version: 1,
    );

/// Puts workspace `t1` on hold ([view]) or restores it (null), as the session and the station
/// frame do, and rebuilds.
Future<void> setHold(WidgetTester tester, ProviderContainer c, TenantAccessView? view) async {
  c.read(sessionAccessProvider.notifier)
    ..enter('t1')
    ..put('t1', view);
  await tester.pump();
}
