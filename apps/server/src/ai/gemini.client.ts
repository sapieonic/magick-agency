import { createChildLogger } from '@magick-agency/observability';
import {
  AiError,
  DEFAULT_GEMINI_THINKING_LEVEL,
  type AiClient,
  type AiClientConfig,
  type AiFile,
  type AiFinish,
  type AiInputPart,
  type AiJsonRequest,
  type AiJsonResponse,
  type AiPurpose,
  type AiRateLimitDetail,
  type AiUsage,
  type GeminiClientConfig,
  retryAfterSeconds,
} from './types.js';

// Minimal structural types for the parts of @google/genai this client touches. The
// package is ESM-only, so a TYPE-position `import('@google/genai').X` fails under the
// project's CommonJS compile (TS1542); the runtime dynamic `import()` is fine. They
// also keep the SDK trivially mockable in unit tests.
interface GenAIFile {
  uri?: string;
  mimeType?: string;
  name?: string;
  state?: unknown;
}
interface GenAIUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}
interface GenAIGenerateResponse {
  text?: string;
  candidates?: Array<{
    finishReason?: unknown;
    finishMessage?: string;
    tokenCount?: number;
    content?: { parts?: Array<{ text?: string }> };
  }>;
  modelVersion?: string;
  usageMetadata?: GenAIUsageMetadata;
  promptFeedback?: {
    blockReason?: unknown;
    blockReasonMessage?: string;
  };
}
interface GenAIClient {
  files: {
    upload(args: { file: Blob; config?: { mimeType?: string } }): Promise<GenAIFile>;
    get(args: { name: string }): Promise<GenAIFile>;
    delete(args: { name: string }): Promise<unknown>;
  };
  models: {
    generateContent(args: unknown): Promise<GenAIGenerateResponse>;
  };
}
interface GenAIModule {
  GoogleGenAI: new (opts: { apiKey: string; httpOptions?: { timeout?: number } }) => unknown;
  createPartFromUri(uri: string, mimeType: string): unknown;
}

const log = createChildLogger({ component: 'ai-gemini' });

/** Finish reasons that are a content refusal rather than a cut-off or an error. */
const BLOCKED_FINISH_REASONS = new Set(['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION']);

/**
 * Gemini through its own SDK (`@google/genai`), not the OpenAI-compatible endpoint:
 * the Files API (audio for transcription) and `responseJsonSchema` are only here.
 *
 * Model-family tuning lives here so callers never branch on Gemini versions:
 * - **Gemini 3.x**: no sampling overrides (Google's migration guidance), so any
 *   `temperature` is dropped. Every request gets the configured `thinkingLevel`, `LOW`
 *   when none is (`DEFAULT_GEMINI_THINKING_LEVEL`), or none with `model_default` (the
 *   model's own default thinking).
 * - **Gemini 2.x**: `temperature` is sent as given. A `transcription` request turns
 *   thinking off (`thinkingBudget: 0`); any other purpose keeps the model's default
 *   thinking. There is no thinking level before 3.x, so a configured one is not sent.
 * - A configured `serviceTier` goes on every request, any model, except `standard`, the API's
 *   default, which is sent as none, as is no tier.
 */
export class GeminiAiClient implements AiClient {
  readonly provider = 'gemini' as const;
  readonly model: string;
  readonly capabilities = { fileInput: true };
  private sdk: Promise<{ ai: GenAIClient; genai: GenAIModule }> | null = null;

  constructor(private readonly cfg: GeminiClientConfig) {
    this.model = cfg.model;
  }

  async generateJson(req: AiJsonRequest): Promise<AiJsonResponse> {
    const { ai, genai } = await this.load();
    const parts = req.input.map((part) => toGeminiPart(genai, part));

    let resp: GenAIGenerateResponse;
    try {
      resp = await ai.models.generateContent({
        model: this.model,
        contents: [{ role: 'user', parts }],
        config: generationConfig(this.model, req, this.cfg),
      });
    } catch (err) {
      throw classify(err, 'Gemini generateContent failed');
    }
    return toResponse(this.model, resp);
  }

  /** Upload, then poll until the Files API marks it ACTIVE. Deletes it again if it never gets there. */
  async uploadFile(data: Buffer, mimeType: string): Promise<AiFile> {
    const { ai } = await this.load();
    let file: GenAIFile;
    try {
      file = await ai.files.upload({ file: new Blob([data], { type: mimeType }), config: { mimeType } });
    } catch (err) {
      throw classify(err, 'Gemini Files API upload failed');
    }
    try {
      return await this.waitUntilActive(ai, file, mimeType);
    } catch (err) {
      // The caller only owns cleanup once it has the handle; until then it is ours.
      if (file.name) {
        await ai.files.delete({ name: file.name }).catch((deleteErr: unknown) => {
          log.warn({ err: deleteErr, fileName: file.name }, 'Failed to delete a Gemini upload that never became usable');
        });
      }
      throw err;
    }
  }

  async deleteFile(file: AiFile): Promise<void> {
    const { ai } = await this.load();
    try {
      await ai.files.delete({ name: file.id });
    } catch (err) {
      throw classify(err, 'Gemini Files API delete failed');
    }
  }

  private async waitUntilActive(ai: GenAIClient, uploaded: GenAIFile, mimeType: string): Promise<AiFile> {
    let file = uploaded;
    const deadline = Date.now() + (this.cfg.timeoutMs ?? 180_000);
    while (String(file.state) === 'PROCESSING') {
      if (Date.now() > deadline) {
        throw new AiError('timeout', this.provider, 'Timed out waiting for the uploaded file to be processed');
      }
      await sleep(1000);
      try {
        file = await ai.files.get({ name: file.name! });
      } catch (err) {
        throw classify(err, 'Gemini Files API poll failed');
      }
    }
    if (String(file.state) === 'FAILED' || !file.uri) {
      throw new AiError('unsupported_input', this.provider, 'The uploaded file could not be processed');
    }
    return { provider: this.provider, id: file.name!, uri: file.uri, mimeType: file.mimeType ?? mimeType };
  }

  private load(): Promise<{ ai: GenAIClient; genai: GenAIModule }> {
    this.sdk ??= import('@google/genai').then((mod) => {
      const genai = mod as unknown as GenAIModule;
      const ai = new genai.GoogleGenAI({
        apiKey: this.cfg.apiKey,
        ...(this.cfg.timeoutMs !== undefined ? { httpOptions: { timeout: this.cfg.timeoutMs } } : {}),
      }) as GenAIClient;
      return { ai, genai };
    });
    return this.sdk;
  }
}

function toGeminiPart(genai: GenAIModule, part: AiInputPart): unknown {
  if (part.type === 'text') return { text: part.text };
  return genai.createPartFromUri(part.file.uri, part.file.mimeType);
}

function geminiMajor(model: string): number {
  return Number(/^(?:models\/)?gemini-(\d+)/i.exec(model)?.[1]);
}

/**
 * True when this client treats `model` as Gemini 3.x or later, the family that takes a
 * `thinkingLevel` (an alias it cannot read a version from is treated as earlier).
 */
export function isGemini3Model(model: string): boolean {
  const major = geminiMajor(model);
  return Number.isFinite(major) && major >= 3;
}

/** The thinking-level warnings already logged: the factories also run on every call (the enqueue gate). */
const warnedThinkingLevels = new Set<string>();

/**
 * A pre-3 Gemini model has no thinking level, so this client does not send a configured one
 * (`generationConfig`) and the setting that asked for it (`setting`, an env var's name) would
 * otherwise be ignored without a word. Says so once per process for each message, model and
 * level; nothing for another provider, a 3.x model or no level. `use` says what the request
 * does instead: a transcription keeps thinking off, any other purpose the model's default.
 */
export function warnIfThinkingLevelIgnored(
  cfg: AiClientConfig,
  setting: string,
  use: { purpose: AiPurpose; fallback?: boolean },
): void {
  // Only a configured level can be ignored: the default and `model_default` ask for nothing.
  if (cfg.provider !== 'gemini' || !cfg.thinkingLevel || cfg.thinkingLevel === 'model_default' || isGemini3Model(cfg.model)) return;
  const { model, thinkingLevel } = cfg;
  const instead = use.purpose === 'transcription' ? 'keeps thinking off' : 'keeps its default thinking';
  const message = `${setting} is a Gemini 3.x setting; this ${use.fallback ? 'fallback ' : ''}model ${instead}`;
  const key = `${message}\n${model}\n${thinkingLevel}`;
  if (warnedThinkingLevels.has(key)) return;
  warnedThinkingLevels.add(key);
  log.warn({ model, thinkingLevel, ...(use.fallback ? { fallback: true } : {}) }, message);
}

function generationConfig(
  model: string,
  req: AiJsonRequest,
  cfg: Pick<GeminiClientConfig, 'thinkingLevel' | 'serviceTier'>,
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    responseMimeType: 'application/json',
    responseJsonSchema: req.schema.schema,
  };
  if (req.system) config['systemInstruction'] = req.system;
  if (req.maxOutputTokens !== undefined) config['maxOutputTokens'] = req.maxOutputTokens;
  if (req.timeoutMs !== undefined) config['httpOptions'] = { timeout: req.timeoutMs };

  const gemini3 = isGemini3Model(model);
  if (!gemini3 && req.temperature !== undefined) config['temperature'] = req.temperature;
  const level = cfg.thinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL;
  if (gemini3) {
    if (level !== 'model_default') config['thinkingConfig'] = { thinkingLevel: level.toUpperCase() };
  } else if (req.purpose === 'transcription') {
    config['thinkingConfig'] = { thinkingBudget: 0 };
  }
  if (cfg.serviceTier !== undefined && cfg.serviceTier !== 'standard') config['serviceTier'] = cfg.serviceTier;
  return config;
}

function toResponse(model: string, resp: GenAIGenerateResponse): AiJsonResponse {
  const candidate = resp.candidates?.[0];
  const rawFinish = candidate?.finishReason == null ? undefined : String(candidate.finishReason);
  const blockReason = resp.promptFeedback?.blockReason == null ? undefined : String(resp.promptFeedback.blockReason);
  const text = resp.text ?? candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';

  let finish: AiFinish;
  if (!candidate) {
    finish = blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED' ? 'blocked' : 'no_output';
  } else if (rawFinish === undefined || rawFinish === 'STOP') {
    finish = 'stop';
  } else if (rawFinish === 'MAX_TOKENS') {
    finish = 'max_tokens';
  } else {
    finish = BLOCKED_FINISH_REASONS.has(rawFinish) ? 'blocked' : 'other';
  }

  return {
    text,
    finish,
    ...(rawFinish !== undefined ? { providerFinishReason: rawFinish } : {}),
    ...(candidate?.finishMessage ? { finishMessage: candidate.finishMessage } : {}),
    ...(blockReason !== undefined ? { blockReason } : {}),
    ...(resp.promptFeedback?.blockReasonMessage ? { blockReasonMessage: resp.promptFeedback.blockReasonMessage } : {}),
    usage: toUsage(resp.usageMetadata),
    model,
    ...(resp.modelVersion ? { modelVersion: resp.modelVersion } : {}),
    ...(candidate?.tokenCount != null ? { outputTokenCount: candidate.tokenCount } : {}),
  };
}

function toUsage(usage: GenAIUsageMetadata | undefined): AiUsage {
  return {
    ...(usage?.promptTokenCount != null ? { inputTokens: usage.promptTokenCount } : {}),
    ...(usage?.candidatesTokenCount != null ? { outputTokens: usage.candidatesTokenCount } : {}),
    ...(usage?.thoughtsTokenCount != null ? { thoughtTokens: usage.thoughtsTokenCount } : {}),
    ...(usage?.totalTokenCount != null ? { totalTokens: usage.totalTokenCount } : {}),
  };
}

/** 429 / RESOURCE_EXHAUSTED is rate limiting; everything else is a failed request. */
function classify(err: unknown, context: string): AiError {
  const message = (err as Error)?.message ?? String(err);
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined;
  if (status === 429 || /RESOURCE_EXHAUSTED|rate limit|quota/i.test(message)) {
    return new AiError('rate_limited', 'gemini', `${context}: ${message}`, status, {
      cause: err,
      rateLimit: geminiRateLimitDetail(message),
    });
  }
  return new AiError('request_failed', 'gemini', `${context}: ${message}`, status, { cause: err });
}

const QUOTA_FAILURE_TYPE = 'type.googleapis.com/google.rpc.QuotaFailure';
const RETRY_INFO_TYPE = 'type.googleapis.com/google.rpc.RetryInfo';

/**
 * What Gemini said about a 429. The SDK's `ApiError` message is the response body as JSON,
 * `{"error":{"code":429,"message":…,"status":"RESOURCE_EXHAUSTED","details":[…]}}`, whose
 * details name the exceeded quotas (QuotaFailure) and a retry delay (RetryInfo, `"36s"`).
 * Anything that does not parse yields what could be read, never a throw.
 */
export function geminiRateLimitDetail(message: string): AiRateLimitDetail {
  const start = message.indexOf('{');
  if (start < 0) return {};
  let body: unknown;
  try {
    body = JSON.parse(message.slice(start));
  } catch {
    return {};
  }
  const error = (body as { error?: unknown } | null)?.error;
  if (!error || typeof error !== 'object') return {};
  const { message: vendorMessage, status, details } = error as {
    message?: unknown; status?: unknown; details?: unknown;
  };
  const detail: AiRateLimitDetail = {};
  // A canonical code (RESOURCE_EXHAUSTED); a non-JSON 429 body puts the HTTP status text here.
  if (typeof status === 'string' && /^[A-Z][A-Z_]*$/.test(status)) detail.vendorCode = status;
  if (typeof vendorMessage === 'string' && vendorMessage) detail.vendorMessage = vendorMessage;
  if (!Array.isArray(details)) return detail;
  const quotaIds = new Set<string>();
  for (const d of details as Array<Record<string, unknown> | null>) {
    if (d?.['@type'] === QUOTA_FAILURE_TYPE && Array.isArray(d.violations)) {
      for (const v of d.violations as Array<{ quotaId?: unknown } | null>) {
        if (typeof v?.quotaId === 'string' && v.quotaId) quotaIds.add(v.quotaId);
      }
    } else if (d?.['@type'] === RETRY_INFO_TYPE && typeof d.retryDelay === 'string') {
      detail.retryAfterSeconds = retryAfterSeconds(Number.parseFloat(d.retryDelay)); // "36.5s"
    }
  }
  if (quotaIds.size > 0) detail.quotaIds = [...quotaIds];
  return detail;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
