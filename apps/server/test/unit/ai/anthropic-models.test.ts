import { describe, it, expect } from 'vitest';
import { anthropicSettingsWarnings } from '../../../src/ai/anthropic-models.js';

/**
 * Model ids here are family prefixes plus a test suffix: the check matches by family, and no
 * real model id is needed to exercise it.
 */
describe('anthropicSettingsWarnings', () => {
  it('nothing against the defaults on a model it knows nothing against (the defaults suit the current Haiku)', () => {
    expect(anthropicSettingsWarnings({ model: 'test-model', thinking: 'off', effort: 'low' })).toEqual([]);
    expect(anthropicSettingsWarnings({ model: 'claude-haiku-5-5-test', thinking: 'off', effort: 'low' })).toEqual([]);
  });

  it.each(['claude-sonnet-5-5-test', 'claude-opus-5-5-test', 'claude-fable-test', ' Claude-Sonnet-5-5-test'])(
    '%s: thinking off is refused, so a warning naming the setting; adaptive is fine',
    (model) => {
      const [warning, ...rest] = anthropicSettingsWarnings({ model, thinking: 'off', effort: 'low' });
      expect(rest).toEqual([]);
      expect(warning).toContain('cannot turn thinking off');
      expect(warning).toContain('POST_CALL_ANALYSIS_ANTHROPIC_THINKING=adaptive');
      expect(anthropicSettingsWarnings({ model, thinking: 'adaptive', effort: 'low' })).toEqual([]);
    },
  );

  it('the previous Haiku takes no effort (always sent), nor adaptive thinking', () => {
    expect(anthropicSettingsWarnings({ model: 'claude-haiku-4-5-test', thinking: 'off', effort: 'low' }))
      .toEqual([expect.stringContaining('takes no effort setting:')]);
    expect(anthropicSettingsWarnings({ model: 'claude-haiku-4-5-test', thinking: 'adaptive', effort: 'high' }))
      .toEqual([expect.stringContaining('takes no effort setting and no adaptive thinking')]);
  });
});
