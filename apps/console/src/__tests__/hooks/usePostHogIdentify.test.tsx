import { expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

/** The number somebody signs in with never reaches analytics (docs/mobile-number-sign-in.md MN11). */

const mocks = vi.hoisted(() => ({ identifyUser: vi.fn(), user: {} as Record<string, unknown> }));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ activeTenant: null, tenantId: 't-1', accountId: null, accounts: [], role: 'agent' }),
}));
vi.mock('../../analytics/posthog', () => ({ identifyUser: mocks.identifyUser }));

import { usePostHogIdentify } from '../../hooks/usePostHogIdentify';

it.each(['Ravi Kumar', null])('identifies a phone-only person (name: %s) without the number or its ending', (name) => {
  mocks.identifyUser.mockClear();
  mocks.user = { id: 'u-1', email: null, phone_e164: '+919876544821', display_name: name };
  renderHook(() => usePostHogIdentify());
  expect(mocks.identifyUser).toHaveBeenCalledTimes(1);
  const sent = mocks.identifyUser.mock.calls[0]![0] as Record<string, unknown>;
  expect(sent).toMatchObject({ userId: 'u-1', email: undefined, displayName: name ?? undefined });
  expect(JSON.stringify(sent)).not.toContain('4821');
});
