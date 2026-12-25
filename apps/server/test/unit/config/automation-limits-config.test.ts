import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';

// The agency block's `automations` keys (`AGENCY_AUTOMATION_*`, config/blocks/agency.ts;
// docs/integrations.md MV53, MV54, MV98, MV99): the per-contact cap and its window, the sends per
// minute per linked account, how long after a Stop an unclear send may be made again, and the status
// check's first look after a send, and the events sweep's interval and page bounds (MV128).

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
    expect(automations()).toEqual({ contactCap: 1, contactCapHours: 24, sendsPerMinute: 20, startsPerMinute: 120, statusFirstCheckSeconds: 60, unclearAfterStopHours: 24, eventsSweepSeconds: 60, eventsPageSize: 100, eventsMaxPages: 10 });
  });

  it('the events sweep may be switched off with 0 (MV128)', () => {
    expect(automations({ AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS: '0' }).eventsSweepSeconds).toBe(0);
  });

  it('reads the env, and blank as unset', () => {
    expect(automations({
      AGENCY_AUTOMATION_CONTACT_CAP: '3',
      AGENCY_AUTOMATION_CONTACT_CAP_HOURS: '48',
      AGENCY_AUTOMATION_SENDS_PER_MINUTE: '5',
      AGENCY_AUTOMATION_STARTS_PER_MINUTE: '300',
      AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS: '20',
      AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS: '6',
      AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS: '3600',
      AGENCY_AUTOMATION_EVENTS_PAGE_SIZE: '25',
      AGENCY_AUTOMATION_EVENTS_MAX_PAGES: '3',
    })).toEqual({
      contactCap: 3, contactCapHours: 48, sendsPerMinute: 5, startsPerMinute: 300, statusFirstCheckSeconds: 20, unclearAfterStopHours: 6,
      eventsSweepSeconds: 3600, eventsPageSize: 25, eventsMaxPages: 3,
    });
    expect(automations({
      AGENCY_AUTOMATION_CONTACT_CAP: '', AGENCY_AUTOMATION_CONTACT_CAP_HOURS: '', AGENCY_AUTOMATION_SENDS_PER_MINUTE: '', AGENCY_AUTOMATION_STARTS_PER_MINUTE: '',
      AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS: '', AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS: '',
      AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS: '', AGENCY_AUTOMATION_EVENTS_PAGE_SIZE: '', AGENCY_AUTOMATION_EVENTS_MAX_PAGES: '',
    })).toEqual({ contactCap: 1, contactCapHours: 24, sendsPerMinute: 20, startsPerMinute: 120, statusFirstCheckSeconds: 60, unclearAfterStopHours: 24, eventsSweepSeconds: 60, eventsPageSize: 100, eventsMaxPages: 10 });
  });

  it.each([
    ['AGENCY_AUTOMATION_CONTACT_CAP', '0'], ['AGENCY_AUTOMATION_CONTACT_CAP', '21'], ['AGENCY_AUTOMATION_CONTACT_CAP', '1.5'],
    ['AGENCY_AUTOMATION_CONTACT_CAP_HOURS', '0'], ['AGENCY_AUTOMATION_CONTACT_CAP_HOURS', '721'],
    ['AGENCY_AUTOMATION_STARTS_PER_MINUTE', '0'], ['AGENCY_AUTOMATION_STARTS_PER_MINUTE', '601'],
    ['AGENCY_AUTOMATION_SENDS_PER_MINUTE', '0'], ['AGENCY_AUTOMATION_SENDS_PER_MINUTE', '601'], ['AGENCY_AUTOMATION_SENDS_PER_MINUTE', 'lots'],
    ['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS', '4'], ['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS', '601'],
    ['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS', '7.5'],
    ['AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS', '0'], ['AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS', '169'],
    ['AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS', '1.5'],
    ['AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS', '9'], ['AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS', '3601'], ['AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS', '-1'],
    ['AGENCY_AUTOMATION_EVENTS_PAGE_SIZE', '0'], ['AGENCY_AUTOMATION_EVENTS_PAGE_SIZE', '101'],
    ['AGENCY_AUTOMATION_EVENTS_MAX_PAGES', '0'], ['AGENCY_AUTOMATION_EVENTS_MAX_PAGES', '101'], ['AGENCY_AUTOMATION_EVENTS_MAX_PAGES', '2.5'],
  ])('refuses %s=%s at boot', (key, value) => {
    expect(() => automations({ [key]: value })).toThrow(/automations/);
  });
});
