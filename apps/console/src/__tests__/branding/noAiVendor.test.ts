import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { shippedFiles, stripComments } from './sourceScan';

/**
 * The console never names the AI vendor or model behind a summary, a transcript or a coaching
 * reading (ClickUp 14ygtkjhm1u: the Call Analysis card showed `gemini/gemini-2.5-flash`). Which
 * vendor runs the analysis is the service's business. The server strips it from what it sends
 * (`tenantCallAnalysis`, `tenantTranscriptMeta`) and the wire types no longer carry it, so a
 * screen cannot read one. This scan covers the rest: a vendor or model written into the
 * console's own copy. Bare model words that are also plain English ("flash", "sonnet") are
 * not in the pattern; they would fire on ordinary copy.
 *
 * A source scan, like `noParentBrand.test.ts`: every non-test file under `src/` with comments
 * stripped, so a note about which vendor a module once called is documentation, not product.
 */

const srcRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const appRoot = dirname(srcRoot);

const AI_VENDOR = /gemini|sarvam|saarika|\bopen_?ai(?![a-z])|anthropic|claude|chatgpt|deepgram|\bgpt-?[0-9o]/i;

function vendorMentions(): string[] {
  return shippedFiles(srcRoot, new Set(['.ts', '.tsx', '.css', '.json', '.html'])).flatMap((path) => {
    const rel = relative(appRoot, path);
    return stripComments(readFileSync(path, 'utf8'))
      .split('\n')
      .flatMap((line, index) => (AI_VENDOR.test(line) ? [`${rel}:${index + 1}: ${line.trim()}`] : []));
  });
}

describe('no AI vendor or model name ships in the console', () => {
  it('names none in any shipped source file', () => {
    expect(vendorMentions()).toEqual([]);
  });

  it('the pattern catches the names a summary`s meta carried', () => {
    for (const leak of ['gemini/gemini-2.5-flash', 'openai_compatible/gpt-4o-mini', 'anthropic/claude-sonnet-4-5', 'sarvam']) {
      expect(AI_VENDOR.test(leak), leak).toBe(true);
    }
    expect(AI_VENDOR.test('The AI service is not available right now.')).toBe(false);
    expect(AI_VENDOR.test('openAiring')).toBe(false);
  });
});
