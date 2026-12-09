import 'package:agency_wire/agency_wire.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/station/station_state.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';

import '../inbound/inbound_fixtures.dart';
import 'controller_harness.dart';
import 'fixtures.dart';

/// Ring first (AS21): a predictive campaign's dials ring with no agent, and the agent who has
/// waited longest is picked when the customer answers. The `ready` snapshot says the campaign is
/// predictive (`team_dial_activity` present, ringing or not) and the `team_dial_activity` frame
/// says when its calls start or stop ringing for the team.
///
/// Driven only by the sequences the server sends:
/// * join or reconnect on a predictive campaign: `ready {state, team_dial_activity}`;
/// * calls start ringing: `team_dial_activity {ringing}` (to available agents only);
/// * picked at the answer: `reserved` → `bridged` → … (no `agent_state` for reserved or on_call);
///   the others get `team_dial_activity {!ringing}` when nothing else rings;
/// * back to available after a call: `agent_state available`, then the campaign's value once
///   (`team_dial_activity`, sent on entering `available`);
/// * a power campaign: `ready` without the field, and never the frame.

void _team(App app, {required bool ringing, String campaignId = 'camp-1'}) =>
    app.frame({'event': 'team_dial_activity', 'campaign_id': campaignId, 'ringing': ringing});

void _readyTeam(App app, {required bool ringing}) =>
    app.readyFrame('available', extra: {'team_dial_activity': {'ringing': ringing}});

void main() {
  group('reducer', () {
    test('ready states it (present: a predictive campaign); a ready without it clears it', () {
      final frame = StationFrame.decode(
        '{"event":"ready","session_id":"sess-1","state":"available","team_dial_activity":{"ringing":true}}',
      ) as ReadyFrame;
      final s = stationReducer(StationState.initial, ReadyAction(frame));
      expect(s.teamDialActivity, const TeamDialActivity(ringing: true));
      expect(stationReducer(s, ReadyAction(ready())).teamDialActivity, isNull);
    });

    test('the frame moves it only once a ready stated it; the same again changes nothing', () {
      const ringing = TeamDialActivityAction(TeamDialActivity(ringing: true));
      // A power campaign (no field on ready): the frame is ignored.
      expect(stationReducer(StationState.initial, ringing).teamDialActivity, isNull);
      final frame = StationFrame.decode(
        '{"event":"ready","session_id":"sess-1","state":"available","team_dial_activity":{"ringing":false}}',
      ) as ReadyFrame;
      final s = stationReducer(StationState.initial, ReadyAction(frame));
      final on = stationReducer(s, ringing);
      expect(on.teamDialActivity, const TeamDialActivity(ringing: true));
      expect(identical(stationReducer(on, ringing), on), isTrue);
      expect(on.agentState, s.agentState);
    });
  });

  group('controller', () {
    test('a predictive campaign: quiet at the join, ringing on the frame, quiet again', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: false);
        expect(app.view!.teamCalls, TeamCalls.quiet);
        _team(app, ringing: true);
        expect(app.view!.teamCalls, TeamCalls.ringing);
        expect(app.view!.phase, AgentPhase.available);
        expect(app.view!.call, isNull);
        expect(app.view!.dialActivity, isNull);
        _team(app, ringing: false);
        expect(app.view!.teamCalls, TeamCalls.quiet);
        app.dispose();
      });
    });

    test('picked at the answer: the call comes as on any campaign; back to available, told the value', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: true);
        app.reserved('a1');
        expect(app.view!.phase, AgentPhase.reserved);
        app.bridged('a1');
        app.releasedFrame('a1');
        app.agentStateFrame('wrapup');
        app.wrapupFrame('a1');
        app.agentStateFrame('available');
        // Sent once on entering `available`: nothing rang meanwhile.
        _team(app, ringing: false);
        expect(app.view!.phase, AgentPhase.available);
        expect(app.view!.teamCalls, TeamCalls.quiet);
        app.dispose();
      });
    });

    test('AS22: on the call, the view still says predictive and carries the bridge (the greet line reads both)', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: true);
        app.reserved('a1');
        app.bridged('a1');
        expect(app.view!.phase, AgentPhase.onCall);
        expect(app.view!.teamCalls, isNotNull);
        expect(app.view!.call!.bridgedAt, isNotNull);
        app.dispose();
      });
    });

    test('AS22: a power campaign\'s call carries no team value, so no greet line', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        app.reserved('a1');
        app.bridged('a1');
        expect(app.view!.phase, AgentPhase.onCall);
        expect(app.view!.teamCalls, isNull);
        app.dispose();
      });
    });

    test('a frame for another campaign is dropped', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: false);
        _team(app, ringing: true, campaignId: 'camp-other');
        expect(app.view!.teamCalls, TeamCalls.quiet);
        app.dispose();
      });
    });

    test('a power campaign: no team words, whatever arrives', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        expect(app.view!.teamCalls, isNull);
        _team(app, ringing: true);
        expect(app.view!.teamCalls, isNull);
        app.dispose();
      });
    });

    test('a switch to power while paused: the resume\'s campaign_state clears the team words, and later frames are not taken', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: true);
        app.frame({'event': 'campaign_state', 'campaign_id': 'camp-1', 'status': 'paused', 'reason': 'paused_by_supervisor', 'dialing': false, 'message': 'Paused.', 'dialling_mode': 'predictive'});
        // The pause's frame names predictive (the mode changes only while paused): the words stay, quiet.
        expect(app.view!.teamCalls, TeamCalls.quiet);
        app.frame(stationFrame('campaign_state_resumed_power'));
        expect(app.view!.teamCalls, isNull);
        _team(app, ringing: true);
        expect(app.view!.teamCalls, isNull);
        app.dispose();
      });
    });

    test('a switch to predictive while paused: the team words start on the resume, quiet', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.readyFrame('available');
        expect(app.view!.teamCalls, isNull);
        app.frame({'event': 'campaign_state', 'campaign_id': 'camp-1', 'status': 'running', 'reason': 'resumed', 'dialing': true, 'message': '', 'dialling_mode': 'predictive'});
        expect(app.view!.teamCalls, TeamCalls.quiet);
        _team(app, ringing: true);
        expect(app.view!.teamCalls, TeamCalls.ringing);
        app.dispose();
      });
    });

    test('paused while a call rang, resumed as predictive: not ringing, though no `false` came between', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: false);
        _team(app, ringing: true);
        expect(app.view!.teamCalls, TeamCalls.ringing);
        // Pacing lets the paused campaign go while its call still rings: no closing `false` (an older server).
        app.frame({'event': 'campaign_state', 'campaign_id': 'camp-1', 'status': 'paused', 'reason': 'paused_by_supervisor', 'dialing': false, 'message': 'Paused.', 'dialling_mode': 'predictive'});
        app.frame({'event': 'campaign_state', 'campaign_id': 'camp-1', 'status': 'running', 'reason': 'resumed', 'dialing': true, 'message': '', 'dialling_mode': 'predictive'});
        expect(app.view!.teamCalls, TeamCalls.quiet);
        // A ring after the resume is said as ever.
        _team(app, ringing: true);
        expect(app.view!.teamCalls, TeamCalls.ringing);
        app.dispose();
      });
    });

    test('a campaign_state with no mode (an older server) keeps what ready said', () {
      fakeAsync((async) {
        final app = App(async)..start();
        _readyTeam(app, ringing: true);
        app.frame({'event': 'campaign_state', 'campaign_id': 'camp-1', 'status': 'running', 'reason': 'resumed', 'dialing': true, 'message': ''});
        expect(app.view!.teamCalls, TeamCalls.ringing);
        app.dispose();
      });
    });

    test('reconnect: ready states it again (the fixture the server sends)', () {
      fakeAsync((async) {
        final app = App(async)..start();
        app.frame(stationFrame('ready_team_dial_activity')..['session_id'] = 'sess-1');
        expect(app.view!.teamCalls, TeamCalls.ringing);
        final first = app.socket;
        first.serverClose(1006);
        async.elapse(const Duration(seconds: 5));
        expect(identical(app.socket, first), isFalse);
        _readyTeam(app, ringing: false);
        expect(app.view!.teamCalls, TeamCalls.quiet);
        app.dispose();
      });
    });
  });
}
