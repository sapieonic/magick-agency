// PHONE_SIGN_IN_* (docs/mobile-number-sign-in.md MN9, MN10, MN12).
import { describe, expect, it } from 'vitest';
import { platformConfigSchema, readPlatformEnv } from '../../../src/config/blocks/platform.js';

const read = (env: Record<string, string>) => platformConfigSchema.parse(readPlatformEnv(env)).phoneSignIn;

describe('phoneSignIn config', () => {
  it('is off, India only, 200 invitations a day and a 60-day pause by default; blanks are unset', () => {
    const defaults = { enabled: false, callingCodes: ['91'], invitesPerDay: 200, pauseAfterDays: 60 };
    expect(read({})).toMatchObject(defaults);
    expect(read({ PHONE_SIGN_IN_ENABLED: '', PHONE_SIGN_IN_CALLING_CODES: '', PHONE_SIGN_IN_PAUSE_AFTER_DAYS: '' })).toMatchObject(defaults);
  });

  it('reads calling codes with or without a plus, in order', () => {
    expect(read({ PHONE_SIGN_IN_CALLING_CODES: '+971, 91' }).callingCodes).toEqual(['971', '91']);
  });

  it.each(['india', '0', '9111', ','])('refuses the calling codes %j', (codes) => {
    expect(() => read({ PHONE_SIGN_IN_CALLING_CODES: codes })).toThrow();
  });

  it('refuses a pause of 86 days or more: operators give numbers away after 90', () => {
    expect(read({ PHONE_SIGN_IN_PAUSE_AFTER_DAYS: '85' }).pauseAfterDays).toBe(85);
    expect(() => read({ PHONE_SIGN_IN_PAUSE_AFTER_DAYS: '86' })).toThrow();
  });

  it('refuses a pause no longer than a sign-in lasts, only while mobile sign-in is on', () => {
    const env = { AUTH_SESSION_MAX_AGE_HOURS: '1440', PHONE_SIGN_IN_PAUSE_AFTER_DAYS: '60' };
    expect(() => read({ ...env, PHONE_SIGN_IN_ENABLED: 'true' })).toThrow(/PHONE_SIGN_IN_PAUSE_AFTER_DAYS must be longer/);
    expect(read(env).enabled).toBe(false);
    expect(read({ ...env, PHONE_SIGN_IN_ENABLED: 'true', PHONE_SIGN_IN_PAUSE_AFTER_DAYS: '61' }).pauseAfterDays).toBe(61);
  });
});
