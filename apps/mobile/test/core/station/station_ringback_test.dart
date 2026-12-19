import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/station/station_controller.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';

import '../inbound/inbound_fixtures.dart';
import 'controller_harness.dart';
import 'fixtures.dart' show bootstrapJson;

/// AS25: the ringback while the agent's own power dial rings. QA (19 Dec 2026): "Ringing sound is
/// not playing during dialling. It works only for soft phone dials."
///
/// * Late binding: the dial rings hidden for the agent (`dial_activity {ringing: true}`), and the
///   station asks the engine for the soft phone's ringback with no call started (no CallKit, no
///   microphone, no uplink). It goes off at the dial's close (`ringing: false`), at `reserved`
///   (ahead of the call's start and arm), when the agent leaves the slot (break, a dropped
///   socket) and when the station closes. A `ready` with no attempt and a ringing dial starts it.
/// * Early binding (and a wrap-up redial): `reserved` comes at the dial; the get-ready chime plays,
///   then the ringback until `bridged` or `released`, off ahead of the uplink.
/// * Never: on a predictive campaign (its calls ring for the team, AS21), on a `ready` restating an
///   attempt, with the campaign's call tones off (AS24) or Me → Sounds off.
///
/// Driven only with frame orders the server sends (`station_dial_activity_test.dart` lists them):
/// * a hidden dial not answered: `dial_activity {ringing, n}` → ~30 s → `dial_activity {!ringing,
///   n+1}` → `agent_state available` → 0.3–2 s → the next `dial_activity {ringing, n+1}`;
/// * answered: `dial_activity {ringing, n}` → `reserved` → `bridged` (2–9 ms) → `released`;
/// * early binding: `reserved` at the dial → seconds → `bridged`, or `released` unanswered;
/// * predictive: `ready {team_dial_activity}`, `team_dial_activity`, `reserved` → `bridged`;
/// * reconnect: `ready` with `dial_activity` (no attempt) or with `active_attempt`.

void _dial(App app, {required bool ringing, required int unanswered}) => app.frame({
      'event': 'dial_activity',
      'campaign_id': 'camp-1',
      'ringing': ringing,
      'unanswered_in_a_row': unanswered,
    });

/// Lets [d] pass with the socket healthy: the server answers each heartbeat.
void _wait(App app, Duration d) {
  var left = d;
  while (left > Duration.zero) {
    final step = left < const Duration(seconds: 2) ? left : const Duration(seconds: 2);
    app.async.elapse(step);
    left -= step;
    if (app.socket.pings.isNotEmpty) app.socket.serverPong();
    app.async.flushMicrotasks();
  }
}

/// On duty on a campaign whose join said [callTones], waiting.
App _joined(FakeAsync async, {bool? callTones}) {
  final app = App(async);
  app.routes['POST /proxy/agency/sessions'] = (_) => json(200, bootstrapJson(callTones: callTones));
  app.start();
  app.readyFrame('available');
  return app;
}

/// The engine's calls since [from], ringback asks and the call's own steps only.
List<String> _since(App app, int from) => app.engine.lifecycle
    .skip(from)
    .where((c) => c.startsWith('ringback') || const {'startCall', 'arm', 'uplink', 'connected', 'endCall', 'stop', 'release'}.contains(c))
    .toList();

int _ons(App app) => app.engine.calls.where((c) => c == 'ringback.on').length;

void main() {
  group('late binding: the hidden dial rings on this phone', () {
    test('on at ringing: true with nothing of a call started; once through the ring\'s heartbeats', () {
      fakeAsync((async) {
        final app = _joined(async);
        final base = app.engine.lifecycle.length;
        _dial(app, ringing: true, unanswered: 0);
        expect(app.engine.ringback, isTrue);
        _wait(app, const Duration(seconds: 25));
        expect(_since(app, base), ['ringback.on'], reason: 'no CallKit, no microphone, no uplink; asked once');
        expect(app.engine.startedCalls, isEmpty);
        expect(app.view!.dialActivity, const DialActivityView(dialling: true, unansweredInARow: 0));
        app.dispose();
      });
    });

    test('rang out: off at the dial\'s close; the next dial rings afresh, one ring at a time', () {
      fakeAsync((async) {
        final app = _joined(async);
        final base = app.engine.lifecycle.length;
        for (var n = 0; n < 3; n++) {
          _dial(app, ringing: true, unanswered: n);
          _wait(app, const Duration(seconds: 30));
          _dial(app, ringing: false, unanswered: n + 1);
          expect(app.engine.ringback, isFalse, reason: 'dial $n closed');
          app.agentStateFrame('available');
          // The gap the server leaves between dials (0.3–2 s); "Dialling" is held through it,
          // the ring is not.
          _wait(app, Duration(milliseconds: 300 + 850 * n));
          expect(app.engine.ringback, isFalse);
        }
        expect(_since(app, base), [for (var n = 0; n < 3; n++) ...['ringback.on', 'ringback.off']]);
        app.dispose();
      });
    });

    test('answered: off at reserved, ahead of the call\'s start and arm; never again for the call', () {
      fakeAsync((async) {
        final app = _joined(async);
        final base = app.engine.lifecycle.length;
        _dial(app, ringing: true, unanswered: 1);
        _wait(app, const Duration(seconds: 8));
        app.reserved('att-1');
        expect(app.engine.ringback, isFalse);
        async.elapse(const Duration(milliseconds: 9));
        app.bridged('att-1');
        _wait(app, const Duration(seconds: 5));
        expect(_since(app, base), ['ringback.on', 'ringback.off', 'startCall', 'arm', 'uplink', 'connected'],
            reason: 'off before arm, where playout (and the customer\'s audio) starts');
        expect(app.engine.chimes, 1, reason: 'the get-ready tone as before (AS23)');
        app.dispose();
      });
    });

    test('answered, the bind refused (no bridged): the ring does not come back after the chime', () {
      fakeAsync((async) {
        final app = _joined(async);
        _dial(app, ringing: true, unanswered: 0);
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 4));
        expect(_ons(app), 1, reason: 'the customer answered: nothing is ringing');
        app.releasedFrame('att-1', reason: 'bind_failed');
        expect(app.engine.ringback, isFalse);
        app.dispose();
      });
    });

    test('a dropped socket stops it; the reconnect\'s ready {available, dial_activity ringing} starts it again', () {
      fakeAsync((async) {
        final app = _joined(async);
        _dial(app, ringing: true, unanswered: 2);
        final first = app.socket;
        first.serverClose(1006);
        async.flushMicrotasks();
        expect(app.engine.ringback, isFalse);
        async.elapse(const Duration(seconds: 5));
        expect(identical(app.socket, first), isFalse);
        expect(app.engine.ringback, isFalse, reason: 'nothing until the server says the dial still rings');
        // Exactly what the server sends while a hidden dial rings: no attempt, the dial ringing.
        app.frame(stationFrame('ready_dial_activity')..['session_id'] = 'sess-1');
        expect(app.engine.ringback, isTrue, reason: 'a dial genuinely ringing');
        expect(_ons(app), 2);
        app.dispose();
      });
    });

    test('a break queued mid-ring (the soft phone\'s included): off at the dial\'s close, nothing on the break', () {
      fakeAsync((async) {
        final app = _joined(async);
        _dial(app, ringing: true, unanswered: 1);
        _wait(app, const Duration(seconds: 10));
        _dial(app, ringing: false, unanswered: 2);
        app.agentStateFrame('break', breakReason: 'soft_phone');
        expect(app.engine.ringback, isFalse);
        _wait(app, const Duration(seconds: 5));
        expect(_ons(app), 1);
        app.dispose();
      });
    });

    test('the customer cancelled by ringing in: off at the close, and the offer rings only its chime', () {
      fakeAsync((async) {
        final app = _joined(async);
        _dial(app, ringing: true, unanswered: 2);
        _dial(app, ringing: false, unanswered: 2);
        app.frame(agentStateFrameJson('reserved', '2026-11-02T05:30:14.200Z'));
        app.frame(stationFrame('inbound_call_offered'));
        expect(app.view!.inbound!.stage, InboundStage.offered);
        expect(app.engine.ringback, isFalse);
        expect(_ons(app), 1);
        expect(app.engine.chimes, 1);
        app.dispose();
      });
    });

    test('the station closed while it rings: the engine is released, which clears it', () {
      fakeAsync((async) {
        final app = _joined(async);
        _dial(app, ringing: true, unanswered: 0);
        expect(app.engine.ringback, isTrue);
        app.dispose();
        expect(app.engine.calls, contains('release'));
        expect(app.engine.ringback, isFalse);
        expect(async.pendingTimers.where((t) => t.duration == StationController.getReadyChime), isEmpty);
      });
    });
  });

  group('early binding: get-ready, ring, connect', () {
    test('the chime, then the ringback once it has played, off at bridged ahead of the uplink', () {
      fakeAsync((async) {
        final app = _joined(async);
        final base = app.engine.lifecycle.length;
        app.reserved('att-1');
        expect(app.engine.chimes, 1);
        async.elapse(StationController.getReadyChime - const Duration(milliseconds: 20));
        expect(app.engine.ringback, isFalse, reason: 'never over the chime');
        async.elapse(const Duration(milliseconds: 20));
        expect(app.engine.ringback, isTrue);
        _wait(app, const Duration(seconds: 6));
        app.bridged('att-1');
        expect(app.engine.ringback, isFalse);
        expect(_since(app, base), ['startCall', 'arm', 'ringback.on', 'ringback.off', 'uplink', 'connected']);
        app.releasedFrame('att-1');
        expect(_ons(app), 1);
        app.dispose();
      });
    });

    test('not answered: released stops it (the call\'s stop clears it), and the next call rings afresh', () {
      fakeAsync((async) {
        final app = _joined(async);
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 20));
        expect(app.engine.ringback, isTrue);
        app.releasedFrame('att-1', requiresDisposition: false, reason: 'no_answer');
        expect(app.engine.ringback, isFalse);
        app.agentStateFrame('available');
        app.reserved('att-2');
        expect(app.engine.ringback, isFalse);
        _wait(app, const Duration(seconds: 1));
        expect(app.engine.ringback, isTrue);
        expect(_ons(app), 2);
        app.dispose();
      });
    });

    test('bridged inside the chime: no ring at all', () {
      fakeAsync((async) {
        final app = _joined(async);
        app.reserved('att-1');
        async.elapse(const Duration(milliseconds: 400));
        app.bridged('att-1');
        _wait(app, const Duration(seconds: 3));
        expect(_ons(app), 0);
        app.dispose();
      });
    });

    test('a dropped socket stops it; the ready restating the ringing attempt never starts it again', () {
      fakeAsync((async) {
        final app = _joined(async);
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 2));
        expect(app.engine.ringback, isTrue);
        final first = app.socket;
        first.serverClose(1006);
        async.flushMicrotasks();
        expect(app.engine.ringback, isFalse);
        async.elapse(const Duration(seconds: 5));
        expect(identical(app.socket, first), isFalse);
        app.readyFrame('available', extra: {
          'active_attempt': {...app.attemptJson('att-1'), 'bridged_at': null, 'state': 'ringing'},
        });
        _wait(app, const Duration(seconds: 3));
        expect(app.engine.ringback, isFalse, reason: 'a resync is not a call ringing anew');
        expect(_ons(app), 1);
        app.bridged('att-1');
        expect(_ons(app), 1);
        app.dispose();
      });
    });

    test('a reconnect onto an attempt it never heard: nothing, before or after', () {
      fakeAsync((async) {
        final app = _joined(async);
        final first = app.socket;
        first.serverClose(1006);
        async.elapse(const Duration(seconds: 5));
        expect(identical(app.socket, first), isFalse);
        app.readyFrame('available', extra: {
          'active_attempt': {...app.attemptJson('att-1'), 'bridged_at': null, 'state': 'ringing'},
        });
        _wait(app, const Duration(seconds: 4));
        expect(_ons(app), 0);
        app.dispose();
      });
    });
  });

  group('a late-binding station (the console\'s rule: any dial_activity seen this session)', () {
    test('a dial answered before it was announced: reserved arms no ring after the chime', () {
      fakeAsync((async) {
        final app = _joined(async);
        // An earlier dial rang out: the station has seen this campaign's dials bind late.
        _dial(app, ringing: true, unanswered: 0);
        _wait(app, const Duration(seconds: 30));
        _dial(app, ringing: false, unanswered: 1);
        app.agentStateFrame('available');
        _wait(app, const Duration(seconds: 1));
        // The next dial is answered before the server announced it (agency-dialer.ts: no
        // `dial_activity` before the carrier took the dial), and the bind is slow.
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 3));
        expect(_ons(app), 1, reason: 'only the first dial\'s ring: the customer is on the line');
        app.bridged('att-1');
        expect(_ons(app), 1);
        app.dispose();
      });
    });

    test('a ready carrying dial_activity (not ringing) is enough, and a later ready without it does not undo it', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available', extra: {'dial_activity': {'ringing': false, 'unanswered_in_a_row': 3}});
        final first = app.socket;
        first.serverClose(1006);
        async.elapse(const Duration(seconds: 5));
        expect(identical(app.socket, first), isFalse);
        app.readyFrame('available');
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 3));
        expect(_ons(app), 0);
        app.dispose();
      });
    });
  });

  group('Me → Sounds flipped mid-ring', () {
    test('the hidden dial: off at once, and on again when turned back on', () {
      fakeAsync((async) {
        final app = _joined(async);
        _dial(app, ringing: true, unanswered: 0);
        expect(app.engine.ringback, isTrue);
        app.sounds = false;
        expect(app.engine.ringback, isFalse, reason: 'no other station change needed');
        app.sounds = true;
        expect(app.engine.ringback, isTrue);
        expect(_ons(app), 2);
        app.dispose();
      });
    });

    test('an early-bound call ringing after its chime: off at once', () {
      fakeAsync((async) {
        final app = _joined(async);
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 2));
        expect(app.engine.ringback, isTrue);
        app.sounds = false;
        expect(app.engine.ringback, isFalse);
        app.dispose();
      });
    });
  });

  group('never', () {
    test('a ready restating the attempt before the engine took the chime: no ring after it', () {
      fakeAsync((async) {
        final app = _joined(async);
        final hold = Completer<void>();
        app.engine.holdChime = hold;
        app.reserved('att-1');
        // The socket drops and comes back while the engine still holds the chime (iOS waiting for
        // CallKit's session): the server restates the ringing attempt.
        final first = app.socket;
        first.serverClose(1006);
        async.elapse(const Duration(seconds: 5));
        expect(identical(app.socket, first), isFalse);
        app.readyFrame('available', extra: {
          'active_attempt': {...app.attemptJson('att-1'), 'bridged_at': null, 'state': 'ringing'},
        });
        hold.complete();
        _wait(app, const Duration(seconds: 3));
        expect(_ons(app), 0);
        app.dispose();
      });
    });

    test('on a predictive campaign: the team\'s ring, and a slow bind after the pick', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available', extra: {'team_dial_activity': {'ringing': false}});
        app.frame({'event': 'team_dial_activity', 'campaign_id': 'camp-1', 'ringing': true});
        _wait(app, const Duration(seconds: 10));
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 2));
        app.bridged('att-1');
        _wait(app, const Duration(seconds: 2));
        expect(_ons(app), 0);
        expect(app.engine.chimes, 1, reason: 'the get-ready tone as before');
        app.dispose();
      });
    });

    test('with the campaign\'s call tones off (AS24): neither the hidden dial nor an early-bound call', () {
      fakeAsync((async) {
        final app = _joined(async, callTones: false);
        _dial(app, ringing: true, unanswered: 0);
        _wait(app, const Duration(seconds: 10));
        _dial(app, ringing: false, unanswered: 1);
        app.agentStateFrame('available');
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 5));
        app.bridged('att-1');
        expect(_ons(app), 0);
        app.dispose();
      });
    });

    test('with Me → Sounds off: neither the hidden dial nor an early-bound call', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.sounds = false;
        app.readyFrame('available');
        _dial(app, ringing: true, unanswered: 0);
        _wait(app, const Duration(seconds: 10));
        _dial(app, ringing: false, unanswered: 1);
        app.agentStateFrame('available');
        app.reserved('att-1');
        _wait(app, const Duration(seconds: 5));
        app.bridged('att-1');
        expect(_ons(app), 0);
        expect(app.engine.chimes, 0);
        app.dispose();
      });
    });
  });
}
