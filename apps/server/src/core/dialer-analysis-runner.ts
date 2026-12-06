/*
 * Reads and writes `agency_calls` through the shared repository. There is no
 * settlement: the job completes with no charge step (decision S6). The recording
 * fetch takes its hosts and headers from the call's carrier access
 * (`telephony/recording-access.ts`, B21): VoiceLink's host allow-list with nothing
 * attached, or a BYOC carrier's recording media hosts with the tenant's credential. The PostHog /
 * LLM-observability emitters come from `analytics/posthog.ts` and
 * `analytics/llm-observability.ts`.
 */
import { createHash } from 'node:crypto';
import type { AppConfig } from '../config/schema.js';
import { dialerAnalysisJobRepository } from '@magick-agency/db/repositories/dialer-analysis-job.repository';
import { webrtcCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { fetchRecordingBytes, type FetchedRecording } from '../transcription/recording-fetcher.js';
import {
  createRecordingAccessResolver,
  processCredentialSource,
  RecordingAccessRefusedError,
  type RecordingAccess,
  type RecordingAccessResolver,
  type RecordingCallRef,
  type TwilioServiceRecordingAccount,
} from '../telephony/recording-access.js';
import { TranscriptionError, type Transcriber, type TranscriptionResult } from '../transcription/types.js';
import type { AnalysisAudio, AnalysisOutcome, PostCallAnalysisService } from '../analysis/index.js';
import { AiError, type AiErrorKind } from '../ai/index.js';
import type { AnalyticsConfig } from '@magick-agency/db/models/prompt.model';
import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';
import type { ConversationEntry } from '@magick-agency/db/models/conversation-entry.model';
import type {
  DialerTranscriptEntry,
  DialerSpeakerRole,
  TranscriptMeta,
} from '@magick-agency/db/models/agency-call.model';
import type { DialerAnalysisJobRecord } from '@magick-agency/db/models/dialer-analysis-job.model';
import { auditLogger } from '../audit/audit-logger.js';
import { RECORDING_COPIES } from '../config/blocks/analysis.js';
import { UNBUDGETED_LEASE, type RecordingLease } from './recording-byte-budget.js';
import { createChildLogger } from '@magick-agency/observability';
import { Traced } from '@magick-agency/observability';
import {
  dialerAnalysisTotal,
  dialerAnalysisDurationSeconds,
  dialerTranscriptionAudioSeconds,
} from '@magick-agency/observability/metrics/analysis';
import { trackRecordingFetchFailure } from '@magick-agency/observability/metrics/voice';
import {
  trackDialerTranscription,
  trackDialerLlmAnalysis,
} from '../analytics/llm-observability.js';
import { trackDialerCallAnalyzed } from '../analytics/posthog.js';
import { STYLE_MOMENTS_MAX } from '@magick-agency/contracts/api/agency/coaching';
import { transcriptWindowStart } from '../analysis/prompt-builder.js';
import { styleReadingWriter } from '../analysis/style-writer.js';
import { agencyCallStyleRepository } from '../db/repositories/agency.repository.js';

const log = createChildLogger({ component: 'dialer-analysis-runner' });

/** The resolved (non-optional) dialer-analysis config block. */
export type DialerAnalysisConfig = NonNullable<AppConfig['dialerAnalysis']>;

/** Below this fraction of the DB-reported duration, a fetched recording is treated as truncated. */
const AUDIO_SHORTFALL_RATIO = 0.8;
/**
 * Transcriptions of the same bytes that must come back short before those bytes are no
 * longer transcribed (decision TR1). "Short" is judged from the transcript's own
 * timestamps, which a transcriber can get wrong on complete audio (an early stop,
 * squeezed timestamps), so identical audio gets one more transcription before it is
 * taken as truly truncated.
 */
const SHORT_TRANSCRIPTIONS_BEFORE_SKIP = 2;
/** Base backoff (s) for a retryable transcribe/analyze failure — doubled per attempt, capped. */
const RETRY_BACKOFF_BASE_SECONDS = 30;
const RETRY_BACKOFF_CAP_SECONDS = 1800;
/** Rate-limit backoff base (s) — longer, jittered, and does NOT consume an attempt. */
const RATE_LIMIT_BACKOFF_BASE_SECONDS = 60;
/**
 * The skip code of a call transcribed but not analysed, its talk time under
 * `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS` (the job's `error_code`).
 */
export const ANALYSIS_TOO_SHORT = 'ANALYSIS_TOO_SHORT';
/**
 * AI-layer error kinds a later attempt cannot fix: the job fails at once. A refusal or a
 * truncated answer comes back the same for the same transcript and settings (and has already
 * been through the fallback provider, when one is configured).
 */
const PERMANENT_AI_ERRORS: ReadonlySet<AiErrorKind> = new Set([
  'unsupported_input', 'unsupported_operation', 'invalid_config', 'refused', 'output_truncated',
]);

/** Internal control-flow signal: another replica/recovery generation owns the job. */
class StaleAnalysisClaimError extends Error {
  /** `utils/retry.ts` must not ask again for a run that lost its claim. */
  readonly nonRetryable = true;
  constructor(jobId: string, generation: number) {
    super(`Dialer analysis claim was fenced out (job=${jobId}, generation=${generation})`);
    this.name = 'StaleAnalysisClaimError';
  }
}

/**
 * How a run ended, for the worker's slot pool and rate-limit breaker:
 * `completed` and `skipped` are terminal successes, `failed` terminal, `retry` requeued
 * with backoff (an attempt used), `rate_limited` requeued without using one, and
 * `abandoned` means the claim was fenced out (another generation owns the job).
 */
export type DialerAnalysisOutcome = 'completed' | 'skipped' | 'failed' | 'retry' | 'rate_limited' | 'abandoned';

/** Per-run context the worker hands each job. Both optional, so a bare `run(job)` still works. */
export interface DialerAnalysisRunContext {
  /**
   * This slot's hold on the recording byte budget, taken by the worker for the worst
   * case before the claim. The runner shrinks it to what it really holds and grows it
   * back before a re-fetch; the worker releases it when the run ends.
   */
  lease?: RecordingLease;
  /**
   * Called when a vendor rate-limits this run, with what the vendor said; returns the
   * seconds the worker will not claim for (the shared breaker's pause). The job is
   * requeued no earlier than that.
   */
  onRateLimited?: (cause: RateLimitCause) => number;
}

export interface DialerAnalysisRunnerDeps {
  transcriber: Transcriber;
  analysisService: PostCallAnalysisService;
  config: DialerAnalysisConfig;
  /**
   * VoiceLink recording hosts the fetch may touch (`voicelinkRecording.allowedHosts`).
   * Omitted = empty = every fetch is refused (fail closed).
   */
  recordingHosts?: readonly string[];
  /** Hosts a Plivo recording's redirect may go to (`plivoRecording.redirectHosts`, RC4). Omitted: none. */
  plivoRedirectHosts?: readonly string[];
  /** The service's own Twilio account (`telephony.twilio`), or null/omitted when unset (docs/twilio.md TW3). */
  twilioService?: TwilioServiceRecordingAccount | null;
  /** Hosts a Twilio recording's redirect may go to (`twilioRecording.redirectHosts`). Omitted: none. */
  twilioRedirectHosts?: readonly string[];
  /**
   * How a call's recording is fetched (hosts, headers). Omitted = the carrier table
   * of `telephony/recording-access.ts` over `recordingHosts` and this process's
   * credential service (reached lazily, on the first BYOC recording).
   */
  resolveRecordingAccess?: RecordingAccessResolver;
  /** The most talking style moments stored per call (`config.talkingStyle.maxMoments`); default `STYLE_MOMENTS_MAX`. */
  styleMaxMoments?: number;
}

/**
 * Runs one dialer-analysis job end-to-end: fetch the recording, transcribe it,
 * persist the transcript, analyse it, and complete both tables in one transaction.
 * Every step is generation-fenced via
 * the repository primitives, so a resurrected original runner can't stomp a recovered
 * run's output.
 *
 * `run` **never throws** — the whole body is a try/catch. On error it classifies
 * retryable vs not, applies exponential backoff via the repo's requeue helpers, and
 * only marks the job `failed` when attempts are exhausted or the error is permanent.
 * That containment is what lets the worker's slots run side by side without one
 * failure taking down another. It returns a {@link DialerAnalysisOutcome}.
 */
export class DialerAnalysisRunner {
  private readonly transcriber: Transcriber;
  private readonly analysisService: PostCallAnalysisService;
  private readonly cfg: DialerAnalysisConfig;
  private readonly resolveRecordingAccess: RecordingAccessResolver;
  /** The most cited lines stored per call (config `talkingStyle.maxMoments`). */
  private readonly styleMaxMoments: number;

  constructor(deps: DialerAnalysisRunnerDeps) {
    this.transcriber = deps.transcriber;
    this.analysisService = deps.analysisService;
    this.cfg = deps.config;
    this.styleMaxMoments = deps.styleMaxMoments ?? STYLE_MOMENTS_MAX;
    this.resolveRecordingAccess = deps.resolveRecordingAccess ?? createRecordingAccessResolver({
      voicelinkHosts: deps.recordingHosts ?? [],
      ...(deps.plivoRedirectHosts ? { plivoRedirectHosts: deps.plivoRedirectHosts } : {}),
      ...(deps.twilioService ? { twilioService: deps.twilioService } : {}),
      ...(deps.twilioRedirectHosts ? { twilioRedirectHosts: deps.twilioRedirectHosts } : {}),
      credentials: processCredentialSource,
    });
  }

  /**
   * Fetch a call's recording on its carrier's access, resolved afresh for every fetch so
   * a credential revoked between attempts ends the next one (B21). A refused access is a
   * non-retryable failure, except a keyring fault an operator can fix.
   */
  private async fetchRecording(call: RecordingCallRef, recordingUrl: string): Promise<FetchedRecording> {
    let access: RecordingAccess;
    try {
      access = await this.resolveRecordingAccess(call);
    } catch (err) {
      if (err instanceof RecordingAccessRefusedError) {
        trackRecordingFetchFailure(call.provider, 'analysis', 'access_refused');
        log.warn({
          provider: err.provider, credentialId: err.credentialId, reason: 'access_refused', refusal: err.reason,
          credentialKind: err.credentialKind,
        }, 'Recording access refused; not fetching');
        throw new TranscriptionError('TRANSCRIPTION_FAILED', err.message, !err.permanent);
      }
      // Not a refusal: the credential store or the database failed. Counted as the playback
      // proxy counts it (RC3); the run's own handling then retries or fails the job.
      trackRecordingFetchFailure(call.provider, 'analysis', 'access_error');
      log.warn({ err, provider: call.provider, reason: 'access_error' }, 'Error resolving recording access; not fetching');
      throw err;
    }
    return fetchRecordingBytes(recordingUrl, {
      maxBytes: this.cfg.maxRecordingBytes,
      timeoutMs: this.cfg.transcribeTimeoutMs,
      allowedHosts: access.allowedHosts,
      ...(Object.keys(access.headers).length > 0 ? { headers: access.headers } : {}),
      ...(access.exactHosts ? { exactHosts: true } : {}),
      ...(access.redirectHosts ? { redirectHosts: access.redirectHosts } : {}),
      ...(access.urlAllowed ? { urlAllowed: access.urlAllowed } : {}),
      provider: call.provider,
    });
  }

  /** The active transcriber's provider. */
  get transcriberProvider(): 'gemini' | 'sarvam' {
    return this.transcriber.provider;
  }

  @Traced('dialer_analysis.run', {
    attrs: (job: DialerAnalysisJobRecord) => ({
      'call.id': job.call_id,
      'analysis.job_id': job.id,
    }),
  })
  async run(job: DialerAnalysisJobRecord, ctx: DialerAnalysisRunContext = {}): Promise<DialerAnalysisOutcome> {
    const span = Traced.getSpan(this);
    const lease = ctx.lease ?? UNBUDGETED_LEASE;
    span?.setAttribute('analysis.transcriber', this.transcriber.provider);
    const { id: jobId, call_id: callId, tenant_id: tenantId, account_id: accountId, claim_generation: generation } = job;

    try {
      // ── 1. Load the call row. ──────────────────────────────────────────────
      const call = await webrtcCallRepository.findById(callId);
      if (!call) {
        await dialerAnalysisJobRepository.markSkipped(jobId, callId, generation, 'CALL_NOT_FOUND', 'call row missing');
        this.countTerminal(tenantId, 'skipped');
        return 'skipped';
      }
      // Already analysed (a duplicate/reprocessed job) or erased — nothing to do.
      if (call.analysis_status === 'completed' || call.analysis_status === 'deleted') {
        await dialerAnalysisJobRepository.markSkipped(jobId, callId, generation, 'ALREADY_ANALYSED', `analysis_status=${call.analysis_status}`);
        this.countTerminal(tenantId, 'skipped');
        return 'skipped';
      }
      if (!call.recording_url) {
        await dialerAnalysisJobRepository.markSkipped(jobId, callId, generation, 'NO_RECORDING', 'call has no recording_url');
        this.countTerminal(tenantId, 'skipped');
        return 'skipped';
      }

      // ── 2. analyticsConfig from the SNAPSHOT (never a live profile lookup). ─
      const snapshot = job.profile_snapshot;
      const analyticsConfig: AnalyticsConfig = { custom_dimensions: snapshot?.custom_dimensions ?? [] };
      const context = snapshot?.context ?? null;

      // Duration the carrier/DB reports — the transcription window plan + cross-check.
      const recordingDurationSeconds = call.recording_duration_seconds ?? call.talk_time_seconds ?? undefined;

      let entries: DialerTranscriptEntry[];
      let transcriberProvider: 'gemini' | 'sarvam';
      let transcriberModel: string;
      let transcriberDurationSeconds: number;
      /** The transcript's detected language and whether diarisation failed (the talking style reading reads both). */
      let detectedLanguage: string | null;
      let diarizationFailed: boolean;
      let analysisAudio: AnalysisAudio | undefined;

      // ── 3. RESUME: a prior attempt transcribed but analysis failed. Skip 4–7. ──
      const resumed = (call.conversation_log?.length ?? 0) > 0;
      if (resumed) {
        entries = call.conversation_log!;
        transcriberProvider = call.transcript_meta?.provider ?? this.transcriber.provider;
        transcriberModel = call.transcript_meta?.model ?? 'unknown';
        transcriberDurationSeconds = call.transcript_meta?.duration_seconds ?? recordingDurationSeconds ?? 0;
        detectedLanguage = call.transcript_meta?.detected_language ?? null;
        diarizationFailed = call.transcript_meta?.diarization_failed === true;
        log.info({ callId, jobId, turns: entries.length }, 'Resuming dialer analysis from persisted transcript');
        // No recording bytes on this path unless the analysis fetches them (below).
        if (!this.analysisService.needsAudio) lease.shrinkTo(0);
      } else {
        // ── 4-6. Fetch + transcribe, with bounded in-attempt retries for the
        //   pre-finalization race (a URL served before the carrier finalized the
        //   recording returns TRUNCATED audio). The settle delay covers the common
        //   case; these retries cover the tail without burning a job attempt.
        const transcribeStart = Date.now();
        const { result, audio } = await this.fetchAndTranscribe({
          callId, jobId, generation, call,
          recordingUrl: call.recording_url,
          recordingDurationSeconds: recordingDurationSeconds ?? null,
          languageHint: job.analysis_language ?? snapshot?.language_hint ?? undefined,
          previouslyTruncated: truncatedAudioOf(job),
        }, lease);

        // Empty transcript ⇒ a silent / hold-music recording: a legitimate no-op.
        // Skip (do NOT retry) rather than fail.
        if (result.entries.length === 0) {
          await dialerAnalysisJobRepository.markSkipped(jobId, callId, generation, 'TRANSCRIPTION_EMPTY', 'transcript was empty (silent/hold-music recording)');
          this.countTerminal(tenantId, 'skipped');
          return 'skipped';
        }

        entries = result.entries;
        // Held only when the analysis needs the recording; otherwise released here.
        if (this.analysisService.needsAudio) analysisAudio = audio;
        else lease.shrinkTo(0);
        transcriberProvider = this.transcriber.provider;
        transcriberModel = result.model;
        transcriberDurationSeconds = result.durationSeconds;
        detectedLanguage = result.detectedLanguage ?? null;
        diarizationFailed = result.diarizationFailed === true;

        // ── 7. Persist the transcript BEFORE analysis (fenced). A transcript is
        //       valuable on its own; a later analysis failure then resumes cheaply. ─
        const transcriptMeta: TranscriptMeta = {
          provider: this.transcriber.provider,
          model: result.model,
          detected_language: result.detectedLanguage,
          duration_seconds: result.durationSeconds,
          turn_count: result.entries.length,
          latency_ms: Date.now() - transcribeStart,
          transcribed_at: new Date().toISOString(),
          source_url: call.recording_url, // the URL this job actually consumed.
          diarization_failed: result.diarizationFailed,
        };
        const persisted = await dialerAnalysisJobRepository.persistTranscript(jobId, callId, generation, {
          conversation_log: result.entries,
          transcript_meta: transcriptMeta,
        });
        if (!persisted) {
          // Fence rejected — a recovered run owns this job now. Abandon quietly.
          log.warn({ callId, jobId, generation }, 'Transcript persist fenced out (stale claim generation); abandoning run');
          return 'abandoned';
        }

        // Cost-proxy metric — audio actually transcribed.
        dialerTranscriptionAudioSeconds.observe({ transcriber: this.transcriber.provider }, result.durationSeconds);
        // LLM-observability span for the transcription call (metrics-only).
        trackDialerTranscription({
          callId, tenantId, accountId,
          provider: this.transcriber.provider,
          model: result.model,
          latencyMs: transcriptMeta.latency_ms,
          audioSeconds: result.durationSeconds,
        });
      }

      span?.setAttribute('analysis.turns', entries.length);

      // ── 7b. Transcript only: under DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS the call keeps
      //        its transcript and is not analysed. A terminal skip like the others (the call row
      //        reads `skipped`, the transcript stays on it); never a failure, never retried. The
      //        transcription was paid for, so its audio seconds are recorded on the job as a
      //        completion records them: the usage counts meter it. ─
      const minAnalysisTalk = this.cfg.minAnalysisTalkTimeSeconds;
      const talkTime = call.talk_time_seconds;
      if (minAnalysisTalk !== undefined && talkTime != null && talkTime < minAnalysisTalk) {
        const audioSeconds = billableAudioSeconds(recordingDurationSeconds, transcriberDurationSeconds);
        span?.setAttribute('analysis.audio_seconds', audioSeconds);
        const skipped = await dialerAnalysisJobRepository.markSkipped(
          jobId, callId, generation, ANALYSIS_TOO_SHORT,
          `talk time ${talkTime}s is under the analysis threshold of ${minAnalysisTalk}s; transcribed, not analysed`,
          { analysisAudioSeconds: audioSeconds },
        );
        if (!skipped) {
          log.warn({ callId, jobId, generation }, 'markSkipped fenced out (stale claim generation); abandoning run');
          return 'abandoned';
        }
        this.countTerminal(tenantId, 'skipped');
        // A job enqueued with the talking style checklist before the threshold covered its call (the
        // setting was set or raised since) holds a taken place that no reading will fill: given back,
        // as the enqueue gives back a place its job does not carry. Best effort: a failure leaves the
        // row `queued`, which coverage counts `unreadable` (docs/talking-style.md §10, row a).
        if (snapshot?.style_rubric_version != null) await giveStylePlaceBack(callId);
        log.info(
          {
            callId, jobId, talkTimeSeconds: talkTime, minAnalysisTalkTimeSeconds: minAnalysisTalk,
            turns: entries.length, audioSeconds,
          },
          'Dialer call transcribed; analysis skipped (talk time under the analysis threshold)',
        );
        return 'skipped';
      }

      // ── 8. transcribing → analyzing (fenced). ────────────────────────────────
      const marked = await dialerAnalysisJobRepository.markAnalyzing(jobId, generation);
      if (!marked) {
        log.warn({ callId, jobId, generation }, 'markAnalyzing fenced out (stale claim generation); abandoning run');
        return 'abandoned';
      }
      await this.assertClaimActive(jobId, generation);

      // ── 9. Analyse (shared, call-type-agnostic service). Context from snapshot. ─
      // Audio input: a resumed run has the transcript but not the bytes, so it
      // fetches the recording again (same host allow-list and size cap), from the
      // URL that transcript was made from.
      if (this.analysisService.needsAudio && !analysisAudio) {
        const fetched = await this.fetchRecording(call, call.transcript_meta?.source_url ?? call.recording_url);
        lease.shrinkTo(fetched.bytes.length * RECORDING_COPIES);
        analysisAudio = { bytes: fetched.bytes, mimeType: fetched.mimeType };
        await this.assertClaimActive(jobId, generation);
      }
      const analyzeStart = Date.now();
      // The talking style checklist rides on the same request when the job was taken into the
      // tenant's sample at enqueue (TS22); the snapshot says so, the flag is not read again (TS27).
      const styleRubricVersion = snapshot?.style_rubric_version ?? null;
      const analysisEntries = toAnalysisEntries(entries);
      const analyzeOpts = {
        context,
        ...(analysisAudio ? { audio: analysisAudio } : {}),
        // An audio analysis can outlast the stale-claim threshold; keep the claim live.
        heartbeat: () => this.assertClaimActive(jobId, generation),
      };
      // Without a checklist the request is exactly the one made before talking style existed.
      const { result: analysis, style }: AnalysisOutcome = styleRubricVersion === null
        ? { result: await this.analysisService.analyze(callId, analysisEntries, analyticsConfig, analyzeOpts), style: null }
        : await this.analysisService.analyzeCall(callId, analysisEntries, analyticsConfig, { ...analyzeOpts, styleRubricVersion });
      this.observeStage('analyze', (Date.now() - analyzeStart) / 1000);

      // ── 10. Complete BOTH tables in one transaction, fenced; the style reading in it. ──
      const analysisAudioSeconds = billableAudioSeconds(recordingDurationSeconds, transcriberDurationSeconds);
      span?.setAttribute('analysis.audio_seconds', analysisAudioSeconds);
      const styleWrite = style === null ? null : styleReadingWriter({
        callId,
        // The job's checklist version, the one the model was asked with (TS34), not this build's.
        rubricVersion: style.version,
        raw: style.raw,
        entries,
        windowStart: transcriptWindowStart(analysisEntries, this.analysisService.maxTurns),
        detectedLanguage,
        diarizationFailed,
        analysis,
        maxMoments: this.styleMaxMoments,
      });
      const completion = { call_analysis: analysis, analysis_audio_seconds: analysisAudioSeconds };
      const completed = styleWrite === null
        ? await dialerAnalysisJobRepository.completeWithAnalysis(jobId, callId, generation, completion)
        : await dialerAnalysisJobRepository.completeWithAnalysis(jobId, callId, generation, completion, { alongside: styleWrite.write });
      styleWrite?.count(completed);
      if (!completed) {
        log.warn({ callId, jobId, generation }, 'completeWithAnalysis fenced out (stale claim generation); abandoning run');
        return 'abandoned';
      }

      // ── 11. Metrics · PostHog · audit. ───────────────────────────────────────
      this.countTerminal(tenantId, 'completed');
      trackDialerCallAnalyzed({
        callId, tenantId, accountId,
        transcriber: transcriberProvider,
        provider: call.provider,
        audioSeconds: analysisAudioSeconds,
        turnCount: entries.length,
        diarizationFailed: call.transcript_meta?.diarization_failed,
        analysisProfileId: job.profile_id,
        analysis,
      });
      trackDialerLlmAnalysis({ callId, tenantId, accountId, analysis });
      auditLogger.log({
        callId, tenantId, accountId,
        eventType: 'dialer_call.analysis.completed',
        eventCategory: 'ai',
        severity: 'info',
        eventData: {
          transcriber: transcriberProvider,
          model: transcriberModel,
          audio_seconds: analysisAudioSeconds,
          turns: entries.length,
          sentiment: analysis.common.overall_sentiment.label,
        },
      });

      log.info({ callId, jobId, audioSeconds: analysisAudioSeconds, turns: entries.length }, 'Dialer analysis completed');
      return 'completed';
    } catch (err) {
      if (err instanceof StaleAnalysisClaimError) {
        // Recovery or graceful shutdown already transferred ownership. Do not
        // requeue/fail/count this stale run; its successor owns the lifecycle.
        log.warn({ callId, jobId, generation }, 'Dialer analysis claim fenced out; abandoning stale run');
        return 'abandoned';
      }
      return await this.handleError(job, err, ctx.onRateLimited).catch((handlerErr): DialerAnalysisOutcome => {
        // Even the failure-handling must not throw out of run().
        log.error({ err: handlerErr, callId, jobId }, 'Dialer analysis error-handler failed');
        // Whatever state the row is in, the stale-claim sweep recovers it.
        return 'retry';
      });
    }
  }

  /**
   * Fetch the recording and transcribe it, retrying in-attempt on a truncated
   * fetch (the pre-finalization race).
   *
   * A carrier can hand us a `recording_url` a moment before the file is finalized;
   * fetching then returns SHORT audio, which would otherwise be transcribed and
   * analysed as if it were the whole call — a silently wrong summary. The settle
   * delay handles the common case, and these bounded retries handle the tail.
   *
   * They deliberately do NOT consume a job attempt: a carrier finalizing a few
   * seconds late is not a failure of the job, and burning the `maxAttempts` budget
   * on it would push genuinely-retryable work into terminal `failed`. A retryable
   * error that survives the loop is rethrown and handled normally.
   *
   * A transcription is paid for (decision TR1): bytes already found short twice, in this
   * attempt or a previous `AUDIO_TOO_SHORT` one (`previouslyTruncated`), are not
   * transcribed again and count as still truncated; identical audio found short once is
   * transcribed once more, and different audio always is.
   *
   * Every truncation is logged at WARN with the coverage ratio so a systematically
   * late-finalizing carrier is identifiable in Loki (`grep dialer-analysis-runner`
   * + `recordingTruncated`) rather than showing up as mysteriously short summaries;
   * every transcription skipped is logged at INFO with `transcriptionSkipped`.
   */
  private async fetchAndTranscribe(ctx: {
    callId: string;
    jobId: string;
    generation: number;
    /** The call row's carrier fields: they decide the fetch's hosts and headers. */
    call: RecordingCallRef;
    recordingUrl: string;
    recordingDurationSeconds: number | null;
    languageHint: string | undefined;
    /** The audio the job's previous attempt transcribed and found truncated, when it ended so. */
    previouslyTruncated: TruncatedAudio | null;
  }, lease: RecordingLease): Promise<{ result: TranscriptionResult; audio: AnalysisAudio }> {
    const {
      callId, jobId, generation, recordingUrl,
      recordingDurationSeconds, languageHint, previouslyTruncated,
    } = ctx;
    // `?? 0` so a config object without the knob still fetches once (never zero times).
    const maxRetries = this.cfg.recordingFetchRetries ?? 0;
    const retryDelaySeconds = this.cfg.recordingFetchRetryDelaySeconds ?? 15;
    // No positive duration (`0`) finds nothing short, so nothing is ever found truncated.
    const expectedSeconds = recordingDurationSeconds ?? 0;
    const isShort = (covered: number): boolean =>
      expectedSeconds > 0 && covered < expectedSeconds * AUDIO_SHORTFALL_RATIO;
    // The last audio transcribed and found truncated, with how many of its transcriptions
    // came back short. The previous attempt's counts only while it would still be short
    // against the call's duration as it reads now.
    let lastTruncated: TruncatedAudio | null =
      previouslyTruncated && isShort(previouslyTruncated.coveredSeconds) ? previouslyTruncated : null;
    let transcriptions = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        // Doubling delay — give the carrier time to finalize before re-fetching.
        const delayMs = retryDelaySeconds * 1000 * 2 ** (attempt - 1);
        log.warn({
          callId, jobId, attempt, maxRetries, delayMs,
          coveredSeconds: lastTruncated?.coveredSeconds,
          expectedSeconds: lastTruncated ? recordingDurationSeconds : undefined,
          recordingTruncated: lastTruncated != null,
          shortTranscriptions: lastTruncated?.shortCount,
        }, 'Re-fetching dialer recording (previous fetch failed or was truncated)');
        await sleep(delayMs);
        // The last fetch shrank the lease to its size; a re-fetch can be longer (the
        // last one was likely truncated), so take the worst case again first.
        await lease.growTo(this.cfg.maxRecordingBytes * RECORDING_COPIES);
        await this.assertClaimActive(jobId, generation);
      }

      const fetchStart = Date.now();
      const fetched = await this.fetchRecording(ctx.call, recordingUrl);
      this.observeStage('fetch', (Date.now() - fetchStart) / 1000);
      // Hold what this recording really takes rather than the worst case.
      lease.shrinkTo(fetched.bytes.length * RECORDING_COPIES);

      await this.assertClaimActive(jobId, generation);

      // These bytes are the audio last found truncated (a re-fetch the carrier did not change).
      const sameAsTruncated = sameTruncatedAudio(lastTruncated, fetched.bytes);
      const skipped = skipsTranscription(sameAsTruncated);
      if (skipped) {
        log.info({
          callId, jobId, attempt, maxRetries,
          recordingBytes: sameAsTruncated.bytes,
          recordingSha256: sameAsTruncated.sha256,
          coveredSeconds: sameAsTruncated.coveredSeconds,
          expectedSeconds: recordingDurationSeconds,
          shortTranscriptions: sameAsTruncated.shortCount,
          // Nothing transcribed yet: still the previous attempt's audio.
          sincePreviousAttempt: transcriptions === 0,
          recordingTruncated: true,
          transcriptionSkipped: true,
        }, 'Skipped transcribing a dialer recording identical to audio already found truncated');
        lastTruncated = sameAsTruncated; // the same object: narrows it for the exit below
      } else {
        const transcribeStart = Date.now();
        transcriptions++;
        const result: TranscriptionResult = await this.transcriber.transcribe(
          {
            audio: fetched.bytes,
            mimeType: fetched.mimeType,
            languageHint,
            // Mono carrier recording today; forward-looking — no channel map.
            channelRoles: undefined,
            expectedDurationSeconds: recordingDurationSeconds ?? undefined,
          },
          async () => {
            await this.assertClaimActive(jobId, generation);
          },
        );
        this.observeStage('transcribe', (Date.now() - transcribeStart) / 1000);

        const audio: AnalysisAudio = { bytes: fetched.bytes, mimeType: fetched.mimeType };

        // An empty transcript is a legitimate silent recording, not a truncation —
        // hand it back so the caller can `skip` it (retrying would never help).
        if (result.entries.length === 0) return { result, audio };

        // Duration cross-check: far less transcribed audio than the DB reports
        // means we very likely fetched a pre-finalization (truncated) file.
        const covered = coveredSeconds(result.entries, result.durationSeconds);
        if (!isShort(covered)) {
          if (attempt > 0 || lastTruncated) {
            log.info({
              callId, jobId, attempt, turns: result.entries.length, transcriptions,
              recordingBytes: fetched.bytes.length,
              // The same bytes as the audio found truncated: the earlier short transcript was the
              // transcriber's miss, not a truncated file (TR1).
              recordingUnchanged: sameAsTruncated != null,
              // `lastTruncated` is replaced only by a short transcript, so before this attempt's
              // second transcription it is still the one carried in from the previous attempt.
              sincePreviousAttempt: lastTruncated != null && transcriptions === 1,
            }, 'Dialer recording re-fetch succeeded');
          }
          return { result, audio };
        }
        lastTruncated = shortTranscription(fetched.bytes, sameAsTruncated, covered);
      }

      if (attempt < maxRetries) continue;
      // Retries exhausted — surface it as retryable so the job backs off and
      // tries again later (the carrier may still be finalizing).
      throw this.stillTruncated(ctx, expectedSeconds, lastTruncated, {
        maxRetries, transcriptions, unchanged: sameAsTruncated != null, skipped,
      });
    }

    // Unreachable: the loop either returns or throws.
    throw new TranscriptionError('TRANSCRIPTION_FAILED', 'recording fetch retry loop exited unexpectedly', true);
  }

  /**
   * The retryable `AUDIO_TOO_SHORT` an attempt ends with once its re-fetches are spent,
   * logged at ERROR. Its message ends with the truncated audio's fingerprint and its
   * count of short transcriptions ({@link formatTruncatedAudio}); the requeue keeps it in
   * `error_message`, so the next attempt knows how often those bytes were found short.
   */
  private stillTruncated(
    { callId, jobId }: { callId: string; jobId: string },
    expected: number,
    truncated: TruncatedAudio,
    run: { maxRetries: number; transcriptions: number; unchanged: boolean; skipped: boolean },
  ): TranscriptionError {
    const covered = truncated.coveredSeconds;
    log.error({
      callId, jobId, coveredSeconds: covered, expectedSeconds: expected,
      coverageRatio: Number((covered / expected).toFixed(2)),
      retriesUsed: run.maxRetries, recordingTruncated: true,
      // Paid transcriptions this attempt made (0 when every fetch matched the previous attempt's audio).
      transcriptions: run.transcriptions,
      recordingBytes: truncated.bytes,
      // Transcriptions of these same bytes found short, over this attempt and the ones before.
      shortTranscriptions: truncated.shortCount,
      // The last fetch returned the same bytes as audio already found truncated.
      recordingUnchanged: run.unchanged,
      // ...and was not transcribed, those bytes having been found short too often (TR1).
      transcriptionSkipped: run.skipped,
    }, 'Dialer recording still truncated after in-attempt retries');
    return new TranscriptionError(
      'AUDIO_TOO_SHORT',
      `transcribed ${covered.toFixed(0)}s of an expected ${expected}s recording after ${run.maxRetries} re-fetch(es) (likely a truncated fetch) ${formatTruncatedAudio(truncated)}`,
      true,
    );
  }

  /** Refresh liveness and abort immediately when this claim generation lost ownership. */
  private async assertClaimActive(jobId: string, generation: number): Promise<void> {
    const active = await dialerAnalysisJobRepository.heartbeat(jobId, generation);
    if (!active) throw new StaleAnalysisClaimError(jobId, generation);
  }

  /**
   * Classify the error and drive the job to the right next state, never throwing.
   *   - RATE_LIMITED, or an AI-layer `rate_limited` → requeue WITHOUT consuming an attempt.
   *   - non-retryable (incl. AI-layer input/config errors) → fail immediately.
   *   - retryable + attempts left → requeue with exponential backoff.
   *   - retryable + exhausted  → fail.
   */
  private async handleError(
    job: DialerAnalysisJobRecord,
    err: unknown,
    onRateLimited?: (cause: RateLimitCause) => number,
  ): Promise<DialerAnalysisOutcome> {
    const { id: jobId, call_id: callId, tenant_id: tenantId, claim_generation: generation, attempts } = job;
    const isTx = err instanceof TranscriptionError;
    const code = isTx ? (err as TranscriptionError).code : 'ANALYSIS_FAILED';
    const message = err instanceof Error ? err.message : String(err);

    const isAi = err instanceof AiError;

    // Rate limit: retry with a longer jittered backoff and DON'T burn an attempt.
    // `attempts` is restored on every rate-limited requeue, so this job's own backoff
    // does not grow; the worker's shared breaker does, and the job waits at least as
    // long as the breaker's pause so another process does not pick it straight back up.
    if ((isTx && (err as TranscriptionError).code === 'RATE_LIMITED') || (isAi && err.kind === 'rate_limited')) {
      const own = jitter(Math.min(RATE_LIMIT_BACKOFF_BASE_SECONDS * Math.pow(2, attempts), RETRY_BACKOFF_CAP_SECONDS));
      const cause = rateLimitCauseOf(err, isTx ? 'transcribe' : 'analyze');
      const pause = onRateLimited?.(cause) ?? 0;
      const backoff = Math.max(own, pause);
      const where = cause.vendor ? `${cause.stage}, ${cause.vendor}` : cause.stage;
      await dialerAnalysisJobRepository.requeueRateLimited(jobId, generation, backoff, `rate-limited (${where}): ${cause.vendorReason}`);
      log.warn(
        { callId, jobId, backoff, breakerPauseSeconds: pause, ...cause },
        'Dialer analysis rate-limited; requeued without consuming an attempt',
      );
      return 'rate_limited';
    }

    const retryable = isTx
      ? (err as TranscriptionError).retryable
      : !(isAi && PERMANENT_AI_ERRORS.has(err.kind));
    const attemptsExhausted = attempts >= this.cfg.maxAttempts;

    if (!retryable || attemptsExhausted) {
      await dialerAnalysisJobRepository.markFailed(jobId, callId, generation, code, message);
      this.countTerminal(tenantId, 'failed');
      auditLogger.log({
        callId, tenantId, accountId: job.account_id,
        eventType: 'dialer_call.analysis.failed',
        eventCategory: 'ai',
        severity: 'error',
        eventData: { error_code: code, error: message, attempts, retryable, exhausted: attemptsExhausted },
      });
      log.error({ callId, jobId, code, retryable, attempts }, 'Dialer analysis failed (terminal)');
      return 'failed';
    }

    const backoff = jitter(Math.min(RETRY_BACKOFF_BASE_SECONDS * Math.pow(2, attempts - 1), RETRY_BACKOFF_CAP_SECONDS));
    await dialerAnalysisJobRepository.requeueForRetry(jobId, generation, backoff, code, message);
    log.warn({ callId, jobId, code, backoff, attempts }, 'Dialer analysis failed; requeued for retry');
    return 'retry';
  }

  private observeStage(stage: 'fetch' | 'transcribe' | 'analyze', seconds: number): void {
    dialerAnalysisDurationSeconds.observe({ transcriber: this.transcriber.provider, stage }, seconds);
  }

  private countTerminal(tenantId: string, status: string): void {
    const labels = { tenant_id: tenantId, status, transcriber: this.transcriber.provider };
    dialerAnalysisTotal.inc(labels);
  }
}

/** Map dialer roles to the analysis service's assistant/user vocabulary at the boundary. */
export function toAnalysisEntries(entries: DialerTranscriptEntry[]): ConversationEntry[] {
  return entries.map((e) => ({
    role: dialerRoleToAnalysisRole(e.role),
    content: e.content,
    // The prompt builder ignores timestamp; synthesize a stable one from start_seconds.
    timestamp: e.start_seconds != null ? new Date(e.start_seconds * 1000).toISOString() : '',
    ...(e.language ? { language: e.language } : {}),
    ...(e.confidence != null ? { confidence: e.confidence } : {}),
  }));
}

function dialerRoleToAnalysisRole(role: DialerSpeakerRole): ConversationEntry['role'] {
  // agent → assistant, customer → user, unknown → user (analysis speaks assistant/user).
  return role === 'agent' ? 'assistant' : 'user';
}

/**
 * Audio transcribed and found truncated: its fingerprint (length and SHA-256), how much
 * of the call its last transcript covered, and how many transcriptions of these bytes
 * came back short.
 */
interface TruncatedAudio {
  bytes: number;
  sha256: string;
  coveredSeconds: number;
  shortCount: number;
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * `last` when `bytes` are its audio, else null. The hash (up to `maxRecordingBytes`, on
 * the event loop) runs only when the lengths match.
 */
function sameTruncatedAudio(last: TruncatedAudio | null, bytes: Buffer): TruncatedAudio | null {
  return last && last.bytes === bytes.length && last.sha256 === sha256Of(bytes) ? last : null;
}

/**
 * The same bytes as audio already found short on every transcription allowed: another
 * would pay for the same short transcript, so it is not transcribed (TR1).
 */
function skipsTranscription(same: TruncatedAudio | null): same is TruncatedAudio {
  return same != null && same.shortCount >= SHORT_TRANSCRIPTIONS_BEFORE_SKIP;
}

/** Audio whose transcript came back short: identical audio adds to its count, different audio starts one. */
function shortTranscription(bytes: Buffer, same: TruncatedAudio | null, coveredSeconds: number): TruncatedAudio {
  return same
    ? { ...same, coveredSeconds, shortCount: same.shortCount + 1 }
    : { bytes: bytes.length, sha256: sha256Of(bytes), coveredSeconds, shortCount: 1 };
}

/**
 * The truncated audio's fingerprint and count of short transcriptions, as the tail of an
 * `AUDIO_TOO_SHORT` message. The requeue keeps the message in the job's `error_message`
 * (a support field no client reads) and the next attempt reads it back with
 * {@link truncatedAudioOf}, so the fingerprint needs no column of its own.
 */
export function formatTruncatedAudio(t: TruncatedAudio): string {
  return `[recording sha256=${t.sha256} bytes=${t.bytes} covered=${Number(t.coveredSeconds.toFixed(1))}s shortCount=${t.shortCount}]`;
}

const TRUNCATED_AUDIO_TAG = /\[recording sha256=([0-9a-f]{64}) bytes=(\d+) covered=(\d+(?:\.\d+)?)s shortCount=(\d+)\]$/;

/**
 * The audio the job's previous attempt found truncated, read from the job's last error
 * when that attempt ended `AUDIO_TOO_SHORT`; otherwise null. A rate-limited requeue and a
 * manual retry replace the error, and the fingerprint with it: the next attempt then
 * transcribes whatever it fetches.
 */
export function truncatedAudioOf(job: Pick<DialerAnalysisJobRecord, 'error_code' | 'error_message'>): TruncatedAudio | null {
  if (job.error_code !== 'AUDIO_TOO_SHORT' || !job.error_message) return null;
  const m = TRUNCATED_AUDIO_TAG.exec(job.error_message);
  if (!m) return null;
  return { sha256: m[1]!, bytes: Number(m[2]), coveredSeconds: Number(m[3]), shortCount: Math.max(1, Number(m[4])) };
}

/** The actual audio span covered by the transcript — a truncation signal. */
function coveredSeconds(entries: DialerTranscriptEntry[], fallback: number): number {
  let max = 0;
  for (const e of entries) {
    const end = e.end_seconds ?? e.start_seconds ?? 0;
    if (end > max) max = end;
  }
  return max > 0 ? max : fallback;
}

/** A taken talking style place whose job will never be read, deleted (only a `queued` row). Logged, never thrown. */
async function giveStylePlaceBack(callId: string): Promise<void> {
  await agencyCallStyleRepository.release(callId).catch((err: unknown) =>
    log.warn({ err, callId }, 'Failed to give back the talking style place of a call whose analysis was skipped'));
}

/** analysis_audio_seconds = min(recording duration, transcriber-reported duration); recorded, not charged. */
function billableAudioSeconds(recordingDurationSeconds: number | undefined, transcriberDurationSeconds: number): number {
  const t = Math.max(0, Math.round(transcriberDurationSeconds));
  if (recordingDurationSeconds == null || recordingDurationSeconds <= 0) return t;
  return Math.min(Math.round(recordingDurationSeconds), t);
}

/** ±20 % jitter so many retries don't align into a thundering herd. */
function jitter(seconds: number): number {
  return Math.round(seconds * (0.9 + Math.random() * 0.2));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Longest vendor reason kept in a log line: a Gemini 429 body's message is a few hundred characters. */
const RATE_LIMIT_REASON_MAX = 500;

/**
 * Why a run was rate-limited, as the log fields the runner and the worker both write (the breaker
 * passes it to its open listeners untouched). `quotaIds` is comma-joined so Loki keeps it as one
 * readable field.
 */
export interface RateLimitCause {
  /** The call refused: transcribing the recording or analysing the transcript (each has its own key). */
  stage: 'transcribe' | 'analyze';
  vendor?: string;
  vendorStatus?: number;
  vendorCode?: string;
  quotaIds?: string;
  vendorRetryAfterSeconds?: number;
  /** The vendor's own words when it gave any, else the error's message; trimmed. */
  vendorReason: string;
}

/** The cause from a rate-limited `AiError` (analysis) or `TranscriptionError` (transcription). */
export function rateLimitCauseOf(err: unknown, stage: RateLimitCause['stage']): RateLimitCause {
  const vendorErr = err instanceof AiError || err instanceof TranscriptionError ? err : undefined;
  const detail = vendorErr?.rateLimit;
  const message = err instanceof Error ? err.message : String(err);
  return {
    stage,
    vendor: vendorErr?.provider,
    vendorStatus: vendorErr?.status,
    vendorCode: detail?.vendorCode,
    quotaIds: detail?.quotaIds?.join(','),
    vendorRetryAfterSeconds: detail?.retryAfterSeconds,
    vendorReason: (detail?.vendorMessage ?? message).slice(0, RATE_LIMIT_REASON_MAX),
  };
}
