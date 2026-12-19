import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';

/**
 * `DIALLING_DEFAULT_CEILING` (docs/security.md SEC10, SEC19a): the platform's default ceiling may
 * narrow 8 AM–7 PM in production, never widen it. A wider ceiling is a super admin's, per tenant,
 * up to the absolute bound (8 AM–9 PM); the boot refusal says so.
 */
const env = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

/** The ceiling's own issue, if any (a production env lacks other settings; those issues are not this test's). */
function ceilingIssue(extra: Record<string, string>): string | null {
  const result = parseConfig({ ...env, ...extra });
  if (result.ok) return null;
  const issue = result.issues.find((i) => JSON.stringify(i).includes('DIALLING_DEFAULT_CEILING'));
  return issue ? JSON.stringify(issue) : null;
}

describe('DIALLING_DEFAULT_CEILING', () => {
  it('refuses a ceiling wider than 08:00-19:00 in production, naming the per-tenant way and its bound', () => {
    for (const ceiling of ['08:00-21:00', '07:00-19:00', '09:00-21:00']) {
      const issue = ceilingIssue({ NODE_ENV: 'production', DIALLING_DEFAULT_CEILING: ceiling });
      expect(issue, ceiling).toContain('may not widen 08:00-19:00 in production');
      expect(issue, ceiling).toContain('set per tenant by a super admin');
      expect(issue, ceiling).toContain('08:00-21:00');
    }
  });

  it('takes a narrower one in production, and any daytime span off production', () => {
    expect(ceilingIssue({ NODE_ENV: 'production', DIALLING_DEFAULT_CEILING: '09:00-18:00' })).toBeNull();
    const result = parseConfig({ ...env, DIALLING_DEFAULT_CEILING: '00:00-24:00' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.dialling.ceiling).toEqual({ start: '00:00', end: '24:00' });
  });
});
