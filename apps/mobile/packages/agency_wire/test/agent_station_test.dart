// The agent station redesign's wire additions (docs/agent-station.md): every
// new field is optional, and a value this build cannot read is read as absent
// (AS18), never a failed bootstrap or frame.

import 'dart:convert';

import 'package:agency_wire/agency_wire.dart';
import 'package:test/test.dart';

import 'support/fixtures.dart';

Map<String, Object?> copy(Map<String, Object?> j) => jsonDecode(jsonEncode(j)) as Map<String, Object?>;

void main() {
  group('tile icons (BE-13)', () {
    test('the bootstrap sample decodes each icon, and none where it sets none', () {
      final b = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_agent_station'));
      expect(b.dispositionCatalog.map((d) => d.icon).toList(), [
        TileIcon.rupee,
        TileIcon.clock,
        TileIcon.phoneMissed,
        TileIcon.thumbsDown,
        TileIcon.wrongNumber,
        TileIcon.stop,
        null,
      ]);
      expect(b.breakReasons.map((r) => r.icon).toList(), [TileIcon.tea, TileIcon.lunch, null]);
    });

    test('an icon this build does not know is none, and the catalog still decodes', () {
      final j = copy(fixture('session.json', 'bootstrap_agent_station'));
      final catalog = (j['disposition_catalog']! as List<Object?>).cast<Map<String, Object?>>();
      catalog[0]['icon'] = 'sparkle_added_later';
      catalog[1]['icon'] = 42;
      final breaks = (j['break_reasons']! as List<Object?>).cast<Map<String, Object?>>();
      breaks[0]['icon'] = {'not': 'a string'};
      final b = SessionBootstrap.fromJson(j);
      expect(b.dispositionCatalog[0].icon, isNull);
      expect(b.dispositionCatalog[0].code, 'will_pay');
      expect(b.dispositionCatalog[1].icon, isNull);
      expect(b.breakReasons[0].icon, isNull);
      expect(b.breakReasons[0].limitMinutes, 15);
    });

    test('tryFromWire reads only the listed icons', () {
      for (final icon in TileIcon.values.where((i) => !i.isUnknown)) {
        expect(TileIcon.tryFromWire(icon.wire), icon);
      }
      for (final bad in <Object?>['', 'Rupee', 'sparkle', null, 1, true]) {
        expect(TileIcon.tryFromWire(bad), isNull, reason: '$bad');
      }
    });
  });

  group('the bootstrap: script (BE-8) and number display (AS9)', () {
    test('the agent station sample carries a masked number and the script', () {
      final b = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_agent_station'));
      expect(b.phoneDisplay, PhoneDisplay.masked);
      expect(b.masksPhone, isTrue);
      expect(b.script!.opening, 'Namaste {name}, I am {agent_name} calling from {campaign_name}.');
      expect(b.script!.steps, hasLength(3));
      expect(b.script!.steps.first, const AgentScriptStep('Tell them the amount due: {amount_due}, due on {due_date}.'));
    });

    test('an older server (no fields) reads as the full number and no script', () {
      final b = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_first_join'));
      expect(b.phoneDisplay, PhoneDisplay.full);
      expect(b.phoneDisplayRaw, 'full');
      expect(b.masksPhone, isFalse);
      expect(b.script, isNull);
    });

    test('a display this build does not know reads as full, keeping the raw value', () {
      final j = copy(fixture('session.json', 'bootstrap_agent_station'))..['phone_display'] = 'last_four';
      final b = SessionBootstrap.fromJson(j);
      expect(b.phoneDisplay, PhoneDisplay.full);
      expect(b.phoneDisplayRaw, 'last_four');
      expect(b.masksPhone, isFalse);
    });

    test('call tones (AS24): the agent station sample turns them off; absent reads as on', () {
      expect(SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_agent_station')).callTones, isFalse);
      expect(SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_first_join')).callTones, isTrue,
          reason: 'an older server sends none');
      final on = copy(fixture('session.json', 'bootstrap_agent_station'))..['call_tones'] = true;
      expect(SessionBootstrap.fromJson(on).callTones, isTrue);
      final odd = copy(fixture('session.json', 'bootstrap_agent_station'))..['call_tones'] = 'off';
      expect(SessionBootstrap.fromJson(odd).callTones, isTrue, reason: 'an unreadable value is the default, never a failed join');
    });

    test('an empty or unreadable script is no script; an unreadable step is skipped', () {
      expect(AgentScript.tryFromJson(<String, Object?>{}), isNull);
      expect(AgentScript.tryFromJson({'opening': '  ', 'steps': <Object?>[]}), isNull);
      expect(AgentScript.tryFromJson('a script'), isNull);
      final s = AgentScript.tryFromJson({
        'steps': [
          {'text': 'Ask when they can pay.'},
          {'text': 7},
          'not a step',
          {'text': ''},
        ],
      })!;
      expect(s.opening, isNull);
      expect(s.steps, [const AgentScriptStep('Ask when they can pay.')]);
      final j = copy(fixture('session.json', 'bootstrap_agent_station'))..['script'] = {'steps': 'many'};
      expect(SessionBootstrap.fromJson(j).script, isNull);
    });

    test('the context display carries the roles and types, and an older one reads as none', () {
      final d = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_agent_station')).contextDisplay;
      expect(d.roles, const ContextRoles(name: 'Customer Name', place: 'City', amountDue: 'Amount Due', dueDate: 'Due Date'));
      expect(d.roles!.columnFor(ContextRole.amountDue), 'Amount Due');
      expect(d.types, {'Amount Due': ContextFieldType.money, 'Due Date': ContextFieldType.date, 'EMI': ContextFieldType.money});
      final old = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_first_join')).contextDisplay;
      expect(old.roles, isNull);
      expect(old.types, isNull);
      final odd = ContextDisplay.fromJson({
        'roles': {'name': 3, 'place': 'City'},
        'types': {'A': 'money', 'B': 7, 'C': 'percent'},
      });
      expect(odd.roles, const ContextRoles(place: 'City'));
      expect(odd.types, {'A': ContextFieldType.money, 'C': ContextFieldType.unknown});
    });
  });

  group('the panel: a booked call-later (BE-4) and typed facts (BE-6)', () {
    test('the call-later sample carries the tag and the parsed tiles', () {
      final f = StationFrame.decode(fixtureText('station.json', 'reserved_call_later')) as ReservedFrame;
      final a = f.attempt;
      expect(
        a.callback,
        AttemptCallback(dueAt: DateTime.utc(2026, 11, 20, 9, 30), bookedByMe: true, source: AttemptCallbackSource.outcome),
      );
      expect(a.facts!.name, 'Sunita Patil');
      expect(a.facts!.place, 'Nashik');
      expect(a.facts!.amountDue, '12500.00');
      expect(a.facts!.dueDate, '2026-11-20');
      expect(a.facts!.tileFor(FactTileRole.amountDue)!.raw, '₹12,500.00');
      expect(a.facts!.tiles.first.display, 'Sunita Patil');
      expect(a.facts!.tiles.map((t) => t.type).toSet(), {
        ContextFieldType.text,
        ContextFieldType.money,
        ContextFieldType.date,
      });
    });

    test('an older panel has neither', () {
      final f = StationFrame.decode(fixtureText('station.json', 'reserved_promise')) as ReservedFrame;
      expect(f.attempt.callback, isNull);
      expect(f.attempt.facts, isNull);
    });

    test('an unreadable tag or facts is none, and the frame still decodes', () {
      final j = copy(fixture('station.json', 'reserved_call_later'));
      final attempt = j['attempt']! as Map<String, Object?>;
      attempt['callback'] = {'due_at': 'tomorrow', 'booked_by_me': true, 'source': 'outcome'};
      attempt['facts'] = {'tiles': 'four'};
      final f = StationFrame.decode(jsonEncode(j));
      expect(f, isA<ReservedFrame>());
      final a = (f as ReservedFrame).attempt;
      expect(a.callback, isNull);
      expect(a.facts, isNull);
      expect(a.contactId, 'e5d4c3b2-0a9f-4e8d-9c7b-6a5f4e3d2c1b');
    });

    test('a source this build does not know keeps the tag, as unknown', () {
      final c = AttemptCallback.tryFromJson({'due_at': '2026-11-20T09:30:00.000Z', 'booked_by_me': false, 'source': 'whatsapp'})!;
      expect(c.source, AttemptCallbackSource.unknown);
      expect(c.sourceRaw, 'whatsapp');
    });

    test('a resumed call carries both through ready.active_attempt', () {
      final j = copy(fixture('station.json', 'reserved_call_later'));
      final attempt = (j['attempt']! as Map<String, Object?>)
        ..['bridged_at'] = '2026-11-20T09:31:02.000Z'
        ..['state'] = 'bridged';
      final ready = StationFrame.decode(
        jsonEncode({'event': 'ready', 'session_id': 's-1', 'state': 'on_call', 'active_attempt': attempt}),
      ) as ReadyFrame;
      expect(ready.activeAttempt!.callback!.bookedByMe, isTrue);
      expect(ready.activeAttempt!.facts!.amountDue, '12500.00');
    });
  });

  group('the card\'s chosen facts and their script keys (AS19)', () {
    test('the bootstrap sample carries the facts, and its script\'s keys are the fixed four and theirs', () {
      final d = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_facts_chosen')).contextDisplay;
      expect(d.facts, const [
        FactField(column: 'Amount Due', label: 'Amount due', key: 'amount_due', highlight: true),
        FactField(column: 'Tenure (months)', label: 'Tenure (months)', key: 'tenure_months'),
        FactField(column: 'Alt Phone', label: 'Other number', key: 'alt_phone'),
        FactField(column: 'Auto Debit', label: 'Auto debit on', key: 'auto_debit'),
      ]);
      expect(d.types!['Tenure (months)'], ContextFieldType.number);
      expect(d.types!['Alt Phone'], ContextFieldType.phone);
      expect(d.types!['Auto Debit'], ContextFieldType.yesNo);
      expect(d.scriptPlaceholders, [
        'name', 'place', 'agent_name', 'campaign_name', 'amount_due', 'tenure_months', 'alt_phone', 'auto_debit',
      ]);
      expect(d.configuredHeroes, ['Customer Name', 'Amount Due', 'Tenure (months)', 'Alt Phone', 'Auto Debit']);
    });

    test('without facts: the legacy six and the hero list, as before', () {
      final d = SessionBootstrap.fromJson(fixture('session.json', 'bootstrap_agent_station')).contextDisplay;
      expect(d.facts, isNull);
      expect(d.scriptPlaceholders, ['name', 'place', 'amount_due', 'due_date', 'agent_name', 'campaign_name']);
      expect(d.configuredHeroes, ['Customer Name', 'Amount Due', 'Due Date', 'Loan No']);
      expect(ContextDisplay.fromJson({'facts': 'four'}).facts, isNull);
      // `facts: []` is the new model: only the name role is a hero, `hero` is not read.
      final empty = ContextDisplay.fromJson({'hero': ['Loan No'], 'roles': {'name': 'Name'}, 'facts': <Object?>[]});
      expect(empty.facts, isEmpty);
      expect(empty.configuredHeroes, ['Name']);
      expect(empty.resolve({'Loan No': 'LN-1', 'Name': 'Asha'}).hero.map((e) => e.key), ['Name']);
      // A malformed entry is never a failed bootstrap: one that is not an
      // object is skipped, a field that is not text is '' (as the domain
      // reads it: the key still counts, the tile is named by its column).
      final odd = ContextDisplay.fromJson({
        'facts': [
          {'column': 'EMI', 'label': 'EMI', 'key': 'emi', 'highlight': 'yes'},
          {'column': 'X', 'label': 3, 'key': 'x'},
          'Branch',
        ],
      });
      expect(odd.facts, const [
        FactField(column: 'EMI', label: 'EMI', key: 'emi'),
        FactField(column: 'X', label: '', key: 'x'),
      ]);
      expect(odd.scriptPlaceholders, ['name', 'place', 'agent_name', 'campaign_name', 'emi', 'x']);
    });

    test('the panel sample: labelled and keyed tiles, highlighted first, one of each new type', () {
      final f = StationFrame.decode(fixtureText('station.json', 'reserved_facts_chosen')) as ReservedFrame;
      final facts = f.attempt.facts!;
      expect(facts.tiles.map((t) => t.name), ['Amount due', 'Tenure (months)', 'Other number', 'Auto debit on']);
      expect(facts.tiles.first.highlight, isTrue);
      expect(facts.tiles.skip(1).every((t) => !t.highlight), isTrue);
      expect(facts.amountDue, '12500.00');
      FactTile? byKey(String key) => facts.tiles.where((t) => t.key == key).firstOrNull;
      expect(byKey('tenure_months')!.type, ContextFieldType.number);
      expect(byKey('alt_phone')!.value, '09876543210');
      expect(byKey('auto_debit')!.type, ContextFieldType.yesNo);
      expect(byKey('auto_debit')!.display, 'yes');
      expect(byKey('due_date'), isNull);
    });

    test('AS20: More details decode in the server\'s order, named by their columns', () {
      final f = StationFrame.decode(fixtureText('station.json', 'reserved_facts_chosen')) as ReservedFrame;
      final more = f.attempt.facts!.more!;
      expect(more.map((t) => t.name), ['Due Date', 'Branch', 'Office Phone']);
      expect(more.map((t) => t.type), [ContextFieldType.date, ContextFieldType.text, ContextFieldType.phone]);
      expect(more.every((t) => t.label == null && t.key == null && !t.highlight && t.role == null), isTrue);
      // Absent from an older server: null (the app reads `context` as before), and the card decodes as before.
      final older = StationFrame.decode(fixtureText('station.json', 'reserved_call_later')) as ReservedFrame;
      expect(older.attempt.facts!.more, isNull);
      // Sent empty: nothing more for agents, which is not the same.
      expect(CustomerFacts.fromJson({'tiles': <Object?>[], 'more': <Object?>[]}).more, isEmpty);
    });

    test('AS20: a bad More details entry is skipped, and a bad list costs nothing else', () {
      final facts = CustomerFacts.fromJson({
        'name': 'Asha',
        'tiles': <Object?>[],
        'more': [
          {'column': 'Branch', 'type': 'text', 'raw': 'Kothrud', 'value': null},
          'not a tile',
          {'type': 'text'},
        ],
      });
      expect(facts.more!.map((t) => t.column), ['Branch']);
      expect(CustomerFacts.fromJson({'name': 'Asha', 'tiles': <Object?>[], 'more': 'all'}).more, isNull);
      expect(CustomerFacts.fromJson({'name': 'Asha', 'tiles': <Object?>[], 'more': 'all'}).name, 'Asha');
    });

    test('a BE-6 tile has no label, key or highlight, and is named by its column', () {
      final f = StationFrame.decode(fixtureText('station.json', 'reserved_call_later')) as ReservedFrame;
      for (final t in f.attempt.facts!.tiles) {
        expect([t.label, t.key, t.highlight], [null, null, false]);
        expect(t.name, t.column);
      }
      // A label or key that is not text is read as none; the facts still decode.
      final odd = FactTile.fromJson({'column': 'EMI', 'label': 7, 'key': null, 'highlight': 1, 'type': 'number', 'raw': '5', 'value': '5'});
      expect([odd.label, odd.key, odd.highlight, odd.name, odd.type], [null, null, false, 'EMI', ContextFieldType.number]);
      // A type this build does not know is unknown (shown as text).
      expect(ContextFieldType.fromWire('percent'), ContextFieldType.unknown);
    });

    test('script pieces: known keys, unknown words as written, text joined', () {
      final allowed = {'name', 'branch'};
      expect(scriptPieces('Hi {name}, {branch}{ name } {due_date} {} ok', allowed), const [
        ScriptText('Hi '),
        ScriptKey('name'),
        ScriptText(', '),
        ScriptKey('branch'),
        ScriptUnknown('{ name }'),
        ScriptText(' '),
        ScriptUnknown('{due_date}'),
        ScriptText(' {} ok'),
      ]);
      expect(scriptPieces('', allowed), isEmpty);
      expect(scriptPieces('{name}', allowed), const [ScriptKey('name')]);
    });
  });

  group('Need help in every state (BE-9)', () {
    test('ready and the raise answer carry the state at raise; an older one has none', () {
      final ready = StationFrame.decode(fixtureText('station.json', 'ready_help_open_ready')) as ReadyFrame;
      expect(ready.help!.stateAtRaise, AgentState.available);
      expect(ready.help!.callId, isNull);
      final onBreak = HelpResponse.fromJson(fixture('floor-assist.json', 'help_response_raised_on_break'));
      expect(onBreak.help!.stateAtRaise, AgentState.onBreak);
      final old = HelpResponse.fromJson(fixture('floor-assist.json', 'help_response_raised'));
      expect(old.help!.stateAtRaise, isNull);
      final odd = SessionHelp.fromJson({'raised_at': '2026-11-20T05:41:07.204Z', 'call_id': null, 'state_at_raise': 5});
      expect(odd.stateAtRaise, isNull);
    });
  });

  group('My day (BE-1 to BE-3)', () {
    test('decodes the day with its target and call-laters', () {
      final d = MyDay.fromJson(fixture('reads.json', 'my_day'));
      expect(d.calls, 42);
      expect(d.dialed, 131);
      expect(d.willPay, 12);
      expect(d.target, MyDayTarget(metric: MyDayTargetMetric.calls, value: 120));
      expect(d.callLater.rows, hasLength(3));
      expect(d.callLater.rows.first.overdue, isTrue);
      expect(d.callLater.rows[1].customerName, isNull);
      expect(d.callLater.comesToMe, isTrue);
      expect(d.callLater.leftTodayGoesTo, CallLaterLeftGoesTo.waitsForMe);
      expect(d.dayStart, DateTime.utc(2026, 11, 19, 18, 30));
    });

    test('a pool campaign with no target and no promise outcome', () {
      final d = MyDay.fromJson(fixture('reads.json', 'my_day_pool_no_target'));
      expect(d.target, isNull);
      expect(d.willPay, isNull);
      expect(d.callLater.rows, isEmpty);
      expect(d.callLater.comesToMe, isFalse);
      expect(d.callLater.leftTodayGoesTo, CallLaterLeftGoesTo.pool);
    });

    test('a predictive day: nothing dialled, the calls taken (CP19); an older server reads 0', () {
      final d = MyDay.fromJson(fixture('reads.json', 'my_day_calls_taken'));
      expect(d.dialed, 0);
      expect(d.callsTaken, 28);
      expect(d.calls, 28);
      expect(MyDay.fromJson(fixture('reads.json', 'my_day')).callsTaken, 0);
      expect(d, isNot(MyDay.fromJson({...fixture('reads.json', 'my_day_calls_taken'), 'calls_taken': 29})));
    });

    test('the query names the campaign only', () {
      expect(const MyDayQuery(campaignId: 'c-1').toQuery(), {'campaign_id': 'c-1'});
    });
  });
}
