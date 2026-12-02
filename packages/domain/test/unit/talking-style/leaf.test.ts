import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * The talking style rules are LEAF modules (docs/talking-style.md §11, TS2): they import only the
 * contract, Compare's rules (which they extend, never duplicate), their siblings and, for the cap,
 * the zone clock (the repo's one wall-clock reader, itself a leaf with no imports). No I/O, no
 * server, no database.
 */
const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../src/talking-style');
const ALLOWED = [/^@magick-agency\/contracts\//, /^\.\.\/agent-compare\/[a-z-]+$/, /^\.\/[a-z-]+$/, /^\.\.\/zone-clock$/];

describe('talking-style is a set of leaf modules', () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.ts'));

  it('has the modules of §11', () => {
    expect(files.sort()).toEqual(['cap.ts', 'findings.ts', 'link.ts', 'measure.ts', 'pointers.ts', 'standardise.ts', 'verdict.ts']);
  });

  it.each(files)('%s imports only the contract, agent-compare, its siblings and the zone clock', (file) => {
    const source = readFileSync(join(DIR, file), 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)[^'"]*from\s+'([^']+)'/gm)].map((m) => m[1] as string);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const s of specifiers) expect(ALLOWED.some((re) => re.test(s)), `${file}: ${s}`).toBe(true);
    expect(source).not.toMatch(/\bDate\.now\(|new Date\(\)|process\.|fetch\(/);
  });
});
