import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';
import type { ConversationEntry } from '@magick-agency/db/models/conversation-entry.model';
import type { AnalyticsConfig } from '@magick-agency/db/models/prompt.model';
import { buildAnalysisPrompt, buildJsonSchema, uniqueDimensions } from './prompt-builder.js';
import { withRetry } from '../utils/retry.js';
import { AiError, type AiClient, type AiInputPart, type AiUsage } from '../ai/index.js';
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

    type Parsed = { result: { common: CallAnalysisResult['common']; custom: Record<string, unknown>; style?: unknown }; usage: AiUsage };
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
          const requestStart = Date.now();
          const response = await client.generateJson({
            purpose: 'post_call_analysis',
            system: systemPrompt,
            input,
            schema: jsonSchema,
            ...(temperature !== null ? { temperature } : {}),
            timeoutMs: this.timeoutMs,
          });
          // One line per answered request (a retry logs its own), the analysis counterpart of
          // the transcriber's "Gemini transcription window response": what was used and how long
          // it took. Codes and counts only, never the prompt, the answer or a vendor message.
          log.info(
            {
              callId,
              // The client asked: the primary, or the fallback (marked) once the primary failed.
              provider: client.provider,
              model: client.model,
              ...(this.fallback ? { fallback: client === this.fallback.client } : {}),
              modelVersion: response.modelVersion,
              purpose: 'post_call_analysis',
              input: this.input,
              finishReason: response.providerFinishReason,
              promptBlockReason: response.blockReason,
              durationMs: Date.now() - requestStart,
              ...usageLogFields(response.usage),
            },
            'Post-call analysis response',
          );

          if (!response.text) {
            throw new Error('Empty response from analysis LLM');
          }

          let result: { common: CallAnalysisResult['common']; custom: Record<string, unknown>; style?: unknown };
          try {
            result = JSON.parse(response.text);
          } catch {
            log.error({ callId, raw: response.text.substring(0, 500) }, 'Failed to parse analysis JSON');
            throw new Error('Invalid JSON in analysis response');
          }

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

    let parsed: Parsed;
    let producer = this.client;
    let primaryFailure: { provider: string; model: string; failure: string } | null = null;
    try {
      try {
        parsed = await ask(this.client, this.temperature);
      } catch (err) {
        if (!this.fallback || err === heartbeatError) throw err;
        primaryFailure = {
          provider: this.client.provider,
          model: this.client.model,
          failure: err instanceof AiError ? err.kind : 'error',
        };
        log.warn(
          { err, callId, ...primaryFailure, fallbackProvider: this.fallback.client.provider, fallbackModel: this.fallback.client.model },
          'Post-call analysis failed on the primary provider; asking the fallback',
        );
        producer = this.fallback.client;
        parsed = await ask(this.fallback.client, this.fallback.temperature);
      }
    } finally {
      // Customer audio does not stay on the provider longer than the request needs it.
      if (recording) {
        await this.client.deleteFile(recording).catch((err: unknown) => {
          log.warn({ err, callId, fileId: recording.id }, 'Failed to delete the analysis recording upload');
        });
      }
    }

    const latencyMs = Date.now() - startTime;

    Traced.getSpan(this)?.setAttribute('analysis.latency_ms', latencyMs);
    if (this.fallback) Traced.getSpan(this)?.setAttribute('analysis.fallback_used', primaryFailure !== null);
    Traced.getSpan(this)?.setAttribute('analysis.sentiment', parsed.result.common.overall_sentiment.label);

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
}

/**
 * The usage fields of the per-request log line, named as the transcriber's window log names them
 * (`promptTokens`, `candidateTokens`, `thoughtTokens`, `totalTokens`), each only when reported.
 */
function usageLogFields(usage: AiUsage): Record<string, number> {
  return {
    ...(usage.inputTokens != null ? { promptTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens != null ? { candidateTokens: usage.outputTokens } : {}),
    ...(usage.thoughtTokens != null ? { thoughtTokens: usage.thoughtTokens } : {}),
    ...(usage.totalTokens != null ? { totalTokens: usage.totalTokens } : {}),
  };
}
