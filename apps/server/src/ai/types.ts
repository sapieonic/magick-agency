/**
 * The one shape every AI call in this server goes through. Post-call analysis and
 * the Gemini transcriber both talk to a provider only through an {@link AiClient}
 * built by `createAiClient` (`ai/factory.ts`); nothing else imports a provider SDK.
 *
 * A client does ONE request per call and translates the provider's answer into this
 * neutral shape. Retry policy, windowing, prompt building and what a finish reason
 * means for the job stay with the caller, which knows the domain.
 *
 * Adding a provider: a value in {@link AiProvider}, its config in
 * {@link AiClientConfig}, a client class, and one entry in the factory's builder map
 * (the map is typed over `AiProvider`, so a missing entry does not compile).
 */

export type AiProvider = 'openai_compatible' | 'azure_openai' | 'gemini' | 'anthropic';

/**
 * What the request is for. Lets a provider apply tuning that is specific to its model
 * family without the caller knowing the family (Gemini: thinking settings and
 * sampling). It is also the label on every log line.
 */
export type AiPurpose = 'post_call_analysis' | 'transcription';

/** How an OpenAI-compatible endpoint is asked for JSON. */
export type AiStructuredOutputMode = 'json_schema' | 'json_object';

export interface OpenAiCompatibleClientConfig {
  provider: 'openai_compatible';
  /** Model id the endpoint expects, e.g. `gpt-4o-mini`, `llama-3.1-70b`. */
  model: string;
  /**
   * Bearer key. Optional only when `baseUrl` is set: a self-hosted endpoint
   * (vLLM, Ollama, a gateway on a private network) may not check one.
   */
  apiKey?: string;
  /** Base URL including the version path, e.g. `https://openrouter.ai/api/v1`. Unset = OpenAI. */
  baseUrl?: string;
  /** Extra headers on every request (e.g. OpenRouter's `HTTP-Referer`, a gateway's tenant header). */
  headers?: Record<string, string>;
  /**
   * `json_schema` (the default) sends the schema as `response_format`. `json_object`
   * is for endpoints that only support JSON mode: the schema is then given to the
   * model in the system message, and the caller's own parsing is the only check.
   */
  structuredOutput?: AiStructuredOutputMode;
  /** Default per-request timeout; a request's own `timeoutMs` wins. */
  timeoutMs?: number;
}

export interface AzureOpenAiClientConfig {
  provider: 'azure_openai';
  /** Sent as the request's `model`; also the deployment when `deployment` is unset. */
  model: string;
  apiKey: string;
  /** `https://<resource>.openai.azure.com` */
  endpoint: string;
  apiVersion: string;
  deployment?: string;
  timeoutMs?: number;
}

/** Gemini 3.x thinking levels (sent upper-cased). */
export const GEMINI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'] as const;
export type GeminiThinkingLevel = (typeof GEMINI_THINKING_LEVELS)[number];
/**
 * What a Gemini thinking-level setting takes: a level, or `model_default`, which sends no
 * `thinkingConfig` (the model's own default thinking).
 */
export const GEMINI_THINKING_SETTINGS = [...GEMINI_THINKING_LEVELS, 'model_default'] as const;
export type GeminiThinkingSetting = (typeof GEMINI_THINKING_SETTINGS)[number];
/**
 * The thinking level of a Gemini 3.x request when none is configured, transcription and
 * analysis alike: `low`, the cheaper default (thinking is billed as output). Each setting that
 * picks one says how to go back: `medium` was transcription's, `model_default` analysis's.
 */
export const DEFAULT_GEMINI_THINKING_LEVEL: GeminiThinkingLevel = 'low';

/** Gemini API service tiers (`@google/genai` `ServiceTier`), sent as given. */
export const GEMINI_SERVICE_TIERS = ['flex', 'standard', 'priority'] as const;
export type GeminiServiceTier = (typeof GEMINI_SERVICE_TIERS)[number];
/**
 * The service tier of Gemini transcription and analysis when none is configured: `flex`, half
 * the price of standard but slower (Google targets 1-15 minutes a request) and refused while
 * Google is short of capacity. The config blocks apply it, with the longer timeouts it needs
 * (`config/blocks/analysis.ts`); `standard` goes back to the API's default tier.
 */
export const DEFAULT_GEMINI_SERVICE_TIER: GeminiServiceTier = 'flex';

export interface GeminiClientConfig {
  provider: 'gemini';
  /** e.g. `gemini-3.5-flash`. */
  model: string;
  apiKey: string;
  /**
   * Gemini 3.x `thinkingLevel` for every request of this client (sent upper-cased). Unset:
   * {@link DEFAULT_GEMINI_THINKING_LEVEL} (`low`), whatever the purpose. `model_default` sends
   * no `thinkingConfig`: the model's own default thinking. Earlier models have no thinking
   * level: there a `transcription` request keeps thinking off (`thinkingBudget: 0`) and any
   * other the model's default, whatever this says. Not every model takes every level (some
   * refuse `minimal`).
   */
  thinkingLevel?: GeminiThinkingSetting;
  /**
   * The request's `serviceTier` (`@google/genai` `ServiceTier`; the SDK sends it at the top of
   * the request body): `flex` is cheaper, lower priority and slower. Unset or `standard`: none is
   * sent (the API's default, standard), so `standard` is the request made before the setting.
   * The client applies no default: the config blocks do ({@link DEFAULT_GEMINI_SERVICE_TIER}).
   */
  serviceTier?: GeminiServiceTier;
  /** Default per-request timeout, and the deadline for an uploaded file to become usable. */
  timeoutMs?: number;
}

/** Anthropic thinking: `off` sends `{type: "disabled"}`, `adaptive` lets the model decide. */
export const ANTHROPIC_THINKING_MODES = ['off', 'adaptive'] as const;
export type AnthropicThinking = (typeof ANTHROPIC_THINKING_MODES)[number];
/** `output_config.effort` levels this server lets an operator pick. */
export const ANTHROPIC_EFFORTS = ['low', 'medium', 'high'] as const;
export type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number];

export interface AnthropicClientConfig {
  provider: 'anthropic';
  /** The Claude model id. Never defaulted: the operator names it (`POST_CALL_ANALYSIS_MODEL`). */
  model: string;
  apiKey: string;
  /**
   * `max_tokens`, which Anthropic requires on every request. Thinking, when on, counts
   * toward it. A request's own `maxOutputTokens` wins.
   */
  maxOutputTokens: number;
  thinking: AnthropicThinking;
  effort: AnthropicEffort;
  /** Default per-request timeout; a request's own `timeoutMs` wins. */
  timeoutMs?: number;
}

export type AiClientConfig =
  | OpenAiCompatibleClientConfig
  | AzureOpenAiClientConfig
  | GeminiClientConfig
  | AnthropicClientConfig;

/** A file uploaded to the provider, referenced from a request instead of sent inline. */
export interface AiFile {
  readonly provider: AiProvider;
  /** Provider's handle, used to delete it. */
  readonly id: string;
  readonly uri: string;
  readonly mimeType: string;
}

export type AiInputPart =
  | { type: 'text'; text: string }
  | { type: 'file'; file: AiFile };

/**
 * The text parts of a text-only provider's user turn, joined by a blank line. A file part throws
 * `unsupported_operation` with `fileRefusal` as the message.
 */
export function joinTextInput(input: AiInputPart[], provider: AiProvider, fileRefusal: string): string {
  return input.map((part) => {
    if (part.type !== 'text') throw new AiError('unsupported_operation', provider, fileRefusal);
    return part.text;
  }).join('\n\n');
}

/** A JSON Schema plus the name and strictness OpenAI's `json_schema` response format wants. */
export interface AiJsonSchema {
  name: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export interface AiJsonRequest {
  purpose: AiPurpose;
  system?: string;
  /** The user turn: text and file parts, in order. */
  input: AiInputPart[];
  schema: AiJsonSchema;
  /** Omitted = the provider's default. A provider may drop it for models that must not set it. */
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

/**
 * Normalised finish:
 * - `stop`: complete;
 * - `max_tokens`: cut off by the output ceiling;
 * - `blocked`: refused by a safety or content filter, on input or output;
 * - `no_output`: no candidate or choice came back at all;
 * - `other`: anything else (`providerFinishReason` has the raw value).
 */
export type AiFinish = 'stop' | 'max_tokens' | 'blocked' | 'no_output' | 'other';

export interface AiUsage {
  inputTokens?: number;
  /**
   * Output tokens as the provider bills them. Thinking is part of it on Anthropic and the OpenAI
   * clients, but not on Gemini, which reports and bills `thoughtTokens` on top: the billed output
   * is `outputTokens + thoughtTokens` there, and `outputTokens` alone everywhere else.
   */
  outputTokens?: number;
  /** Thinking (reasoning) tokens, when reported: extra to `outputTokens` on Gemini only. */
  thoughtTokens?: number;
  totalTokens?: number;
  /** Prompt tokens read from the provider's cache (Anthropic); part of `inputTokens`. */
  cacheReadInputTokens?: number;
  /** Prompt tokens written to the provider's cache (Anthropic); part of `inputTokens`. */
  cacheCreationInputTokens?: number;
}

/**
 * An {@link AiUsage} as a per-request log line names it (the transcriber's window line and the
 * analysis's response line alike), each count only when reported. `candidateTokens` is the
 * provider's billed output: thinking included on Anthropic and OpenAI, not on Gemini, whose
 * `thoughtTokens` are billed on top. Sum `candidateTokens + thoughtTokens` for Gemini lines only.
 */
export interface AiUsageLogFields {
  promptTokens?: number;
  candidateTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export function usageLogFields(usage: AiUsage): AiUsageLogFields {
  return {
    ...(usage.inputTokens != null ? { promptTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens != null ? { candidateTokens: usage.outputTokens } : {}),
    ...(usage.thoughtTokens != null ? { thoughtTokens: usage.thoughtTokens } : {}),
    ...(usage.totalTokens != null ? { totalTokens: usage.totalTokens } : {}),
  };
}

export interface AiJsonResponse {
  /** The model's text (the JSON, unparsed). Empty when there was none. */
  text: string;
  finish: AiFinish;
  /** The provider's own finish reason, verbatim. */
  providerFinishReason?: string;
  finishMessage?: string;
  /** Set when the provider refused the prompt itself (Gemini `promptFeedback`). */
  blockReason?: string;
  blockReasonMessage?: string;
  usage: AiUsage;
  model: string;
  modelVersion?: string;
  /** Tokens in the returned candidate, when the provider reports it. */
  outputTokenCount?: number;
}

export interface AiClientCapabilities {
  /** `uploadFile` works and `file` input parts are accepted (audio, for transcription). */
  fileInput: boolean;
}

export interface AiClient {
  readonly provider: AiProvider;
  readonly model: string;
  readonly capabilities: AiClientCapabilities;
  /** One request for a JSON answer that should match `req.schema`. */
  generateJson(req: AiJsonRequest): Promise<AiJsonResponse>;
  /**
   * Upload a file and wait until the provider can use it. Throws `unsupported_operation`
   * unless `capabilities.fileInput`. The caller owns deleting it.
   */
  uploadFile(data: Buffer, mimeType: string): Promise<AiFile>;
  deleteFile(file: AiFile): Promise<void>;
}

/**
 * - `rate_limited`: 429 or quota exhaustion; the caller should back off, not count a failure;
 * - `timeout`: a deadline this layer enforces passed (an uploaded file never became usable);
 * - `unsupported_input`: the provider could not process the input (a file it rejected);
 * - `unsupported_operation`: this provider or config cannot do what was asked;
 * - `invalid_config`: the client config is missing something required;
 * - `refused`: the provider's safety system declined to answer this input (Anthropic's
 *   `stop_reason: refusal`); the same input is refused again;
 * - `output_truncated`: the answer hit the output ceiling before it was complete (Anthropic's
 *   `stop_reason: max_tokens`); the same request with the same ceiling is cut off again;
 * - `request_failed`: everything else.
 */
export type AiErrorKind =
  | 'rate_limited'
  | 'timeout'
  | 'unsupported_input'
  | 'unsupported_operation'
  | 'invalid_config'
  | 'refused'
  | 'output_truncated'
  | 'request_failed';

/**
 * Kinds that no later attempt fixes either: the same input, settings and model get the same
 * answer ({@link isPermanentAiError}).
 */
const PERMANENT_AI_ERROR_KINDS: ReadonlySet<AiErrorKind> = new Set<AiErrorKind>([
  'unsupported_input', 'unsupported_operation', 'invalid_config', 'refused', 'output_truncated',
]);

/** Kinds that asking again moments later cannot fix (rate limits want a longer backoff). */
const NOT_RETRIED_IN_PLACE: ReadonlySet<AiErrorKind> = new Set<AiErrorKind>(['rate_limited', ...PERMANENT_AI_ERROR_KINDS]);

/**
 * True for an {@link AiError} of a kind no later attempt fixes. The analysis runner fails such a
 * job at once; the analysis service reads it to tell a failure worth retrying from one that is
 * not when both its providers failed. Anything else (a rate limit included) is false.
 */
export function isPermanentAiError(err: unknown): boolean {
  return err instanceof AiError && PERMANENT_AI_ERROR_KINDS.has(err.kind);
}

/**
 * What a vendor said about a `rate_limited` error, as far as it said anything. Logged so an
 * operator can tell a short per-minute limit from an exhausted daily quota or a billing stop,
 * which all pause the worker alike: a quota arrives as HTTP 429, while Gemini reports depleted
 * prepaid credits as a 402 `RESOURCE_EXHAUSTED` with no `quotaIds`. Nothing branches on it.
 */
export interface AiRateLimitDetail {
  /** The vendor's own code: Gemini's `RESOURCE_EXHAUSTED`, OpenAI's `insufficient_quota` or `rate_limit_exceeded`. */
  vendorCode?: string;
  /** The quotas the vendor says were exceeded (Gemini's QuotaFailure `quotaId`s, e.g. `GenerateRequestsPerDayPerProjectPerModel`). */
  quotaIds?: string[];
  /** The vendor's own retry hint in seconds (Gemini's RetryInfo `retryDelay`, a `retry-after` header). */
  retryAfterSeconds?: number;
  /** The vendor's human-readable message, without the SDK's JSON wrapping. */
  vendorMessage?: string;
}

/**
 * A vendor's retry hint as whole seconds: a number, or a header's text (`perSecond` 1000 for a
 * value in milliseconds). Undefined for anything that is not a non-negative number, an empty
 * header or an HTTP-date included.
 */
export function retryAfterSeconds(raw: unknown, perSecond = 1): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n / perSecond) : undefined;
}

export class AiError extends Error {
  /** Set on `rate_limited` errors when the vendor's response said why. */
  readonly rateLimit?: AiRateLimitDetail;
  /**
   * Set when the provider answered (and billed) but the answer was unusable: a refusal or a
   * cut-off answer. What the request cost, for the caller's per-request log line.
   */
  readonly usage?: AiUsage;
  /** The provider's own finish reason, verbatim, when it answered. */
  readonly providerFinishReason?: string;

  constructor(
    readonly kind: AiErrorKind,
    readonly provider: AiProvider,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown; rateLimit?: AiRateLimitDetail; usage?: AiUsage; providerFinishReason?: string },
  ) {
    super(message, options);
    this.name = 'AiError';
    this.rateLimit = options?.rateLimit;
    this.usage = options?.usage;
    this.providerFinishReason = options?.providerFinishReason;
  }

  /** Read by `utils/retry.ts`: these kinds are not retried in place. */
  get nonRetryable(): boolean {
    return NOT_RETRIED_IN_PLACE.has(this.kind);
  }
}
