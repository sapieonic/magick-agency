import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NO_AGENT_ACTION_KIND,
  NO_AGENT_ACTION_KINDS,
  NO_AGENT_ACTION_SPECS,
  isNoAgentActionKind,
  noAgentActionSpec,
} from '../../../src/predictive/no-agent-action';

/*
 * The no-agent action kinds (docs/predictive.md §4, PD2, PD7). Phase 1 declares exactly one,
 * `static_audio`, carrying the abandon clip's behaviour: it needs a clip and its outcome is
 * abandoned. A kind added later must come with its own PD7 ruling, so the list is pinned whole.
 */
describe('the no-agent action kinds', () => {
  it('lists exactly static_audio', () => {
    expect([...NO_AGENT_ACTION_KINDS]).toEqual(['static_audio']);
    expect(Object.keys(NO_AGENT_ACTION_SPECS)).toEqual(['static_audio']);
  });

  it('static_audio needs a clip, and nothing else', () => {
    expect(noAgentActionSpec('static_audio').needs).toEqual(['clip']);
  });

  it('static_audio counts as abandoned (PD7)', () => {
    expect(noAgentActionSpec('static_audio').countsAsAbandoned).toBe(true);
  });

  it('each spec names its own kind', () => {
    for (const kind of NO_AGENT_ACTION_KINDS) expect(noAgentActionSpec(kind).kind).toBe(kind);
  });

  it('every campaign runs static_audio by default', () => {
    expect(DEFAULT_NO_AGENT_ACTION_KIND).toBe('static_audio');
  });

  it('the specs cannot be changed at run time', () => {
    const spec = noAgentActionSpec('static_audio');
    expect(Object.isFrozen(NO_AGENT_ACTION_SPECS)).toBe(true);
    expect(Object.isFrozen(spec)).toBe(true);
    expect(Object.isFrozen(spec.needs)).toBe(true);
  });

  it('isNoAgentActionKind accepts the kinds and nothing else', () => {
    expect(isNoAgentActionKind('static_audio')).toBe(true);
    for (const v of ['reserve_phone', 'ai_agent', 'STATIC_AUDIO', '', null, undefined, 1, {}]) {
      expect(isNoAgentActionKind(v)).toBe(false);
    }
  });

  it('is a leaf: no imports, no I/O', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../src/predictive/no-agent-action.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/^\s*(?:import|export)[^'"\n]*from\s+'/m);
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
    expect(source).not.toMatch(/\bDate\.now\(|new Date\(\)|process\.|fetch\(/);
  });
});
