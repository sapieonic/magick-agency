import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';

// The service caller-ID inventory check (`AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK`,
// config/blocks/agency.ts, docs/decisions.md AN2): off unless set true, and the switch the
// write and the dial read (`serviceCallerIdInventoryCheckOn`, agency/service-caller-ids.ts) is
// off on a config with no agency block or no key (a test double, an older block).

const live = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock('../../../src/config/index.js', () => ({
  get config() { return live.config; },
}));

const { serviceCallerIdInventoryCheckOn, setServiceCallerIdInventoryCheckForTests } = await import('../../../src/agency/service-caller-ids.js');

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

function parsed(env: Record<string, string> = {}): boolean {
  const result = parseConfig({ ...base, ...env });
  if (!result.ok) throw new Error(result.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return result.config.agency.serviceCallerIdInventoryCheck;
}

afterEach(() => setServiceCallerIdInventoryCheckForTests(null));

describe('AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK', () => {
  it('is off when unset or blank', () => {
    expect(parsed()).toBe(false);
    expect(parsed({ AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK: '' })).toBe(false);
  });

  it('is on with "true", off with "false"', () => {
    expect(parsed({ AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK: 'true' })).toBe(true);
    expect(parsed({ AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK: 'false' })).toBe(false);
  });

  it('the switch reads the loaded config: on only when it says true', () => {
    live.config = parseConfigOrThrow({ AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK: 'true' });
    expect(serviceCallerIdInventoryCheckOn()).toBe(true);
    live.config = parseConfigOrThrow({});
    expect(serviceCallerIdInventoryCheckOn()).toBe(false);
  });

  it('the switch is off on a partial config: no agency block, or a block without the key', () => {
    live.config = {};
    expect(serviceCallerIdInventoryCheckOn()).toBe(false);
    live.config = { agency: { rosterReplaceEnabled: true } };
    expect(serviceCallerIdInventoryCheckOn()).toBe(false);
    live.config = { agency: { serviceCallerIdInventoryCheck: 'true' } };
    expect(serviceCallerIdInventoryCheckOn()).toBe(false);
  });

  it('a test may force it either way, and null reads the config again', () => {
    live.config = {};
    setServiceCallerIdInventoryCheckForTests(true);
    expect(serviceCallerIdInventoryCheckOn()).toBe(true);
    setServiceCallerIdInventoryCheckForTests(null);
    expect(serviceCallerIdInventoryCheckOn()).toBe(false);
  });
});

function parseConfigOrThrow(env: Record<string, string>): Record<string, unknown> {
  const result = parseConfig({ ...base, ...env });
  if (!result.ok) throw new Error('config did not parse');
  return result.config as unknown as Record<string, unknown>;
}
