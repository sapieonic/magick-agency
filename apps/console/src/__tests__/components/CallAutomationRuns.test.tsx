import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup, within } from '@testing-library/react';

/**
 * One call's automation runs on its Call page (`docs/integrations.md` §7, MV61, MV62): read by
 * the call's id, never on the Call log's list read; shown where the campaign's Automations tab is;
 * nothing at all for a call with no run or below the run log's floor.
 */

const mocks = vi.hoisted(() => ({
  getCampaignAutomationRuns: vi.fn(),
  flagOn: true,
  role: 'account_admin',
}));

vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: mocks.role }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ status: 'ready', isEnabled: (flag: string) => mocks.flagOn && flag === 'agency_automations_enabled' }),
}));
vi.mock('../../api/automationRuns', () => ({ getCampaignAutomationRuns: mocks.getCampaignAutomationRuns }));
// The probe the flag-off case reads through (the tab bar's shared store).
vi.mock('../../api/agencyCampaigns', () => ({ getAgencyCampaignStats: vi.fn() }));
vi.mock('../../api/agencyInsights', () => ({ getInsightsAllocation: vi.fn() }));

import { CallAutomationRuns } from '../../components/agency/automations/CallAutomationRuns';
import { resetCampaignTabBadgesForTests } from '../../hooks/useCampaignTabBadges';
import type { AgencyAutomationRunRow } from '../../types/automation-runs';

const RUN: AgencyAutomationRunRow = {
  id: 'r-1', rule_id: 'thanks', rule_name: 'Thank payers', trigger: 'call.dispositioned', action_kind: 'whatsapp_template',
  call_type: 'campaign', status: 'failed', reason: 'integration_not_linked', detail: 'this account is not connected to MagickVoice', tries: 1,
  next_attempt_at: '2026-11-20T09:30:00.000Z', sent_at: null, finished_at: '2026-11-20T09:31:00.000Z',
  created_at: '2026-11-20T09:30:00.000Z', external_id: null, attempt_id: 'att-1', transition_at: null, pause_reason: null,
  contact: { contact_id: 'k-1', name: 'Meera Iyer', phone_e164: '+919811122233' },
  whatsapp: { template_name: 'payment_thanks', language: 'en', connection_id: 'conn_1' }, automation: null,
};

async function show() {
  const view = render(<CallAutomationRuns campaignId="c-1" attemptId="att-1" />);
  await act(async () => {});
  return view;
}

beforeEach(() => {
  mocks.flagOn = true;
  mocks.role = 'account_admin';
  mocks.getCampaignAutomationRuns.mockReset();
  resetCampaignTabBadgesForTests();
});
afterEach(cleanup);

describe("a call's automation runs", () => {
  it("reads this call's runs by its id and lists them, without a customer column", async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [RUN], next_cursor: null, limit: 100 });
    await show();
    expect(mocks.getCampaignAutomationRuns).toHaveBeenCalledWith('c-1', { attemptId: 'att-1', limit: 100 }, 't-1', 'a-1');
    const section = screen.getByTestId('call-automation-runs');
    expect(within(section).getByRole('heading', { level: 2 }).textContent).toBe('Automations after this call');
    expect(within(section).getByTestId('automation-run-status').textContent).toBe('Failed');
    expect(section.textContent).toContain('This account is not connected to MagickVoice.');
    expect(within(section).queryByRole('columnheader', { name: 'Customer' })).toBeNull();
  });

  it('says what an automation did after this call, in the server’s words (MV169)', async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [{
      ...RUN, action_kind: 'run_automation', trigger: 'call.finished', status: 'delivered', reason: null, detail: null, whatsapp: null,
      automation: { automation_id: 'auto_1', line: '1 of 2 sent. Email not sent: no email address for this contact.', waiting_until: null },
    }], next_cursor: null, limit: 100 });
    await show();
    expect(screen.getByTestId('automation-run-line').textContent).toBe('1 of 2 sent. Email not sent: no email address for this contact.');
    expect(screen.getByTestId('automation-run-trigger').textContent).toBe('When any call finishes');
  });

  it("moving to another call never shows the previous call's runs", async () => {
    let answer: (page: unknown) => void = () => undefined;
    mocks.getCampaignAutomationRuns
      .mockResolvedValueOnce({ rows: [RUN], next_cursor: null, limit: 100 })
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const view = await show();
    expect(screen.getByTestId('call-automation-runs')).toBeTruthy();
    await act(async () => {
      view.rerender(<CallAutomationRuns campaignId="c-1" attemptId="att-2" />);
    });
    expect(mocks.getCampaignAutomationRuns).toHaveBeenLastCalledWith('c-1', { attemptId: 'att-2', limit: 100 }, 't-1', 'a-1');
    expect(screen.queryByTestId('call-automation-runs')).toBeNull();
    await act(async () => { answer({ rows: [], next_cursor: null, limit: 100 }); });
    expect(screen.queryByTestId('call-automation-runs')).toBeNull();
  });

  it('shows nothing for a call with no run', async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [], next_cursor: null, limit: 100 });
    await show();
    expect(screen.queryByTestId('call-automation-runs')).toBeNull();
  });

  it('reads nothing below the run log floor', async () => {
    mocks.role = 'operator';
    await show();
    expect(mocks.getCampaignAutomationRuns).not.toHaveBeenCalled();
  });

  it('with the flag off, reads the call only when the campaign has runs', async () => {
    mocks.flagOn = false;
    mocks.getCampaignAutomationRuns.mockResolvedValueOnce({ rows: [], next_cursor: null, limit: 1 });
    await show();
    expect(mocks.getCampaignAutomationRuns).toHaveBeenCalledTimes(1);
    expect(mocks.getCampaignAutomationRuns).toHaveBeenCalledWith('c-1', { limit: 1 }, 't-1', 'a-1');
    expect(screen.queryByTestId('call-automation-runs')).toBeNull();
  });
});
