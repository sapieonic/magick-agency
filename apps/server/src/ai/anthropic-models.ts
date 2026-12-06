import type { AnthropicEffort, AnthropicThinking } from './types.js';

/**
 * Claude model families known to refuse what the Anthropic client sends, by id prefix (the
 * family, never a full model id). Known when this was written (Anthropic's model notes); the
 * Models API is the live source. A match is a warning at boot, not a refusal: a family can
 * change, and the first request answers for certain (a 400, `unsupported_input`).
 *
 * The defaults (thinking off, effort low) suit the current Haiku family, the fast, low-cost
 * model this provider is meant for.
 */
const THINKING_ALWAYS_ON = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-'];
/** No `effort` parameter, and manual thinking (`budget_tokens`) rather than adaptive. */
const NO_EFFORT_OR_ADAPTIVE = ['claude-haiku-4-5'];

const matches = (model: string, prefixes: string[]) => prefixes.some((p) => model.startsWith(p));

/**
 * What a known model family refuses of these settings, one line each, for a boot warning.
 * Empty when nothing is known against them.
 */
export function anthropicSettingsWarnings(cfg: { model: string; thinking: AnthropicThinking; effort: AnthropicEffort }): string[] {
  const model = cfg.model.trim().toLowerCase();
  const warnings: string[] = [];
  if (cfg.thinking === 'off' && matches(model, THINKING_ALWAYS_ON)) {
    warnings.push(
      `${cfg.model} cannot turn thinking off: every request will be refused (400). `
      + 'Set POST_CALL_ANALYSIS_ANTHROPIC_THINKING=adaptive, or use a model that can.',
    );
  }
  if (matches(model, NO_EFFORT_OR_ADAPTIVE)) {
    warnings.push(
      `${cfg.model} takes no effort setting${cfg.thinking === 'adaptive' ? ' and no adaptive thinking' : ''}: `
      + 'every request will be refused (400). Use a newer model.',
    );
  }
  return warnings;
}
