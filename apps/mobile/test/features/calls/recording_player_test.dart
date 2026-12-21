import 'package:fake_async/fake_async.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/features/calls/recordings.dart';
import 'package:magick_agency_agent/features/calls/widgets/recording_player.dart';

import 'support.dart';

/// The player on its own: when it reads as paused, when it pauses, and how long it is kept.
void main() {
  group('StallWatch: playing as the position shows it', () {
    test('the plugin saying playing is playing; a position standing still for 1.5 s is paused', () {
      fakeAsync((time) {
        final watch = StallWatch();
        final said = <bool>[];
        watch.playing.listen(said.add);
        watch.reported(true);
        watch.moved(const Duration(milliseconds: 100));
        time.elapse(const Duration(milliseconds: 1000));
        watch.moved(const Duration(milliseconds: 1100));
        time.elapse(const Duration(milliseconds: 1000));
        time.flushMicrotasks();
        expect(said, [true], reason: 'it moved within 1.5 s');
        expect(watch.stalled, isFalse);
        // The plugin paused natively on a focus loss and says nothing; it repeats the position.
        for (var i = 0; i < 4; i++) {
          watch.moved(const Duration(milliseconds: 1100));
          time.elapse(const Duration(milliseconds: 500));
        }
        time.flushMicrotasks();
        expect(said, [true, false]);
        expect(watch.stalled, isTrue);
        // Focus back: the plugin starts again by itself and the position moves.
        watch.moved(const Duration(milliseconds: 1600));
        time.flushMicrotasks();
        expect(said, [true, false, true]);
        watch.dispose();
      });
    });

    test('no ticks while the plugin says it is not playing: a pause never reads as a stall', () {
      fakeAsync((time) {
        final watch = StallWatch();
        final said = <bool>[];
        watch.playing.listen(said.add);
        watch.reported(true);
        watch.reported(false);
        expect(time.pendingTimers, isEmpty, reason: 'nothing wakes the app while paused');
        time.elapse(const Duration(seconds: 10));
        time.flushMicrotasks();
        expect(said, [true, false]);
        expect(watch.stalled, isFalse);
        watch.dispose();
      });
    });

    test('pressing play after a stall is news again, even if the plugin\'s state never moved', () {
      fakeAsync((time) {
        final watch = StallWatch();
        final said = <bool>[];
        watch.playing.listen(said.add);
        watch.reported(true);
        time.elapse(const Duration(seconds: 2));
        time.flushMicrotasks();
        expect(said, [true, false]);
        watch.resumed();
        watch.moved(const Duration(seconds: 3));
        time.flushMicrotasks();
        expect(said, [true, false, true]);
        watch.dispose();
        expect(time.pendingTimers, isEmpty);
      });
    });
  });

  group('the player on a card', () {
    late FakeRecordingsApi api;
    late List<FakeRecordingEngine> engines;

    setUp(() {
      api = FakeRecordingsApi();
      engines = [];
    });

    Future<ProviderContainer> pumpPlayer(WidgetTester tester, Widget Function(Widget player) around) async {
      await setPhoneSize(tester);
      final container = ProviderContainer.test(overrides: [
        myRecordingsApiProvider.overrideWithValue(api),
        recordingEngineFactoryProvider.overrideWithValue(() {
          final e = FakeRecordingEngine();
          engines.add(e);
          return e;
        }),
      ]);
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: buildTheme(activePalette, Brightness.dark),
          home: Scaffold(body: around(RecordingPlayer(row: myCall('d1', {'can_play': true})))),
        ),
      ));
      return container;
    }

    Future<FakeRecordingEngine> play(WidgetTester tester) async {
      await tester.tap(find.byKey(const Key('my-call-play-d1')));
      await tester.pumpAndSettle();
      final engine = engines.single;
      engine.emit(playing: true);
      await tester.pump();
      return engine;
    }

    testWidgets('its list leaving the screen (an inactive tab) pauses it; back, it waits for the agent', (tester) async {
      final ticking = ValueNotifier(true);
      addTearDown(ticking.dispose);
      await pumpPlayer(
        tester,
        (player) => ValueListenableBuilder<bool>(
          valueListenable: ticking,
          builder: (_, on, child) => TickerMode(enabled: on, child: child!),
          child: player,
        ),
      );
      final engine = await play(tester);
      ticking.value = false;
      await tester.pump();
      expect(engine.log, ['start', 'pause']);
      ticking.value = true;
      await tester.pump();
      expect(engine.log, ['start', 'pause'], reason: 'no resume by itself');
    });

    testWidgets('kept alive while it plays when scrolled away; a paused one goes with its card', (tester) async {
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      await pumpPlayer(
        tester,
        (player) => ListView(
          controller: scroll,
          children: [player, for (var i = 0; i < 40; i++) SizedBox(height: Space.xxl * 2, child: Text('row $i'))],
        ),
      );
      final engine = await play(tester);
      scroll.jumpTo(scroll.position.maxScrollExtent);
      await tester.pump();
      expect(engine.disposed, isFalse, reason: 'scrolling past it neither stops it nor fetches it again');
      expect(api.fetched, hasLength(1));
      scroll.jumpTo(0);
      await tester.pump();
      await tester.tap(find.byKey(const Key('my-call-play-toggle-d1')));
      await tester.pumpAndSettle(); // the tap's ink splash keeps the row alive while it runs
      expect(engine.log, ['start', 'pause']);
      scroll.jumpTo(scroll.position.maxScrollExtent);
      await tester.pump();
      await tester.pump(); // the keep-alive is let go after a frame
      expect(engine.disposed, isTrue, reason: 'one player at most is kept off screen');
    });

    testWidgets('two players of the same call (the tab and a sheet): starting one pauses the other', (tester) async {
      await setPhoneSize(tester);
      final container = ProviderContainer.test(overrides: [
        myRecordingsApiProvider.overrideWithValue(api),
        recordingEngineFactoryProvider.overrideWithValue(() {
          final e = FakeRecordingEngine();
          engines.add(e);
          return e;
        }),
      ]);
      final row = myCall('d1', {'can_play': true});
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: buildTheme(activePalette, Brightness.dark),
          home: Scaffold(
            body: Column(children: [
              KeyedSubtree(key: const Key('tab'), child: RecordingPlayer(row: row)),
              KeyedSubtree(key: const Key('sheet'), child: RecordingPlayer(row: row)),
            ]),
          ),
        ),
      ));
      Finder playIn(String where) =>
          find.descendant(of: find.byKey(Key(where)), matching: find.byKey(const Key('my-call-play-d1')));
      await tester.tap(playIn('tab'));
      await tester.pumpAndSettle();
      engines.first.emit(playing: true);
      await tester.pump();
      await tester.tap(playIn('sheet'));
      await tester.pumpAndSettle();
      expect(engines.first.log, contains('pause'));
      expect(engines.last.log, ['start']);
    });
  });
}
