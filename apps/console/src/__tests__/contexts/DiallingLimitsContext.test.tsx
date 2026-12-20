import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

/**
 * The organisation's dialling limits (docs/security.md SEC19b): read once per tenant, only when a
 * screen asks; the platform's 8 AM–7 PM and 10% until then, outside the provider and when the read
 * fails; and the hours and pause-limit controls take them without a prop.
 */

const mocks = vi.hoisted(() => ({
  getDiallingLimits: vi.fn(),
  auth: { user: { id: 'u1' } as { id: string } | null },
  tenant: { tenantId: 't1' as string | null, accountId: 'a1' as string | null },
}));
vi.mock('../../api/callSettings', () => ({ getDiallingLimits: mocks.getDiallingLimits }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => mocks.auth }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: () => mocks.tenant }));

import { DiallingLimitsProvider, PLATFORM_DIALLING_LIMITS, useDiallingLimits } from '../../contexts/DiallingLimitsContext';
import { CallingHoursBlock } from '../../pages/campaigns/agency/setup/CallingHoursBlock';
import { AbandonmentCeilingFields } from '../../pages/campaigns/agency/AbandonmentCeilingFields';
import { useConfigFieldErrors } from '../../pages/campaigns/agency/configFieldErrors';
import type { CallingWindowState } from '../../utils/agencyCampaignConfigForm';

const RAISED = {
  calling_ceiling: { start: '09:00', end: '21:00' },
  platform_calling_ceiling: { start: '08:00', end: '19:00' },
  max_abandonment_ceiling_pct: 20,
};

function Show() {
  const limits = useDiallingLimits();
  return (
    <output data-testid="limits">
      {`${limits.callingCeiling.start}-${limits.callingCeiling.end} ${limits.maxAbandonmentCeilingPct} ${limits.loaded}`}
    </output>
  );
}

beforeEach(() => {
  mocks.getDiallingLimits.mockReset();
  mocks.auth.user = { id: 'u1' };
  mocks.tenant.tenantId = 't1';
  mocks.tenant.accountId = 'a1';
});
afterEach(cleanup);

describe('useDiallingLimits', () => {
  it('answers the platform\'s outside the provider', () => {
    render(<Show />);
    expect(screen.getByTestId('limits').textContent).toBe('08:00-19:00 10 false');
    expect(PLATFORM_DIALLING_LIMITS.maxAbandonmentCeilingPct).toBe(10);
  });

  it('reads nothing until a screen asks, then the tenant\'s once', async () => {
    mocks.getDiallingLimits.mockResolvedValue(RAISED);
    const { rerender } = render(<DiallingLimitsProvider><p>no screen asks</p></DiallingLimitsProvider>);
    expect(mocks.getDiallingLimits).not.toHaveBeenCalled();
    rerender(<DiallingLimitsProvider><Show /><Show /></DiallingLimitsProvider>);
    await waitFor(() => expect(screen.getAllByTestId('limits')[0]!.textContent).toBe('09:00-21:00 20 true'));
    expect(mocks.getDiallingLimits).toHaveBeenCalledTimes(1);
    expect(mocks.getDiallingLimits).toHaveBeenCalledWith('t1', 'a1');
  });

  it('keeps the platform\'s when the read fails (an agent\'s 403, the network)', async () => {
    mocks.getDiallingLimits.mockRejectedValue(new Error('Insufficient permissions'));
    render(<DiallingLimitsProvider><Show /></DiallingLimitsProvider>);
    await waitFor(() => expect(mocks.getDiallingLimits).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('limits').textContent).toBe('08:00-19:00 10 false');
  });

  it('asks nothing while signed out', () => {
    mocks.auth.user = null;
    render(<DiallingLimitsProvider><Show /></DiallingLimitsProvider>);
    expect(mocks.getDiallingLimits).not.toHaveBeenCalled();
  });
});

describe('the controls take the organisation\'s limits', () => {
  function Hours({ start, end }: { start: string; end: string }) {
    const [window, setWindow] = useState<CallingWindowState>({ start, end, days: [1, 2, 3, 4, 5], timezone: 'Asia/Kolkata' });
    const errors = useConfigFieldErrors({});
    return <CallingHoursBlock window={window} onChange={setWindow} errors={errors} />;
  }

  it('names a 9 AM – 9 PM ceiling, and lets 9 AM – 9 PM hours stand unclipped', async () => {
    mocks.getDiallingLimits.mockResolvedValue(RAISED);
    const { unmount } = render(<DiallingLimitsProvider><Hours start="08:00" end="19:00" /></DiallingLimitsProvider>);
    await waitFor(() => expect(screen.getByTestId('hours-ceiling').textContent).toContain('9 AM – 9 PM'));
    unmount();
    render(<DiallingLimitsProvider><Hours start="09:00" end="21:00" /></DiallingLimitsProvider>);
    await waitFor(() => expect(mocks.getDiallingLimits).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('hours-ceiling')).toBeNull());
  });

  it('offers the pause limit up to a raised maximum', async () => {
    mocks.getDiallingLimits.mockResolvedValue(RAISED);
    function Pause() {
      const [value, setValue] = useState(3);
      const errors = useConfigFieldErrors({});
      return <AbandonmentCeilingFields ceilingPct={value} storedPct={null} onChange={setValue} errors={errors} />;
    }
    render(<DiallingLimitsProvider><Pause /></DiallingLimitsProvider>);
    await waitFor(() =>
      expect(screen.getByRole('slider', { name: 'Abandonment limit' }).getAttribute('aria-valuemax')).toBe('20'));
  });
});
