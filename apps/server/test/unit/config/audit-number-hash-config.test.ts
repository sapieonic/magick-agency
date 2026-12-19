import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';

// `auditNumberHashSecret` (`AUDIT_NUMBER_HASH_SECRET`, config/blocks/platform.ts; docs/security.md
// SEC102): the key an audit row's number hash is made with.

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

describe('config.auditNumberHashSecret', () => {
  it('is absent when unset or empty', () => {
    for (const env of [{}, { AUDIT_NUMBER_HASH_SECRET: '' }]) {
      const result = parseConfig({ ...base, ...env });
      expect(result.ok && result.config.auditNumberHashSecret).toBeUndefined();
    }
  });

  it('is read when at least 32 characters', () => {
    const secret = 'k'.repeat(32);
    const result = parseConfig({ ...base, AUDIT_NUMBER_HASH_SECRET: secret });
    expect(result.ok && result.config.auditNumberHashSecret).toBe(secret);
  });

  it('a shorter key fails boot, naming the key and never echoing it', () => {
    const result = parseConfig({ ...base, AUDIT_NUMBER_HASH_SECRET: 'short-secret-value' });
    expect(result.ok).toBe(false);
    const messages = result.ok ? [] : result.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    expect(messages).toContain('auditNumberHashSecret: AUDIT_NUMBER_HASH_SECRET must be at least 32 characters');
    expect(messages.join('\n')).not.toContain('short-secret-value');
  });
});
