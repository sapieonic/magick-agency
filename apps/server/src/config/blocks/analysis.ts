import { z } from 'zod';
import { STYLE_MIN_TALK_SECONDS, STYLE_MOMENTS_MAX } from '@magick-agency/contracts/api/agency/coaching';
import {
  ANTHROPIC_EFFORTS,
  ANTHROPIC_THINKING_MODES,
  DEFAULT_GEMINI_SERVICE_TIER,
  GEMINI_SERVICE_TIERS,
  GEMINI_THINKING_SETTINGS,
  type GeminiServiceTier,
} from '../../ai/types.js';
import { blankAsUnset, envBoolean, type Env } from '../env.js';

/**
 * Analysis config (decision B4: one config block per area, so blocks never collide):
 * `postCallAnalysis`, `dialerAnalysis`, `voicelinkRecording`, `plivoRecording`,
 * `twilioRecording`, `recordingUrlSigningSecret`, `retention` and `talkingStyle`.
 *  - `voicelinkRecording.allowedHosts`: the allow-list the recording fetcher and playback
 *    proxy enforce; defaults to VoiceLink's recording host when `VOICELINK_RECORDING_HOSTS`
 *    is unset (Manas, 2026-10-09);
 *  - `plivoRecording.redirectHosts`: hosts a Plivo recording fetch may follow a redirect to
 *    (`PLIVO_RECORDING_REDIRECT_HOSTS`, empty by default: no redirect followed, RC4);
 *  - `twilioRecording.redirectHosts`: the same for a Twilio recording fetch
 *    (`TWILIO_RECORDING_REDIRECT_HOSTS`, empty by default, docs/twilio.md §2.8);
 *  - `recordingUrlSigningSecret` is read through config, never straight off `process.env`;
 *  - `retention`: `agencyRetentionDays` defaults to 180 days (docs/security.md SEC100, which
 *    supersedes the 2026-10-09 ruling that an unset window kept call records for ever); an
 *    explicit `AGENCY_RETENTION_DAYS` wins, and a super admin may set a tenant's own period
 *    (`tenant_data_retention`). `agencyTranscriptRetentionDays` defaults to 30 days (Manas,
 *    2026-10-09);
 *  - `postCallAnalysis.apiKey` falls back to GEMINI_API_KEY for gemini, ANTHROPIC_API_KEY for
 *    anthropic, and to OPENAI_API_KEY only when no base URL is set (OpenAI's key never goes to
 *    another host); `postCallAnalysis.fallback.apiKey` the same way, by the fallback's provider;
 *  - `postCallAnalysis` and `dialerAnalysis` pick and configure a client of the AI layer
 *    (`ai/`), which every AI call goes through.
 */

const ANALYSIS_PROVIDERS = ['openai_compatible', 'azure_openai', 'gemini', 'anthropic'] as const;
type AnalysisProvider = (typeof ANALYSIS_PROVIDERS)[number];

/**
 * The providers `POST_CALL_ANALYSIS_FALLBACK_PROVIDER` takes: the ones a key and a model
 * configure (openai_compatible is then OpenAI itself, with no base URL).
 */
const FALLBACK_PROVIDERS = ['openai_compatible', 'gemini', 'anthropic'] as const;

/**
 * The model when POST_CALL_ANALYSIS_MODEL is unset, per provider. None for anthropic: the
 * operator names the Claude model (refused at boot when unset).
 */
const DEFAULT_ANALYSIS_MODEL: Record<Exclude<AnalysisProvider, 'anthropic'>, string> = {
  openai_compatible: 'gpt-4o-mini',
  azure_openai: 'gpt-4o-mini',
  gemini: 'gemini-3.5-flash',
};

function defaultAnalysisModel(provider: AnalysisProvider): string {
  return provider === 'anthropic' ? '' : DEFAULT_ANALYSIS_MODEL[provider];
}

/** `openai` is the older spelling of `openai_compatible`. */
const providerAlias = (v: unknown): unknown => (v === 'openai' ? 'openai_compatible' : v);

/**
 * Sampling temperature: a number, `none` (null) to send none, or unset (undefined), which the
 * block resolves per provider: 0.3, or none for anthropic, which is sent none.
 */
const temperatureSetting = z.preprocess(
  (v) => (v === '' ? undefined : v === 'none' ? null : v),
  z.union([z.null(), z.coerce.number().min(0).max(2)]).optional(),
);

function defaultTemperature(provider: AnalysisProvider): number | null {
  return provider === 'anthropic' ? null : 0.3;
}

/**
 * The model and temperature a primary or fallback runs with: the ones set, else its provider's
 * defaults. Only unset takes the default: `none` (null) stays none.
 */
function withProviderDefaults<T extends { provider: AnalysisProvider; model?: string | undefined; temperature?: number | null | undefined }>(
  side: T,
): Omit<T, 'model' | 'temperature'> & { model: string; temperature: number | null } {
  return {
    ...side,
    model: side.model ?? defaultAnalysisModel(side.provider),
    temperature: side.temperature === undefined ? defaultTemperature(side.provider) : side.temperature,
  };
}

/**
 * The shared key each provider falls back to without a key of its own (`fallbackAnalysisKey`),
 * also named in the boot message of a fallback with no key. Azure has none.
 */
const SHARED_KEY_ENV: Record<(typeof FALLBACK_PROVIDERS)[number], string> = {
  openai_compatible: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

/**
 * The provider post-call analysis falls back to when the primary fails for a call (refused,
 * a non-retryable error, or retries used up). Transcript only, a key and a model, resolved
 * like the primary's: the model defaults per provider (anthropic must name one), the key
 * falls back to the provider's shared key (`readAnalysisEnv`).
 */
const analysisFallbackSchema = z.object({
  provider: z.preprocess(providerAlias, z.enum(FALLBACK_PROVIDERS)),
  model: z.preprocess(blankAsUnset, z.string().optional()),
  apiKey: z.string().optional(),
  temperature: temperatureSetting,
});

/** An RFC 9110 header name (a token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** A blank value is unset; anything else is trimmed and lower-cased (`MEDIUM` reads as `medium`). */
function lowerCasedOrUnset(v: unknown): unknown {
  const value = blankAsUnset(v);
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

/**
 * The default timeout of a Gemini request on the flex tier, transcription window and analysis
 * alike: 15 min. Google targets 1-15 minutes for a flex request and uses 15 min in its own
 * examples; the 180 s and 30 s of the standard tier would fail queued requests by the dozen.
 */
export const FLEX_REQUEST_TIMEOUT_MS = 15 * 60_000;

/**
 * Default `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS`: a call with under 30 s of talk is
 * transcribed and not analysed (a short call's summary says little, and costs as much to ask for).
 */
export const DEFAULT_MIN_ANALYSIS_TALK_TIME_SECONDS = 30;

/**
 * The service tier of a block's Gemini requests: the one configured or, unset,
 * {@link DEFAULT_GEMINI_SERVICE_TIER}. None when the block has no Gemini client (`onGemini`
 * false), where a configured tier is refused at boot instead.
 */
function geminiServiceTier(onGemini: boolean, configured: GeminiServiceTier | undefined): GeminiServiceTier | undefined {
  return onGemini ? configured ?? DEFAULT_GEMINI_SERVICE_TIER : undefined;
}

/**
 * Refuses each of `settings` (a key and its env var) that is set while `need.provider` is not
 * used, rather than ignoring it: `need.selector` is the variable that picks the provider and
 * `need.actual` what it picked; `need.orFallback`, the analysis fallback could be it too.
 */
function refuseSettingsWithout<K extends string>(
  ctx: z.RefinementCtx,
  data: { [P in K]?: unknown },
  settings: ReadonlyArray<readonly [K, string]>,
  need: { provider: 'gemini' | 'anthropic'; selector: string; actual: string; orFallback?: boolean },
): void {
  const vendor = need.provider === 'gemini' ? 'a Gemini' : 'an Anthropic';
  const orFallback = need.orFallback ? ` (or POST_CALL_ANALYSIS_FALLBACK_PROVIDER=${need.provider})` : '';
  for (const [key, env] of settings) {
    if (data[key] === undefined) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message: `${env} is ${vendor} setting: it needs ${need.selector}=${need.provider}, not ${need.actual}${orFallback}`,
    });
  }
}

/**
 * An anthropic primary or fallback (`envPrefix` `POST_CALL_ANALYSIS_` or
 * `POST_CALL_ANALYSIS_FALLBACK_`): its model is named, and no temperature is set.
 */
function checkAnthropic(
  side: { model?: string | undefined; temperature?: number | null | undefined },
  envPrefix: string,
  issue: (key: 'model' | 'temperature', message: string) => void,
): void {
  if (!side.model) {
    issue('model', `${envPrefix}MODEL must be set for ${envPrefix}PROVIDER=anthropic: there is no default Claude model`);
  }
  if (typeof side.temperature === 'number') {
    issue('temperature', `${envPrefix}TEMPERATURE must be unset or none for anthropic: this server sends Anthropic no temperature`);
  }
}

/**
 * Post-call analysis: which AI provider (`ai/`) runs it and with what. `openai` is
 * accepted as the older spelling of `openai_compatible` (OpenAI is the
 * compatible endpoint with no base URL).
 */
const postCallAnalysisSchema = z.object({
  enabled: envBoolean.default(true),
  provider: z.preprocess(providerAlias, z.enum(ANALYSIS_PROVIDERS)).default('openai_compatible'),
  apiKey: z.string().optional(),
  /** Unset = the provider's default (`DEFAULT_ANALYSIS_MODEL`); anthropic has none and needs it set. */
  model: z.preprocess(blankAsUnset, z.string().optional()),
  /** openai_compatible only: the endpoint's base URL with its version path. Unset = OpenAI. */
  baseUrl: z.preprocess(blankAsUnset, z.string().url().optional()),
  /**
   * openai_compatible only: extra request headers, `name=value` pairs separated by
   * commas. A malformed entry fails boot; its value is never echoed (it may be a secret).
   */
  headers: z.string().optional().transform((raw, ctx) => {
    const out: Record<string, string> = {};
    for (const entry of (raw ?? '').split(',')) {
      const pair = entry.trim();
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq <= 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'POST_CALL_ANALYSIS_HEADERS: every entry must be name=value' });
        return z.NEVER;
      }
      const name = pair.slice(0, eq).trim();
      if (!HEADER_NAME.test(name)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'POST_CALL_ANALYSIS_HEADERS: a header name is not a valid HTTP token' });
        return z.NEVER;
      }
      out[name] = pair.slice(eq + 1).trim();
    }
    return out;
  }),
  /** openai_compatible only: `json_object` for endpoints without `json_schema` support. */
  structuredOutput: z.preprocess(blankAsUnset, z.enum(['json_schema', 'json_object']).default('json_schema')),
  /**
   * Sampling temperature. `none` sends none, for models that reject a non-default one
   * (OpenAI's reasoning models). Gemini 3.x ignores it either way (`ai/gemini.client.ts`).
   * Unset = 0.3, or none for anthropic, where a number is refused at boot: the Anthropic client
   * sends no temperature (`ai/anthropic.client.ts`), so one set would be silently dropped.
   */
  temperature: temperatureSetting,
  /**
   * `transcript` (default): the model reads the transcript only. `audio`: the recording
   * is sent too, so tone, emotion, interruptions and silences inform the analysis.
   * Needs a provider that accepts audio (gemini); refused at boot otherwise.
   */
  input: z.preprocess(blankAsUnset, z.enum(['transcript', 'audio']).default('transcript')),
  /**
   * gemini only: the Gemini 3.x thinking level of every analysis request
   * (`POST_CALL_ANALYSIS_THINKING_LEVEL`). Unset: `low`, the Gemini client's default
   * (`DEFAULT_GEMINI_THINKING_LEVEL`). `model_default` sends no `thinkingConfig`, the model's own
   * default thinking, as before 2026-12. Set with another provider, boot is refused (below)
   * rather than the value ignored. On a pre-3 Gemini model it is not sent (no such setting there)
   * and the factory warns at boot. Some models refuse `minimal`.
   */
  thinkingLevel: z.preprocess(lowerCasedOrUnset, z.enum(GEMINI_THINKING_SETTINGS).optional()),
  /**
   * gemini only: the `serviceTier` of every analysis request (`POST_CALL_ANALYSIS_SERVICE_TIER`).
   * Unset: `flex` (`DEFAULT_GEMINI_SERVICE_TIER`) whenever the primary or the fallback is gemini,
   * with the longer default timeout below. `standard` sends none, the request as before 2026-12.
   * `flex` is half the price but slower and can be refused when capacity is short
   * (docs/operations.md "Gemini service tier"). Set with another provider, boot is refused.
   */
  serviceTier: z.preprocess(lowerCasedOrUnset, z.enum(GEMINI_SERVICE_TIERS).optional()),
  /**
   * Unset = {@link FLEX_REQUEST_TIMEOUT_MS} (15 min) when a gemini client of the block is on
   * `flex`, otherwise 30 s for `transcript`, 180 s for `audio` (upload, processing and a longer request).
   * With dialer analysis on, it plus the 4 s retry backoff should stay under the worker's
   * stale-claim threshold (`dialer-analysis-worker.ts` `recoverStale`). Not checked here: any
   * value was accepted before, and refusing one now could stop a running deployment's boot
   * (docs/operations.md "Gemini service tier").
   */
  timeoutMs: z.coerce.number().int().min(1000).optional(),
  maxConversationTurns: z.coerce.number().default(200),
  azureApiKey: z.string().optional(),
  azureEndpoint: z.string().optional(),
  azureApiVersion: z.string().default('2024-12-01-preview'),
  azureDeployment: z.string().optional(),
  /**
   * anthropic only (the others send no ceiling): `max_tokens`, which Anthropic requires.
   * Thinking, when on, counts toward it; an answer cut off by it fails as `output_truncated`.
   * Unset = 16000 (the transform). The three Anthropic settings are refused at boot when
   * neither the primary nor the fallback is anthropic (below), rather than ignored.
   */
  maxOutputTokens: z.preprocess(blankAsUnset, z.coerce.number().int().min(1024).max(64000).optional()),
  /** anthropic only: `off` (unset) sends thinking disabled; `adaptive` lets the model think. */
  anthropicThinking: z.preprocess(blankAsUnset, z.enum(ANTHROPIC_THINKING_MODES).optional()),
  /** anthropic only: `output_config.effort`; unset = `low`. */
  anthropicEffort: z.preprocess(blankAsUnset, z.enum(ANTHROPIC_EFFORTS).optional()),
  /** Unset = no fallback: a failed analysis fails as it always has. */
  fallback: analysisFallbackSchema.optional(),
}).superRefine((data, ctx) => {
  if (!data.enabled) return;
  const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  // A provider's settings apply to every client of the block on it: the primary, the fallback, or both.
  const uses = (provider: AnalysisProvider) => data.provider === provider || data.fallback?.provider === provider;
  const unused = { selector: 'POST_CALL_ANALYSIS_PROVIDER', actual: data.provider, orFallback: true };
  if (!uses('gemini')) {
    refuseSettingsWithout(ctx, data, [
      ['serviceTier', 'POST_CALL_ANALYSIS_SERVICE_TIER'],
      ['thinkingLevel', 'POST_CALL_ANALYSIS_THINKING_LEVEL'],
    ], { provider: 'gemini', ...unused });
  }
  if (!uses('anthropic')) {
    refuseSettingsWithout(ctx, data, [
      ['maxOutputTokens', 'POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS'],
      ['anthropicThinking', 'POST_CALL_ANALYSIS_ANTHROPIC_THINKING'],
      ['anthropicEffort', 'POST_CALL_ANALYSIS_ANTHROPIC_EFFORT'],
    ], { provider: 'anthropic', ...unused });
  }
  if (data.input === 'audio' && data.provider !== 'gemini') {
    issue('input', `POST_CALL_ANALYSIS_INPUT=audio needs a provider that accepts audio (gemini), not ${data.provider}`);
  }
  if (data.provider === 'anthropic') checkAnthropic(data, 'POST_CALL_ANALYSIS_', issue);
  const fb = data.fallback;
  if (fb) {
    if (data.input !== 'transcript') {
      issue('fallback', 'POST_CALL_ANALYSIS_FALLBACK_PROVIDER needs POST_CALL_ANALYSIS_INPUT=transcript: the fallback reads the transcript only');
    }
    if (!fb.apiKey) {
      issue('fallback', `POST_CALL_ANALYSIS_FALLBACK_PROVIDER=${fb.provider} has no API key: set POST_CALL_ANALYSIS_FALLBACK_API_KEY or ${SHARED_KEY_ENV[fb.provider]}`);
    }
    // Asking the same model again is a retry, not a fallback. An openai_compatible primary with
    // a base URL is another endpoint than the fallback's (OpenAI itself), so it may share a model name.
    const sameEndpoint = data.provider !== 'openai_compatible' || !data.baseUrl;
    if (fb.provider === data.provider && sameEndpoint
      && (fb.model ?? defaultAnalysisModel(fb.provider)) === (data.model ?? defaultAnalysisModel(data.provider))) {
      issue('fallback', 'POST_CALL_ANALYSIS_FALLBACK_PROVIDER and POST_CALL_ANALYSIS_FALLBACK_MODEL name the primary\'s provider and model: a fallback must be another provider or model');
    }
    if (fb.provider === 'anthropic') checkAnthropic(fb, 'POST_CALL_ANALYSIS_FALLBACK_', (_key, message) => issue('fallback', message));
  }
}).transform((data) => {
  const serviceTier = geminiServiceTier(data.provider === 'gemini' || data.fallback?.provider === 'gemini', data.serviceTier);
  return {
    ...withProviderDefaults(data),
    serviceTier,
    timeoutMs: data.timeoutMs ?? (serviceTier === 'flex' ? FLEX_REQUEST_TIMEOUT_MS : data.input === 'audio' ? 180_000 : 30_000),
    maxOutputTokens: data.maxOutputTokens ?? 16000,
    anthropicThinking: data.anthropicThinking ?? 'off',
    anthropicEffort: data.anthropicEffort ?? 'low',
    fallback: data.fallback && withProviderDefaults(data.fallback),
  };
});

/**
 * Copies of a recording an analysis slot can hold at its peak: the fetcher's chunks
 * plus the concatenated buffer, or the buffer plus the `Blob` an upload wraps it in.
 * The worker's recording byte budget reserves `maxRecordingBytes` × this per slot.
 */
export const RECORDING_COPIES = 2;

/**
 * Default `DIALER_ANALYSIS_MEMORY_BUDGET_BYTES`: 512 MiB. Five worst-case (50 MiB)
 * recordings at once, or hundreds of typical ones (a 3-minute mono MP3 is 1-3 MB),
 * well inside a 4 GB heap next to everything else the process holds.
 */
export const DEFAULT_DIALER_ANALYSIS_MEMORY_BUDGET_BYTES = 512 * 1024 * 1024;

/**
 * Dialer Call Analysis — post-call transcription + analysis of agency calls.
 * Presence of this block (env `DIALER_ANALYSIS_ENABLED` truthy) activates the
 * worker + transcriber; the `agency_call_analysis` feature flag additionally gates
 * per-tenant availability. A call has no live STT, so the recording is transcribed
 * after the fact, then run through the post-call analysis service.
 */
const dialerAnalysisSchema = z.object({
  enabled: envBoolean.default(false),
  transcriber: z.enum(['gemini', 'sarvam']).default('gemini'),
  /** Gemini model for transcription. 3.5 Flash is GA and supports audio + structured output. */
  geminiModel: z.string().min(1).default('gemini-3.5-flash'),
  /**
   * Dedicated transcriber key. Falls back to GEMINI_API_KEY, but operators SHOULD
   * set a distinct key: a burst of hour-long transcriptions can starve other
   * Gemini use of quota (M4).
   */
  geminiApiKey: z.string().optional(),
  /** Sarvam batch STT key (Indian languages only). Falls back to SARVAM_API_KEY. */
  sarvamApiKey: z.string().optional(),
  /**
   * Per-window transcription request timeout (ms), `DIALER_TRANSCRIBE_TIMEOUT_MS`. Unset:
   * {@link FLEX_REQUEST_TIMEOUT_MS} (15 min) on the flex tier, otherwise 180 s. The worker's
   * stale-claim threshold is 3 × this (`dialer-analysis-worker.ts` `recoverStale`).
   */
  transcribeTimeoutMs: z.coerce.number().int().min(5000).optional(),
  /** Time-window size for long-call chunking; each window heartbeats (M9). */
  transcribeWindowSeconds: z.coerce.number().int().min(60).default(600),
  /** Explicit per-window output ceiling. MAX_TOKENS windows are split adaptively. */
  transcribeMaxOutputTokens: z.coerce.number().int().min(1024).max(65536).default(16384),
  /**
   * Gemini 3.x thinking level for transcription requests (`DIALER_TRANSCRIBE_THINKING_LEVEL`).
   * Unset = `low`, applied by the client (`ai/gemini.client.ts`, `DEFAULT_GEMINI_THINKING_LEVEL`);
   * `medium` is the request made before 2026-12, `model_default` sends none. Earlier models keep
   * thinking off (`thinkingBudget: 0`) whatever it says. Some models refuse `minimal`: the
   * request then fails, so try a level on staging first. Thinking tokens are billed as output.
   */
  transcribeThinkingLevel: z.preprocess(lowerCasedOrUnset, z.enum(GEMINI_THINKING_SETTINGS).optional()),
  /**
   * The `serviceTier` of every Gemini transcription request (`DIALER_TRANSCRIBE_SERVICE_TIER`).
   * Unset: `flex` (`DEFAULT_GEMINI_SERVICE_TIER`) with the Gemini transcriber, with the longer
   * default `transcribeTimeoutMs`. `standard` sends none, the request as before 2026-12. `flex`
   * is half the price but slower and can be refused when capacity is short; a window that
   * outlasts `transcribeTimeoutMs` fails the attempt (docs/operations.md "Gemini service tier").
   */
  transcribeServiceTier: z.preprocess(lowerCasedOrUnset, z.enum(GEMINI_SERVICE_TIERS).optional()),
  /** Hard cap on recording bytes buffered — never buffer unbounded audio (C4). */
  maxRecordingBytes: z.coerce.number().int().min(1024).default(50 * 1024 * 1024),
  /** Below this answered talk-time, a summary is pure hallucination — skip it. */
  minTalkTimeSeconds: z.coerce.number().int().min(0).default(10),
  /**
   * Below this talk time a call is transcribed but not analysed (no summary, no talking style
   * reading): the job ends `skipped` with `ANALYSIS_TOO_SHORT`, the transcript kept
   * (`DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS`). Unset:
   * {@link DEFAULT_MIN_ANALYSIS_TALK_TIME_SECONDS} (30). `0` analyses every transcribed call, as
   * before 2026-12. Any other value is at least `minTalkTimeSeconds` (checked below), under which
   * nothing is transcribed.
   */
  minAnalysisTalkTimeSeconds: z.preprocess(blankAsUnset, z.coerce.number().int().min(0).optional()),
  /** Give the carrier this long to POST the recording URL before `expired`. */
  recordingWaitMinutes: z.coerce.number().int().min(1).default(30),
  /** Provider-call attempt ceiling before terminal `failed` (infra churn excluded). */
  maxAttempts: z.coerce.number().int().min(1).default(3),
  /** Lifetime attempt ceiling incl. manual retries — the "stop mashing Retry" guard. */
  maxAttemptsTotal: z.coerce.number().int().min(1).default(8),
  /**
   * Analysis slots in this process (NOT cluster-wide — size accordingly, M4). The worker
   * keeps this many jobs in flight and starts the next as soon as one finishes. Size:
   * slots ≈ calls ending per minute × minutes per job, capped by the vendors' rate
   * limits. 8 covers ~4 calls a minute at ~2 minutes a job; see docs/operations.md.
   */
  concurrency: z.coerce.number().int().min(1).max(256).default(8),
  /**
   * Separate analysis processes the server forks, each running `concurrency` slots
   * under its own `memoryBudgetBytes` (`ANALYSIS_WORKERS`, `docs/scaling.md` §1.3). 0
   * (the default) keeps the slots in the server process itself, exactly as before. With
   * K > 0 the server runs no slot of its own: it enqueues, wakes the children over IPC
   * and keeps the retention purge. Claims are `FOR UPDATE SKIP LOCKED`, so the children
   * share the queue with no other coordination.
   */
  processes: z.coerce.number().int().min(0).max(32).default(0),
  /**
   * Recording bytes the slots may hold in memory at once. A slot reserves
   * `maxRecordingBytes` × 2 before it claims a job and shrinks to the real size once
   * the recording is fetched, so slots × recording size cannot outgrow this. Must hold
   * at least one worst-case recording (checked below).
   */
  memoryBudgetBytes: z.coerce.number().int().min(1024).default(DEFAULT_DIALER_ANALYSIS_MEMORY_BUDGET_BYTES),
  /** Worker poll interval when armed (self-dormant when idle). */
  pollIntervalMs: z.coerce.number().int().min(1000).default(60000),
  /** Short settle delay before first fetch — a URL served pre-finalization truncates. */
  settleSeconds: z.coerce.number().int().min(0).default(15),
  /**
   * In-attempt retries when the recording fetch fails or comes back truncated
   * (the carrier's pre-finalization race). The settle delay covers the common case; these
   * cover the tail WITHOUT burning a job attempt, so a carrier that finalizes a few
   * seconds late doesn't consume the `maxAttempts` budget. Each retry waits
   * `recordingFetchRetryDelaySeconds` (doubling). `0` disables.
   */
  recordingFetchRetries: z.coerce.number().int().min(0).max(10).default(2),
  /** Base delay (s) between in-attempt recording-fetch retries; doubles each retry. */
  recordingFetchRetryDelaySeconds: z.coerce.number().int().min(1).default(15),
}).superRefine((data, ctx) => {
  // The Gemini transcription settings mean nothing to Sarvam: refused rather than ignored.
  if (data.enabled && data.transcriber !== 'gemini') {
    refuseSettingsWithout(ctx, data, [
      ['transcribeThinkingLevel', 'DIALER_TRANSCRIBE_THINKING_LEVEL'],
      ['transcribeServiceTier', 'DIALER_TRANSCRIBE_SERVICE_TIER'],
    ], { provider: 'gemini', selector: 'DIALER_TRANSCRIBER', actual: data.transcriber });
  }
  if (data.enabled && data.minAnalysisTalkTimeSeconds !== undefined && data.minAnalysisTalkTimeSeconds !== 0
    && data.minAnalysisTalkTimeSeconds < data.minTalkTimeSeconds) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['minAnalysisTalkTimeSeconds'],
      message:
        `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS (${data.minAnalysisTalkTimeSeconds}) must be >= `
        + `DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS (${data.minTalkTimeSeconds}): calls under that are not transcribed at all `
        + '(0 analyses every transcribed call)',
    });
  }
  // A budget below one worst-case recording would let that recording exceed it.
  const worstCase = data.maxRecordingBytes * RECORDING_COPIES;
  if (data.memoryBudgetBytes < worstCase) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['memoryBudgetBytes'],
      message:
        `DIALER_ANALYSIS_MEMORY_BUDGET_BYTES (${data.memoryBudgetBytes}) must be >= `
        + `${RECORDING_COPIES} × DIALER_MAX_RECORDING_BYTES (${worstCase})`,
    });
  }
}).transform((data) => {
  const transcribeServiceTier = geminiServiceTier(data.transcriber === 'gemini', data.transcribeServiceTier);
  return {
    ...data,
    transcribeServiceTier,
    transcribeTimeoutMs: data.transcribeTimeoutMs ?? (transcribeServiceTier === 'flex' ? FLEX_REQUEST_TIMEOUT_MS : 180_000),
    /**
     * The recording download's timeout: `DIALER_TRANSCRIBE_TIMEOUT_MS` when set, 180 s otherwise.
     * Not stretched for the flex tier with the transcription request: the carrier is no slower.
     */
    recordingFetchTimeoutMs: data.transcribeTimeoutMs ?? 180_000,
    minAnalysisTalkTimeSeconds: data.minAnalysisTalkTimeSeconds ?? DEFAULT_MIN_ANALYSIS_TALK_TIME_SECONDS,
  };
});

/**
 * Is a call of this talk time transcribed but not analysed (`minAnalysisTalkTimeSeconds`)? The
 * enqueue then takes no talking style place for it, and the runner skips its analysis. A
 * threshold of 0 (or none) or an unknown talk time: no.
 */
export function isTranscriptOnly(
  cfg: { minAnalysisTalkTimeSeconds?: number | undefined },
  talkTimeSeconds: number | null | undefined,
): boolean {
  const min = cfg.minAnalysisTalkTimeSeconds;
  return min !== undefined && talkTimeSeconds != null && talkTimeSeconds < min;
}

/**
 * The host VoiceLink serves call recordings from, e.g.
 * `https://recording.app.voicelink.co.in/client_1150/2026-10-09/<uuid>.mp3`.
 * Default for `VOICELINK_RECORDING_HOSTS` (Manas, 2026-10-09).
 */
export const DEFAULT_VOICELINK_RECORDING_HOST = 'recording.app.voicelink.co.in';

/**
 * VoiceLink recording hosts the server may fetch from. A recording URL is
 * persisted from the carrier's unauthenticated recording webhook, so it is
 * attacker-reachable: the fetcher and the playback proxy only touch an https URL whose
 * PARSED hostname is exact-or-subdomain of an entry here (`recordingHostMatches`).
 *
 * Manas, 2026-10-09: `VOICELINK_RECORDING_HOSTS` UNSET means VoiceLink's own recording
 * host ({@link DEFAULT_VOICELINK_RECORDING_HOST}); SET means exactly the comma-separated
 * list it holds, so an explicitly EMPTY value (`VOICELINK_RECORDING_HOSTS=`) is the empty
 * list and refuses every recording fetch and playback — fail closed, the operator's
 * lever for turning recording access off.
 */
const voicelinkRecordingSchema = z.object({
  allowedHosts: z.array(z.string().min(1)).default([DEFAULT_VOICELINK_RECORDING_HOST]),
});

/**
 * Is `host` a plain public DNS hostname: lowercase labels, at least two, no scheme, port, path,
 * userinfo or wildcard, not an IP literal (the last label is never all digits) and not
 * `localhost`? The redirect allow-list ({@link plivoRecordingSchema}) takes only these, so a
 * typo can never widen it to an address the server should not fetch from.
 */
export function isPlainRecordingHost(host: string): boolean {
  if (host.length > 253 || host === 'localhost' || host.endsWith('.localhost')) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (/^\d+$/.test(labels[labels.length - 1]!)) return false;
  return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

/**
 * Plivo recordings (RC4, **default, pending Manas**). A Plivo recording is fetched with the
 * tenant's credential from exactly `media.plivo.com` (`telephony/recording-access.ts`, B21), and
 * a redirect from there is refused unless its host is on `redirectHosts`
 * (`PLIVO_RECORDING_REDIRECT_HOSTS`, comma-separated, exact hosts). Empty, the default: no
 * redirect is followed, as before RC4. A redirect hop never carries the credential, whatever
 * the list holds. Set it only to a host a refused fetch named in the server's log
 * (`docs/operations.md` "Recordings that will not play"); never guess one.
 */
const plivoRecordingSchema = z.object({
  redirectHosts: z.array(z.string().refine(isPlainRecordingHost, {
    message: 'PLIVO_RECORDING_REDIRECT_HOSTS takes bare lowercase hostnames (e.g. files.example.com): no scheme, port, path, wildcard, IP address or localhost',
  })).default([]),
});

/**
 * Twilio recordings (docs/twilio.md §2.8, RC4's rule). A Twilio recording is fetched with the
 * account's pair from exactly `api.twilio.com` and this account's own recording path
 * (`telephony/recording-access.ts`); a redirect from there is refused unless its host is on
 * `redirectHosts` (`TWILIO_RECORDING_REDIRECT_HOSTS`, comma-separated, exact hosts). Empty, the
 * default: no redirect is followed. A redirect hop never carries the credential.
 */
const twilioRecordingSchema = z.object({
  redirectHosts: z.array(z.string().refine(isPlainRecordingHost, {
    message: 'TWILIO_RECORDING_REDIRECT_HOSTS takes bare lowercase hostnames (e.g. files.example.com): no scheme, port, path, wildcard, IP address or localhost',
  })).default([]),
});

/** The customer-data retention period when `AGENCY_RETENTION_DAYS` is unset (SEC100). */
export const DEFAULT_AGENCY_RETENTION_DAYS = 180;

/** The longest retention period a deployment or a tenant may have: ten years (SEC100). */
export const MAX_AGENCY_RETENTION_DAYS = 3650;

const retentionSchema = z.object({
  /** Slack incoming-webhook URL for purge run summaries. Unset = no Slack report. */
  slackWebhookUrl: z.string().url().optional(),
  /** Floor for `agencyRetentionDays` — guards against a fat-fingered env value wiping recent data. */
  minDays: z.coerce.number().int().min(1).default(30),
  /**
   * The customer-data retention period (docs/security.md §6, SEC100, SEC103): calls, attempts,
   * soft-phone and inbound calls, contacts, promises, analyses, automation runs, settled DNC
   * outbox rows, removed DNC entries and roster files older than this are purged. Default 180
   * days; an explicit `AGENCY_RETENTION_DAYS` wins; a tenant's own period
   * (`tenant_data_retention`, set by a super admin) wins over both for that tenant. At most 3650.
   */
  agencyRetentionDays: z.coerce.number().int().min(1).max(MAX_AGENCY_RETENTION_DAYS).default(DEFAULT_AGENCY_RETENTION_DAYS),
  /**
   * Agency transcript retention: `conversation_log` / `transcript_meta` are nulled
   * after this many days while `call_analysis` survives to row expiry. Deliberately
   * NOT floored by `minDays`: holding the verbatim transcript for LESS time than the
   * row is the conservative direction.
   *
   * Manas, 2026-10-09: defaults to 30 days. An unset `AGENCY_TRANSCRIPT_RETENTION_DAYS`
   * falls back to `DIALER_TRANSCRIPT_RETENTION_DAYS`, then to 30 (see the env read).
   */
  agencyTranscriptRetentionDays: z.coerce.number().int().min(1).default(30),
  /**
   * The automation run log (`agency_action_runs`, MV39): a run that has finished (sent, delivered,
   * read, failed, skipped or cancelled) more than this many days ago is deleted, or more than
   * the tenant's retention period ago when that is shorter (a run's payload carries the customer's
   * number and roster fields: call data). Pending and sending runs are never purged. Default 90.
   * Not floored by `minDays`: keeping a run log for less time is the conservative direction.
   */
  agencyActionRunRetentionDays: z.coerce.number().int().min(1).default(90),
  /** How often the purge runs (ms). Default daily. */
  purgeIntervalMs: z.coerce.number().int().min(1000).default(24 * 60 * 60 * 1000),
  /**
   * The scheduled purge counts what it would delete and deletes nothing (SEC103): for a
   * deployment's first run, which takes every row older than its period at once. Read the
   * report (the log line, or the Slack summary), then unset it. Default false.
   */
  purgeDryRun: envBoolean.default(false),
}).superRefine((data, ctx) => {
  // `AGENCY_RETENTION_DAYS` deletes rows, so it answers to the retention floor
  // (`RETENTION_MIN_DAYS`). Refused at boot rather than clamped.
  if (data.agencyRetentionDays < data.minDays) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['agencyRetentionDays'],
      message:
        `AGENCY_RETENTION_DAYS (${data.agencyRetentionDays}) must be >= RETENTION_MIN_DAYS `
        + `(${data.minDays})`,
    });
  }
});

/**
 * Talking style coaching's reading (docs/talking-style.md §10.7, TS13, TS18): a dialler or
 * soft-phone conversation is read for talking style only with at least `minTalkSeconds` of talk
 * (`TALKING_STYLE_MIN_TALK_SECONDS`, default `STYLE_MIN_TALK_SECONDS`, 30), and at most
 * `maxMoments` cited lines are stored per call (`TALKING_STYLE_MAX_MOMENTS`, default and ceiling
 * `STYLE_MOMENTS_MAX`, 16: the column's CHECK). Who is read at all is the tenant's flags'
 * (`agency_talking_style_*`), never config: there is no switch here for every tenant at once (TS4).
 */
const talkingStyleSchema = z.object({
  minTalkSeconds: z.coerce.number().int().min(1).max(3600).default(STYLE_MIN_TALK_SECONDS),
  maxMoments: z.coerce.number().int().min(0).max(STYLE_MOMENTS_MAX).default(STYLE_MOMENTS_MAX),
});

export const analysisConfigSchema = z.object({
  postCallAnalysis: postCallAnalysisSchema.default({}),
  dialerAnalysis: dialerAnalysisSchema.optional(),
  voicelinkRecording: voicelinkRecordingSchema.default({}),
  plivoRecording: plivoRecordingSchema.default({}),
  twilioRecording: twilioRecordingSchema.default({}),
  /** HMAC key for signed recording playback URLs (>= 16 chars); else an ephemeral key. */
  recordingUrlSigningSecret: z.string().optional(),
  retention: retentionSchema.default({}),
  talkingStyle: talkingStyleSchema.default({}),
});

/**
 * The shared key a provider falls back to ({@link SHARED_KEY_ENV}). OPENAI_API_KEY is OpenAI's,
 * so it is used only when no base URL points the client somewhere else.
 */
function fallbackAnalysisKey(env: Env, provider: string | undefined, baseUrl: string | undefined): string | undefined {
  if (provider === 'gemini' || provider === 'anthropic') return env[SHARED_KEY_ENV[provider]];
  if (provider === 'azure_openai') return undefined;
  return baseUrl ? undefined : env[SHARED_KEY_ENV.openai_compatible];
}

/** The fallback provider's settings, or undefined when POST_CALL_ANALYSIS_FALLBACK_PROVIDER is unset or blank. */
function readAnalysisFallbackEnv(env: Env): Record<string, unknown> | undefined {
  const provider = env['POST_CALL_ANALYSIS_FALLBACK_PROVIDER']?.trim();
  if (!provider) return undefined;
  return {
    provider,
    model: env['POST_CALL_ANALYSIS_FALLBACK_MODEL'],
    // The fallback has no base URL: openai_compatible is OpenAI itself.
    // Blank is unset: the shared key, not an empty one. No key at all is refused at boot.
    apiKey: blankAsUnset(env['POST_CALL_ANALYSIS_FALLBACK_API_KEY'])
      ?? blankAsUnset(fallbackAnalysisKey(env, provider, undefined)),
    temperature: env['POST_CALL_ANALYSIS_FALLBACK_TEMPERATURE'],
  };
}

export function readAnalysisEnv(env: Env): Record<string, unknown> {
  const provider = env['POST_CALL_ANALYSIS_PROVIDER'];
  return {
    postCallAnalysis: {
      enabled: env['POST_CALL_ANALYSIS_ENABLED'],
      provider,
      apiKey: env['POST_CALL_ANALYSIS_API_KEY'] ?? fallbackAnalysisKey(env, provider, env['POST_CALL_ANALYSIS_BASE_URL']),
      model: env['POST_CALL_ANALYSIS_MODEL'],
      baseUrl: env['POST_CALL_ANALYSIS_BASE_URL'],
      headers: env['POST_CALL_ANALYSIS_HEADERS'],
      structuredOutput: env['POST_CALL_ANALYSIS_STRUCTURED_OUTPUT'],
      temperature: env['POST_CALL_ANALYSIS_TEMPERATURE'],
      input: env['POST_CALL_ANALYSIS_INPUT'],
      thinkingLevel: env['POST_CALL_ANALYSIS_THINKING_LEVEL'],
      serviceTier: env['POST_CALL_ANALYSIS_SERVICE_TIER'],
      timeoutMs: env['POST_CALL_ANALYSIS_TIMEOUT_MS'],
      maxConversationTurns: env['POST_CALL_ANALYSIS_MAX_TURNS'],
      azureApiKey: env['POST_CALL_ANALYSIS_AZURE_API_KEY'],
      azureEndpoint: env['POST_CALL_ANALYSIS_AZURE_ENDPOINT'],
      azureApiVersion: env['POST_CALL_ANALYSIS_AZURE_API_VERSION'],
      azureDeployment: env['POST_CALL_ANALYSIS_AZURE_DEPLOYMENT'],
      maxOutputTokens: env['POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS'],
      anthropicThinking: env['POST_CALL_ANALYSIS_ANTHROPIC_THINKING'],
      anthropicEffort: env['POST_CALL_ANALYSIS_ANTHROPIC_EFFORT'],
      fallback: readAnalysisFallbackEnv(env),
    },
    dialerAnalysis: env['DIALER_ANALYSIS_ENABLED'] ? {
      enabled: env['DIALER_ANALYSIS_ENABLED'],
      transcriber: env['DIALER_TRANSCRIBER'],
      geminiModel: env['DIALER_TRANSCRIBE_MODEL'],
      // Dedicated transcriber key, else the shared flat Gemini key (M4: prefer dedicated).
      geminiApiKey: env['DIALER_TRANSCRIBE_API_KEY'] ?? env['GEMINI_API_KEY'],
      sarvamApiKey: env['DIALER_TRANSCRIBE_SARVAM_API_KEY'] ?? env['SARVAM_API_KEY'],
      transcribeTimeoutMs: env['DIALER_TRANSCRIBE_TIMEOUT_MS'],
      transcribeWindowSeconds: env['DIALER_TRANSCRIBE_WINDOW_SECONDS'],
      transcribeMaxOutputTokens: env['DIALER_TRANSCRIBE_MAX_OUTPUT_TOKENS'],
      transcribeThinkingLevel: env['DIALER_TRANSCRIBE_THINKING_LEVEL'],
      transcribeServiceTier: env['DIALER_TRANSCRIBE_SERVICE_TIER'],
      maxRecordingBytes: env['DIALER_MAX_RECORDING_BYTES'],
      minTalkTimeSeconds: env['DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS'],
      minAnalysisTalkTimeSeconds: env['DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS'],
      recordingWaitMinutes: env['DIALER_ANALYSIS_RECORDING_WAIT_MINUTES'],
      maxAttempts: env['DIALER_ANALYSIS_MAX_ATTEMPTS'],
      maxAttemptsTotal: env['DIALER_ANALYSIS_MAX_ATTEMPTS_TOTAL'],
      concurrency: env['DIALER_ANALYSIS_CONCURRENCY'],
      processes: env['ANALYSIS_WORKERS'],
      memoryBudgetBytes: env['DIALER_ANALYSIS_MEMORY_BUDGET_BYTES'],
      pollIntervalMs: env['DIALER_ANALYSIS_POLL_INTERVAL_MS'],
      settleSeconds: env['DIALER_ANALYSIS_SETTLE_SECONDS'],
      recordingFetchRetries: env['DIALER_ANALYSIS_RECORDING_FETCH_RETRIES'],
      recordingFetchRetryDelaySeconds: env['DIALER_ANALYSIS_RECORDING_FETCH_RETRY_DELAY_SECONDS'],
    } : undefined,
    voicelinkRecording: {
      // Unset → the schema default; set (even to '') → exactly the parsed list.
      allowedHosts: env['VOICELINK_RECORDING_HOSTS'] === undefined
        ? undefined
        : env['VOICELINK_RECORDING_HOSTS']
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
    },
    plivoRecording: {
      redirectHosts: (env['PLIVO_RECORDING_REDIRECT_HOSTS'] ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    },
    twilioRecording: {
      redirectHosts: (env['TWILIO_RECORDING_REDIRECT_HOSTS'] ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    },
    recordingUrlSigningSecret: env['RECORDING_URL_SIGNING_SECRET'],
    retention: {
      slackWebhookUrl: env['RETENTION_SLACK_WEBHOOK_URL'],
      minDays: env['RETENTION_MIN_DAYS'],
      agencyRetentionDays: env['AGENCY_RETENTION_DAYS'],
      // Fallback order: the agency window, else the dialer-wide one, else 30.
      agencyTranscriptRetentionDays: env['AGENCY_TRANSCRIPT_RETENTION_DAYS'] ?? env['DIALER_TRANSCRIPT_RETENTION_DAYS'],
      agencyActionRunRetentionDays: env['AGENCY_ACTION_RUN_RETENTION_DAYS'],
      purgeIntervalMs: env['RETENTION_PURGE_INTERVAL_MS'],
      purgeDryRun: env['RETENTION_PURGE_DRY_RUN'],
    },
    talkingStyle: {
      minTalkSeconds: env['TALKING_STYLE_MIN_TALK_SECONDS'],
      maxMoments: env['TALKING_STYLE_MAX_MOMENTS'],
    },
  };
}
