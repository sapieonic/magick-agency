import { describe, expect, it } from 'vitest';
import {
  MAGICKVOICE_API_ERROR_CODES,
  MAGICKVOICE_CLIENT_ERROR_CODES,
  type AgencyIntegrationCheckErrorCode,
} from '@magick-agency/contracts/api/agency/integrations';
import {
  INTEGRATION_CHECK_MESSAGES,
  integrationCheckMessage,
  isRetryableCheckCode,
} from '../../../../src/agency/integrations/integration-messages.js';

/**
 * The words an account admin reads for a failed MagickVoice check (docs/integrations.md MV9),
 * held to what MagickVoice means by each code on `/integrations/v1`: a 401 also covers a disabled
 * or deleted integration, a 403 `permission_denied` is the integration losing its account (not a
 * bad key), and `/me` cannot be a missing integration.
 */
const AGENCY_INTEGRATION_CHECK_ERROR_CODES: readonly AgencyIntegrationCheckErrorCode[] = [
  ...MAGICKVOICE_API_ERROR_CODES, ...MAGICKVOICE_CLIENT_ERROR_CODES, 'integration_mismatch', 'key_unreadable',
];

describe('integration check messages', () => {
  it('has words for every check code, each one or two plain sentences', () => {
    for (const code of AGENCY_INTEGRATION_CHECK_ERROR_CODES) {
      const words = integrationCheckMessage(code);
      expect(words, code).toMatch(/^[A-Z].*\.$/);
      expect(words.split(/(?<=\.) /).length, code).toBeLessThanOrEqual(3);
    }
    expect(Object.keys(INTEGRATION_CHECK_MESSAGES).sort()).toEqual([...AGENCY_INTEGRATION_CHECK_ERROR_CODES].sort());
  });

  it('says a refused key may be one whose integration was disabled or deleted', () => {
    expect(integrationCheckMessage('unauthenticated')).toMatch(/revoked/);
    expect(integrationCheckMessage('unauthenticated')).toContain('disabled or deleted on MagickVoice');
  });

  it('points a permission refusal at the integration\'s account and settings, never at a new key', () => {
    const words = integrationCheckMessage('permission_denied');
    expect(words).toMatch(/account may not be active/);
    expect(words).toContain('account and settings on MagickVoice');
    expect(words).not.toMatch(/new key/i);
  });

  it('keeps not_found generic: it says nothing about the integration being deleted', () => {
    const words = integrationCheckMessage('not_found');
    expect(words).not.toMatch(/integration|deleted|key/i);
  });

  it('spells in British English (AS15)', () => {
    const all = Object.values(INTEGRATION_CHECK_MESSAGES).join(' ');
    expect(all).not.toMatch(/\b(canceled|dialed|authorized|recognized|behavior|color)\b/i);
  });

  it('counts conflict as a passing failure, as the SDK retries it (contract §4)', () => {
    expect(isRetryableCheckCode('conflict')).toBe(true);
    expect(isRetryableCheckCode('idempotency_key_reused')).toBe(false);
    expect(isRetryableCheckCode('permission_denied')).toBe(false);
  });
});
