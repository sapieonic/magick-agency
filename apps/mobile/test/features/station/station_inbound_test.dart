import 'package:fake_async/fake_async.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';
import 'package:magick_agency_agent/features/station/station_copy.dart';

import '../../core/inbound/inbound_fixtures.dart' as fx;
import '../../core/station/controller_harness.dart' as core;
import 'station_harness.dart';

/// The views the station core makes of one whole inbound call played in the server's own order
/// (`fx.realInboundCallFrames`: `agent_state` around the contract's call frames), each named by
/// the frame that made it, from the waiting screen to the settled call.
List<(String, StationView)> serverOrderViews() {
  final out = <(String, StationView)>[];
  fakeAsync((async) {
    final app = core.App(async)..start();
    app.readyFrame('available');
    out.add(('ready', app.view!));
    for (final (:step, :frame) in fx.realInboundCallFrames()) {
      app.frame(frame);
      out.add((step, app.view!));
    }
    app.dispose();
  });
  return out;
}

/// The station's inbound screens (`docs/inbound.md` §6), rendered from the view seam: the
/// offer, the call, the outcome, "Your customer is waiting" and why a call left.

const _catalog = [
  DispositionOption(code: 'interested', label: 'Interested', isSuccess: true),
  DispositionOption(code: 'callback', label: 'Call back later', requiresCallbackTime: true),
  DispositionOption(code: 'complaint', label: 'Complaint', requiresNote: true),
  DispositionOption(code: 'do_not_call', label: 'Do not call', suppresses: true),
];

InboundCallView caller({
  InboundStage stage = InboundStage.offered,
  String? from = '+918765432109',
  String? name = 'Rahul Deshpande',
  bool matched = true,
  bool dnc = false,
  bool unverified = false,
  bool recording = true,
  InboundSticky? sticky = InboundSticky.owner,
  bool isYou = true,
  String? campaignId,
  DateTime? bridgedAt,
  DateTime? outcomeDueAt,
  String? hangupFailure,
}) =>
    InboundCallView(
      callId: 'ib-1',
      stage: stage,
      fromE164: from,
      toE164: '+912071234500',
      routeName: 'Pune customer line',
      displayName: matched ? name : null,
      sticky: sticky,
      stickyIsYou: isYou,
      callerDnc: dnc,
      numberNotVerified: unverified,
      recording: recording,
      waitedSeconds: 65,
      campaignName: matched ? 'Q4 Renewals — Pune' : null,
      campaignId: matched ? (campaignId ?? 'c-pune') : null,
      contactState: matched ? 'Waiting to be called' : null,
      heroFields: matched
          ? const [
              ContactField(key: 'Name', label: 'Name', value: 'Rahul Deshpande'),
              ContactField(key: 'Policy No', label: 'Policy No', value: 'PL-2023-099120'),
            ]
          : const [],
      heroesConfigured: matched,
      priorAttempts: matched ? [PriorAttempt(at: DateTime(2026, 10, 31, 15, 10), outcomeLabel: 'Call back later')] : const [],
      catalogKind: matched ? InboundCatalogKind.campaign : InboundCatalogKind.standard,
      connectsAt: stage == InboundStage.offered ? t0.add(const Duration(milliseconds: 1500)) : null,
      bridgedAt: bridgedAt ?? (stage == InboundStage.offered ? null : t0),
      outcomeDueAt: outcomeDueAt ?? (stage == InboundStage.outcome ? t0.add(const Duration(minutes: 29, seconds: 41)) : null),
      hangupFailure: hangupFailure,
    );

AgentPhase _phaseOf(InboundStage s) => switch (s) {
      InboundStage.offered => AgentPhase.reserved,
      InboundStage.connected => AgentPhase.onCall,
      InboundStage.outcome => AgentPhase.wrapup,
    };

StationView inboundStation({
  InboundCallView? inbound,
  AgentPhase? phase,
  CustomerWaitingView? waiting,
  String? notice,
  String? dispositionSaved,
  String? dncOutcome,
  NotesView notes = const NotesView(),
  StationBusy busy = StationBusy.none,
  String? actionError,
  bool maskPhone = false,
  bool assigns = false,
  List<DispositionOption> dispositions = _catalog,
}) =>
    StationView(
      campaignId: 'c1',
      campaignName: 'Q4 Card Renewals',
      sessionId: 's1',
      link: StationLink.open,
      phase: phase ?? (inbound == null ? AgentPhase.available : _phaseOf(inbound.stage)),
      breakOptions: breaks,
      dispositions: dispositions,
      dispositionSaved: dispositionSaved,
      dncOutcome: dncOutcome,
      notes: notes,
      busy: busy,
      actionError: actionError,
      inbound: inbound,
      customerWaiting: waiting,
      inboundNotice: notice,
      maskPhone: maskPhone,
      assignsContacts: assigns,
    );

void main() {
  group('the server\'s own order', () {
    late List<(String, StationView)> views;
    setUpAll(() => views = serverOrderViews());

    testWidgets('reserved before the offer: no campaign ringing screen or Hang up, then the caller, said aloud',
        (tester) async {
      final semantics = tester.ensureSemantics();
      final h = await pumpStation(tester, views.first.$2, campaignId: 'camp-1', supportsAnnounce: true);
      String said() => tester.getSemantics(find.byKey(const Key('phase-live-region'))).label;
      expect(find.text(StationCopy.nextCallComing), findsOneWidget);
      final saidAt = <String, String>{};
      for (final (step, v) in views.skip(1)) {
        await h.setView(v);
        saidAt[step] = said();
        switch (step) {
          case 'reserved':
            expect(find.byKey(const Key('station-incoming')), findsOneWidget);
            expect(find.text(StationCopy.callComingThrough), findsOneWidget);
            expect(find.text(InboundCopy.connecting), findsOneWidget);
            expect(find.text('Incoming call'), findsNothing, reason: 'no inbound offer is held yet');
            expect(find.byKey(const Key('hang-up')), findsNothing, reason: 'no call to hang up yet');
            expect(find.byKey(const Key('call-headline')), findsNothing, reason: 'not the campaign\'s ringing pop');
            expect(h.announcements, isEmpty, reason: '"Ringing" for nobody would be the wrong word');
          case 'offered' || 'on_call':
            expect(find.byKey(const Key('band-inbound-offered')), findsOneWidget, reason: step);
            expect(find.byKey(const Key('station-incoming')), findsNothing);
          case 'connected' || 'wrapup':
            expect(find.text('Rahul Deshpande · Inbound'), findsOneWidget, reason: step);
          case 'owed' || 'available':
            expect(find.byKey(const Key('band-inbound-outcome')), findsOneWidget, reason: step);
          case 'settled':
            expect(find.text(StationCopy.nextCallComing), findsOneWidget);
        }
      }
      expect(saidAt['reserved'], StationCopy.callComingThrough, reason: 'politely, in words for either direction');
      expect(saidAt['offered'], 'Incoming call from Rahul Deshpande');
      expect(h.announcements, hasLength(1), reason: 'the offer, assertively, once');
      expect((h.announcements.single! as Map)['data'], containsPair('message', 'Incoming call from Rahul Deshpande'));
      expect(saidAt['on_call'], 'Incoming call from Rahul Deshpande', reason: 'nothing new to say');
      expect(saidAt['connected'], 'On call');
      expect(saidAt['owed'], InboundCopy.outcomeAnnouncement);
      expect(saidAt['settled'], 'Ready. Next call is coming');
      semantics.dispose();
    });
  });

  testWidgets('a campaign dial after a reconnect: ready says reserved first, in words that fit an outbound call',
      (tester) async {
    late StationView idle, callless, ringing;
    fakeAsync((async) {
      final app = core.App(async)..start();
      app.readyFrame('available');
      idle = app.view!;
      app.readyFrame('reserved');
      callless = app.view!;
      app.reserved('att-1');
      ringing = app.view!;
      app.dispose();
    });
    final semantics = tester.ensureSemantics();
    final h = await pumpStation(tester, idle, campaignId: 'camp-1', supportsAnnounce: true);
    String said() => tester.getSemantics(find.byKey(const Key('phase-live-region'))).label;
    await h.setView(callless);
    expect(find.text(StationCopy.callComingThrough), findsOneWidget);
    expect(find.text('Incoming call'), findsNothing, reason: 'it is not an inbound call');
    expect(said(), StationCopy.callComingThrough);
    await h.setView(callless);
    expect(h.announcements, isEmpty, reason: 'said politely, once');
    await h.setView(ringing);
    expect(find.byKey(const Key('station-incoming')), findsNothing);
    expect(said(), 'Call coming');
    semantics.dispose();
  });

  group('the offer', () {
    testWidgets('who is ringing, "Your customer", the route, the wait, the match; Hang up waits for the connect',
        (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller()));
      expect(find.byKey(const Key('band-inbound-offered')), findsOneWidget);
      expect(find.text(StationCopy.customerCalling), findsOneWidget);
      expect(find.text('From Rahul Deshpande · Connecting…'), findsOneWidget);
      expect(find.byKey(const Key('inbound-caller')), findsOneWidget);
      expect(find.text('Rahul Deshpande'), findsWidgets);
      expect(find.text('+91 87654 32109 · Inbound call'), findsOneWidget);
      expect(find.text('Your customer: their contact is assigned to you'), findsOneWidget);
      expect(find.text('Recording'), findsOneWidget);
      expect(find.text('Pune customer line'), findsOneWidget);
      expect(find.text('Waited 1 min 5 s'), findsOneWidget);
      expect(find.text('Q4 Renewals — Pune · Waiting to be called'), findsOneWidget);
      expect(find.byKey(const Key('inbound-match')), findsOneWidget);
      expect(find.text(InboundCopy.hangupConnecting), findsOneWidget);

      // Sliding while only offered ends nothing.
      await slideToEnd(tester);
      await settle(tester);
      expect(h.actions.count('hangUp'), 0);
    });

    testWidgets('a withheld caller: "Number withheld", no match to show, not "your customer"', (tester) async {
      await pumpStation(
        tester,
        inboundStation(inbound: caller(from: null, matched: false, sticky: null, recording: false)),
      );
      expect(find.text('Number withheld'), findsWidgets);
      expect(find.byKey(const Key('inbound-no-match')), findsOneWidget);
      expect(find.text(InboundCopy.noMatch(withheld: true)), findsOneWidget);
      expect(find.text('Not recorded'), findsOneWidget);
      expect(find.byKey(const Key('inbound-sticky')), findsNothing);
      expect(find.text(InboundCopy.notInAnyWork), findsOneWidget);
    });

    testWidgets('a campaign that masks numbers (AS9) masks an inbound caller\'s too, on every screen and aloud',
        (tester) async {
      final semantics = tester.ensureSemantics();
      final waitingByNumber = CustomerWaitingView(callId: 'ib-2', since: t0, fromE164: '+919812300321');
      final views = [
        inboundStation(inbound: caller(matched: false), waiting: waitingByNumber, maskPhone: true),
        inboundStation(inbound: caller(matched: false, stage: InboundStage.connected), waiting: waitingByNumber, maskPhone: true),
        inboundStation(inbound: caller(matched: false, stage: InboundStage.outcome), waiting: waitingByNumber, maskPhone: true),
      ];
      final h = await pumpStation(tester, inboundStation(maskPhone: true));
      for (final v in views) {
        await h.setView(v);
        final shown = [
          for (final w in tester.widgetList<Text>(find.byType(Text))) w.data ?? w.textSpan?.toPlainText() ?? '',
          tester.getSemantics(find.byKey(const Key('phase-live-region'))).label,
        ];
        expect(shown.where((t) => t.contains('87654') || t.contains('8765432109') || t.contains('98123')), isEmpty,
            reason: '${v.inbound!.stage}: $shown');
        expect(shown.any((t) => t.contains('87••• ••109')), isTrue, reason: '${v.inbound!.stage}');
        expect(find.text('Your customer is waiting: 98••• ••321'), findsOneWidget);
      }
      semantics.dispose();
    });

    testWidgets('a caller on Do Not Call: the badge and why they are still taken; another agent\'s customer',
        (tester) async {
      await pumpStation(tester, inboundStation(inbound: caller(dnc: true, isYou: false)));
      expect(find.byKey(const Key('inbound-dnc-badge')), findsOneWidget);
      expect(find.byKey(const Key('inbound-dnc-enquiry')), findsOneWidget);
      expect(find.text('Usually speaks to another agent, who isn’t free'), findsOneWidget);
    });
  });

  group('a number the phone network did not vouch for (SEC95)', () {
    testWidgets('offered: the badge, and the check where the station names them a customer', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(unverified: true)));
      expect(find.byKey(const Key('inbound-unverified-badge')), findsOneWidget);
      expect(find.text('Number not verified'), findsOneWidget);
      expect(find.byKey(const Key('inbound-unverified-check')), findsOneWidget);
      expect(
        find.text('The phone network did not confirm that this number belongs to the caller. '
            'Check who you are talking to before you share any account details.'),
        findsOneWidget,
      );
      // Another agent's customer, not matched to a contact: still named a customer.
      await h.setView(inboundStation(inbound: caller(unverified: true, matched: false, isYou: false)));
      expect(find.byKey(const Key('inbound-unverified-check')), findsOneWidget);
      // Matched to nobody and nobody's customer: the badge alone (the station asks their name).
      await h.setView(inboundStation(inbound: caller(unverified: true, matched: false, sticky: null)));
      expect(find.byKey(const Key('inbound-unverified-badge')), findsOneWidget);
      expect(find.byKey(const Key('inbound-unverified-check')), findsNothing);
    });

    testWidgets('a verified number says nothing of it', (tester) async {
      await pumpStation(tester, inboundStation(inbound: caller()));
      expect(find.byKey(const Key('inbound-unverified-badge')), findsNothing);
      expect(find.byKey(const Key('inbound-unverified-check')), findsNothing);
      expect(find.text('Number not verified'), findsNothing);
    });

    testWidgets('on the call: the pill and the check stay while they talk', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(unverified: true, stage: InboundStage.connected)));
      expect(find.byKey(const Key('inbound-unverified-pill')), findsOneWidget);
      expect(find.byKey(const Key('inbound-unverified-check')), findsOneWidget);
      await h.setView(inboundStation(inbound: caller(stage: InboundStage.connected)));
      expect(find.byKey(const Key('inbound-unverified-pill')), findsNothing);
      expect(find.byKey(const Key('inbound-unverified-check')), findsNothing);
    });
  });

  group('on the call', () {
    testWidgets('the talk timer, notes, the controls, and Slide to end call hangs up', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.connected)));
      expect(find.byKey(const Key('band-on-call')), findsOneWidget);
      expect(find.text('Rahul Deshpande · Inbound'), findsOneWidget);
      expect(find.byKey(const Key('talk-timer')), findsOneWidget);
      expect(find.byKey(const Key('notes-field')), findsOneWidget);
      for (final k in ['control-mute', 'control-audio', 'control-details', 'control-dnc']) {
        expect(find.byKey(Key(k)), findsOneWidget, reason: k);
      }
      expect(find.text(InboundCopy.hangupConnecting), findsNothing);
      await tester.enterText(find.byKey(const Key('notes-field')), 'Wants a quote');
      expect(h.actions.args['updateNotes'], ['Wants a quote']);

      await slideToEnd(tester);
      await settle(tester);
      expect(h.actions.count('hangUp'), 1);
    });

    testWidgets('Don\'t call again names the caller and the account (SEC5), then marks this call', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.connected)));
      await tester.tap(find.byKey(const Key('control-dnc')));
      await settle(tester);
      expect(find.text(StationCopy.stopCallingTitle), findsOneWidget);
      expect(find.text('Rahul Deshpande · +91 87654 32109'), findsOneWidget);
      expect(find.text(InboundCopy.stopCallingBody), findsOneWidget);
      await tester.tap(find.text(StationCopy.yesStopCalls));
      await settle(tester);
      expect(h.actions.args['markDnc'], [null, 'ib-1']);
    });

    testWidgets('a withheld number cannot be marked; a refused hang-up is said', (tester) async {
      await pumpStation(
        tester,
        inboundStation(
          inbound: caller(stage: InboundStage.connected, from: null, matched: false, hangupFailure: 'We couldn’t end the call — you may still be connected. x'),
        ),
      );
      await tester.tap(find.byKey(const Key('control-dnc')));
      await settle(tester);
      expect(find.text(StationCopy.stopCallingTitle), findsNothing);
      expect(find.byKey(const Key('inbound-hangup-failure')), findsOneWidget);
    });
  });

  group('the outcome (What happened?, as the outbound call has it)', () {
    testWidgets('"Without one, it closes in" counts to outcome_due_at; the tiles, the note, and Save', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.outcome)));
      expect(find.byKey(const Key('band-inbound-outcome')), findsOneWidget);
      expect(find.text(StationCopy.whatHappened), findsOneWidget);
      expect(find.text(InboundCopy.lapsePrefix), findsOneWidget);
      expect(find.text('29:41'), findsOneWidget);
      await h.advance(const Duration(seconds: 2));
      expect(find.text('29:39'), findsOneWidget);
      // The station's tiles, with their pictures; none of the old pad's words.
      expect(find.byKey(const Key('outcome-interested')), findsOneWidget);
      expect(find.byIcon(Icons.thumb_up_outlined), findsOneWidget);
      for (final old in ['Success', 'Stops calling', 'Mark DNC', 'On Do Not Call', 'Save outcome']) {
        expect(find.text(old), findsNothing, reason: old);
      }
      expect(find.textContaining('How did it go'), findsNothing);
      expect(find.textContaining('outcome list'), findsNothing);
      expect(find.byKey(const Key('speak-note')), findsOneWidget);

      // Save is faded, not hidden, until a tile is picked; its press says why.
      await tester.ensureVisible(find.byKey(const Key('save-outcome')));
      await tester.tap(find.byKey(const Key('save-outcome')));
      await tester.pump();
      expect(find.text(StationCopy.chooseOneFirst), findsOneWidget);
      expect(h.actions.args['submitDisposition'], isNull);

      await tester.tap(find.byKey(const Key('outcome-interested')));
      await settle(tester);
      await tester.ensureVisible(find.byKey(const Key('save-outcome')));
      await tester.tap(find.byKey(const Key('save-outcome')));
      await settle(tester);
      expect(h.actions.args['submitDisposition'], ['interested', null, null]);
      expect(find.text(StationCopy.save), findsOneWidget);
    });

    group('Call later follows the matched campaign\'s routing (AS8)', () {
      Future<void> pickTonight(WidgetTester tester) async {
        await tester.tap(find.byKey(const Key('outcome-callback')));
        await settle(tester);
        expect(find.byKey(const Key('follow-up-sheet')), findsOneWidget);
        await tester.tap(find.byKey(const Key('callback-todayEvening')));
        await tester.pump();
      }

      const when = 'Sat 31 Oct at 6:00 PM';

      testWidgets('matched to this station\'s campaign, which assigns contacts: it comes to you', (tester) async {
        await pumpStation(
          tester,
          inboundStation(inbound: caller(stage: InboundStage.outcome, campaignId: 'c1'), assigns: true),
          now: DateTime(2026, 10, 31, 11, 20),
        );
        await pickTonight(tester);
        expect(find.text(StationCopy.callWillComeToYou(when)), findsOneWidget);
      });

      testWidgets('matched to a pool campaign: another agent may get the call', (tester) async {
        await pumpStation(
          tester,
          inboundStation(inbound: caller(stage: InboundStage.outcome, campaignId: 'c1')),
          now: DateTime(2026, 10, 31, 11, 20),
        );
        await pickTonight(tester);
        expect(find.text(StationCopy.callWillBeMade(when)), findsOneWidget);
      });

      testWidgets('matched to another campaign: its own mode, read from its summary', (tester) async {
        for (final (mode, line) in [('strict', StationCopy.callWillComeToYou(when)), ('pool', StationCopy.callWillBeMade(when))]) {
          await pumpStation(
            tester,
            inboundStation(inbound: caller(stage: InboundStage.outcome, campaignId: 'other')),
            now: DateTime(2026, 10, 31, 11, 20),
            matchedAssigns: {'other': mode != 'pool'},
          );
          await tester.pump();
          await pickTonight(tester);
          expect(find.text(line), findsOneWidget, reason: mode);
        }
      });

      testWidgets('a caller on no list: the agent calls back themselves', (tester) async {
        await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.outcome, matched: false)), now: DateTime(2026, 10, 31, 11, 20));
        await pickTonight(tester);
        expect(find.text(StationCopy.callBackYourself(when)), findsOneWidget);
        expect(find.textContaining('Goes back to'), findsNothing);
      });
    });

    testWidgets('a tile that stops calling asks first, naming the account even for a matched caller (SEC5); saved shows what was saved', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.outcome)));
      await tester.tap(find.byKey(const Key('outcome-do_not_call')));
      await settle(tester);
      await tester.ensureVisible(find.byKey(const Key('save-outcome')));
      await tester.tap(find.byKey(const Key('save-outcome')));
      await settle(tester);
      expect(find.text(StationCopy.stopCallingTitle), findsOneWidget);
      expect(find.text(InboundCopy.stopCallingBody), findsOneWidget);
      await tester.tap(find.text(StationCopy.yesStopCalls));
      await settle(tester);
      expect(h.actions.args['submitDisposition'], ['do_not_call', null, null]);
      await h.setView(inboundStation(inbound: caller(stage: InboundStage.outcome), dispositionSaved: 'do_not_call'));
      expect(find.byKey(const Key('outcome-saved')), findsOneWidget);
    });

    testWidgets('an unmatched caller: every list in the account, never "this campaign"', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.outcome, matched: false)));
      await tester.tap(find.byKey(const Key('outcome-do_not_call')));
      await settle(tester);
      await tester.ensureVisible(find.byKey(const Key('save-outcome')));
      await tester.tap(find.byKey(const Key('save-outcome')));
      await settle(tester);
      expect(find.text(InboundCopy.stopCallingBody), findsOneWidget);
      expect(find.textContaining('campaign'), findsNothing);
      await tester.tap(find.text(StationCopy.yesStopCalls));
      await settle(tester);
      expect(h.actions.args['submitDisposition'], ['do_not_call', null, null]);
    });

    testWidgets('a withheld caller: nothing is added, so nothing to confirm', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.outcome, from: null, matched: false)));
      await tester.tap(find.byKey(const Key('outcome-do_not_call')));
      await settle(tester);
      await tester.ensureVisible(find.byKey(const Key('save-outcome')));
      await tester.tap(find.byKey(const Key('save-outcome')));
      await settle(tester);
      expect(find.text(StationCopy.stopCallingTitle), findsNothing);
      expect(h.actions.args['submitDisposition'], ['do_not_call', null, null]);
    });

    testWidgets('a list with no stop tile offers Don\'t call again under the tiles, until it is done', (tester) async {
      final noStop = _catalog.where((o) => !o.suppresses).toList();
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.outcome), dispositions: noStop));
      await tester.ensureVisible(find.byKey(const Key('control-dnc')));
      await tester.tap(find.byKey(const Key('control-dnc')));
      await settle(tester);
      await tester.tap(find.text(StationCopy.yesStopCalls));
      await settle(tester);
      expect(h.actions.args['markDnc'], [null, 'ib-1']);
      await h.setView(inboundStation(inbound: caller(stage: InboundStage.outcome), dispositions: noStop, dncOutcome: 'We will not call this number again.'));
      expect(find.byKey(const Key('control-dnc')), findsNothing);
      expect(find.text('We will not call this number again.'), findsOneWidget);
      // With a stop tile, the tile is the one way.
      await h.setView(inboundStation(inbound: caller(stage: InboundStage.outcome)));
      expect(find.byKey(const Key('control-dnc')), findsNothing);
    });
  });

  test('the inbound words that must match the console\'s', () {
    expect(InboundCopy.sticky(InboundSticky.lastFromNumber, isYou: true),
        'Your customer: you last called them from this number');
    expect(InboundCopy.customerWaitingHint,
        'A customer who usually speaks to you has rung in and is on hold. Finish this call’s work soon to take them.');
  });

  group('above whatever the station shows', () {
    final waiting = CustomerWaitingView(callId: 'ib-2', since: t0, name: 'Rahul Deshpande', fromE164: '+918765432109');

    testWidgets('"Your customer is waiting" over a call, and gone when cleared', (tester) async {
      final h = await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.connected), waiting: waiting));
      expect(find.byKey(const Key('customer-waiting')), findsOneWidget);
      expect(find.text('Your customer is waiting: Rahul Deshpande'), findsOneWidget);
      expect(find.text(InboundCopy.customerWaitingHint), findsOneWidget);
      await h.setView(inboundStation(inbound: caller(stage: InboundStage.connected)));
      expect(find.byKey(const Key('customer-waiting')), findsNothing);
    });

    testWidgets('said when it appears: a polite live region naming the caller', (tester) async {
      final semantics = tester.ensureSemantics();
      await pumpStation(tester, inboundStation(inbound: caller(stage: InboundStage.connected), waiting: waiting));
      final node = tester.getSemantics(find.byKey(const Key('customer-waiting')));
      expect(node.flagsCollection.isLiveRegion, isTrue);
      expect(node.label, 'Your customer is waiting: Rahul Deshpande. ${InboundCopy.customerWaitingHint}');
      semantics.dispose();
    });

    testWidgets('over a campaign call too, named by number when no contact matched', (tester) async {
      await pumpStation(
        tester,
        station(phase: AgentPhase.onCall, call: call(bridgedAt: t0)).copyWithWaiting(
          CustomerWaitingView(callId: 'ib-2', since: t0, fromE164: '+918765432109'),
        ),
      );
      expect(find.text('Your customer is waiting: +91 87654 32109'), findsOneWidget);
      expect(find.byKey(const Key('band-on-call')), findsOneWidget);
    });

    testWidgets('why the last call left, on the waiting screen', (tester) async {
      await pumpStation(tester, inboundStation(notice: 'The caller hung up before you were connected.'));
      expect(find.byKey(const Key('inbound-notice')), findsOneWidget);
      expect(find.text('The caller hung up before you were connected.'), findsOneWidget);
      expect(find.text(StationCopy.nextCallComing), findsOneWidget);
    });

    testWidgets('every inbound screen fits a 360×640 phone at 200% text, its action on screen', (tester) async {
      final views = [
        inboundStation(inbound: caller(dnc: true), waiting: waiting),
        inboundStation(inbound: caller(dnc: true, unverified: true), waiting: waiting),
        inboundStation(inbound: caller(stage: InboundStage.connected), waiting: waiting),
        inboundStation(inbound: caller(stage: InboundStage.connected, dnc: true, unverified: true), waiting: waiting),
        inboundStation(inbound: caller(stage: InboundStage.outcome), waiting: waiting, notice: 'x'),
      ];
      final h = await pumpStation(tester, views.first, size: const Size(360, 640), textScale: 2);
      for (final v in views) {
        final errors = <FlutterErrorDetails>[];
        final old = FlutterError.onError;
        FlutterError.onError = errors.add;
        await h.setView(v);
        FlutterError.onError = old;
        expect(errors, isEmpty, reason: errors.map((e) => e.toString()).join('\n'));
        final r = tester.getRect(find.byKey(Key(v.inbound!.stage == InboundStage.outcome ? 'save-outcome' : 'hang-up')));
        expect(r.bottom <= 640 && r.top >= 0, isTrue, reason: '${v.inbound!.stage}: $r');
      }
    });
  });
}

extension on StationView {
  /// [this] with "Your customer is waiting" set.
  StationView copyWithWaiting(CustomerWaitingView w) => StationView(
        campaignId: campaignId,
        campaignName: campaignName,
        sessionId: sessionId,
        link: link,
        phase: phase,
        breakOptions: breakOptions,
        call: this.call,
        dispositions: dispositions,
        notes: notes,
        audio: audio,
        customerWaiting: w,
      );
}
