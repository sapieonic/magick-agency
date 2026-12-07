import { describe, expect, it } from 'vitest';
import {
  AGENCY_FLAGS,
  AGENCY_FLAG_KEYS,
  AGENCY_FLAG_REQUIRES,
  AGENCY_NUMBER_FLAG_RANGES,
  agencyNumberFlagValueOk,
  type AgencyClientFlagMap,
  type AgencyNumberFlagKey,
} from '../src/flags';

/** The expected flag definitions. */
const EXPECTED = {
  agency_dialer_enabled: { default: false, envVar: 'FF_AGENCY_DIALER', clientExposed: true },
  agency_late_binding: { default: false, envVar: 'FF_AGENCY_LATE_BINDING', clientExposed: undefined },
  agency_call_analysis: { default: false, envVar: 'FF_AGENCY_CALL_ANALYSIS', clientExposed: true },
  agency_softphone_enabled: { default: false, envVar: 'FF_AGENCY_SOFTPHONE', clientExposed: true },
  // Default on: the way back to pcm16, not a capability (see flags.ts).
  agency_console_alaw8: { default: true, envVar: 'FF_AGENCY_CONSOLE_ALAW8', clientExposed: true },
  agency_contact_assignment_enabled: { default: false, envVar: 'FF_AGENCY_CONTACT_ASSIGNMENT', clientExposed: true },
  agency_reports_enabled: { default: false, envVar: 'FF_AGENCY_REPORTS', clientExposed: true },
  agency_inbound_enabled: { default: false, envVar: 'FF_AGENCY_INBOUND', clientExposed: true },
  // Not client-exposed: the app reads `account_allows_ring` from its push device's status.
  agency_inbound_ring_enabled: { default: false, envVar: 'FF_AGENCY_INBOUND_RING', clientExposed: undefined },
  // Live call listening (LS1): the consent gate, off until a tenant turns it on.
  agency_live_listen_enabled: { default: false, envVar: 'FF_AGENCY_LIVE_LISTEN', clientExposed: true },
  // On by default: a narrowing of listening (recorded calls only when off), not a capability (LS4).
  // Client-exposed since LS20: the account's Settings says whether unrecorded calls are included.
  agency_live_listen_unrecorded: { default: true, envVar: 'FF_AGENCY_LIVE_LISTEN_UNRECORDED', clientExposed: true },
  // Floor assist (LF11): off until a super admin turns it on; the console and the app read it.
  agency_floor_assist_enabled: { default: false, envVar: 'FF_AGENCY_FLOOR_ASSIST', clientExposed: true },
  // Compare agents: off until a super admin turns it on; the console shows the tab from it.
  agency_compare_enabled: { default: false, envVar: 'FF_AGENCY_COMPARE', clientExposed: true },
  // Team performance (TP6): off until a super admin turns it on; the console shows the tab from it.
  agency_team_performance_enabled: { default: false, envVar: 'FF_AGENCY_TEAM_PERFORMANCE', clientExposed: true },
  // Campaign templates (CT17): off until a super admin turns it on for a tenant; global and tenant
  // only, because organisation templates are shared by every account of the tenant.
  agency_campaign_templates_enabled: {
    default: false, envVar: 'FF_AGENCY_CAMPAIGN_TEMPLATES', clientExposed: true, scopes: ['global', 'tenant'],
  },
  // Automations and the MagickVoice link (MV19): off until a super admin turns it on.
  agency_automations_enabled: { default: false, envVar: 'FF_AGENCY_AUTOMATIONS', clientExposed: true },
  // Talking style coaching (TS4, D3): per tenant ONLY, no env default, client-exposed.
  agency_talking_style_enabled: { default: false, envVar: undefined, clientExposed: true, scopes: ['tenant'] },
  // Its two cost controls (TS25, D8): tenant-only numbers, read by the server alone.
  agency_talking_style_sample_percent: {
    type: 'number', default: 100, envVar: undefined, clientExposed: undefined, scopes: ['tenant'],
  },
  agency_talking_style_daily_cap: {
    type: 'number', default: 200, envVar: undefined, clientExposed: undefined, scopes: ['tenant'],
  },
  // Predictive dialling (PD1): tenant and account only, no env default; gates making a campaign predictive.
  agency_predictive_enabled: {
    default: false, envVar: undefined, clientExposed: true, scopes: ['tenant', 'account'],
  },
} as const;

const TRI_SCOPED = ['global', 'tenant', 'account'] as const;

describe('agency flags', () => {
  it('are exactly the twenty keys', () => {
    expect(Object.keys(AGENCY_FLAGS).sort()).toEqual([...AGENCY_FLAG_KEYS].sort());
    expect(AGENCY_FLAG_KEYS).toHaveLength(20);
  });

  it.each(AGENCY_FLAG_KEYS)('%s keeps its key, type, default, scopes, envVar and exposure', (key) => {
    const def = AGENCY_FLAGS[key];
    expect(def.key).toBe(key);
    const expected = EXPECTED[key];
    expect(def.type).toBe('type' in expected ? expected.type : 'boolean');
    expect(def.default).toBe(EXPECTED[key].default);
    expect(def.scopes).toEqual([...('scopes' in expected ? expected.scopes : TRI_SCOPED)]);
    expect((def as { envVar?: string }).envVar).toBe(EXPECTED[key].envVar);
    expect((def as { clientExposed?: boolean }).clientExposed).toBe(EXPECTED[key].clientExposed);
    expect(def.owner).toBe('voice');
  });

  it('keeps late binding off the client', () => {
    const map: AgencyClientFlagMap = {
      agency_dialer_enabled: true,
      agency_call_analysis: false,
      agency_softphone_enabled: false,
      agency_console_alaw8: true,
      agency_contact_assignment_enabled: false,
      agency_reports_enabled: false,
      agency_inbound_enabled: false,
      agency_live_listen_enabled: false,
      agency_live_listen_unrecorded: true,
      agency_floor_assist_enabled: false,
      agency_compare_enabled: false,
      agency_team_performance_enabled: false,
      agency_campaign_templates_enabled: false,
      agency_automations_enabled: false,
      agency_talking_style_enabled: false,
      agency_predictive_enabled: false,
    };
    expect(Object.keys(map)).not.toContain('agency_late_binding');
    expect(Object.keys(map)).not.toContain('agency_talking_style_daily_cap');
  });

  it('is frozen', () => {
    expect(Object.isFrozen(AGENCY_FLAGS)).toBe(true);
  });

  it('declares a handling policy only on boolean flags; the consent gate is never bulk and needs a reason', () => {
    const withPolicy = Object.values(AGENCY_FLAGS).filter((f) => 'policy' in f);
    expect(withPolicy.map((f) => f.key)).toEqual([
      'agency_live_listen_enabled', 'agency_talking_style_enabled', 'agency_predictive_enabled',
    ]);
    for (const f of withPolicy) expect(f.type).toBe('boolean');
    expect(AGENCY_FLAGS.agency_live_listen_enabled.policy).toMatchObject({ bulk_allowed: false, reason_required_to_enable: true });
    expect(AGENCY_FLAGS.agency_live_listen_enabled.policy.warning).toMatch(/monitored/);
  });
});

/*
 * Talking style coaching is per tenant ONLY (TS4, D3: Manas). These fail if anyone gives the switch
 * a `global` or `account` scope, an env default, or lets it into a bulk rollout: each would turn it
 * on for tenants that never asked for transcripts to be read for coaching.
 */
describe('agency_talking_style_enabled: per tenant only', () => {
  const def = AGENCY_FLAGS.agency_talking_style_enabled;

  it('has exactly the tenant scope: no global, no account', () => {
    expect(def.scopes).toEqual(['tenant']);
    expect(def.scopes).not.toContain('global');
    expect(def.scopes).not.toContain('account');
  });

  it('has no envVar (no environment default can turn it on everywhere)', () => {
    expect('envVar' in def).toBe(false);
    expect((def as { envVar?: string }).envVar).toBeUndefined();
  });

  it('is never bulk, needs a reason to turn on, and warns about transcripts and telling agents (D1: agents see nothing yet)', () => {
    expect(def.policy).toEqual({
      warning: 'Talking style coaching reads this tenant\'s call transcripts to describe how each agent talks, '
        + 'and shows supervisors lines from their agents\' calls (agents see nothing of it in this release). '
        + 'Turn it on only for a tenant that has call analysis on, records its calls, and has told its agents '
        + 'that calls are reviewed for coaching.',
      bulk_allowed: false,
      reason_required_to_enable: true,
    });
    expect(Object.isFrozen(def.policy)).toBe(true);
  });

  it('is off by default and client-exposed (the console shows the Coaching tab from it)', () => {
    expect(def.default).toBe(false);
    expect(def.clientExposed).toBe(true);
  });

  it('its two number flags are tenant-only too, with no envVar, and never reach a browser', () => {
    for (const key of ['agency_talking_style_sample_percent', 'agency_talking_style_daily_cap'] as const) {
      expect(AGENCY_FLAGS[key].scopes).toEqual(['tenant']);
      expect('envVar' in AGENCY_FLAGS[key]).toBe(false);
      expect('clientExposed' in AGENCY_FLAGS[key]).toBe(false);
    }
  });
});

/*
 * Predictive dialling's governance gate (PD1): off, and never on for every tenant at once. These fail
 * if anyone gives it a global scope, an env default or a bulk rollout. It reaches the browser since
 * phase 3, where New campaign and Settings offer the mode only where it is on (PR1).
 */
describe('agency_predictive_enabled: a governance gate, off by default, read by the console', () => {
  const def = AGENCY_FLAGS.agency_predictive_enabled;

  it('is a boolean, off by default, on tenants and accounts only', () => {
    expect(def.type).toBe('boolean');
    expect(def.default).toBe(false);
    expect(def.scopes).toEqual(['tenant', 'account']);
    expect(def.scopes).not.toContain('global');
  });

  it('has no envVar, and is client-exposed for New campaign\'s mode cards (PR1, phase 3)', () => {
    expect('envVar' in def).toBe(false);
    expect(def.clientExposed).toBe(true);
  });

  it('is never bulk and needs a reason to turn on', () => {
    expect(def.policy).toMatchObject({ bulk_allowed: false, reason_required_to_enable: true });
    expect(def.policy.warning).toMatch(/free agents/);
    expect(Object.isFrozen(def.policy)).toBe(true);
  });
});

describe('flag dependencies (the super-admin hint)', () => {
  it('are exactly talking style on call analysis (SNAPSHOT)', () => {
    expect(AGENCY_FLAG_REQUIRES).toEqual({ agency_talking_style_enabled: ['agency_call_analysis'] });
    expect(Object.isFrozen(AGENCY_FLAG_REQUIRES)).toBe(true);
  });

  it('name only agency flags, and never the flag itself', () => {
    for (const [key, deps] of Object.entries(AGENCY_FLAG_REQUIRES)) {
      expect(AGENCY_FLAG_KEYS as readonly string[]).toContain(key);
      for (const dep of deps ?? []) {
        expect(AGENCY_FLAG_KEYS as readonly string[]).toContain(dep);
        expect(dep).not.toBe(key);
      }
    }
  });
});

describe('number flag ranges', () => {
  it('cover exactly the number flags (SNAPSHOT)', () => {
    const numberKeys = AGENCY_FLAG_KEYS.filter((k) => AGENCY_FLAGS[k].type === 'number');
    expect(Object.keys(AGENCY_NUMBER_FLAG_RANGES).sort()).toEqual([...numberKeys].sort());
    expect(AGENCY_NUMBER_FLAG_RANGES).toEqual({
      agency_talking_style_sample_percent: { min: 1, max: 100 },
      agency_talking_style_daily_cap: { min: 0, max: 100_000 },
    });
  });

  it('each default lies inside its range', () => {
    for (const key of Object.keys(AGENCY_NUMBER_FLAG_RANGES) as AgencyNumberFlagKey[]) {
      expect(agencyNumberFlagValueOk(key, AGENCY_FLAGS[key].default), key).toBe(true);
    }
  });

  it.each([
    ['agency_talking_style_sample_percent', 1, true],
    ['agency_talking_style_sample_percent', 100, true],
    ['agency_talking_style_sample_percent', 0, false],
    ['agency_talking_style_sample_percent', 101, false],
    ['agency_talking_style_sample_percent', 50.5, false],
    ['agency_talking_style_daily_cap', 0, true],
    ['agency_talking_style_daily_cap', 100_000, true],
    ['agency_talking_style_daily_cap', 100_001, false],
    ['agency_talking_style_daily_cap', -1, false],
    ['agency_talking_style_daily_cap', Number.NaN, false],
    ['agency_talking_style_daily_cap', '200', false],
  ] as const)('%s: %s is allowed: %s', (key, value, ok) => {
    expect(agencyNumberFlagValueOk(key, value)).toBe(ok);
  });
});
