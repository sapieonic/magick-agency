// `telephony.gossip` (docs/gossip.md GS1, §8): off by default, whole or absent, never echoing a value.
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../../src/config/load.js';
import { gossipClient, gossipConfigured } from '../../../../src/telephony/gossip/gossip-edge.js';

const base = { DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency', REDIS_URL: 'redis://localhost:6383/0' };
const SECRET = 's'.repeat(32);
const whole = {
  GOSSIP_BASE_URL: 'http://10.0.0.9:8080',
  GOSSIP_CONSUMER: 'agency-test',
  GOSSIP_TOKEN: 't'.repeat(32),
  GOSSIP_CALLBACK_SECRETS: SECRET,
  GOSSIP_WEBHOOK_BASE_URL: 'https://srv.example.com/api/v1/webhooks/gossip',
};
const parse = (env: Record<string, string>) => parseConfig({ ...base, ...env });
const messages = (env: Record<string, string>) => {
  const r = parse(env);
  return r.ok ? [] : r.issues.map((i) => i.message);
};
const telephony = (env: Record<string, string>) => {
  const r = parse(env);
  if (!r.ok) throw new Error(r.issues.map((i) => i.message).join('; '));
  return r.config.telephony;
};

describe('telephony.gossip config', () => {
  it('is off by default', () => {
    const t = telephony({});
    expect(t.gossip).toEqual({
      baseUrl: '', consumer: '', token: '', callbackSecrets: [], webhookBaseUrl: '', ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
      recordingBucket: '', recordingRegion: '', recordingPrefix: '',
    });
    expect(gossipConfigured(t)).toBe(false);
    expect(() => gossipClient(t.gossip)).toThrow(/not configured/);
  });

  it('reads the whole account, with one secret or two', () => {
    expect(telephony(whole).gossip).toMatchObject({ consumer: 'agency-test', callbackSecrets: [SECRET] });
    expect(gossipConfigured(telephony(whole))).toBe(true);
    expect(telephony({ ...whole, GOSSIP_CALLBACK_SECRETS: `${SECRET}, ${'u'.repeat(40)}` }).gossip.callbackSecrets).toHaveLength(2);
  });

  it.each(Object.keys(whole))('refuses the account without %s, naming it', (missing) => {
    const env: Record<string, string> = { ...whole };
    delete env[missing];
    expect(messages(env)).toEqual([expect.stringMatching(new RegExp(`^${missing} is required`))]);
  });

  it('reads the recording bucket with its region, and refuses half of it or one with no account (GS11)', () => {
    const rec = { GOSSIP_RECORDING_BUCKET: 'edge-recordings', GOSSIP_RECORDING_REGION: 'ap-south-1' };
    expect(telephony({ ...whole, ...rec, GOSSIP_RECORDING_PREFIX: 'calls/agency/' }).gossip)
      .toMatchObject({ recordingBucket: 'edge-recordings', recordingRegion: 'ap-south-1', recordingPrefix: 'calls/agency/' });
    for (const half of Object.keys(rec)) {
      expect(messages({ ...whole, ...rec, [half]: '' }), half).toEqual([expect.stringContaining('set together')]);
    }
    expect(messages(rec)).toEqual([expect.stringContaining('needs the GosSIP account')]);
    for (const [name, value] of [['GOSSIP_RECORDING_BUCKET', 'has.dots'], ['GOSSIP_RECORDING_REGION', 'mumbai'],
      ['GOSSIP_RECORDING_PREFIX', 'no-slash'], ['GOSSIP_RECORDING_PREFIX', '../other/'], ['GOSSIP_RECORDING_PREFIX', '/']] as const) {
      expect(messages({ ...whole, ...rec, [name]: value }), value).toEqual([expect.stringContaining(name)]);
    }
  });

  it('refuses malformed values without echoing them', () => {
    const cases: Record<string, string> = {
      GOSSIP_BASE_URL: 'http://user:hunter2@edge.example.com',
      GOSSIP_CONSUMER: 'Hunter2',
      GOSSIP_TOKEN: 'hunter2',
      GOSSIP_CALLBACK_SECRETS: `${SECRET},hunter2`,
      GOSSIP_WEBHOOK_BASE_URL: 'http://srv.example.com/hunter2',
      GOSSIP_RECONNECT_WINDOW_MS: '5',
    };
    for (const [name, value] of Object.entries(cases)) {
      const found = messages({ ...whole, [name]: value });
      expect(found.length, name).toBeGreaterThan(0);
      expect(found.join(' '), name).not.toContain('hunter2');
    }
    expect(messages({ ...whole, GOSSIP_CALLBACK_SECRETS: [SECRET, SECRET, SECRET].join(',') })).not.toEqual([]);
  });
});
