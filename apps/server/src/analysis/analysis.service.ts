import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';
import type { ConversationEntry } from '@magick-agency/db/models/conversation-entry.model';
import type { AnalyticsConfig } from '@magick-agency/db/models/prompt.model';
import { buildAnalysisPrompt, buildJsonSchema, uniqueDimensions } from './prompt-builder.js';
import { withRetry } from '../utils/retry.js';
import { AiError, isPermanentAiError, usageLogFields, type AiClient, type AiInputPart, type AiUsage } from '../ai/index.js';
import { Traced } from '@magick-agency/observability';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'post-call-analysis' });

export interface AnalysisServiceConfig {
  /** The provider client (`ai/`); the factory in `./index.ts` builds it from config. */
  client: AiClient;
  timeoutMs: number;
  maxConversationTurns: number;
  /** Sampling temperature; null sends none. */
  temperature: number | null;
  /** `audio` also sends the recording; the client must accept files. Default `transcript`. */
  input?: 'transcript' | 'audio';
  /**
   * Asked once the primary has failed a call for good: refused, a non-retryable error, or its
   * retries used up (a failed heartbeat is not a failure of the primary and never falls back).
   * Transcript input only. Absent: a failed analysis fails as before, and `_meta` is unchanged.
   */
  fallback?: AnalysisFallback;
}

/** The fallback provider's client and the temperature it is asked with (null: none). */
export interface AnalysisFallback {
  client: AiClient;
  temperature: number | null;
}

/** The recording, for `audio` input. */
export interface AnalysisAudio {
  bytes: Buffer;
  mimeType: string;
}

/** What `analyze` and `analyzeCall` take besides the transcript and the dimensions. */
export interface AnalyzeOptions {
  context?: string | null;
  audio?: AnalysisAudio;
  /**
   * Called after the upload and before every request, so a caller that fences a
   * long job by liveness sees it alive. A throw aborts the analysis; give the
   * error `nonRetryable` or the retry loop asks again.
   */
  heartbeat?: () => Promise<void>;
  /** The job's talking style checklist version (TS22); absent or null: none is asked. */
  styleRubricVersion?: number | null;
}

/**
 * The talking style part of an answer, unvalidated: the checklist version asked and the model's
 * `style` object as it came back (null when it sent none). The runner validates it against the
 * transcript before anything is stored (TS18, `analysis/style-reading.ts`).
 */
export interface AnalysisStylePart {
  version: number;
  raw: unknown;
}

/** `analyzeCall`'s answer: the analysis as stored, and the style part beside it (null when none was asked). */
export interface AnalysisOutcome {
  result: CallAnalysisResult;
  style: AnalysisStylePart | null;
}

export class PostCallAnalysisService {
  private readonly client: AiClient;
  private readonly timeoutMs: number;
  private readonly maxConversationTurns: number;
  private readonly temperature: number | null;
  private readonly input: 'transcript' | 'audio';
  private readonly fallback: AnalysisFallback | null;

  constructor(config: AnalysisServiceConfig) {
    this.client = config.client;
    this.timeoutMs = config.timeoutMs;
    this.maxConversationTurns = config.maxConversationTurns;
    this.temperature = config.temperature;
    this.input = config.input ?? 'transcript';
    this.fallback = config.fallback ?? null;
    if (this.input === 'audio' && !this.client.capabilities.fileInput) {
      throw new Error(`Post-call analysis input=audio needs a provider that accepts audio; ${this.client.provider} does not`);
    }
    if (this.input === 'audio' && this.fallback) {
      throw new Error('Post-call analysis with a fallback provider needs input=transcript: the fallback reads the transcript only');
    }
  }

  /** The most spoken turns the model is shown (`transcriptWindowStart` needs it to read a cited turn). */
  get maxTurns(): number {
    return this.maxConversationTurns;
  }

  /** True when `analyze` must be given the recording (`opts.audio`). */
  get needsAudio(): boolean {
    return this.input === 'audio';
  }

  /**
   * The analysis alone (`analyzeCall` without a checklist): what every caller that does not read
   * talking style gets, unchanged.
   */
  async analyze(
    callId: string,
    conversationLog: ConversationEntry[],
    analyticsConfig: AnalyticsConfig,
    opts?: AnalyzeOptions,
  ): Promise<CallAnalysisResult> {
    const { styleRubricVersion: _ignored, ...rest } = opts ?? {};
    return (await this.analyzeCall(callId, conversationLog, analyticsConfig, rest)).result;
  }

  @Traced('analysis.run', {
    attrs: (callId: string, conversationLog: ConversationEntry[], analyticsConfig: AnalyticsConfig) => ({
      'call.id': callId,
      'analysis.turns': conversationLog.length,
      'analysis.custom_dimensions': analyticsConfig.custom_dimensions.length,
    }),
  })
  async analyzeCall(
    callId: string,
    conversationLog: ConversationEntry[],
    analyticsConfig: AnalyticsConfig,
    opts?: AnalyzeOptions,
  ): Promise<AnalysisOutcome> {
    const span = Traced.getSpan(this);
    span?.setAttribute('analysis.provider', this.client.provider);
    span?.setAttribute('analysis.model', this.client.model);
    span?.setAttribute('analysis.input', this.input);
    if (this.input === 'audio' && !opts?.audio) {
      throw new Error('Post-call analysis input=audio was called without the recording');
    }

    const startTime = Date.now();

    // The validators reject duplicate keys at save time, but a row saved before
    // that check still carries them. The prompt builder drops the repeats (first
    // wins) so analysis succeeds; say so, or the stored row stays dirty unnoticed.
    const dims = analyticsConfig.custom_dimensions;
    const kept = uniqueDimensions(dims);
    if (kept.length !== dims.length) {
      const keptSet = new Set(kept);
      log.warn(
        { callId, droppedKeys: dims.filter((d) => !keptSet.has(d)).map((d) => d.key) },
        'Dropped duplicate custom dimension keys from a stored analytics config',
      );
    }

    // The talking style checklist rides on the same request when the job carries a version (TS22);
    // without one, the prompt and the schema are exactly what they were before it existed.
    const styleRubricVersion = opts?.styleRubricVersion ?? null;
    const { systemPrompt, userPrompt } = buildAnalysisPrompt(
      conversationLog,
      analyticsConfig,
      this.maxConversationTurns,
      opts?.context,
      styleRubricVersion === null ? { audio: this.input === 'audio' } : { audio: this.input === 'audio', styleRubricVersion },
    );

    const jsonSchema = styleRubricVersion === null
      ? buildJsonSchema(analyticsConfig)
      : buildJsonSchema(analyticsConfig, { styleRubricVersion });

    log.debug(
      { callId, provider: this.client.provider, model: this.client.model, turns: conversationLog.length },
      'Starting post-call analysis',
    );

    // Uploaded once, outside the retries: a retry re-asks, it does not re-upload.
    const recording = opts?.audio && this.input === 'audio'
      ? await this.client.uploadFile(opts.audio.bytes, opts.audio.mimeType)
      : null;
    const input: AiInputPart[] = recording
      ? [{ type: 'file', file: recording }, { type: 'text', text: userPrompt }]
      : [{ type: 'text', text: userPrompt }];

    // A heartbeat's own failure (the job lost its claim) ends the run; it never falls back.
    let heartbeatError: unknown;
    // One provider's answer: up to three requests, a heartbeat before each.
    const ask = (client: AiClient, temperature: number | null): Promise<Parsed> => withRetry(
        async () => {
          try {
            await opts?.heartbeat?.();
          } catch (err) {
            heartbeatError = err;
            throw err;
          }
          const request: AnsweredRequest = { callId, client, fallback: this.fallback, input: this.input, startedAt: Date.now() };
          let response;
          try {
            response = await client.generateJson({
              purpose: 'post_call_analysis',
              system: systemPrompt,
              input,
              schema: jsonSchema,
              ...(temperature !== null ? { temperature } : {}),
              timeoutMs: this.timeoutMs,
            });
          } catch (err) {
            // Refused or cut off: answered and billed, but unusable.
            if (err instanceof AiError && err.usage) {
              logAnalysisResponse(request, err.kind, { usage: err.usage, providerFinishReason: err.providerFinishReason });
            }
            throw err;
          }

          if (!response.text) {
            logAnalysisResponse(request, 'empty', response);
            throw new Error('Empty response from analysis LLM');
          }

          let result: ParsedAnswer;
          try {
            result = JSON.parse(response.text);
          } catch {
            logAnalysisResponse(request, 'invalid_json', response);
            log.error({ callId, raw: response.text.substring(0, 500) }, 'Failed to parse analysis JSON');
            throw new Error('Invalid JSON in analysis response');
          }
          logAnalysisResponse(request, 'ok', response);

          return {
            result,
            usage: response.usage,
          };
        },
        {
          maxRetries: 2,
          baseDelayMs: 2000,
          onRetry: (error, attempt) => {
            log.warn({ err: error, callId, attempt, provider: client.provider }, 'Analysis LLM call retry');
          },
        },
      );

    let answered: Answered;
    try {
      answered = await this.askPrimaryThenFallback(ask, callId, (err) => err === heartbeatError);
    } finally {
      // Customer audio does not stay on the provider longer than the request needs it.
      if (recording) {
        await this.client.deleteFile(recording).catch((err: unknown) => {
          log.warn({ err, callId, fileId: recording.id }, 'Failed to delete the analysis recording upload');
        });
      }
    }
    const { parsed, producer, primaryFailure } = answered;

    const latencyMs = Date.now() - startTime;

    span?.setAttribute('analysis.latency_ms', latencyMs);
    // The span names the client that answered, as `_meta` and the log line do.
    span?.setAttribute('analysis.provider', producer.provider);
    span?.setAttribute('analysis.model', producer.model);
    if (this.fallback) span?.setAttribute('analysis.fallback_used', primaryFailure !== null);
    span?.setAttribute('analysis.sentiment', parsed.result.common.overall_sentiment.label);

    const analysisResult: CallAnalysisResult = {
      common: parsed.result.common,
      custom: parsed.result.custom,
      _meta: {
        model: producer.model,
        provider: producer.provider,
        input: this.input,
        latency_ms: latencyMs,
        prompt_tokens: parsed.usage.inputTokens ?? 0,
        completion_tokens: parsed.usage.outputTokens ?? 0,
        // Only when the provider reported it: absent is "not reported", never zero.
        ...(parsed.usage.thoughtTokens != null ? { thinking_tokens: parsed.usage.thoughtTokens } : {}),
        analyzed_at: new Date().toISOString(),
        ...(this.fallback ? { fallback_used: primaryFailure !== null } : {}),
        ...(primaryFailure ? { primary: primaryFailure } : {}),
      },
    };

    log.info({
      callId,
      latencyMs,
      sentiment: analysisResult.common.overall_sentiment.label,
      topics: analysisResult.common.key_topics.length,
      customDimensions: Object.keys(analysisResult.custom).length,
    }, 'Post-call analysis completed');

    // The stored analysis keeps its shape: the style part travels beside it, never inside (TS22).
    return {
      result: analysisResult,
      style: styleRubricVersion === null ? null : { version: styleRubricVersion, raw: parsed.result.style ?? null },
    };
  }

  /**
   * The primary's answer or, once the primary has failed for good, the fallback's. A rate-limited
   * primary does not fall back: the error goes to the worker as it is, so its breaker pauses and
   * the job is requeued without using an attempt (docs/operations.md, "Rate limits"). A failed
   * heartbeat (`isHeartbeatError`) ends the run on either provider.
   */
  private async askPrimaryThenFallback(
    ask: (client: AiClient, temperature: number | null) => Promise<Parsed>,
    callId: string,
    isHeartbeatError: (err: unknown) => boolean,
  ): Promise<Answered> {
    try {
      return { parsed: await ask(this.client, this.temperature), producer: this.client, primaryFailure: null };
    } catch (err) {
      if (!this.fallback || isHeartbeatError(err) || isRateLimited(err)) throw err;
      const primaryFailure: PrimaryFailure = {
        provider: this.client.provider,
        model: this.client.model,
        failure: err instanceof AiError ? err.kind : 'error',
      };
      log.warn(
        { err, callId, ...primaryFailure, fallbackProvider: this.fallback.client.provider, fallbackModel: this.fallback.client.model },
        'Post-call analysis failed on the primary provider; asking the fallback',
      );
      try {
        return { parsed: await ask(this.fallback.client, this.fallback.temperature), producer: this.fallback.client, primaryFailure };
      } catch (fallbackErr) {
        if (isHeartbeatError(fallbackErr)) throw fallbackErr;
        throw bothProvidersFailed(this.client, err, this.fallback.client, fallbackErr);
      }
    }
  }
}

/** The model's answer, parsed. */
type ParsedAnswer = { common: CallAnalysisResult['common']; custom: Record<string, unknown>; style?: unknown };
/** One provider's parsed answer and what it used. */
type Parsed = { result: ParsedAnswer; usage: AiUsage };
/** The primary's failure, recorded in `_meta.primary` when the fallback answered. */
type PrimaryFailure = { provider: string; model: string; failure: string };
/** The answer, the client that gave it, and the primary's failure when that was the fallback. */
type Answered = { parsed: Parsed; producer: AiClient; primaryFailure: PrimaryFailure | null };

/** One request to a provider, for its response log line. */
interface AnsweredRequest {
  callId: string;
  client: AiClient;
  fallback: AnalysisFallback | null;
  input: 'transcript' | 'audio';
  startedAt: number;
}

/**
 * One line per answered (billed) request, a retry's and a failed one's included, the analysis
 * counterpart of the transcriber's "Gemini transcription window response": what was used, how it
 * ended and how long it took. Codes and counts only, never the prompt, the answer or a vendor
 * message. A request with no answer (an HTTP error, a timeout) is not billed and has the retry
 * warning instead.
 */
function logAnalysisResponse(
  request: AnsweredRequest,
  outcome: string,
  answer: { usage: AiUsage; providerFinishReason?: string | undefined; modelVersion?: string | undefined; blockReason?: string | undefined },
): void {
  log.info(
    {
      callId: request.callId,
      // The client asked: the primary, or the fallback (marked) once the primary failed.
      provider: request.client.provider,
      model: request.client.model,
      ...(request.fallback ? { fallback: request.client === request.fallback.client } : {}),
      modelVersion: answer.modelVersion,
      purpose: 'post_call_analysis',
      input: request.input,
      outcome,
      finishReason: answer.providerFinishReason,
      promptBlockReason: answer.blockReason,
      durationMs: Date.now() - request.startedAt,
      ...usageLogFields(answer.usage),
    },
    'Post-call analysis response',
  );
}

const isRateLimited = (err: unknown): boolean => err instanceof AiError && err.kind === 'rate_limited';

/** Retried by the worker on a later attempt: anything but a permanent AI error (a rate limit included). */
const isRetryable = (err: unknown): boolean => !isPermanentAiError(err);

/** `provider model: kind: message`, short, for an error message naming both failures. */
function describeFailure(client: AiClient, err: unknown): string {
  const kind = err instanceof AiError ? err.kind : 'error';
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
  return `${client.provider} ${client.model}: ${kind}: ${message}`;
}

/**
 * The error a call fails with when the primary and the fallback both failed: the more
 * retryable outcome, so a fallback never makes the job fail where the primary alone would
 * have been tried again.
 *  - The fallback rate-limited: the primary's outcome alone, as if there were no fallback (a
 *    permanent primary failure fails the job now; anything else is a retryable
 *    `request_failed` that uses an attempt). Never a `rate_limited` error: the job would be
 *    requeued without using an attempt and the primary billed again on every pass for as long
 *    as the fallback stays limited (a spend cap can last the month), and the worker's
 *    process-wide breaker would pause the primary's healthy traffic for the fallback's limit.
 *  - Either failure retryable (a server error, a timeout, an unusable answer): a retryable
 *    `request_failed` naming both.
 *  - Both permanent: a permanent error of the primary's kind naming both.
 * The message names both failures, so the job's `error_message` shows the primary's too.
 */
export function bothProvidersFailed(primary: AiClient, primaryErr: unknown, fallback: AiClient, fallbackErr: unknown): AiError {
  const message = `Post-call analysis failed on the primary (${describeFailure(primary, primaryErr)}) `
    + `and on the fallback (${describeFailure(fallback, fallbackErr)})`;
  // A rate-limited fallback says nothing about the call: only the primary's failure counts.
  const fallbackCounts = !isRateLimited(fallbackErr);
  if (isRetryable(primaryErr) || (fallbackCounts && isRetryable(fallbackErr))) {
    return new AiError('request_failed', primary.provider, message, undefined, { cause: fallbackErr });
  }
  return new AiError((primaryErr as AiError).kind, primary.provider, message, undefined, { cause: fallbackErr });
}
