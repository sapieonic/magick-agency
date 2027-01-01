import { describe, it, expect } from 'vitest';
import { AGENCY_DEFAULT_DISPOSITION_CATALOG, type AgencyCallField, type AgencyDisposition } from '@magick-agency/contracts/agency';
import {
  validateCallFieldValues, CALL_FIELD_TEXT_MAX, storedValuesInForce, submittedCallFields,
} from '../../../../src/agency/softphone/call-fields.js';
import {
  manualDispositionDecision,
  manualNoOutcomeSettlement,
  prepareManualDisposition,
  resolveManualCatalog,
} from '../../../../src/agency/softphone/manual-disposition.js';

/*
 * The soft phone's outcome rules (docs/softphone.md §3, §4.1 step 7, §5): the
 * catalog a call resolves against, the submitted outcome, the call fields against
 * the set in force, and the roster decision with the attempt the call costs.
 */

const NOW = new Date('2026-10-30T10:00:00Z');

const FIELDS: AgencyCallField[] = [
  { key: 'policy_no', label: 'Policy number', type: 'text', required: true },
  { key: 'amount', label: 'Amount', type: 'number' },
  { key: 'plan', label: 'Plan', type: 'choice', options: ['gold', 'silver'] },
  { key: 'consent', label: 'Consent', type: 'boolean' },
  { key: 'follow_up', label: 'Follow-up', type: 'date' },
];

const CATALOG: AgencyDisposition[] = [
  { code: 'sale', label: 'Sale', is_success: true, terminal: true },
  { code: 'call_back', label: 'Call back', requires_datetime: true },
  { code: 'note_me', label: 'Needs a note', requires_note: true },
  { code: 'dnc', label: 'Do not call', suppress: true },
  { code: 'retry_twice', label: 'Retry', retry: { max_attempts: 2, delay_minutes: 60 } },
];

describe('call fields', () => {
  it('accepts every type, and empties', () => {
    const r = validateCallFieldValues(FIELDS, {
      policy_no: 'P-1', amount: 12.5, plan: 'gold', consent: false, follow_up: '2026-11-02',
    }, { requireFilled: true });
    expect(r).toEqual({ ok: true, values: { policy_no: 'P-1', amount: 12.5, plan: 'gold', consent: false, follow_up: '2026-11-02' } });
    expect(validateCallFieldValues(FIELDS, { amount: null, plan: '' }, { requireFilled: false })).toEqual({
      ok: true, values: { amount: null, plan: '' },
    });
    expect(validateCallFieldValues(FIELDS, undefined, { requireFilled: false })).toEqual({ ok: true, values: {} });
  });

  it('refuses unknown keys and wrong types, one detail per key, never dropping them', () => {
    const r = validateCallFieldValues(FIELDS, {
      policy_no: 7, amount: 'ten', plan: 'bronze', consent: 'yes', follow_up: '2026-02-30', nickname: 'x',
    }, { requireFilled: false });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.details.map((d) => d.path).sort()).toEqual([
      'fields.amount', 'fields.consent', 'fields.follow_up', 'fields.nickname', 'fields.plan', 'fields.policy_no',
    ]);
    expect(validateCallFieldValues(FIELDS, { amount: Number.POSITIVE_INFINITY }, { requireFilled: false }).ok).toBe(false);
    expect(validateCallFieldValues(FIELDS, { policy_no: 'x'.repeat(CALL_FIELD_TEXT_MAX + 1) }, { requireFilled: false }).ok).toBe(false);
    expect(validateCallFieldValues(FIELDS, ['nope'], { requireFilled: false })).toEqual({
      ok: false, details: [{ path: 'fields', message: expect.any(String) }],
    });
  });

  it('enforces required only on the outcome', () => {
    expect(validateCallFieldValues(FIELDS, { amount: 1 }, { requireFilled: false }).ok).toBe(true);
    const r = validateCallFieldValues(FIELDS, { amount: 1, policy_no: '   ' }, { requireFilled: true });
    expect(r.ok ? null : r.details).toEqual([{ path: 'fields.policy_no', message: 'Policy number is required' }]);
  });

  it('reads own properties only: a required field keyed like a prototype member is still enforced', () => {
    // A stored set from before the reserved-key refusal (`PUT /settings`).
    const proto = [{ key: 'constructor', label: 'Constructor', type: 'text' as const, required: true }];
    const r = validateCallFieldValues(proto, {}, { requireFilled: true });
    expect(r.ok ? null : r.details).toEqual([{ path: 'fields.constructor', message: 'Constructor is required' }]);
    expect(validateCallFieldValues(proto, { constructor: 'filled' }, { requireFilled: true }).ok).toBe(true);
  });
});

describe('the catalog', () => {
  it('tagged: the campaign\'s, else the built-in, as source campaign', () => {
    expect(resolveManualCatalog({ disposition_catalog: CATALOG }, true, { disposition_catalog: [] }, []))
      .toEqual({ catalog: CATALOG, source: 'campaign' });
    expect(resolveManualCatalog({ disposition_catalog: [] }, true, { disposition_catalog: CATALOG }, []))
      .toEqual({ catalog: [...AGENCY_DEFAULT_DISPOSITION_CATALOG], source: 'campaign' });
    expect(resolveManualCatalog(null, true, { disposition_catalog: CATALOG }, []).source).toBe('campaign');
  });

  it('untagged: the settings\', else the built-in, as source softphone', () => {
    expect(resolveManualCatalog(null, false, { disposition_catalog: CATALOG }, [])).toEqual({ catalog: CATALOG, source: 'softphone' });
    expect(resolveManualCatalog(null, false, { disposition_catalog: [] }, []))
      .toEqual({ catalog: [...AGENCY_DEFAULT_DISPOSITION_CATALOG], source: 'softphone' });
  });

  // Campaign templates CT11: the fallback is the account's template chain's outcomes, read by the caller.
  it('untagged: the settings\' own catalog wins over the fallback; an empty one follows it', () => {
    const FALLBACK = [{ code: 'will_pay', label: 'Will pay' }];
    expect(resolveManualCatalog(null, false, { disposition_catalog: CATALOG }, FALLBACK)).toEqual({ catalog: CATALOG, source: 'softphone' });
    expect(resolveManualCatalog(null, false, { disposition_catalog: [] }, FALLBACK)).toEqual({ catalog: FALLBACK, source: 'softphone' });
  });

  it('tagged: never the fallback', () => {
    const FALLBACK = [{ code: 'will_pay', label: 'Will pay' }];
    expect(resolveManualCatalog({ disposition_catalog: [] }, true, { disposition_catalog: [] }, FALLBACK))
      .toEqual({ catalog: [...AGENCY_DEFAULT_DISPOSITION_CATALOG], source: 'campaign' });
  });
});

describe('the submitted outcome', () => {
  const base = { catalog: CATALOG, callFields: FIELDS, storedFields: { policy_no: 'P-9' }, now: NOW, submittedFields: undefined };

  it('refuses an unknown code with the codes the catalog accepts', () => {
    const r = prepareManualDisposition({ ...base, code: 'nope' });
    expect(r.ok ? null : r.refusal).toEqual({
      code: 'disposition_invalid', reason: 'unknown_code', allowed_codes: CATALOG.map((d) => d.code),
    });
  });

  it('enforces the entry\'s note and callback rules', () => {
    const noNote = prepareManualDisposition({ ...base, code: 'note_me', notes: '  ' });
    expect(noNote.ok ? null : noNote.refusal).toMatchObject({ code: 'disposition_invalid', reason: 'note_required' });
    const noTime = prepareManualDisposition({ ...base, code: 'call_back' });
    expect(noTime.ok ? null : noTime.refusal).toMatchObject({ reason: 'datetime_required' });
    const past = prepareManualDisposition({ ...base, code: 'call_back', callbackAt: '2026-10-29T10:00:00Z' });
    expect(past.ok ? null : past.refusal).toMatchObject({ reason: 'invalid_callback_at' });
    const ok = prepareManualDisposition({ ...base, code: 'call_back', callbackAt: '2026-11-02T10:00:00Z' });
    expect(ok.ok && ok.prepared.callbackAt?.toISOString()).toBe('2026-11-02T10:00:00.000Z');
  });

  it('requires the required fields on the submitted values, else on the stored ones', () => {
    expect(prepareManualDisposition({ ...base, code: 'sale' }).ok).toBe(true); // stored policy_no
    const blanked = prepareManualDisposition({ ...base, code: 'sale', submittedFields: { policy_no: null } });
    expect(blanked.ok ? null : blanked.refusal.code).toBe('fields_invalid');
    const missingStored = prepareManualDisposition({ ...base, storedFields: {}, code: 'sale' });
    expect(missingStored.ok ? null : missingStored.refusal.code).toBe('fields_invalid');
    const submitted = prepareManualDisposition({ ...base, storedFields: {}, code: 'sale', submittedFields: { policy_no: 'P-2' } });
    expect(submitted.ok && submitted.prepared.fields).toEqual({ policy_no: 'P-2' });
  });

  it('omitted fields, and {} with no call fields in force, leave the stored values alone', () => {
    const omitted = prepareManualDisposition({ ...base, code: 'sale' });
    expect(omitted.ok && omitted.prepared.fields).toBeUndefined();
    // The account has no call fields now; the call has values saved under the old set.
    const noFields = { ...base, callFields: [], storedFields: { policy_no: 'P-9', gone: 'x' } };
    const empty = prepareManualDisposition({ ...noFields, code: 'sale', submittedFields: {} });
    expect(empty.ok).toBe(true);
    expect(empty.ok && empty.prepared.fields).toBeUndefined();
    // Stored values for keys no longer in force are not re-validated (nothing to fix).
    expect(prepareManualDisposition({ ...noFields, code: 'sale' }).ok).toBe(true);
    // With call fields in force, {} is a real clear — here refused: policy_no is required.
    const cleared = prepareManualDisposition({ ...base, code: 'sale', submittedFields: {} });
    expect(cleared.ok ? null : cleared.refusal.code).toBe('fields_invalid');
  });
});

describe('the roster decision', () => {
  const window = { calling_window_start: '09:00:00', calling_window_end: '17:00:00', calling_days: [1, 2, 3, 4, 5], default_timezone: 'UTC' };
  /** A calling ceiling that clips nothing; the ceiling's own case is below. */
  const ALL_DAY = { start: '00:00', end: '24:00' };

  it('charges the placed call: attemptsUsed = stored + 1 (settleFromManual makes the bump)', () => {
    const entry = CATALOG.find((d) => d.code === 'retry_twice')!;
    const placed = manualDispositionDecision({ entry, now: NOW, callbackAt: null, placed: true, contact: { attempt_count: 1, timezone: null }, tag: window, ceiling: ALL_DAY });
    expect(placed.decision.contactState).toBe('exhausted');
    const unplaced = manualDispositionDecision({ entry, now: NOW, callbackAt: null, placed: false, contact: { attempt_count: 1, timezone: null }, tag: window, ceiling: ALL_DAY });
    expect(unplaced.decision.contactState).toBe('pending');
    expect(unplaced.nextAttemptAt?.toISOString()).toBe('2026-10-30T11:00:00.000Z'); // a retry is not deferred
  });

  it('suppress beats everything; terminal completes', () => {
    const dnc = manualDispositionDecision({
      entry: CATALOG.find((d) => d.code === 'dnc')!, now: NOW, callbackAt: new Date('2026-11-02T10:00:00Z'),
      placed: true, contact: null, tag: null, ceiling: ALL_DAY,
    });
    expect(dnc.decision).toMatchObject({ contactState: 'suppressed', suppressedReason: 'dnc' });
    expect(dnc.nextAttemptAt).toBeNull();
    expect(manualDispositionDecision({ entry: CATALOG[0]!, now: NOW, callbackAt: null, placed: true, contact: null, tag: null, ceiling: ALL_DAY })
      .decision.contactState).toBe('completed');
  });

  it('a callback lands inside the contact\'s calling window', () => {
    // Saturday 10:00 UTC → the window next opens Monday 09:00 UTC.
    const r = manualDispositionDecision({
      entry: CATALOG.find((d) => d.code === 'call_back')!, now: NOW,
      callbackAt: new Date('2026-10-31T10:00:00Z'), placed: true, contact: { attempt_count: 0, timezone: null }, tag: window, ceiling: ALL_DAY,
    });
    expect(r.decision.contactState).toBe('pending');
    expect(r.nextAttemptAt?.toISOString()).toBe('2026-11-02T09:00:00.000Z');
    // Untagged: no window to defer into.
    const u = manualDispositionDecision({
      entry: CATALOG.find((d) => d.code === 'call_back')!, now: NOW,
      callbackAt: new Date('2026-10-31T10:00:00Z'), placed: true, contact: null, tag: null, ceiling: ALL_DAY,
    });
    expect(u.nextAttemptAt?.toISOString()).toBe('2026-10-31T10:00:00.000Z');
  });

  it('a callback lands inside the tenant\'s calling ceiling too (SEC11)', () => {
    // A 07:00–21:00 window under the 08:00–19:00 ceiling: Friday 20:00 UTC → Monday 08:00 UTC.
    const wide = { ...window, calling_window_start: '07:00:00', calling_window_end: '21:00:00' };
    const r = manualDispositionDecision({
      entry: CATALOG.find((d) => d.code === 'call_back')!, now: NOW,
      callbackAt: new Date('2026-10-30T20:00:00Z'), placed: true, contact: { attempt_count: 0, timezone: null }, tag: wide,
      ceiling: { start: '08:00', end: '19:00' },
    });
    expect(r.nextAttemptAt?.toISOString()).toBe('2026-11-02T08:00:00.000Z');
  });
});

describe('a call that settles with no outcome (§5: the campaign path\'s retry rules)', () => {
  const contact = { attempt_count: 1, our_fault_attempts: 0 };
  // Dialled a minute ago, never answered.
  const base = { dialedAt: new Date(NOW.getTime() - 60_000), answered: false, bridged: false, policy: {}, contact, now: NOW } as const;

  it('never placed: the claim is given back, nothing charged, whatever the outcome', () => {
    expect(manualNoOutcomeSettlement({ ...base, dialedAt: null, outcome: 'failed' })).toEqual({ kind: 'release' });
    expect(manualNoOutcomeSettlement({ ...base, dialedAt: null, outcome: 'no_answer' })).toEqual({ kind: 'release' });
  });

  it('placed and unanswered: the customer\'s allowance, the policy\'s delay on stored + 1', () => {
    const r = manualNoOutcomeSettlement({ ...base, outcome: 'no_answer' });
    expect(r).toMatchObject({ kind: 'settle', charge: 'attempt', decision: { contactState: 'pending', reason: 'retry_scheduled' } });
    expect(r.kind === 'settle' && r.decision.nextAttemptAt?.toISOString()).toBe('2026-10-30T11:00:00.000Z'); // default 60 min
    const configured = manualNoOutcomeSettlement({ ...base, outcome: 'busy', policy: { busy: { delay_minutes: 15, max_attempts: 2 } } });
    expect(configured).toMatchObject({ charge: 'attempt', decision: { contactState: 'exhausted' } }); // 1 + 1 >= 2
    expect(manualNoOutcomeSettlement({ ...base, outcome: 'invalid' }))
      .toMatchObject({ charge: 'attempt', decision: { contactState: 'suppressed', suppressedReason: 'invalid' } });
  });

  it('placed and ended by our side before the bridge: the our-fault ledger, never the allowance', () => {
    for (const outcome of ['canceled', 'agent_disconnected'] as const) {
      const r = manualNoOutcomeSettlement({ ...base, outcome });
      expect(r).toMatchObject({ kind: 'settle', charge: 'our_fault', decision: { contactState: 'pending' } });
      expect(r.kind === 'settle' && r.decision.nextAttemptAt?.toISOString()).toBe('2026-10-30T10:05:00.000Z');
    }
    expect(manualNoOutcomeSettlement({ ...base, outcome: 'canceled', contact: { attempt_count: 0, our_fault_attempts: 2 } }))
      .toMatchObject({ charge: 'our_fault', decision: { contactState: 'exhausted', reason: 'our_fault_bound_reached' } });
  });

  /**
   * The reaper's rule for an attempt (`reapedRedialNotBefore`): a process that died with
   * the dial sent and never answered may have left the carrier dialling the customer, so
   * the contact waits until 15 min after `dialed_at`. Only a dial answered, or sent longer
   * ago than that, is back on the roster at once. It used to be at once whatever the shape.
   */
  it('an unbridged orphan is the reaper\'s rule: our fault, held 15 min after a dial nothing saw answered', () => {
    const at = (r: ReturnType<typeof manualNoOutcomeSettlement>) => (r.kind === 'settle' ? r.decision.nextAttemptAt?.getTime() : null);
    const held = manualNoOutcomeSettlement({ ...base, outcome: 'orphaned' });
    expect(held).toMatchObject({ charge: 'our_fault', decision: { contactState: 'pending' } });
    expect(at(held), 'dialable while the carrier may still place the dial').toBe(base.dialedAt.getTime() + 15 * 60_000);
    // Answered (never bridged): the carrier's call is over with its media; at once.
    expect(at(manualNoOutcomeSettlement({ ...base, answered: true, outcome: 'orphaned' }))).toBe(NOW.getTime());
    // Sent longer ago than the hold: at once.
    expect(at(manualNoOutcomeSettlement({ ...base, dialedAt: new Date(NOW.getTime() - 16 * 60_000), outcome: 'orphaned' })))
      .toBe(NOW.getTime());
    // The bound still retires.
    expect(manualNoOutcomeSettlement({ ...base, outcome: 'orphaned', contact: { attempt_count: 0, our_fault_attempts: 2 } }))
      .toMatchObject({ charge: 'our_fault', decision: { contactState: 'exhausted', nextAttemptAt: null } });
  });

  /**
   * A dial whose outcome is unknown (`add_lead` timed out, or answered unreadably): the
   * carrier may still ring the customer. The campaign path's hold: the our-fault ledger,
   * no redial for 15 minutes, retired at the bound. Placed or not (the dialer keeps
   * `dialed_at` for it), and whatever the policy's own delays say.
   */
  it('a dial whose outcome is unknown: held 15 min on the our-fault ledger, retired at the bound', () => {
    const hold = NOW.getTime() + 15 * 60_000;
    for (const dialedAt of [base.dialedAt, null]) {
      const r = manualNoOutcomeSettlement({
        ...base, dialedAt, outcome: 'failed', dialOutcomeUnknown: true,
        policy: { failed: { delay_minutes: 0, max_attempts: 9 } },
      });
      expect(r).toMatchObject({ kind: 'settle', charge: 'our_fault', decision: { contactState: 'pending', reason: 'retry_scheduled' } });
      expect(r.kind === 'settle' && r.decision.nextAttemptAt?.getTime()).toBe(hold);
    }
    // A hang-up that raced such a dial is recorded `canceled`: the same hold, not the
    // our-fault delay (5 min), and the tag's stricter `canceled` cap still applies.
    const raced = manualNoOutcomeSettlement({ ...base, outcome: 'canceled', dialOutcomeUnknown: true });
    expect(raced.kind === 'settle' && raced.decision.nextAttemptAt?.getTime()).toBe(hold);
    expect(manualNoOutcomeSettlement({
      ...base, outcome: 'canceled', dialOutcomeUnknown: true, policy: { canceled: { max_attempts: 1 } },
    })).toMatchObject({ charge: 'our_fault', decision: { contactState: 'exhausted', reason: 'our_fault_bound_reached' } });
    // The bound: the third our-fault redial retires the contact.
    expect(manualNoOutcomeSettlement({
      ...base, outcome: 'failed', dialOutcomeUnknown: true, contact: { attempt_count: 0, our_fault_attempts: 2 },
    })).toMatchObject({ charge: 'our_fault', decision: { contactState: 'exhausted', nextAttemptAt: null } });
    // A call that bridged is a conversation: the rule does not apply.
    expect(manualNoOutcomeSettlement({ ...base, bridged: true, outcome: 'connected', dialOutcomeUnknown: true }))
      .toMatchObject({ charge: 'attempt' });
  });

  it('the same dial on a carrier that counts it as an attempt: the campaign`s `failed` rule, never sooner than 15 min', () => {
    const lost = (over: Record<string, unknown> = {}) => manualNoOutcomeSettlement({
      ...base, outcome: 'failed', dialOutcomeUnknown: true, unknownDialSpendsAttempt: true, ...over,
    } as never);
    const wait = (r: ReturnType<typeof lost>) => (r.kind === 'settle' ? r.decision.nextAttemptAt!.getTime() - NOW.getTime() : null);
    const soon = lost({ policy: { failed: { delay_minutes: 0, max_attempts: 9 } } });
    expect(soon).toMatchObject({ kind: 'settle', charge: 'attempt', decision: { contactState: 'pending' } });
    expect(wait(soon)).toBe(15 * 60_000);
    expect(wait(lost({ policy: { failed: { delay_minutes: 45, max_attempts: 9 } } }))).toBe(45 * 60_000);
    expect(lost({ policy: { failed: { delay_minutes: 0, max_attempts: 2 } } }))
      .toMatchObject({ charge: 'attempt', decision: { contactState: 'exhausted', nextAttemptAt: null } });
    // The process that dialled died: the same dial, reaped.
    expect(manualNoOutcomeSettlement({ ...base, outcome: 'orphaned', unknownDialSpendsAttempt: true } as never)).toMatchObject({ charge: 'attempt' });
    expect(manualNoOutcomeSettlement({ ...base, answered: true, outcome: 'orphaned', unknownDialSpendsAttempt: true } as never)).toMatchObject({ charge: 'our_fault' });
  });

  it('the trunk`s or the edge`s fault: the our-fault ledger, whatever the campaign`s `failed` rule', () => {
    const r = manualNoOutcomeSettlement({ ...base, outcome: 'failed', fault: 'trunk', policy: { failed: { delay_minutes: 0, max_attempts: 1 } } } as never);
    expect(r).toMatchObject({ kind: 'settle', charge: 'our_fault', decision: { contactState: 'pending' } });
    expect(r.kind === 'settle' && r.decision.nextAttemptAt!.getTime() - NOW.getTime()).toBe(5 * 60_000);
  });

  it('a full trunk: three times free, then an attempt under the `failed` rule, never retired by the ledger', () => {
    const at = (our_fault_attempts: number, attempt_count = 0) => manualNoOutcomeSettlement({
      ...base, outcome: 'failed', fault: 'busy', contact: { attempt_count, our_fault_attempts }, policy: { failed: { delay_minutes: 90, max_attempts: 2 } },
    } as never);
    for (const used of [0, 1, 2]) expect(at(used)).toMatchObject({ charge: 'our_fault', decision: { contactState: 'pending' } });
    expect(at(3)).toMatchObject({ charge: 'attempt', decision: { contactState: 'pending' } });
    expect(at(3, 1)).toMatchObject({ charge: 'attempt', decision: { contactState: 'exhausted' } });
  });

  it('a lapsed bridged call: the allowance, and connected is never retried by default', () => {
    expect(manualNoOutcomeSettlement({ ...base, bridged: true, outcome: 'connected' }))
      .toMatchObject({ charge: 'attempt', decision: { contactState: 'completed', reason: 'outcome_not_retryable' } });
    // A bridged agent drop is a conversation, not our-fault-before-bridge.
    expect(manualNoOutcomeSettlement({ ...base, bridged: true, outcome: 'agent_disconnected' }))
      .toMatchObject({ charge: 'attempt' });
  });
});

describe('what a request\'s fields mean', () => {
  it('submittedCallFields: omitted is unchanged; {} is unchanged only with no call fields in force', () => {
    expect(submittedCallFields(FIELDS, undefined)).toBeUndefined();
    expect(submittedCallFields([], undefined)).toBeUndefined();
    expect(submittedCallFields([], {})).toBeUndefined();
    expect(submittedCallFields(FIELDS, {})).toEqual({});
    // Not an empty object: passed on for validation to refuse or accept.
    expect(submittedCallFields([], { policy_no: 'P' })).toEqual({ policy_no: 'P' });
    expect(submittedCallFields([], null)).toBeNull();
    expect(submittedCallFields([], [])).toEqual([]);
  });

  it('storedValuesInForce keeps only the keys of fields in force', () => {
    expect(storedValuesInForce(FIELDS, { policy_no: 'P', gone: 'x' })).toEqual({ policy_no: 'P' });
    expect(storedValuesInForce([], { policy_no: 'P' })).toEqual({});
  });
});
