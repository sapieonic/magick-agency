import { it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';

/** App Check is off unless the build has its key (docs/mobile-number-sign-in.md §5). */

const mocks = vi.hoisted(() => ({ siteKey: '', order: [] as string[], provider: vi.fn() }));

vi.mock('firebase/app', () => ({ initializeApp: () => ({ name: 'app' }) }));
vi.mock('firebase/app-check', () => ({
  initializeAppCheck: () => { mocks.order.push('appCheck'); },
  ReCaptchaEnterpriseProvider: class { constructor(key: string) { mocks.provider(key); } },
}));
vi.mock('firebase/auth', async () => ({
  ...(await import('../helpers/phoneAuth')).firebaseAuthMock,
  getAuth: () => { mocks.order.push('auth'); return {}; },
}));
vi.mock('../../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config')>()),
  get FIREBASE_APPCHECK_SITE_KEY() { return mocks.siteKey; },
}));

beforeEach(() => {
  mocks.order.length = 0;
  mocks.provider.mockReset();
  vi.resetModules();
});

it.each([
  ['', ['auth']],
  ['site-key', ['appCheck', 'auth']],
])('with the key "%s" Firebase starts as %j', async (key, order) => {
  mocks.siteKey = key;
  const { AuthProvider } = await import('../../contexts/AuthContext');
  render(<AuthProvider>x</AuthProvider>);
  expect(mocks.order).toEqual(order);
  expect(mocks.provider.mock.calls).toEqual(key ? [[key]] : []);
});
