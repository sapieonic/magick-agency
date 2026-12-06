import { vi } from 'vitest';
import type { AiFile, AiProvider } from '../../src/ai/index.js';

/**
 * An AI client double for suites that drive the analysis service (or the runner over it) without
 * a provider SDK: every method a `vi.fn()`, `generateJson` scripted by the suite. `fileInput`
 * defaults to the provider's (Gemini only); `uploaded` is what `uploadFile` resolves to.
 */
export function fakeAiClient<P extends AiProvider = 'gemini'>(
  provider: P = 'gemini' as P,
  model = 'gemini-3.5-flash',
  opts: { fileInput?: boolean; uploaded?: AiFile } = {},
) {
  return {
    provider,
    model,
    capabilities: { fileInput: opts.fileInput ?? provider === 'gemini' },
    generateJson: vi.fn(),
    uploadFile: opts.uploaded ? vi.fn().mockResolvedValue(opts.uploaded) : vi.fn(),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };
}

export type FakeAiClient = ReturnType<typeof fakeAiClient>;
