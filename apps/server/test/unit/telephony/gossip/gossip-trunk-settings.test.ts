// What the super-admin form may send as a trunk (docs/gossip.md §2): the edge's fields and limits,
// a message for each, and never the password in one.
import { describe, expect, it } from 'vitest';
import { createGossipTrunkSchema, updateGossipTrunkSchema } from '../../../../src/telephony/gossip/gossip-trunk-settings.js';
import { safeIssues } from '../../../../src/telephony/credentials/safe-issues.js';
import { digestSettings, ipSettings } from '../../../helpers/gossip-trunks.js';

const body = (over: Record<string, unknown> = {}) => ({ label: 'Main', tenant_id: null, enabled: true, settings: digestSettings(), password: 'pa55-word', ...over });
const issues = (b: unknown) => {
  const r = createGossipTrunkSchema.safeParse(b);
  return r.success ? [] : safeIssues(r.error.issues).map((i) => i.path);
};

describe('trunk settings', () => {
  it('takes a whole digest trunk and a whole ip trunk', () => {
    expect(issues(body())).toEqual([]);
    expect(issues(body({
      settings: digestSettings({ auth: { mode: 'digest', username: 'a.b+c_d-1', realm: 'sip example' }, register: { enabled: true, expires_s: 600, contact_user: '911' } }),
    }))).toEqual([]);
    expect(issues(body({ settings: ipSettings({ host: '203.0.113.9', cps: 0.5 }), password: undefined }))).toEqual([]);
  });

  it.each([
    ['sip:sip.example.com'], ['sip.example.com:5060'], ['a b.com'], ['999.1.1.1'], ['1.2.3'], ['-a.com'], ['::1'], [''], ['a..b'],
  ])('refuses the server %j', (host) => {
    expect(issues(body({ settings: digestSettings({ host }) }))).toEqual(['settings.host']);
  });

  it.each([
    ['port', 0], ['port', 65_536], ['port', 5060.5], ['cps', 0], ['cps', 1001], ['max_channels', 0], ['max_channels', 10_001],
    ['country_code', '+91'], ['country_code', '0'], ['number_format', 'local'], ['caller_id_header', 'x'], ['transport', 'tls'],
  ])('refuses %s %j', (field, value) => {
    expect(issues(body({ settings: { ...digestSettings(), [field]: value } }))).toEqual([`settings.${field}`]);
  });

  it.each([['a NUL', 'a\u0000b'], ['a line break', 'a\nb'], ['text turned round', 'a\u202eb'], ['nothing', '  '], ['too much', 'x'.repeat(101)]])(
    'refuses a name with %s, new and edited', (_what, label) => {
      expect(issues(body({ label }))).toEqual(['label']);
      expect(updateGossipTrunkSchema.safeParse({ label, enabled: true, settings: digestSettings() }).success).toBe(false);
    });

  it('takes a name in any script', () => { expect(issues(body({ label: 'मुख्य लाइन – 2' }))).toEqual([]); });

  it('refuses bad prefixes, probe times, registration times and unknown fields', () => {
    expect(issues(body({ settings: digestSettings({ allowed_prefixes: ['91'] }) }))).toEqual(['settings.allowed_prefixes.0']);
    expect(issues(body({ settings: digestSettings({ allowed_prefixes: Array(65).fill('+91') }) }))).toEqual(['settings.allowed_prefixes']);
    expect(issues(body({ settings: digestSettings({ options: { enabled: true, interval_s: 9 } }) }))).toEqual(['settings.options.interval_s']);
    expect(issues(body({ settings: digestSettings({ register: { enabled: true, expires_s: 59 } }) }))).toEqual(['settings.register.expires_s']);
    expect(issues(body({ settings: { ...digestSettings(), extra: 1 } }))).toEqual(['settings']);
    // A password put among the settings would be stored in the clear.
    expect(issues(body({ settings: digestSettings({ auth: { mode: 'digest', username: 'a', password: 'x' } as never }) }))).toEqual(['settings.auth']);
  });

  it('holds the login fields to the auth mode', () => {
    expect(issues(body({ settings: digestSettings({ auth: { mode: 'digest' } }) }))).toEqual(['settings.auth.username']);
    expect(issues(body({ settings: digestSettings({ auth: { mode: 'ip', username: 'a', realm: 'r' } }), password: undefined }))).toEqual(['settings.auth.username', 'settings.auth.realm']);
    expect(issues(body({ settings: ipSettings({ register: { enabled: true } }), password: undefined }))).toEqual(['settings.register.enabled']);
    expect(issues(body({ settings: ipSettings() }))).toEqual(['password']);
  });

  it('never says the password back, whatever is wrong with it', () => {
    for (const password of ['', 'sekrit\u0000', 'sekrit'.repeat(60), 12_345_678, { a: 'sekrit' }]) {
      const r = createGossipTrunkSchema.safeParse(body({ password }));
      expect(r.success).toBe(false);
      const said = JSON.stringify(safeIssues(r.error!.issues));
      expect(said).toContain('"path":"password"');
      expect(said).not.toMatch(/sekrit|12345678/);
    }
  });

  it('an edit names when it was opened and cannot name a tenant', () => {
    const edit = { label: 'Main', enabled: true, settings: digestSettings() };
    expect(updateGossipTrunkSchema.safeParse({ ...edit, expected_updated_at: new Date().toISOString() }).success).toBe(true);
    expect(updateGossipTrunkSchema.safeParse(edit).success).toBe(false);
    expect(updateGossipTrunkSchema.safeParse({ ...edit, expected_updated_at: new Date().toISOString(), tenant_id: null }).success).toBe(false);
  });
});
