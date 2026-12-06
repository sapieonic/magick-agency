import Anthropic, {
  APIError,
  AuthenticationError,
  BadRequestError,
  ContentTooLargeError,
  CredentialsError,
  NotFoundError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
} from '@anthropic-ai/sdk';
import { adaptSchemaForAnthropic } from './anthropic-schema.js';
import {
  AiError,
  type AiClient,
  type AiFile,
  type AiFinish,
  type AiJsonRequest,
  type AiJsonResponse,
  type AiRateLimitDetail,
  type AiUsage,
  type AnthropicClientConfig,
  retryAfterSeconds,
} from './types.js';

/**
 * Anthropic's Messages API through its own SDK, for transcript-only JSON answers (post-call
 * analysis). Claude takes text, images and PDFs, not audio, so `fileInput` is false.
 *
 * What it sends: the system prompt, one user turn of text, the schema as
 * `output_config.format` (adapted to Anthropic's schema limits, `anthropic-schema.ts`), the
 * configured `max_tokens`, `effort` and thinking (`off` sends `{type: "disabled"}`, because
 * newer Claude models think by default). Never `temperature`, `top_p` or `top_k`: current
 * Claude models refuse non-default sampling with a 400, so a request's `temperature` is dropped.
 * No assistant prefill (refused too).
 *
 * What it reads: the `text` blocks only, by type, since a response with thinking on opens with
 * `thinking` blocks. Unlike the other clients it throws on two finishes, because the caller
 * would otherwise parse half an answer: `refusal` is `refused` and `max_tokens` (or the context
 * window running out) is `output_truncated`, both not retried in place (`utils/retry.ts`),
 * since the same request gets the same answer.
 *
 * Errors use the SDK's classes: 429 is `rate_limited` and a 402 billing stop is too (the
 * worker backs off without spending an attempt); 401, 403 and 404 (key, access, model) are
 * `invalid_config`; 400, 413 and 422 are `unsupported_input`; 5xx (529 overloaded included),
 * timeouts and connection errors are `request_failed`, which the caller retries. The SDK's own
 * retries are off: one request per call, as with every client here.
 */
export class AnthropicAiClient implements AiClient {
  readonly provider = 'anthropic' as const;
  readonly model: string;
  readonly capabilities = { fileInput: false };
  private readonly client: Anthropic;

  constructor(private readonly cfg: AnthropicClientConfig) {
    this.model = cfg.model;
    // An explicit key, so the SDK reads no credential from the environment or disk.
    this.client = new Anthropic({ apiKey: cfg.apiKey, maxRetries: 0 });
  }

  async generateJson(req: AiJsonRequest): Promise<AiJsonResponse> {
    const userText = req.input.map((part) => {
      if (part.type !== 'text') {
        throw new AiError('unsupported_operation', this.provider, 'anthropic does not accept file input here');
      }
      return part.text;
    }).join('\n\n');

    const body: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: req.maxOutputTokens ?? this.cfg.maxOutputTokens,
      ...(req.system ? { system: req.system } : {}),
      messages: [{ role: 'user', content: userText }],
      thinking: this.cfg.thinking === 'adaptive' ? { type: 'adaptive' } : { type: 'disabled' },
      output_config: {
        effort: this.cfg.effort,
        format: { type: 'json_schema', schema: adaptSchemaForAnthropic(req.schema.schema) },
      },
    };

    const timeoutMs = req.timeoutMs ?? this.cfg.timeoutMs;
    let message: Anthropic.Message;
    try {
      message = await this.client.messages.create(body, timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
    } catch (err) {
      throw toAiError(err);
    }
    return toResponse(this.model, message);
  }

  async uploadFile(): Promise<AiFile> {
    throw new AiError('unsupported_operation', this.provider, 'anthropic does not support file upload here');
  }

  async deleteFile(): Promise<void> {
    throw new AiError('unsupported_operation', this.provider, 'anthropic does not support file upload here');
  }
}

function toResponse(model: string, message: Anthropic.Message): AiJsonResponse {
  const stop = message.stop_reason;
  if (stop === 'refusal') {
    const category = message.stop_details?.category ?? 'unspecified';
    throw new AiError('refused', 'anthropic', `anthropic declined to answer (stop_reason refusal, category ${category})`);
  }
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') {
    throw new AiError(
      'output_truncated',
      'anthropic',
      `anthropic stopped before the answer was complete (stop_reason ${stop}, ${message.usage.output_tokens} output tokens)`,
    );
  }

  const texts = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
  let finish: AiFinish;
  if (texts.length === 0) finish = 'no_output';
  else if (stop === 'end_turn' || stop === 'stop_sequence' || stop === null) finish = 'stop';
  else finish = 'other';

  return {
    text: texts.join(''),
    finish,
    ...(stop ? { providerFinishReason: stop } : {}),
    usage: toUsage(message.usage),
    model,
    ...(message.model ? { modelVersion: message.model } : {}),
    outputTokenCount: message.usage.output_tokens,
  };
}

/**
 * `inputTokens` is the whole prompt, as the other providers count it: Anthropic's
 * `input_tokens` leaves out what was read from or written to its cache, so those are added
 * back and also reported apart. `outputTokens` includes thinking, as billed.
 */
function toUsage(usage: Anthropic.Usage): AiUsage {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const input = usage.input_tokens + cacheRead + cacheCreation;
  const thinking = usage.output_tokens_details?.thinking_tokens;
  return {
    inputTokens: input,
    outputTokens: usage.output_tokens,
    ...(thinking != null ? { thoughtTokens: thinking } : {}),
    totalTokens: input + usage.output_tokens,
    ...(usage.cache_read_input_tokens != null ? { cacheReadInputTokens: usage.cache_read_input_tokens } : {}),
    ...(usage.cache_creation_input_tokens != null ? { cacheCreationInputTokens: usage.cache_creation_input_tokens } : {}),
  };
}

function toAiError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof APIError) {
    const status = typeof err.status === 'number' ? err.status : undefined;
    const opts = { cause: err };
    if (err instanceof RateLimitError || err instanceof PaymentRequiredError) {
      return new AiError('rate_limited', 'anthropic', message, status, { ...opts, rateLimit: anthropicRateLimitDetail(err) });
    }
    if (err instanceof AuthenticationError || err instanceof PermissionDeniedError || err instanceof NotFoundError) {
      return new AiError('invalid_config', 'anthropic', message, status, opts);
    }
    if (err instanceof BadRequestError || err instanceof ContentTooLargeError || err instanceof UnprocessableEntityError) {
      return new AiError('unsupported_input', 'anthropic', message, status, opts);
    }
    // Every 5xx (InternalServerError, 529 overloaded included), a connection error, a timeout,
    // or another status asking again can help with.
    return new AiError('request_failed', 'anthropic', message, status, opts);
  }
  if (err instanceof CredentialsError) return new AiError('invalid_config', 'anthropic', message, undefined, { cause: err });
  return new AiError('request_failed', 'anthropic', message, undefined, { cause: err });
}

/**
 * What Anthropic said about a 429 or 402: the stable `error_code` when there is one
 * (`enforced_spend_limit_reached` is the tier's monthly spend cap), else the error `type`
 * (`rate_limit_error`, `billing_error`); the body's message; the `retry-after` header.
 */
function anthropicRateLimitDetail(err: APIError): AiRateLimitDetail {
  const detail: AiRateLimitDetail = {};
  const code = err.errorCode ?? err.type;
  if (code) detail.vendorCode = code;
  if (err.apiMessage) detail.vendorMessage = err.apiMessage;
  const retryAfter = retryAfterSeconds(err.headers?.get('retry-after') ?? undefined);
  if (retryAfter !== undefined) detail.retryAfterSeconds = retryAfter;
  return detail;
}
