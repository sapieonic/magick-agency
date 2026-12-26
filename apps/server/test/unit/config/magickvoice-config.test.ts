import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';
import { agencyConfigSchema, readAgencyEnv } from '../../../src/config/blocks/agency.js';
import { ACTION_RUN_SEND_TIMEOUT_MS, deadlineAboveBudgetMs } from '../../../src/agency/integrations/action-run-worker.js';
import { ACTION_RUN_LEASE_MS } from '../../../src/db/repositories/agency/action-run-cancel-sql.js';

// The agency block's `magickvoice` keys (`AGENCY_MAGICKVOICE_*`, config/blocks/agency.ts;
// docs/integrations.md §5, MV18): where the v1 API is, one call's time budget, and which
// transport answers.

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

function magickvoice(env: Record<string, string> = {}) {
  const result = parseConfig({ ...base, ...env });
  if (!result.ok) throw new Error(result.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return result.config.agency.magickvoice;
}

describe('agency.magickvoice config', () => {
  it('defaults to the public API, a 25 s send budget, a 10 s read budget and the fetch transport', () => {
    expect(magickvoice()).toEqual({ baseUrl: 'https://appi.magickvoice.com', sendTimeoutMs: 25_000, readTimeoutMs: 10_000, transport: 'fetch', production: false });
  });

  it('reads the env, drops a trailing slash, and reads blank as unset', () => {
    expect(magickvoice({
      AGENCY_MAGICKVOICE_BASE_URL: 'https://mv.example.com/',
      AGENCY_MAGICKVOICE_TIMEOUT_MS: '2500',
      AGENCY_MAGICKVOICE_READ_TIMEOUT_MS: '1500',
      AGENCY_MAGICKVOICE_TRANSPORT: 'fake',
    })).toEqual({ baseUrl: 'https://mv.example.com', sendTimeoutMs: 2500, readTimeoutMs: 1500, transport: 'fake', production: false });
    expect(magickvoice({ AGENCY_MAGICKVOICE_BASE_URL: '', AGENCY_MAGICKVOICE_TIMEOUT_MS: '', AGENCY_MAGICKVOICE_READ_TIMEOUT_MS: '', AGENCY_MAGICKVOICE_TRANSPORT: '' }))
      .toEqual({ baseUrl: 'https://appi.magickvoice.com', sendTimeoutMs: 25_000, readTimeoutMs: 10_000, transport: 'fetch', production: false });
  });

  it('allows http: only for a local stand-in', () => {
    expect(magickvoice({ AGENCY_MAGICKVOICE_BASE_URL: 'http://127.0.0.1:3041' }).baseUrl).toBe('http://127.0.0.1:3041');
    expect(magickvoice({ AGENCY_MAGICKVOICE_BASE_URL: 'http://localhost:3041/' }).baseUrl).toBe('http://localhost:3041');
    expect(() => magickvoice({ AGENCY_MAGICKVOICE_BASE_URL: 'http://mv.example.com' })).toThrow(/AGENCY_MAGICKVOICE_BASE_URL/);
  });

  it.each(['mv.example.com', 'https://mv.example.com?x=1', 'https://mv.example.com#a', 'ftp://mv.example.com'])(
    'refuses %s at boot',
    (url) => {
      expect(() => magickvoice({ AGENCY_MAGICKVOICE_BASE_URL: url })).toThrow(/AGENCY_MAGICKVOICE_BASE_URL/);
    },
  );

  it('bounds the time budget and the transport', () => {
    expect(() => magickvoice({ AGENCY_MAGICKVOICE_TIMEOUT_MS: '999' })).toThrow();
    expect(() => magickvoice({ AGENCY_MAGICKVOICE_TIMEOUT_MS: '60001' })).toThrow();
    expect(() => magickvoice({ AGENCY_MAGICKVOICE_READ_TIMEOUT_MS: '999' })).toThrow();
    expect(() => magickvoice({ AGENCY_MAGICKVOICE_READ_TIMEOUT_MS: '30001' })).toThrow();
    expect(() => magickvoice({ AGENCY_MAGICKVOICE_TRANSPORT: 'sdk' })).toThrow();
  });

  it('the worker\'s deadlines sit above the transport\'s budgets, whatever they are set to, inside the lease (MV84)', () => {
    for (const ms of [1_000, 25_000, 60_000]) {
      expect(deadlineAboveBudgetMs(ms)).toBeGreaterThan(ms);
      expect(deadlineAboveBudgetMs(ms)).toBeLessThan(ACTION_RUN_LEASE_MS);
    }
    expect(ACTION_RUN_SEND_TIMEOUT_MS).toBe(deadlineAboveBudgetMs(magickvoice().sendTimeoutMs));
  });

  it('refuses the fake transport in production, at load', () => {
    // The agency block alone: a production env needs every other block's settings too.
    const block = (env: Record<string, string>) => agencyConfigSchema.safeParse(readAgencyEnv(env));
    const refused = block({ NODE_ENV: 'production', AGENCY_MAGICKVOICE_TRANSPORT: 'fake' });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues).toEqual([expect.objectContaining({
      path: ['agency', 'magickvoice', 'transport'], message: expect.stringContaining('AGENCY_MAGICKVOICE_TRANSPORT=fake is for tests'),
    })]);
    expect(block({ NODE_ENV: 'production' }).data?.agency.magickvoice).toMatchObject({ transport: 'fetch', production: true });
    expect(magickvoice({ NODE_ENV: 'test', AGENCY_MAGICKVOICE_TRANSPORT: 'fake' }).transport).toBe('fake');
  });

  it('the receiver base (MV106): unset by default, scheme and host only, a trailing slash dropped, http: for localhost only', () => {
    expect(magickvoice().webhookBaseUrl).toBeUndefined();
    expect(magickvoice({ AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL: '' }).webhookBaseUrl).toBeUndefined();
    expect(magickvoice({ AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL: 'https://agency.example.com/' }).webhookBaseUrl).toBe('https://agency.example.com');
    expect(magickvoice({ AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL: 'http://localhost:3021' }).webhookBaseUrl).toBe('http://localhost:3021');
    expect(magickvoice({ AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL: 'http://127.0.0.1:3021' }).webhookBaseUrl).toBe('http://127.0.0.1:3021');
    expect(magickvoice({ AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL: 'https://agency-1.example.com:443' }).webhookBaseUrl).toBe('https://agency-1.example.com:443');
    for (const bad of [
      // MV153: MagickVoice delivers to https on 443 only, so another https port is refused at boot.
      'https://agency-1.example.com:8443', 'https://agency.example.com:80', 'https://agency.example.com:4430', 'https://localhost:3021',
      'http://agency.example.com', 'https://agency.example.com/api', 'agency.example.com', 'https://a.example.com?x=1', 'ftp://a.example.com',
      // Not a hostname: user info, a percent-escape, a backslash, an underscore, a port that is not one.
      'https://a@evil.example.com', 'https://agency.example.com@evil.example.com', 'https://agency%2eexample.com',
      'https://agency.example.com\\@evil.example.com', 'https://agency_x.example.com', 'https://agency.example.com:',
      'https://agency.example.com:123456', 'https://-agency.example.com', 'http://localhost.evil.example.com',
    ]) {
      const result = parseConfig({ ...base, AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL: bad });
      expect(result.ok, bad).toBe(false);
    }
  });
});
