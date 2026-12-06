// The AI client layer: every call to an AI provider goes out through a client built
// here. See `types.ts` for the contract and how to add a provider.
export { createAiClient, aiClientConfigProblem } from './factory.js';
export { AiError, PERMANENT_AI_ERROR_KINDS, retryAfterSeconds } from './types.js';
export { anthropicSettingsWarnings } from './anthropic-models.js';
export type {
  AiClient,
  AiClientCapabilities,
  AiClientConfig,
  AiErrorKind,
  AiFile,
  AiFinish,
  AiInputPart,
  AiJsonRequest,
  AiJsonResponse,
  AiJsonSchema,
  AiProvider,
  AiPurpose,
  AiRateLimitDetail,
  AiStructuredOutputMode,
  AiUsage,
  AnthropicClientConfig,
  AnthropicEffort,
  AnthropicThinking,
  AzureOpenAiClientConfig,
  GeminiClientConfig,
  OpenAiCompatibleClientConfig,
} from './types.js';
