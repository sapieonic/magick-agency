import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The pre-dial gates under the tenant's dialling policy (docs/security.md SEC10, SEC11, SEC14,
 * SEC15): the destination is checked before the window, the window is the campaign's clipped to
 * the calling ceiling, and the calling-hours override reopens only the campaign's window, never
 * the ceiling. Every dial path that mints a clearance (pacing, the agent's own dial, the wrap-up
 * redial) goes through this decision.
 */

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
const { reportDestinationRefused } = vi.hoisted(() => ({ reportDestinationRefused: vi.fn() }));
vi.mock('../../../src/dialling-policy/events.js', () => ({ reportDestinationRefused }));

import { evaluatePreDialGates } from '../../../src/agency/pre-dial-gates.js';
import type { DncCheck, DncCheckScope } from '../../../src/agency/dnc-registry.js';

/** A wide campaign window, 07:00–22:00 IST, every day. */
const CAMPAIGN = {
  id: 'camp-1',
  tenant_id: 'tenant-1',
  account_id: 'account-1',
  calling_window_start: '07:00:00',
  calling_window_end: '22:00:00',
  calling_days: [1, 2, 3, 4, 5, 6, 7],
  default_timezone: 'Asia/Kolkata',
};
const CONTACT = { id: 'contact-1', phone_e164: '+919812345678', timezone: null as string | null };
const POLICY = { callingCeiling: { start: '08:00', end: '19:00' }, allowedCallingCodes: ['91'] as readonly string[] };
const NOTE = 'Customer asked to be called this evening.';

/** Tue 2026-08-11 10:30 IST: inside both. */
const MIDDAY = new Date('2026-08-11T05:00:00Z');
/** Tue 2026-08-11 19:30 IST: the campaign's window is open, the ceiling is not. */
const EVENING = new Date('2026-08-11T14:00:00Z');
/** Wed 2026-08-12 08:00 IST: the ceiling's next opening. */
const NEXT_MORNING = new Date('2026-08-12T02:30:00Z');

const check = vi.fn<(t: string, p: string, scope: DncCheckScope) => Promise<DncCheck>>();
const deps = { dnc: { check } as never };

beforeEach(() => {
  vi.clearAllMocks();
  check.mockResolvedValue('clear');
});

describe('the calling ceiling (SEC10, SEC11)', () => {
  it('dials inside both the campaign window and the ceiling', async () => {
    const d = await evaluatePreDialGates({ campaign: CAMPAIGN, contact: CONTACT, now: MIDDAY, policy: POLICY }, deps);
    expect(d.action).toBe('dial');
  });

  it('defers a contact past 7:00 PM to 8:00 AM, though the campaign runs to 10:00 PM', async () => {
    const d = await evaluatePreDialGates({ campaign: CAMPAIGN, contact: CONTACT, now: EVENING, policy: POLICY }, deps);
    expect(d).toEqual({ action: 'defer', gate: 'calling_hours', deferUntil: NEXT_MORNING });
    expect(check).not.toHaveBeenCalled();
  });

  it('is never opened by the calling-hours override, note or no note', async () => {
    const granted = { ...CONTACT, override_calling_hours: true };
    const d = await evaluatePreDialGates(
      { campaign: CAMPAIGN, contact: granted, now: EVENING, policy: POLICY }, deps, { callingHoursOverride: { note: NOTE } },
    );
    expect(d).toEqual({ action: 'defer', gate: 'calling_hours', deferUntil: NEXT_MORNING });
  });

  it('lets the override reopen the campaign\'s own window inside the ceiling', async () => {
    const office = { ...CAMPAIGN, calling_window_start: '09:00:00', calling_window_end: '17:00:00' };
    const sixPm = new Date('2026-08-11T12:30:00Z');
    const granted = { ...CONTACT, override_calling_hours: true };
    const d = await evaluatePreDialGates(
      { campaign: office, contact: granted, now: sixPm, policy: POLICY }, deps, { callingHoursOverride: { note: NOTE } },
    );
    expect(d.action).toBe('dial');
    if (d.action !== 'dial') throw new Error('unreachable');
    expect(d.callingHoursOverridden).toBe(true);
  });

  it('reads the ceiling in the contact\'s zone', async () => {
    // 10:30 IST is 01:00 in New York.
    const d = await evaluatePreDialGates(
      { campaign: CAMPAIGN, contact: { ...CONTACT, phone_e164: '+12125550100', timezone: 'America/New_York' }, now: MIDDAY,
        policy: { ...POLICY, allowedCallingCodes: ['91', '1'] } }, deps,
    );
    expect(d.action).toBe('defer');
    if (d.action !== 'defer') throw new Error('unreachable');
    expect(d.deferUntil.toISOString()).toBe('2026-08-11T12:00:00.000Z'); // 08:00 EDT
  });
});

describe('the destination (SEC14, SEC15)', () => {
  it('suppresses a number in a country the tenant may not call, before the window and DNC', async () => {
    const d = await evaluatePreDialGates(
      { campaign: CAMPAIGN, contact: { ...CONTACT, phone_e164: '+442071234567' }, now: EVENING, policy: POLICY }, deps,
    );
    expect(d).toEqual({ action: 'suppress', gate: 'destination_not_allowed', suppressedReason: 'destination_not_allowed' });
    expect(check).not.toHaveBeenCalled();
    expect(reportDestinationRefused).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', accountId: 'account-1', path: 'pre_dial' },
      { ok: false, reason: 'country_not_allowed', callingCode: '44' },
    );
  });

  it('suppresses a blocked range even when every country is allowed', async () => {
    const d = await evaluatePreDialGates(
      { campaign: CAMPAIGN, contact: { ...CONTACT, phone_e164: '+88216123456' }, now: MIDDAY,
        policy: { ...POLICY, allowedCallingCodes: '*' } }, deps,
    );
    expect(d).toEqual({ action: 'suppress', gate: 'destination_not_allowed', suppressedReason: 'destination_not_allowed' });
    expect(reportDestinationRefused.mock.calls[0]?.[1]).toMatchObject({ reason: 'blocked_range' });
  });

  it('dials a country the tenant has allowed', async () => {
    const d = await evaluatePreDialGates(
      { campaign: CAMPAIGN, contact: { ...CONTACT, phone_e164: '+442071234567' }, now: MIDDAY,
        policy: { ...POLICY, allowedCallingCodes: ['91', '44'] } }, deps,
    );
    expect(d.action).toBe('dial');
    expect(reportDestinationRefused).not.toHaveBeenCalled();
  });
});
