/**
 * The talking style gate at enqueue (docs/talking-style.md §3.2, §10.3, TS13, TS22, TS25, D7, D8):
 * after the analysis gates have passed for a call (`bridge-analysis-hooks.ts`), does its analysis
 * request carry the checklist? In this order:
 *
 *  1. **The flag** `agency_talking_style_enabled` on for the call's tenant, read with the two number
 *     flags from ONE strict snapshot. A store that cannot be read is OFF (no cost without a clear
 *     yes, §3.2). Off: nothing is written and the job's snapshot is exactly what it was before
 *     talking style existed (a unit test holds the enqueue byte for byte).
 *  2. **The subject** (D7): a dialler (`campaign`) or soft-phone (`manual`) leg of a campaign of the
 *     tenant, with its agent. An inbound leg, or a leg with no campaign, gets no row.
 *  3. **Long enough** (TS13): under `talkingStyle.minTalkSeconds` (30) of talk, `too_short`.
 *  4. **The sample** (TS25): in it when {@link styleSampleBucket} of the call id is under
 *     `agency_talking_style_sample_percent`; else `not_sampled`. Stable and even: the same call is
 *     always in or out, and the buckets are a hash, never "the first N of the day".
 *  5. **The spread daily cap** (TS25, D8): `styleCapAllowance` of `agency_talking_style_daily_cap`
 *     at this instant on the tenant's ONE cap clock (`STYLE_CAP_TIMEZONE`, whatever the campaign's
 *     zone), against the calls the tenant has taken since local midnight on it, counted race-safely
 *     by the repository (`takeOrCap`). Under: `queued`, and the job carries `style_rubric_version`.
 *     Over: `capped`.
 *
 * Every decision is written as a row (`agency_call_style`), so coverage tells "not read" from "not
 * yet", and counted (`agency_style_calls_total{status}`) once: a repeated finalisation of the same
 * call finds the first decision's row and counts nothing, neither the status nor a cap reached.
 */
import { createHash } from 'node:crypto';
import { STYLE_CAP_TIMEZONE, STYLE_RUBRIC_VERSION, type StyleCallStatus } from '@magick-agency/contracts/api/agency/coaching';
import { styleCapAllowance } from '@magick-agency/domain/talking-style/cap';
import { agencyStyleCallsTotal, agencyStyleCapReachedTotal, type StyleCapReason } from '@magick-agency/observability/metrics/analysis';
import type { CallStyleSubject, StyleCapTerms, StyleDecisionOutcome, StyleUncappedDecision } from '../db/repositories/agency.repository.js';
import { localDateOf, localInstant } from '../agency/reports/schedule.js';

/** The tenant's talking style flags at enqueue. */
export interface StyleTenantFlags {
  enabled: boolean;
  samplePercent: number;
  dailyCap: number;
}

/** What the gate reads and writes. Tests replace any of it. */
export interface StyleGateDeps {
  /** The tenant's three flags from one strict snapshot; REJECTS when the store cannot be read (read as off). */
  flags(tenantId: string): Promise<StyleTenantFlags>;
  subject(callId: string): Promise<CallStyleSubject | null>;
  /** The row's status, and whether this call wrote it (false: a repeated finalisation found the first decision). */
  decide(subject: CallStyleSubject, talkSeconds: number, status: StyleUncappedDecision): Promise<StyleDecisionOutcome>;
  takeOrCap(subject: CallStyleSubject, talkSeconds: number, cap: StyleCapTerms): Promise<StyleDecisionOutcome>;
  minTalkSeconds(): number;
  now(): Date;
  /** Logs a flag store that could not be read. */
  flagsUnreadable(err: unknown, tenantId: string): void;
}

/** The call's facts the gate needs (from `BridgeCallFinalizedFacts`). */
export interface StyleGateFacts {
  callId: string;
  tenantId: string;
  talkTimeSeconds: number;
}

/** What the gate decided: the checklist version the job carries, or null (none). */
export interface StyleGateDecision {
  status: StyleCallStatus | null;
  rubricVersion: number | null;
}

/**
 * The call's sample bucket, 0 to 99: the first four bytes of the SHA-256 of its lower-cased id, as
 * an unsigned number, modulo 100. Stable (the same call, the same bucket) and even over ids.
 */
export function styleSampleBucket(callId: string): number {
  return createHash('sha256').update(callId.toLowerCase()).digest().readUInt32BE(0) % 100;
}

/** The cap's terms at `now` in `timezone`: local midnight today and the allowance; null when the zone cannot be read. */
export function styleCapTerms(dailyCap: number, now: Date, timezone: string): StyleCapTerms | null {
  const allowance = styleCapAllowance(dailyCap, now, timezone);
  if (allowance === null) return null;
  try {
    return { dayStart: localInstant(timezone.trim(), localDateOf(now, timezone.trim())), allowance };
  } catch {
    return null;
  }
}

/**
 * Why a call past its allowance was capped: `full` when the allowance is the whole day's cap (the
 * calling day is over on the cap's clock, so the tenant took all of it), `before_day` when none of
 * the day's allowance has opened yet, else `spread`.
 */
export function styleCapReason(allowance: number, dailyCap: number): StyleCapReason {
  if (allowance >= dailyCap) return 'full';
  return allowance <= 0 ? 'before_day' : 'spread';
}

const NONE: StyleGateDecision = Object.freeze({ status: null, rubricVersion: null });

/** The gate (module note). Never throws for a flag store that cannot be read; a write that fails propagates. */
export async function decideTalkingStyle(facts: StyleGateFacts, deps: StyleGateDeps): Promise<StyleGateDecision> {
  let flags: StyleTenantFlags;
  try {
    flags = await deps.flags(facts.tenantId);
  } catch (err) {
    deps.flagsUnreadable(err, facts.tenantId);
    return NONE;
  }
  if (!flags.enabled) return NONE;

  const subject = await deps.subject(facts.callId);
  if (subject === null || subject.tenant_id !== facts.tenantId) return NONE;

  const talk = facts.talkTimeSeconds;
  let outcome: StyleDecisionOutcome;
  if (talk < deps.minTalkSeconds()) {
    outcome = await deps.decide(subject, talk, 'too_short');
  } else if (styleSampleBucket(subject.call_id) >= flags.samplePercent) {
    outcome = await deps.decide(subject, talk, 'not_sampled');
  } else {
    // One clock per tenant (TS25): a tenant with campaigns in several zones has one day and one
    // allowance. A zone the cap cannot read would get no allowance (no cost without a clear yes).
    const terms = styleCapTerms(flags.dailyCap, deps.now(), STYLE_CAP_TIMEZONE) ?? { dayStart: deps.now(), allowance: 0 };
    outcome = await deps.takeOrCap(subject, talk, terms);
    // A cap of 0 reads nothing by choice: never counted. Otherwise why (`styleCapReason`): only a
    // `full` day says the cap itself is too low, and only that is alerted on. A repeated
    // finalisation (the row was already there) counts nothing: its reason would be read off THIS
    // moment's allowance, not the one the call was capped against.
    if (outcome.inserted && outcome.status === 'capped' && flags.dailyCap > 0) {
      agencyStyleCapReachedTotal.inc({ tenant_id: facts.tenantId, reason: styleCapReason(terms.allowance, flags.dailyCap) });
    }
  }
  const { status } = outcome;
  // Each call's decision is counted once, when it was written.
  if (outcome.inserted) agencyStyleCallsTotal.inc({ status });
  return { status, rubricVersion: status === 'queued' ? STYLE_RUBRIC_VERSION : null };
}
