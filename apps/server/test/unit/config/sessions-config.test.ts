import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';
import { FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE } from '../../../src/config/blocks/platform.js';
import { assertNoAuthEmulatorInProduction } from '../../../src/auth/firebase.js';

// The platform block's `sessions` keys (docs/security.md §2): the Firebase Auth emulator switch is
// refused in production (SEC20), and the server's maximum session age (SEC24).

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

function parse(env: Record<string, string>) {
  return parseConfig({ ...base, ...env });
}

describe('sessions config', () => {
  it('defaults to a 30-day maximum session age and no emulator', () => {
    const result = parse({});
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.sessions).toEqual({ maxAgeHours: 720, production: false });
  });

  it('reads AUTH_SESSION_MAX_AGE_HOURS, blank as unset, and bounds it', () => {
    const set = parse({ AUTH_SESSION_MAX_AGE_HOURS: '12' });
    expect(set.ok && set.config.sessions.maxAgeHours).toBe(12);
    const blank = parse({ AUTH_SESSION_MAX_AGE_HOURS: '' });
    expect(blank.ok && blank.config.sessions.maxAgeHours).toBe(720);
    expect(parse({ AUTH_SESSION_MAX_AGE_HOURS: '0' }).ok).toBe(false);
    expect(parse({ AUTH_SESSION_MAX_AGE_HOURS: '8761' }).ok).toBe(false);
    expect(parse({ AUTH_SESSION_MAX_AGE_HOURS: 'a day' }).ok).toBe(false);
  });

  it('allows the emulator outside production (tests, the e2e stack)', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const result = parse({ NODE_ENV, FIREBASE_PROJECT_ID: 'demo', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:3041' });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.config.sessions.firebaseAuthEmulatorHost).toBe('127.0.0.1:3041');
    }
  });

  it('refuses to boot with the emulator set in production, with or without a Firebase project (SEC20)', () => {
    const envs: Array<Record<string, string>> = [
      { NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'prod', FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' },
      { NODE_ENV: 'production', FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' },
    ];
    for (const env of envs) {
      const result = parse(env);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const issue = result.issues.find((i) => i.path.join('.') === 'sessions.firebaseAuthEmulatorHost');
        expect(issue?.message).toBe(FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE);
      }
    }
  });

  it('raises nothing about sessions in production without the emulator, and reads a blank emulator host as unset', () => {
    // Production needs other blocks set (the carrier's); only the sessions block is judged here.
    const sessionsIssues = (env: Record<string, string>) => {
      const result = parse(env);
      return result.ok ? [] : result.issues.filter((i) => i.path[0] === 'sessions');
    };
    expect(sessionsIssues({ NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'prod' })).toEqual([]);
    expect(sessionsIssues({ NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'prod', FIREBASE_AUTH_EMULATOR_HOST: '' })).toEqual([]);
  });
});

describe('assertNoAuthEmulatorInProduction (SEC20, the check at Firebase start)', () => {
  it('throws in production when the variable is in the environment', () => {
    expect(() => assertNoAuthEmulatorInProduction('production', { FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' }))
      .toThrow(FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE);
  });

  it('passes outside production, or with the variable unset or blank', () => {
    expect(() => assertNoAuthEmulatorInProduction('development', { FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' })).not.toThrow();
    expect(() => assertNoAuthEmulatorInProduction('test', { FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' })).not.toThrow();
    expect(() => assertNoAuthEmulatorInProduction('production', {})).not.toThrow();
    expect(() => assertNoAuthEmulatorInProduction('production', { FIREBASE_AUTH_EMULATOR_HOST: ' ' })).not.toThrow();
  });
});
