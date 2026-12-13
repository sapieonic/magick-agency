import 'package:agency_wire/agency_wire.dart' show TenantAccessView;
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/access/tenant_access.dart';
import 'package:magick_agency_agent/core/session/session_store.dart';
import 'package:magick_agency_agent/core/softphone/softphone_host.dart';
import 'package:magick_agency_agent/core/station/station_view.dart';

import 'controller_harness.dart';

/// The organisation's account on hold, through the real station core (docs/tenant-access.md):
/// the `tenant_access` frame reaches the app's tenant access, and a refused write is said in the
/// server's words.

const _refusal = 'Not available while your organisation’s account is on hold.';
const _agentLine = 'Your organisation’s account is on hold. Please speak to your supervisor.';

Map<String, Object?> _viewJson({int version = 1796099400000}) => {
      'level': 'read_only',
      'since': '2026-12-01T04:30:00.000Z',
      'message': _agentLine,
      'reason': null,
      'audience': 'agent',
      'version': version,
    };

Map<String, Object?> _me(Map<String, Object?> access) => {
      'user': {
        'id': 'u1',
        'firebase_uid': 'fb-u1',
        'email': 'sunita@example.in',
        'display_name': 'Sunita',
        'avatar_url': null,
        'status': 'active',
        'created_at': '2026-10-01T10:00:00.000Z',
        'updated_at': '2026-10-01T10:00:00.000Z',
      },
      'tenants': <Object?>[],
      'memberships': <Object?>[],
      'settings': <String, Object?>{},
      'access': access,
    };

Map<String, Object?> _locked() => {'error': 'Locked', 'code': 'tenant_read_only', 'message': _refusal};

void main() {
  /// A joined station in workspace `ten-1` (the gate's pick), its socket open.
  App joined(FakeAsync async) {
    final app = App(async);
    app.container.read(sessionAccessProvider.notifier).enter('ten-1');
    app.start();
    app.readyFrame('offline');
    return app;
  }

  TenantAccessView? held(App app) => app.container.read(tenantAccessProvider);

  test('the tenant_access frame puts the workspace on hold at once; a null one restores it', () {
    fakeAsync((async) {
      final app = joined(async);
      var me = _me({'ten-1': _viewJson(version: 7)});
      app.routes['GET /auth/me'] = (_) => json(200, me);
      expect(held(app), isNull);

      app.frame({'event': 'tenant_access', 'access': _viewJson(version: 7)});
      expect(held(app), TenantAccessView.fromJson(_viewJson(version: 7)));
      expect(app.container.read(tenantOnHoldProvider), isTrue);
      // Then the session is read again (a staff user's own view); it agrees.
      async.flushMicrotasks();
      expect(app.requests('GET', '/auth/me'), hasLength(1));
      expect(held(app)!.version, 7);
      // Nothing on the station itself moves: no leave, no state change.
      expect(app.view!.phase, AgentPhase.offline);

      me = _me({});
      app.frame({'event': 'tenant_access', 'access': null});
      expect(held(app), isNull);
      expect(app.container.read(tenantOnHoldProvider), isFalse);
      async.flushMicrotasks();
      expect(app.requests('GET', '/auth/me'), hasLength(2));
      expect(held(app), isNull);
      app.dispose();
    });
  });

  test('a refused Start work says the server’s words, not the station’s for another code', () {
    fakeAsync((async) {
      final app = joined(async);
      app.routes['GET /auth/me'] = (_) => json(200, _me({'ten-1': _viewJson()}));
      app.routes['POST /proxy/agency/sessions/sess-1/available'] = (_) => json(423, _locked());
      app.run(app.controller.goAvailable());
      expect(app.view!.actionError, _refusal);
      // The refusal also read the session: the hold shows even before any frame.
      async.flushMicrotasks();
      expect(app.requests('GET', '/auth/me'), hasLength(1));
      expect(held(app), TenantAccessView.fromJson(_viewJson()));
      app.dispose();
    });
  });

  test('a refused end of break says the server’s words', () {
    fakeAsync((async) {
      final app = joined(async);
      app.routes['GET /auth/me'] = (_) => json(200, _me({'ten-1': _viewJson()}));
      app.agentStateFrame('break', breakReason: 'tea');
      app.routes['POST /proxy/agency/sessions/sess-1/available'] = (_) => json(423, _locked());
      app.run(app.controller.endBreak());
      expect(app.view!.actionError, _refusal);
      app.dispose();
    });
  });

  group('on hold, a live session is rehydrated, never held back here (TA3, TA48)', () {
    /// Workspace `ten-1` already known to be on hold, as the session or a frame left it.
    void hold(App app) {
      app.container.read(sessionAccessProvider.notifier)
        ..enter('ten-1')
        ..put('ten-1', TenantAccessView.fromJson(_viewJson()));
    }

    test('a campaign station whose session is gone: Reconnect joins again (the server rehydrates it)', () {
      fakeAsync((async) {
        final app = App(async);
        hold(app);
        app.start();
        app.readyFrame('wrapup');
        app.socket.serverClose(4404);
        expect(app.view!.link, StationLink.sessionGone);
        app.run(app.controller.reconnect());
        async.flushMicrotasks();
        expect(app.requests('POST', '/proxy/agency/sessions'), hasLength(2));
        expect(app.view!.link, StationLink.open);
        app.dispose();
      });
    });

    test('a soft-phone station whose session is gone: Reconnect opens the soft phone again', () {
      fakeAsync((async) {
        final app = App(async);
        hold(app);
        expect(app.openSoftphone(), isA<SoftphoneOpened>());
        app.frame({'event': 'ready', 'session_id': 'sess-sp', 'state': 'break', 'break_reason': 'soft_phone'});
        app.socket.serverClose(4404);
        async.flushMicrotasks();
        expect(app.hostView!.link, StationLink.sessionGone);
        app.run(app.controller.reconnect());
        async.flushMicrotasks();
        expect(app.requests('POST', '/proxy/agency/softphone/sessions'), hasLength(2));
        expect(app.hostView!.link, StationLink.open);
        app.dispose();
      });
    });

    test('a new soft-phone session refused: the server’s words', () {
      fakeAsync((async) {
        final app = App(async);
        hold(app);
        app.routes['GET /auth/me'] = (_) => json(200, _me({'ten-1': _viewJson()}));
        app.routes['POST /proxy/agency/softphone/sessions'] = (_) => json(423, _locked());
        final r = app.openSoftphone() as SoftphoneOpenRefused;
        expect(r.message, _refusal);
        app.dispose();
      });
    });
  });

  test('a refused join says the server’s words', () {
    fakeAsync((async) {
      final app = App(async);
      app.routes['POST /proxy/agency/sessions'] = (_) => json(423, _locked());
      final r = app.start() as StationRefused;
      expect(r.message, _refusal);
      expect(r.code, 'tenant_read_only');
      app.dispose();
    });
  });
}
