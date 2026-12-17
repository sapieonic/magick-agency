import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';

import '../inbound/inbound_fixtures.dart' show stationFrame;
import 'controller_harness.dart';
import 'fixtures.dart' show bootstrapJson;

/// The get-ready tone for a campaign call (AS23): the engine's chime (the inbound one; the console
/// plays its own `get_ready` knocks), once per attempt, on the attempt's `reserved` frame. Never on
/// a resync, never twice for one call, and one tone when `bridged` follows `reserved` at once
/// (predictive, late binding), because the connect plays none. Me → Sounds silences it, and so
/// does a campaign whose supervisor turned call tones off (`call_tones: false` at join, AS24).
/// That does not reach the inbound chime.
///
/// Driven only with frame orders the server sends: `reserved` then `bridged` on the dial path, and
/// after a reconnect a `ready` that restates the live attempt (`active_attempt`), with no second
/// `reserved` or `bridged`.

void _reconnect(App app, {required String state, Map<String, Object?>? active}) {
  final first = app.socket;
  first.serverClose(1006);
  app.async.elapse(const Duration(seconds: 5));
  expect(identical(app.socket, first), isFalse);
  app.readyFrame(state, extra: active == null ? null : {'active_attempt': active});
}

/// On duty on a campaign whose join said [callTones] (null: the field absent, an older server).
App _joined(FakeAsync async, {bool? callTones}) {
  final app = App(async);
  app.routes['POST /proxy/agency/sessions'] = (_) => json(200, bootstrapJson(callTones: callTones));
  app.start();
  app.readyFrame('available');
  return app;
}

void main() {
  group('the get-ready tone on a campaign call', () {
    test('early binding: one tone on reserved, none on the bridge, none on the release', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        app.reserved('att-1');
        expect(app.engine.chimes, 1);
        expect(app.engine.lifecycle, containsAllInOrder(['startCall', 'arm', 'chime']),
            reason: 'queued behind the call\'s own start, so the engine is running to play it');
        async.elapse(const Duration(seconds: 4));
        app.bridged('att-1');
        app.releasedFrame('att-1');
        expect(app.engine.chimes, 1);
        app.dispose();
      });
    });

    test('back to back (predictive, late binding): bridged right behind reserved, one tone only', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        app.reserved('att-1');
        async.elapse(const Duration(milliseconds: 9));
        app.bridged('att-1');
        async.elapse(const Duration(seconds: 1));
        expect(app.engine.chimes, 1);
        app.dispose();
      });
    });

    test('once per attempt: one tone a call, and the next call rings again', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        app.reserved('att-1');
        expect(app.engine.chimes, 1);
        app.bridged('att-1');
        app.releasedFrame('att-1', requiresDisposition: false, reason: 'no_answer');
        app.reserved('att-2');
        expect(app.engine.chimes, 2);
        app.dispose();
      });
    });

    test('a reconnect onto a call already under way plays nothing', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        _reconnect(app, state: 'on_call', active: {
          ...app.attemptJson('att-1'),
          'bridged_at': '2026-11-01T09:00:10.000Z',
          'state': 'bridged',
        });
        expect(app.view!.phase, isNotNull);
        expect(app.engine.chimes, 0, reason: 'a resync is not a call arriving');
        app.dispose();
      });
    });

    test('a reconnect during the ring, then the bridge: nothing more', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        app.reserved('att-1');
        expect(app.engine.chimes, 1);
        _reconnect(app, state: 'available', active: {
          ...app.attemptJson('att-1'),
          'bridged_at': null,
          'state': 'ringing',
        });
        app.bridged('att-1');
        expect(app.engine.chimes, 1);
        app.dispose();
      });
    });

    test('Sounds off: no tone, and the call is the same call', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.sounds = false;
        app.onCall('att-1');
        expect(app.engine.chimes, 0);
        expect(app.engine.lifecycle, containsAllInOrder(['startCall', 'arm', 'uplink', 'connected']));
        app.dispose();
      });
    });
  });

  group('a campaign\'s call tones (AS24)', () {
    test('off: reserved plays no tone, whatever Sounds says; the call is the same call', () {
      fakeAsync((async) {
        final app = _joined(async, callTones: false);
        expect(app.sounds, isTrue);
        expect(app.view!.callTonesOff, isTrue);
        app.reserved('att-1');
        expect(app.engine.chimes, 0);
        expect(app.engine.lifecycle, containsAllInOrder(['startCall', 'arm']));
        app.bridged('att-1');
        app.releasedFrame('att-1', requiresDisposition: false, reason: 'no_answer');
        app.reserved('att-2');
        expect(app.engine.chimes, 0, reason: 'nor on the next call');
        app.dispose();
      });
    });

    test('off: the inbound chime still chimes (it is not a call tone)', () {
      fakeAsync((async) {
        final app = _joined(async, callTones: false);
        app.frame(stationFrame('inbound_call_offered'));
        expect(app.engine.chimes, 1);
        app.dispose();
      });
    });

    test('on, or absent (an older server): the tone as before', () {
      for (final tones in <bool?>[true, null]) {
        fakeAsync((async) {
          final app = _joined(async, callTones: tones);
          expect(app.view!.callTonesOff, isFalse, reason: '$tones');
          app.reserved('att-1');
          expect(app.engine.chimes, 1, reason: '$tones');
          app.dispose();
        });
      }
    });
  });
}
