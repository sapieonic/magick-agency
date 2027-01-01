/**
 * The `BridgeAnalysisHooks` seam implementation (`seams/bridge-analysis-hooks.ts`,
 * docs/seams.md): what the WebRTC bridge calls when a call is finalised
 * (`onCallFinalized`, fire-and-forget) and when a recording URL lands
 * (`onRecordingReady`). The bridge hands over `BridgeCallFinalizedFacts` read off
 * its session; the seam says implementations catch and log, so `onCallFinalized`
 * catches the enqueue's rejection itself.
 *
 * The gate ladder:
 *   1. Feature configured (config + a constructible transcriber).
 *   2. `agency_call_analysis` on for {tenant, account}; then the tenant's account not on hold
 *      (`seams/tenant-access-gate.ts`, docs/tenant-access.md TA10).
 *      (There is no gate 3: no per-account opt-out exists, so account settings are
 *      never read here.)
 *   4. The call was answered.
 *   5. Talk time >= minTalkTimeSeconds.
 *   6. Consent — recording implies opt-in (the row was recorded).
 * Failing 4/5/6 writes `analysis_status='skipped'`; failing 1/2 (or the hold) leaves it NULL
 * (feature absent, not "we chose not to"). On pass, the profile is resolved
 * (explicit row id -> account default -> common-only), snapshotted, and the job
 * enqueued (queued vs awaiting_recording derived in-SQL from recording_url);
 * a recording already present wakes the worker immediately. A call that passes but is
 * under `minAnalysisTalkTimeSeconds` is enqueued for its transcript only: the runner skips
 * its analysis (`ANALYSIS_TOO_SHORT`), and the talking style gate is not run for it.
 *
 * Then the talking style gate (`talking-style-gate.ts`, docs/talking-style.md TS22, TS25): with
 * `agency_talking_style_enabled` on for the tenant, a dialler or soft-phone call taken into the
 * tenant's sample and under its spread daily cap adds `style_rubric_version` to the snapshot, and
 * every decision is written to `agency_call_style`. With the flag off (or its store unreadable)
 * nothing is written and the enqueue is exactly what it was before (a unit test holds it). The gate
 * never costs a call its analysis: a gate that throws is "no style", logged and counted
 * (`gate_error`). A taken place the enqueued job does not carry (no job, or a job already there
 * without the checklist) is given back.
 *
 * `agency_call_analysis` is the ONLY agency off switch: it is per tenant and per
 * account, turned off by a super-admin override, and is not self-service.
 * `agency_campaigns.analysis_profile_id` is NOT an opt-in: NULL is the ordinary case
 * and resolves to the account default.
 */
import { config } from '../config/index.js';
import { createChildLogger } from '@magick-agency/observability';
import { analysisFlagFor, webrtcCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { callAnalysisProfileRepository } from '@magick-agency/db/repositories/call-analysis-profile.repository';
import { dialerAnalysisJobRepository } from '@magick-agency/db/repositories/dialer-analysis-job.repository';
import { FLAGS, getFeatureFlagService } from '../feature-flags/index.js';
import { createTranscriber } from '../transcription/index.js';
import { getDialerAnalysisWorker } from '../core/dialer-analysis-worker-handle.js';
import type { BridgeAnalysisHooks, BridgeCallFinalizedFacts } from '../seams/bridge-analysis-hooks.js';
import { getTenantAccessGate } from '../seams/tenant-access-gate.js';
import { agencyCallStyleRepository } from '../db/repositories/agency.repository.js';
import { isTranscriptOnly } from '../config/blocks/analysis.js';
import { decideTalkingStyle, type StyleGateDecision, type StyleGateDeps } from './talking-style-gate.js';
import { giveStylePlaceBack } from './style-writer.js';
import { agencyStyleCallsTotal } from '@magick-agency/observability/metrics/analysis';

const log = createChildLogger({ component: 'bridge-analysis-hooks' });

/** The talking style gate's production dependencies. */
const styleGateDeps: StyleGateDeps = {
  async flags(tenantId) {
    const flags = await getFeatureFlagService().strictSnapshot({ tenantId });
    return {
      enabled: flags.isEnabled(FLAGS.agency_talking_style_enabled),
      samplePercent: flags.getValue(FLAGS.agency_talking_style_sample_percent),
      dailyCap: flags.getValue(FLAGS.agency_talking_style_daily_cap),
    };
  },
  subject: (callId) => agencyCallStyleRepository.findSubject(callId),
  decide: (subject, talk, status) => agencyCallStyleRepository.decide(subject, talk, status),
  takeOrCap: (subject, talk, cap) => agencyCallStyleRepository.takeOrCap(subject, talk, cap),
  minTalkSeconds: () => config.talkingStyle.minTalkSeconds,
  now: () => new Date(),
  flagsUnreadable: (err, tenantId) => log.warn({ err, tenantId }, 'Talking style flags could not be read; the call is not read for talking style'),
};

async function maybeEnqueueAnalysis(facts: BridgeCallFinalizedFacts): Promise<void> {
  const callId = facts.callId;

  // ── Gate 1: feature configured. Constructing a transcriber is the cheap proof
  //    the module can actually run (right keys, enabled). NULL analysis_status. ──
  if (!config.dialerAnalysis?.enabled) return;
  if (!createTranscriber(config)) return;

  const { tenantId, accountId } = facts;

  // ── The tenant's account on hold (docs/tenant-access.md TA10): no new analysis, and so no
  //    talking style reading (it rides this enqueue). NULL analysis_status, as gates 1/2: not a
  //    verdict on the call. Jobs already queued are untouched. Through the seam; an in-memory
  //    read, so ahead of the flag's awaited one. ──
  if (!getTenantAccessGate().allowsBackground(tenantId)) {
    log.debug({ callId, tenantId }, 'analysis skipped: account on hold');
    return;
  }

  // ── Gate 2: tenant/account flag. NULL when off (feature absent). ──
  // Through `analysisFlagFor` rather than a literal here, so this gate and the
  // request-time checks cannot disagree about which flag owns a product.
  const analysisFlag = analysisFlagFor('agency');
  const flagOn = await getFeatureFlagService().isEnabled(analysisFlag, { tenantId, accountId });
  if (!flagOn) return;

  // Load the persisted row: it carries the answer anchor, recording_url, and the
  // immutable analysis_profile_id / analysis_language set at intake.
  const call = await webrtcCallRepository.findById(callId);
  if (!call) return;

  // ── Gates 4/5/6: eligibility. Failing any of these is a deliberate skip. ──────
  const talkTime = facts.talkTimeSeconds;
  const skipReason =
    facts.answeredAt == null
      ? 'not_answered'
      : talkTime < config.dialerAnalysis.minTalkTimeSeconds
        ? 'too_short'
        : // Consent: recording implies opt-in. No recording requested ⇒ no consent.
          !call.recording_requested
          ? 'no_consent'
          : null;

  if (skipReason) {
    await webrtcCallRepository.update(callId, { analysis_status: 'skipped' }).catch((err) =>
      log.warn({ err, callId, skipReason }, 'Failed to mark call analysis skipped'));
    log.info(
      { callId, skipReason, talkTime, product: 'agency' },
      'Call analysis skipped',
    );
    return;
  }

  // ── Resolve + snapshot the profile: explicit id → account default → none. ─
  let profile = null;
  if (call.analysis_profile_id) {
    profile = await callAnalysisProfileRepository.findById(call.analysis_profile_id);
    // The owner is checked here, not only by `preflightAnalysisProfile` on campaign
    // writes, so a row of another tenant or account can never be snapshotted into this
    // call's job whatever wrote the id; it is treated as an id that no longer resolves
    // (→ the account default). Not `findByIdScoped`: that one reads ACTIVE versions
    // only, and a campaign's pinned profile can be a retired version (copy-on-write),
    // which is snapshotted as-is.
    if (profile && (profile.tenant_id !== tenantId || profile.account_id !== accountId)) {
      log.warn(
        { callId, profileId: call.analysis_profile_id },
        'Stamped analysis profile belongs to another tenant/account — ignored',
      );
      profile = null;
    }
  }
  if (!profile) {
    profile = await callAnalysisProfileRepository.findDefault(tenantId, accountId);
  }

  const baseSnapshot = profile
    ? {
        context: profile.context,
        custom_dimensions: profile.custom_dimensions ?? [],
        language_hint: profile.language_hint,
      }
    : { custom_dimensions: [] };

  // ── Talking style (TS22): only a call taken into the tenant's sample carries the checklist. ──
  // The gate never costs the call its analysis: any throw there is "no style" (`guardedStyleGate`).
  // A call under DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS is transcribed but never analysed
  // (the runner skips it), so it is not read for talking style either: no style row, no place
  // taken from the daily cap. Unset, the gate runs as before.
  const style = isTranscriptOnly(config.dialerAnalysis, talkTime)
    ? NO_STYLE
    : await guardedStyleGate({ callId, tenantId, talkTimeSeconds: talkTime });
  const snapshot = style.rubricVersion === null
    ? baseSnapshot
    : { ...baseSnapshot, style_rubric_version: style.rubricVersion };

  let job;
  try {
    job = await dialerAnalysisJobRepository.enqueueFromCall({
      call_id: callId,
      profile_id: profile?.id ?? null,
      profile_snapshot: snapshot,
      // Per-call language override wins over the profile's hint.
      analysis_language: call.analysis_language ?? profile?.language_hint ?? null,
    });
  } catch (err) {
    if (style.status === 'queued') await giveUnenqueuedStylePlaceBack(callId);
    throw err;
  }
  // A taken place the job does not carry would wait for a reading that never comes: no job (the
  // call row went), or a job that was already there without the checklist (a duplicate finalisation
  // after an enqueue that crashed between its job and its style row) is given back.
  if (style.status === 'queued' && (job?.profile_snapshot?.style_rubric_version ?? null) === null) await giveUnenqueuedStylePlaceBack(callId);

  log.info({ callId, jobId: job?.id, status: job?.status, profileId: profile?.id ?? null }, 'Dialer analysis enqueued');

  // If the recording already landed (webhook won the race), the job is `queued` —
  // wake the worker so it runs now instead of waiting for the next poll.
  if (job && job.status === 'queued') {
    getDialerAnalysisWorker()?.wake();
  }
}

/**
 * The talking style gate, guarded: whatever it throws (the subject read, the cap's transaction, a
 * write), the call is enqueued as if talking style were off, the error is logged and counted
 * (`agency_style_calls_total{status="gate_error"}`). The analysis the supervisor relies on is never
 * lost to the new part.
 */
async function guardedStyleGate(facts: { callId: string; tenantId: string; talkTimeSeconds: number }): Promise<StyleGateDecision> {
  try {
    return await decideTalkingStyle(facts, styleGateDeps);
  } catch (err) {
    log.warn({ err, callId: facts.callId, tenantId: facts.tenantId }, 'Talking style gate failed; the call is analysed without the checklist');
    agencyStyleCallsTotal.inc({ status: 'gate_error' });
    return NO_STYLE;
  }
}

const NO_STYLE: StyleGateDecision = Object.freeze({ status: null, rubricVersion: null });

/** A taken place the enqueued job does not carry, given back (logged, never thrown). */
const giveUnenqueuedStylePlaceBack = (callId: string): Promise<void> =>
  giveStylePlaceBack(callId, 'Failed to give back a talking style place whose analysis was not enqueued');

/**
 * A recording URL landed (VoiceLink late-terminal path with no live session):
 * promote a waiting dialer-analysis job → queued and wake the worker. Guarded so
 * a duplicate is a no-op. No-op when dialer analysis is unconfigured.
 */
async function notifyDialerAnalysisRecordingReady(callId: string, late: boolean): Promise<void> {
  if (!config.dialerAnalysis?.enabled) return;
  try {
    const settle = config.dialerAnalysis.settleSeconds;
    const promoted = await dialerAnalysisJobRepository.markRecordingReady(callId, settle)
      ?? (late ? await dialerAnalysisJobRepository.requeueExpiredForRecording(callId, settle) : null);
    if (promoted) getDialerAnalysisWorker()?.wake();
  } catch (err) {
    log.warn({ err, callId }, 'Failed to notify dialer analysis of VoiceLink recording readiness');
  }
}

export function createBridgeAnalysisHooks(): BridgeAnalysisHooks {
  return {
    async onCallFinalized(facts) {
      try {
        await maybeEnqueueAnalysis(facts);
      } catch (err) {
        log.error({ err, callId: facts.callId }, 'Dialer analysis enqueue failed');
      }
    },
    async onRecordingReady(callId, opts) {
      await notifyDialerAnalysisRecordingReady(callId, opts?.late === true);
    },
  };
}
