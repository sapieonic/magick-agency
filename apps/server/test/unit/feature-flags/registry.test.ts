import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  FLAGS,
  defineFlag,
  getFlag,
  allFlags,
  clientExposedFlags,
  resolveEnvDefault,
  type FlagDefinition,
} from '../../../src/feature-flags/registry.js';
import { FIXTURE_FLAGS } from '../../helpers/fixture-flags.js';

/*
 * The registry holds only the agency flags.
 *  - "declares …" pins exactly the agency flags; the shape cases pin
 *    agency_dialer_enabled / agency_call_analysis / agency_late_binding /
 *    agency_softphone_enabled / agency_console_alaw8; defineFlag and the boolean
 *    resolveEnvDefault cases use agency_dialer_enabled (FF_AGENCY_DIALER); the number
 *    resolveEnvDefault case uses an unregistered fixture copy of
 *    prewarm_ring_delay_ms (resolveEnvDefault takes a definition); the
 *    clientExposedFlags case asserts the agency split.
 */

describe('feature-flag registry', () => {
  describe('FLAGS catalog integrity', () => {
    it('every flag default matches its declared type and passes its validator', () => {
      for (const flag of allFlags()) {
        if (flag.type === 'boolean') expect(typeof flag.default).toBe('boolean');
        if (flag.type === 'number') expect(typeof flag.default).toBe('number');
        if (flag.type === 'string') expect(typeof flag.default).toBe('string');
        if (flag.validate) expect(flag.validate(flag.default)).not.toBe(false);
      }
    });

    it('each flag key equals its map entry key and keys are unique', () => {
      const keys = allFlags().map((f) => f.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const [name, flag] of Object.entries(FLAGS)) {
        expect((flag as FlagDefinition).key).toBe(name);
      }
    });

    it('declares exactly agency_call_analysis, agency_dialer_enabled, agency_late_binding, agency_softphone_enabled, agency_console_alaw8, agency_contact_assignment_enabled, agency_reports_enabled, agency_inbound_enabled, agency_inbound_ring_enabled, agency_live_listen_enabled, agency_live_listen_unrecorded, agency_floor_assist_enabled, agency_compare_enabled, agency_team_performance_enabled, agency_campaign_templates_enabled, agency_automations_enabled, agency_talking_style_enabled, agency_talking_style_sample_percent, agency_talking_style_daily_cap, agency_predictive_enabled', () => {
      expect(getFlag('agency_call_analysis')).toBeDefined();
      expect(getFlag('agency_dialer_enabled')).toBeDefined();
      expect(getFlag('agency_late_binding')).toBeDefined();
      expect(getFlag('agency_softphone_enabled')).toBeDefined();
      expect(getFlag('agency_console_alaw8')).toBeDefined();
      expect(getFlag('agency_contact_assignment_enabled')).toBeDefined();
      expect(getFlag('agency_reports_enabled')).toBeDefined();
      expect(getFlag('agency_inbound_enabled')).toBeDefined();
      expect(getFlag('agency_inbound_ring_enabled')).toBeDefined();
      expect(getFlag('agency_live_listen_enabled')).toBeDefined();
      expect(getFlag('agency_live_listen_unrecorded')).toBeDefined();
      expect(getFlag('agency_floor_assist_enabled')).toBeDefined();
      expect(getFlag('agency_compare_enabled')).toBeDefined();
      expect(getFlag('agency_team_performance_enabled')).toBeDefined();
      expect(getFlag('agency_campaign_templates_enabled')).toBeDefined();
      expect(getFlag('agency_automations_enabled')).toBeDefined();
      expect(getFlag('agency_talking_style_enabled')).toBeDefined();
      expect(getFlag('agency_talking_style_sample_percent')).toBeDefined();
      expect(getFlag('agency_talking_style_daily_cap')).toBeDefined();
      expect(getFlag('agency_predictive_enabled')).toBeDefined();
      expect(allFlags().map((f) => f.key)).toEqual([
        'agency_call_analysis', 'agency_dialer_enabled', 'agency_late_binding', 'agency_softphone_enabled',
        'agency_console_alaw8', 'agency_contact_assignment_enabled', 'agency_reports_enabled', 'agency_inbound_enabled',
        'agency_inbound_ring_enabled', 'agency_live_listen_enabled', 'agency_live_listen_unrecorded',
        'agency_floor_assist_enabled', 'agency_compare_enabled', 'agency_team_performance_enabled',
        'agency_campaign_templates_enabled', 'agency_automations_enabled',
        'agency_talking_style_enabled', 'agency_talking_style_sample_percent', 'agency_talking_style_daily_cap',
        'agency_predictive_enabled',
      ]);
    });

    it('agency_dialer_enabled is boolean, default false, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_dialer_enabled')!;
      expect(f.type).toBe('boolean');
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_DIALER');
    });

    it('agency_call_analysis is boolean, default off, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_call_analysis')!;
      expect(f.type).toBe('boolean');
      // Off by default: metered and consent-sensitive (see the definition's comment).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      // The console shows/hides the agency analysis UI on it.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_CALL_ANALYSIS');
    });

    it('agency_late_binding is boolean, default OFF, tri-scoped, and NOT client-exposed', () => {
      const f = getFlag('agency_late_binding')!;
      expect(f.type).toBe('boolean');
      // Off by default is the whole safety property: on, a campaign call reaches
      // the agent's console only at the carrier answer, and the bind runs inside
      // the 3s abandonment grace. That is a behaviour change per tenant, not a
      // fleet-wide default.
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      // Deliberately invisible to the console: the console receives the same frames in
      // the same order, just later, so there is nothing for it to branch on — and
      // a flag the client can read is a flag the client will eventually branch on.
      expect(f.clientExposed).not.toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_LATE_BINDING');
    });

    it('agency_softphone_enabled is boolean, default off, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_softphone_enabled')!;
      expect(f.type).toBe('boolean');
      // Off by default: it places real calls and its outcomes move roster contacts (SP6).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      // The console shows the soft phone's nav item and the station's switch on it.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_SOFTPHONE');
    });

    it('agency_console_alaw8 is boolean, default ON, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_console_alaw8')!;
      expect(f.type).toBe('boolean');
      // On by default: it is the way back to pcm16 for a tenant, not a capability.
      expect(f.default).toBe(true);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      // The console picks its station socket's media format from it.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_CONSOLE_ALAW8');
    });

    it('agency_reports_enabled is boolean, default off, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_reports_enabled')!;
      expect(f.type).toBe('boolean');
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      // The console shows/hides Reports and the export entry points.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_REPORTS');
    });

    it('agency_inbound_enabled is boolean, default off, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_inbound_enabled')!;
      expect(f.type).toBe('boolean');
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(expect.arrayContaining(['global', 'tenant', 'account']));
      // The console shows/hides Inbound routes and Missed calls; calls on linked numbers are answered whatever it says.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_INBOUND');
    });

    it('agency_inbound_ring_enabled (Mode B, IQ65) is boolean, default off, tri-scoped, not client-exposed', () => {
      const f = getFlag('agency_inbound_ring_enabled')!;
      expect(f.type).toBe('boolean');
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The app reads `account_allows_ring` from its push device's status; the console shows nothing.
      expect(f.clientExposed).toBeUndefined();
      expect(f.envVar).toBe('FF_AGENCY_INBOUND_RING');
    });

    it('agency_live_listen_enabled (the consent gate, LS1) is boolean, default off, tri-scoped, client-exposed', () => {
      const f = getFlag('agency_live_listen_enabled')!;
      expect(f.type).toBe('boolean');
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The console shows/hides Live calls and the station's standing line.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_LIVE_LISTEN');
    });

    it('agency_live_listen_unrecorded (LS4) is boolean, default ON, tri-scoped, client-exposed (LS20)', () => {
      const f = getFlag('agency_live_listen_unrecorded')!;
      expect(f.type).toBe('boolean');
      // On: unrecorded calls may be listened to; off narrows listening to recorded calls.
      expect(f.default).toBe(true);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The account's Settings line reads it (LS20); the server still computes each row's `listenable`.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_LIVE_LISTEN_UNRECORDED');
    });

    it('agency_floor_assist_enabled (LF11) is boolean, default OFF, tri-scoped, client-exposed, with no handling policy', () => {
      const f = getFlag('agency_floor_assist_enabled')!;
      expect(f.type).toBe('boolean');
      // Off until a super admin turns it on per tenant or account (LF11).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The console shows Need help, Talk and Send reminder from it, the app its Need help.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_FLOOR_ASSIST');
      expect(f.policy).toBeUndefined();
    });

    it('agency_compare_enabled is boolean, default OFF, tri-scoped, client-exposed, with no handling policy', () => {
      const f = getFlag('agency_compare_enabled')!;
      expect(f.type).toBe('boolean');
      // Off until a super admin turns it on per tenant or account (docs/compare-agents.md).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The console shows or hides Reports' Compare agents tab.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_COMPARE');
      expect(f.policy).toBeUndefined();
    });

    it('agency_team_performance_enabled is boolean, default OFF, tri-scoped, client-exposed, with no handling policy', () => {
      const f = getFlag('agency_team_performance_enabled')!;
      expect(f.type).toBe('boolean');
      // Off until a super admin turns it on per tenant or account (docs/team-performance.md, TP6).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The console shows or hides Reports' Team performance tab.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_TEAM_PERFORMANCE');
      expect(f.policy).toBeUndefined();
    });

    it('agency_campaign_templates_enabled is boolean, default OFF, global and tenant only, client-exposed, with no handling policy', () => {
      const f = getFlag('agency_campaign_templates_enabled')!;
      expect(f.type).toBe('boolean');
      // Off until a super admin turns it on for a tenant (docs/campaign-templates.md, CT17).
      expect(f.default).toBe(false);
      // Organisation templates are shared by the tenant's accounts: no account scope.
      expect(f.scopes).toEqual(['global', 'tenant']);
      // The console shows or hides Campaign templates and New campaign's picker.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_CAMPAIGN_TEMPLATES');
      expect(f.policy).toBeUndefined();
    });

    it('agency_automations_enabled is boolean, default OFF, tri-scoped, client-exposed, with no handling policy', () => {
      const f = getFlag('agency_automations_enabled')!;
      expect(f.type).toBe('boolean');
      // Off until a super admin turns it on (docs/integrations.md, MV19).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['global', 'tenant', 'account']);
      // The console shows or hides Settings › Integrations.
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBe('FF_AGENCY_AUTOMATIONS');
      expect(f.policy).toBeUndefined();
    });

    it('agency_predictive_enabled is boolean, default OFF, tenant and account only, client-exposed, never bulk', () => {
      const f = getFlag('agency_predictive_enabled')!;
      expect(f.type).toBe('boolean');
      // Off by default (docs/predictive.md, PD1).
      expect(f.default).toBe(false);
      expect(f.scopes).toEqual(['tenant', 'account']);
      // New campaign shows the mode cards only where it is on (phase 3, PR1: sent once the console reads it).
      expect(f.clientExposed).toBe(true);
      expect(f.envVar).toBeUndefined();
      expect(f.policy).toMatchObject({ bulk_allowed: false, reason_required_to_enable: true });
    });
  });

  describe('defineFlag', () => {
    it('freezes the definition', () => {
      const f = getFlag('agency_dialer_enabled')!;
      expect(Object.isFrozen(f)).toBe(true);
    });

    it('throws on a duplicate key registration', () => {
      expect(() =>
        defineFlag({
          key: 'agency_dialer_enabled',
          type: 'boolean',
          default: false,
          description: 'dup',
          owner: 'test',
          scopes: ['tenant'],
        }),
      ).toThrow();
    });
  });

  describe('resolveEnvDefault', () => {
    const ORIG = { ...process.env };
    beforeEach(() => {
      delete process.env['FF_AGENCY_DIALER'];
      delete process.env['AI_PREWARM_ENABLED'];
      delete process.env['AI_PREWARM_RING_DELAY_MS'];
    });
    afterEach(() => {
      process.env = { ...ORIG };
    });

    it('boolean: unset env → registry default (false)', () => {
      expect(resolveEnvDefault(getFlag('agency_dialer_enabled')!)).toBe(false);
    });

    it('boolean: "true" → true, "false"/"0"/"no"/"" → false', () => {
      const f = getFlag('agency_dialer_enabled')!;
      process.env['FF_AGENCY_DIALER'] = 'true';
      expect(resolveEnvDefault(f)).toBe(true);
      for (const falsey of ['false', '0', 'no', '']) {
        process.env['FF_AGENCY_DIALER'] = falsey;
        expect(resolveEnvDefault(f)).toBe(false);
      }
    });

    it('number: parses a valid env, falls back to default on garbage', () => {
      const f = FIXTURE_FLAGS.prewarm_ring_delay_ms;
      process.env['AI_PREWARM_RING_DELAY_MS'] = '5000';
      expect(resolveEnvDefault(f)).toBe(5000);
      process.env['AI_PREWARM_RING_DELAY_MS'] = 'abc';
      expect(resolveEnvDefault(f)).toBe(3000);
      delete process.env['AI_PREWARM_RING_DELAY_MS'];
      expect(resolveEnvDefault(f)).toBe(3000);
    });

    it('a flag without envVar resolves to its default', () => {
      const f = defineFlag({
        key: 'test_no_env',
        type: 'boolean',
        default: true,
        description: 'no env',
        owner: 'test',
        scopes: ['tenant'],
      });
      expect(resolveEnvDefault(f)).toBe(true);
    });
  });

  describe('clientExposedFlags', () => {
    it('returns only clientExposed flags', () => {
      const keys = clientExposedFlags().map((f) => f.key);
      expect(keys).toContain('agency_dialer_enabled');
      expect(keys).toContain('agency_call_analysis');
      expect(keys).toContain('agency_softphone_enabled');
      expect(keys).toContain('agency_console_alaw8');
      expect(keys).toContain('agency_reports_enabled');
      expect(keys).toContain('agency_inbound_enabled');
      expect(keys).toContain('agency_live_listen_enabled');
      expect(keys).toContain('agency_live_listen_unrecorded');
      expect(keys).toContain('agency_floor_assist_enabled');
      expect(keys).toContain('agency_compare_enabled');
      expect(keys).toContain('agency_team_performance_enabled');
      expect(keys).toContain('agency_campaign_templates_enabled');
      expect(keys).toContain('agency_automations_enabled');
      expect(keys).not.toContain('agency_late_binding');
      expect(keys).not.toContain('agency_inbound_ring_enabled');
    });
  });
});
