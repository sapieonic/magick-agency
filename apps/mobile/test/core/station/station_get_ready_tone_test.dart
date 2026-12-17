import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';

import 'controller_harness.dart';

/// The get-ready tone for a campaign call: the engine's chime, once per attempt, on the attempt's
/// `reserved` frame (the console's `get_ready`, `apps/console/src/utils/agencyCues.ts`). Never on
/// a resync, never twice for one call, and one tone when `bridged` follows `reserved` at once
/// (predictive, late binding), because the connect plays none. Me → Sounds silences it.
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

    test('once per attempt: a restated reserved is silent, the next call rings again', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        app.reserved('att-1');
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

    test('a reconnect during the ring, then a restated reserved: nothing more', () {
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
        app.reserved('att-1');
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
}
