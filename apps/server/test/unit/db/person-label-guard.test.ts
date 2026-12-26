import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A person is named in SQL by `personLabelSql` alone (`packages/db/src/utils/person-label.ts`,
 * docs/mobile-number-sign-in.md MN7). A query that falls back from the name to the email address by
 * hand names nobody when the person signs in with a mobile number: `users.email` is NULL then
 * (MN2). Row types are written by hand, so the compiler does not see it; this reads the source.
 */
const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src');
const dbSrc = resolve(src, '../../../packages/db/src');
const HELPER = join(dbSrc, 'utils/person-label.ts');

/** Every `COALESCE(…)` in `text`, to its closing bracket, that holds both columns. */
function handWrittenFallbacks(text: string): string[] {
  const found: string[] = [];
  for (const start of text.matchAll(/\bCOALESCE\s*\(/gi)) {
    let depth = 0;
    let end = start.index + start[0].length - 1;
    do {
      if (text[end] === '(') depth += 1;
      if (text[end] === ')') depth -= 1;
      end += 1;
    } while (depth > 0 && end < text.length);
    const call = text.slice(start.index, end);
    if (/\bdisplay_name\b/.test(call) && /\bemail\b/.test(call)) found.push(call);
  }
  return found;
}

/** The lines that read a `users` alias `u`'s name without `invited_name` in front of it. */
const bareNames = (text: string): string[] =>
  text.split('\n').filter((l) => /\bu\.display_name\b/.test(l.replace(/COALESCE\(m\.invited_name, u\.display_name\)/g, ''))).map((l) => l.trim());

describe('naming a person in SQL', () => {
  const files = [src, dbSrc].flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(root, f)));

  it('goes through personLabelSql: no COALESCE of display_name and email anywhere else', () => {
    const offenders = files.filter((f) => f !== HELPER)
      .flatMap((f) => handWrittenFallbacks(readFileSync(f, 'utf8')).map((call) => `${relative(src, f)}: ${call}`));
    expect(offenders).toEqual([]);
  });

  /**
   * MN19: an organisation must not read the stored name of somebody who has not accepted its invitation.
   * A query may read `u.display_name` bare only where no organisation is shown the answer.
   */
  it('reads the stored name only under the name an organisation typed', () => {
    const PLATFORM_STAFF_ONLY = join(src, 'api/routes/super-admin/tenants.ts');
    const offenders = files.filter((f) => f !== PLATFORM_STAFF_ONLY).flatMap((f) =>
      bareNames(readFileSync(f, 'utf8')).map((line) => `${relative(src, f)}: ${line}`));
    expect(offenders).toEqual([]);
    expect(bareNames(readFileSync(PLATFORM_STAFF_ONLY, 'utf8'))).not.toEqual([]);
  });

  it('is checked for real: both trees are read, and the helper itself is caught', () => {
    expect(files).toContain(join(src, 'db/repositories/agency/attempt.repository.ts'));
    expect(files).toContain(join(dbSrc, 'repositories/user.repository.ts'));
    expect(handWrittenFallbacks(readFileSync(HELPER, 'utf8'))).not.toEqual([]);
  });

  it.each([
    ["COALESCE(NULLIF(btrim(u.display_name, E' \\t'), ''), u.email) AS agent_name", 1],
    ['coalesce(\n  usr.display_name,\n  usr.email)', 1],
    ["COALESCE(NULLIF(u.email, ''), u.display_name)", 1],
    ["COALESCE(u.display_name, ''), u.email", 0],
    ['COALESCE(tp.display_name, tp.name)', 0],
  ])('reads %j as %i', (sql, n) => {
    expect(handWrittenFallbacks(sql)).toHaveLength(n);
  });
});
