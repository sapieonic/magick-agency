import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';

// The agency block's `automations` keys (`AGENCY_AUTOMATION_*`, config/blocks/agency.ts;
// docs/integrations.md MV53, MV54, MV99): the per-contact cap and its window, the sends per minute
// per linked account, and the status check's first look after a send.

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

function automations(env: Record<string, string> = {}) {
  const result = parseConfig({ ...base, ...env });
  if (!result.ok) throw new Error(result.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return result.config.agency.automations;
}

describe('agency.automations config', () => {
  it('defaults to one message per template per contact in 24 hours, and 20 sends a minute', () => {
    expect(automations()).toEqual({ contactCap: 1, contactCapHours: 24, sendsPerMinute: 20, statusFirstCheckSeconds: 60 });
  });

  it('reads the env, and blank as unset', () => {
    expect(automations({
      AGENCY_AUTOMATION_CONTACT_CAP: '3',
      AGENCY_AUTOMATION_CONTACT_CAP_HOURS: '48',
      AGENCY_AUTOMATION_SENDS_PER_MINUTE: '5',
      AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS: '20',
    })).toEqual({ contactCap: 3, contactCapHours: 48, sendsPerMinute: 5, statusFirstCheckSeconds: 20 });
    expect(automations({
      AGENCY_AUTOMATION_CONTACT_CAP: '', AGENCY_AUTOMATION_CONTACT_CAP_HOURS: '', AGENCY_AUTOMATION_SENDS_PER_MINUTE: '',
      AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS: '',
    })).toEqual({ contactCap: 1, contactCapHours: 24, sendsPerMinute: 20, statusFirstCheckSeconds: 60 });
  });

  it.each([
    ['AGENCY_AUTOMATION_CONTACT_CAP', '0'], ['AGENCY_AUTOMATION_CONTACT_CAP', '21'], ['AGENCY_AUTOMATION_CONTACT_CAP', '1.5'],
    ['AGENCY_AUTOMATION_CONTACT_CAP_HOURS', '0'], ['AGENCY_AUTOMATION_CONTACT_CAP_HOURS', '721'],
    ['AGENCY_AUTOMATION_SENDS_PER_MINUTE', '0'], ['AGENCY_AUTOMATION_SENDS_PER_MINUTE', '601'], ['AGENCY_AUTOMATION_SENDS_PER_MINUTE', 'lots'],
    ['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS', '4'], ['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS', '601'],
    ['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS', '7.5'],
  ])('refuses %s=%s at boot', (key, value) => {
    expect(() => automations({ [key]: value })).toThrow(/automations/);
  });
});
