import type { AppConfig } from '../config/schema.js';
import { PostCallAnalysisService } from './analysis.service.js';
import { aiClientConfigProblem, anthropicSettingsWarnings, createAiClient, type AiClient, type AiClientConfig } from '../ai/index.js';
import { isGemini3Model } from '../ai/gemini.client.js';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'analysis-factory' });

/**
 * The AI client config post-call analysis runs on, from the `postCallAnalysis` block.
 * The API key fallbacks (GEMINI_API_KEY; ANTHROPIC_API_KEY; OPENAI_API_KEY only without a base URL) are
 * already applied by the env reader; Azure's own key wins over the shared one here.
 */
export function postCallAnalysisClientConfig(config: AppConfig): AiClientConfig {
  const pca = config.postCallAnalysis;
  switch (pca.provider) {
    case 'azure_openai':
      return {
        provider: 'azure_openai',
        model: pca.model,
        apiKey: pca.azureApiKey || pca.apiKey || '',
        endpoint: pca.azureEndpoint ?? '',
        apiVersion: pca.azureApiVersion,
        deployment: pca.azureDeployment,
        timeoutMs: pca.timeoutMs,
      };
    case 'gemini':
      return {
        provider: 'gemini',
        model: pca.model,
        apiKey: pca.apiKey ?? '',
        timeoutMs: pca.timeoutMs,
        // Unset sends no thinkingConfig (the model's default), exactly as before the setting.
        ...(pca.thinkingLevel ? { thinkingLevel: pca.thinkingLevel } : {}),
        ...(pca.serviceTier ? { serviceTier: pca.serviceTier } : {}),
      };
    case 'anthropic':
      return anthropicClientConfig(pca, pca.model, pca.apiKey);
    case 'openai_compatible':
      return {
        provider: 'openai_compatible',
        model: pca.model,
        ...(pca.apiKey ? { apiKey: pca.apiKey } : {}),
        ...(pca.baseUrl ? { baseUrl: pca.baseUrl } : {}),
        headers: pca.headers,
        structuredOutput: pca.structuredOutput,
        timeoutMs: pca.timeoutMs,
      };
  }
}

type PostCallAnalysisConfig = AppConfig['postCallAnalysis'];

function anthropicClientConfig(pca: PostCallAnalysisConfig, model: string, apiKey: string | undefined): AiClientConfig {
  return {
    provider: 'anthropic',
    model,
    apiKey: apiKey ?? '',
    maxOutputTokens: pca.maxOutputTokens,
    thinking: pca.anthropicThinking,
    effort: pca.anthropicEffort,
    timeoutMs: pca.timeoutMs,
  };
}

/**
 * The fallback's client config (`POST_CALL_ANALYSIS_FALLBACK_*`), or null when none is set.
 * openai_compatible is OpenAI itself here (no base URL or headers); anthropic shares the
 * block's max output tokens, thinking and effort; gemini its thinking level and service tier
 * (POST_CALL_ANALYSIS_THINKING_LEVEL / _SERVICE_TIER, accepted at boot for a gemini fallback
 * behind another primary); every fallback shares the timeout.
 */
export function postCallAnalysisFallbackClientConfig(config: AppConfig): AiClientConfig | null {
  const pca = config.postCallAnalysis;
  const fb = pca.fallback;
  if (!fb) return null;
  switch (fb.provider) {
    case 'gemini':
      return {
        provider: 'gemini',
        model: fb.model,
        apiKey: fb.apiKey ?? '',
        timeoutMs: pca.timeoutMs,
        ...(pca.thinkingLevel ? { thinkingLevel: pca.thinkingLevel } : {}),
        ...(pca.serviceTier ? { serviceTier: pca.serviceTier } : {}),
      };
    case 'anthropic':
      return anthropicClientConfig(pca, fb.model, fb.apiKey);
    case 'openai_compatible':
      return {
        provider: 'openai_compatible',
        model: fb.model,
        ...(fb.apiKey ? { apiKey: fb.apiKey } : {}),
        timeoutMs: pca.timeoutMs,
      };
  }
}

/**
 * Logs what a known Claude model family refuses of the configured thinking and effort
 * (`ai/anthropic-models.ts`): every request would be refused, so say so at boot.
 */
function warnAnthropicSettings(cfg: AiClientConfig, role: 'primary' | 'fallback'): void {
  if (cfg.provider !== 'anthropic') return;
  for (const warning of anthropicSettingsWarnings(cfg)) {
    log.warn({ model: cfg.model, thinking: cfg.thinking, effort: cfg.effort, role }, `Post-call analysis: ${warning}`);
  }
}

/**
 * The fallback client, or undefined when none is configured. A configured fallback the client
 * layer cannot build (the config block refuses a missing key at boot already) is refused here
 * too, rather than the primary running alone unnoticed.
 */
function createFallback(config: AppConfig): { client: AiClient; temperature: number | null } | undefined {
  const fbConfig = postCallAnalysisFallbackClientConfig(config);
  if (!fbConfig) return undefined;
  const problem = aiClientConfigProblem(fbConfig);
  if (problem) {
    throw new Error(`POST_CALL_ANALYSIS_FALLBACK_PROVIDER is set but ${problem}`);
  }
  warnAnthropicSettings(fbConfig, 'fallback');
  if (fbConfig.provider === 'gemini' && fbConfig.thinkingLevel && !isGemini3Model(fbConfig.model)) {
    log.warn(
      { model: fbConfig.model, thinkingLevel: fbConfig.thinkingLevel, fallback: true },
      'POST_CALL_ANALYSIS_THINKING_LEVEL is a Gemini 3.x setting; this fallback model keeps its default thinking',
    );
  }
  return { client: createAiClient(fbConfig), temperature: config.postCallAnalysis.fallback?.temperature ?? null };
}

export function createAnalysisService(config: AppConfig): PostCallAnalysisService | null {
  if (!config.postCallAnalysis.enabled) {
    log.info('Post-call analysis is disabled');
    return null;
  }

  const clientConfig = postCallAnalysisClientConfig(config);
  const problem = aiClientConfigProblem(clientConfig);
  if (problem) {
    log.warn({ provider: clientConfig.provider }, `Post-call analysis enabled but ${problem} — disabling`);
    return null;
  }

  const client = createAiClient(clientConfig);
  warnAnthropicSettings(clientConfig, 'primary');
  if (clientConfig.provider === 'gemini' && clientConfig.thinkingLevel && !isGemini3Model(clientConfig.model)) {
    log.warn(
      { model: clientConfig.model, thinkingLevel: clientConfig.thinkingLevel },
      'POST_CALL_ANALYSIS_THINKING_LEVEL is a Gemini 3.x setting; this model keeps its default thinking',
    );
  }
  const fallback = createFallback(config);
  log.info(
    {
      provider: client.provider,
      model: client.model,
      input: config.postCallAnalysis.input,
      ...(fallback ? { fallbackProvider: fallback.client.provider, fallbackModel: fallback.client.model } : {}),
    },
    'Post-call analysis service initialized',
  );
  return new PostCallAnalysisService({
    client,
    timeoutMs: config.postCallAnalysis.timeoutMs,
    maxConversationTurns: config.postCallAnalysis.maxConversationTurns,
    temperature: config.postCallAnalysis.temperature,
    input: config.postCallAnalysis.input,
    ...(fallback ? { fallback } : {}),
  });
}

export { PostCallAnalysisService } from './analysis.service.js';
export type { AnalysisAudio, AnalysisOutcome, AnalysisServiceConfig, AnalysisStylePart, AnalyzeOptions } from './analysis.service.js';

// Shipped custom-dimension presets — re-exported here so a consumer that already
// imports the analysis layer finds them without knowing the file. A consumer that
// must not load the analysis service imports `./dimension-presets.js` directly.
export { KB_GROUNDING_DIMENSION, ANALYSIS_DIMENSION_PRESETS } from './dimension-presets.js';
