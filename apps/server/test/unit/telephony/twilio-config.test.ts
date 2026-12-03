// `telephony.twilio` (the voice config block, docs/twilio.md TW3, TW28): read from env, defaulted
// and bounded; the service's own Twilio account both halves or neither, and required (with the
// webhook base) when TELEPHONY_ENABLED_PROVIDERS names twilio. Errors name the setting, never
// its value.
//
// Twilio-shaped ids are built from pieces, never written whole (a literal trips secret scanning).
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';
import { TWILIO_ACCOUNT_SID_PATTERN, TWILIO_AUTH_TOKEN_PATTERN } from '../../../src/config/blocks/voice.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

const HEX32 = '0123456789abcdef'.repeat(2);
const SID = `AC${HEX32}`;
const TOKEN = 'fedcba9876543210'.repeat(2);
const BASE = 'https://srv.example.com/api/v1/webhooks/twilio';

function parse(env: Record<string, string>) {
  return parseConfig({ ...valid, ...env });
}

function twilio(env: Record<string, string>) {
  const result = parse(env);
  if (!result.ok) throw new Error(result.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return result.config.telephony.twilio;
}

function issues(env: Record<string, string>): string[] {
  const result = parse(env);
  if (result.ok) return [];
  return result.issues.map((i) => i.message);
}

describe('telephony.twilio config', () => {
  it('defaults: no service account, no webhook base, 1 call a second, Plivo`s timings', () => {
    expect(twilio({})).toEqual({
      webhookBaseUrl: '',
      accountSid: '',
      authToken: '',
      callsPerSecond: 1,
      dialRateMaxWaitMs: 5000,
      requestTimeoutMs: 15000,
      ringTimeoutSeconds: 45,
      inboundFallbackUrl: '',
    });
  });

  it('reads every key from env, trimming the account halves', () => {
    expect(twilio({
      TWILIO_WEBHOOK_BASE_URL: BASE,
      TWILIO_ACCOUNT_SID: ` ${SID}\n`,
      TWILIO_AUTH_TOKEN: `${TOKEN} `,
      TWILIO_CALLS_PER_SECOND: '5',
      TWILIO_DIAL_RATE_MAX_WAIT_MS: '0',
      TWILIO_REQUEST_TIMEOUT_MS: '8000',
      TWILIO_RING_TIMEOUT_SECONDS: '30',
      TWILIO_INBOUND_FALLBACK_URL: 'https://static.example.com/twilio/fallback.xml?v=2',
    })).toEqual({
      webhookBaseUrl: BASE,
      accountSid: SID,
      authToken: TOKEN,
      callsPerSecond: 5,
      dialRateMaxWaitMs: 0,
      requestTimeoutMs: 8000,
      ringTimeoutSeconds: 30,
      inboundFallbackUrl: 'https://static.example.com/twilio/fallback.xml?v=2',
    });
  });

  it('the account is both halves or neither', () => {
    expect(issues({ TWILIO_ACCOUNT_SID: SID })).toContain('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must both be set or both be unset');
    expect(issues({ TWILIO_AUTH_TOKEN: TOKEN })).toContain('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must both be set or both be unset');
    expect(twilio({ TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN }).accountSid).toBe(SID);
  });

  it('refuses a malformed SID or token, naming the setting and never echoing the value', () => {
    for (const bad of [`AC${HEX32.slice(1)}`, `AC${HEX32.toUpperCase()}`, `SK${HEX32}`, 'not-a-sid']) {
      const found = issues({ TWILIO_ACCOUNT_SID: bad, TWILIO_AUTH_TOKEN: TOKEN });
      expect(found).toContain('TWILIO_ACCOUNT_SID must be empty or AC followed by 32 lowercase hex characters');
      expect(found.join(' ')).not.toContain(bad);
    }
    for (const bad of [TOKEN.slice(1), TOKEN.toUpperCase(), `${TOKEN}0`]) {
      const found = issues({ TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: bad });
      expect(found).toContain('TWILIO_AUTH_TOKEN must be empty or 32 lowercase hex characters');
      expect(found.join(' ')).not.toContain(bad);
    }
    expect(TWILIO_ACCOUNT_SID_PATTERN.test(SID)).toBe(true);
    expect(TWILIO_AUTH_TOKEN_PATTERN.test(TOKEN)).toBe(true);
  });

  it('TELEPHONY_ENABLED_PROVIDERS naming twilio requires the account and the webhook base', () => {
    const found = issues({ TELEPHONY_ENABLED_PROVIDERS: 'plivo, twilio' });
    expect(found).toEqual(expect.arrayContaining([
      'TWILIO_ACCOUNT_SID is required when TELEPHONY_ENABLED_PROVIDERS names twilio',
      'TWILIO_AUTH_TOKEN is required when TELEPHONY_ENABLED_PROVIDERS names twilio',
      'TWILIO_WEBHOOK_BASE_URL is required when TELEPHONY_ENABLED_PROVIDERS names twilio',
    ]));
    expect(twilio({ TELEPHONY_ENABLED_PROVIDERS: 'twilio', TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_WEBHOOK_BASE_URL: BASE }).webhookBaseUrl).toBe(BASE);
    // Not named: nothing is required.
    expect(issues({ TELEPHONY_ENABLED_PROVIDERS: 'plivo' })).toEqual([]);
  });

  it('the webhook base is https, with no query or fragment; the inbound fallback may carry a query', () => {
    for (const bad of ['http://srv.example.com/api/v1/webhooks/twilio', `${BASE}?x=1`, `${BASE}#f`, 'not a url']) {
      expect(issues({ TWILIO_WEBHOOK_BASE_URL: bad }).join(' ')).toContain('TWILIO_WEBHOOK_BASE_URL must be empty or an absolute https: URL with no query or fragment');
    }
    for (const bad of ['http://static.example.com/f.xml', 'https://static.example.com/f.xml#x']) {
      expect(issues({ TWILIO_INBOUND_FALLBACK_URL: bad }).join(' ')).toContain('TWILIO_INBOUND_FALLBACK_URL must be empty or an absolute https: URL with no fragment');
    }
  });

  it('a blank number is unset, so its default applies (not 0, which would refuse the boot)', () => {
    for (const blank of ['', '  ']) {
      expect(twilio({
        TWILIO_CALLS_PER_SECOND: blank,
        TWILIO_DIAL_RATE_MAX_WAIT_MS: blank,
        TWILIO_REQUEST_TIMEOUT_MS: blank,
        TWILIO_RING_TIMEOUT_SECONDS: blank,
      })).toMatchObject({ callsPerSecond: 1, dialRateMaxWaitMs: 5000, requestTimeoutMs: 15000, ringTimeoutSeconds: 45 });
    }
  });

  it('bounds the numbers', () => {
    for (const [name, value] of [
      ['TWILIO_CALLS_PER_SECOND', '0'], ['TWILIO_CALLS_PER_SECOND', '101'],
      ['TWILIO_DIAL_RATE_MAX_WAIT_MS', '60001'], ['TWILIO_REQUEST_TIMEOUT_MS', '999'],
      ['TWILIO_RING_TIMEOUT_SECONDS', '4'], ['TWILIO_RING_TIMEOUT_SECONDS', '121'],
    ] as const) {
      expect(parse({ [name]: value }).ok, `${name}=${value}`).toBe(false);
    }
  });
});
