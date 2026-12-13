import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/softphone/softphone_view.dart';

import '../../support/tenant_access_support.dart';
import 'softphone_harness.dart';

/// The organisation's account on hold on the Phone tab (docs/tenant-access.md): the banner above
/// whatever it shows, and every way to a new session or a call off with "Not available while on
/// hold". What rehydrates the agent's live session stays on (TA48).
void main() {
  Finder callButton() => find.descendant(of: find.byKey(const Key('dial-call')), matching: find.byType(FilledButton));
  FilledButton button(WidgetTester tester, Finder f) => tester.widget<FilledButton>(f);

  testWidgets('Open the soft phone is off and says why, under the banner', (tester) async {
    final h = await pumpSoftphone(tester, const SoftphoneView(screen: SoftphoneScreenClosed()), phoneScreen: true);
    await setHold(tester, h.container, heldView());
    expect(find.text(agentLine), findsOneWidget);
    expect(button(tester, find.byKey(const Key('softphone-open'))).onPressed, isNull);
    expect(find.text(onHoldNote), findsOneWidget);
    await tester.tap(find.byKey(const Key('softphone-open')), warnIfMissed: false);
    await settle(tester);
    expect(h.permissions.micAsked, 0);
    expect(h.actions.calls, isEmpty);

    // Restored: it opens again.
    await setHold(tester, h.container, null);
    expect(find.byKey(const Key('tenant-access-banner')), findsNothing);
    await tester.tap(find.byKey(const Key('softphone-open')));
    await settle(tester);
    expect(h.actions.calls, ['open']);
  });

  testWidgets('Open rehydrates the soft-phone session this phone hosted: on, with no line (TA48)', (tester) async {
    final h = await pumpSoftphone(tester, const SoftphoneView(screen: SoftphoneScreenClosed(liveHere: true)), phoneScreen: true);
    await setHold(tester, h.container, heldView());
    expect(find.text(agentLine), findsOneWidget);
    expect(button(tester, find.byKey(const Key('softphone-open'))).onPressed, isNotNull);
    expect(find.byKey(const Key('on-hold-note')), findsNothing);
    await tester.tap(find.byKey(const Key('softphone-open')));
    await settle(tester);
    expect(h.actions.calls, ['open']);
  });

  testWidgets('Use it on this phone stays on: it rehydrates a live session (TA48); so does closing it there', (tester) async {
    final h = await pumpSoftphone(
      tester,
      const SoftphoneView(screen: SoftphoneScreenOtherDevice(canClose: true)),
      phoneScreen: true,
    );
    await setHold(tester, h.container, heldView());
    expect(find.text(agentLine), findsOneWidget);
    expect(button(tester, find.byKey(const Key('softphone-use-here'))).onPressed, isNotNull);
    expect(find.byKey(const Key('on-hold-note')), findsNothing);
    expect(tester.widget<OutlinedButton>(find.byKey(const Key('softphone-other-device-close'))).onPressed, isNotNull);
  });

  testWidgets('an open soft phone: Call is off and says why; the pad’s Go does nothing', (tester) async {
    final h = await pumpSoftphone(tester, readyView(), phoneScreen: true);
    await setHold(tester, h.container, heldView());
    expect(find.text(agentLine), findsOneWidget, reason: 'once, above the panel');
    expect(button(tester, callButton()).onPressed, isNull);
    expect(find.byKey(const Key('on-hold-note')), findsOneWidget);
    expect(find.text(onHoldNote), findsOneWidget);
    await tester.tap(callButton(), warnIfMissed: false);
    await tester.showKeyboard(find.byKey(const Key('dial-number')));
    await tester.testTextInput.receiveAction(TextInputAction.go);
    await tester.pump();
    expect(h.actions.count('dial'), 0);

    await setHold(tester, h.container, null);
    expect(find.byKey(const Key('on-hold-note')), findsNothing);
    await tester.tap(callButton());
    await tester.pump();
    expect(h.actions.count('dial'), 1);
  });
}
