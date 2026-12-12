import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import { ApiError } from '../../api/client';

/**
 * The offer above a list of calls to try its failed summaries again (`docs/call-log.md` §11):
 * supervisors only, only with the call analysis flag and analytics on, only when something can
 * be retried, a confirmation first (each summary is charged again), and never a count read for
 * a campaign the page has left.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  isEnabled: vi.fn((_c: string) => true),
  showToast: vi.fn(),
  getAnalysisFailures: vi.fn(),
  retryFailedAnalyses: vi.fn(),
  flags: new Set<string>(),
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({ isEnabled: mocks.isEnabled, loading: false, map: {}, refresh: vi.fn() }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast, showErrorToast: vi.fn() }),
}));
vi.mock('../../api/analysisRetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/analysisRetry')>()),
  getAnalysisFailures: mocks.getAnalysisFailures,
  retryFailedAnalyses: mocks.retryFailedAnalyses,
}));

import { FailedSummariesNotice, summariesPhrase } from '../../components/agency/callLog/FailedSummariesNotice';

beforeEach(() => {
  mocks.useTenant.mockReturnValue({ tenantId: 't-1', accountId: 'a-1', role: 'account_admin' });
  mocks.isEnabled.mockReturnValue(true);
  mocks.flags = new Set(['agency_call_analysis']);
  mocks.getAnalysisFailures.mockResolvedValue({ campaign_id: 'camp-1', retryable: 12, days: 30 });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function renderNotice(campaignId: string | null = 'camp-1', onRetried = vi.fn()) {
  const view = render(<FailedSummariesNotice campaignId={campaignId} onRetried={onRetried} />);
  await act(async () => {});
  return Object.assign(onRetried, { rerender: view.rerender });
}

describe('FailedSummariesNotice', () => {
  it('says how many of the campaign’s summaries failed, and asks before it retries them', async () => {
    mocks.retryFailedAnalyses.mockResolvedValue({ campaign_id: 'camp-1', requeued: 12, remaining: 0 });
    mocks.getAnalysisFailures
      .mockResolvedValueOnce({ campaign_id: 'camp-1', retryable: 12, days: 30 })
      .mockResolvedValueOnce({ campaign_id: 'camp-1', retryable: 0, days: 30 });
    const onRetried = await renderNotice();

    expect(mocks.getAnalysisFailures).toHaveBeenCalledWith('camp-1', 't-1', 'a-1');
    expect(screen.getByTestId('failed-summaries-notice').textContent)
      .toContain('12 call summaries could not be created in the last 30 days in this campaign.');

    fireEvent.click(screen.getByTestId('failed-summaries-retry'));
    // Nothing is sent until the supervisor confirms.
    expect(mocks.retryFailedAnalyses).not.toHaveBeenCalled();
    expect(screen.getByText('12 call summaries will be sent for summary again, after new calls’ summaries. Each one is charged like a new summary.')).toBeTruthy();
    // The dialog is not inside the status region, so it is not announced as a status.
    expect(screen.getByTestId('failed-summaries-notice').contains(screen.getByRole('dialog'))).toBe(false);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try them again' }));

    await waitFor(() => expect(mocks.retryFailedAnalyses).toHaveBeenCalledWith('camp-1', 't-1', 'a-1'));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(mocks.showToast).toHaveBeenCalledWith('12 call summaries will be tried again, after new calls’ summaries.', 'success');
    // Counted again: nothing is left, so the offer goes.
    await waitFor(() => expect(screen.queryByTestId('failed-summaries-notice')).toBeNull());
  });

  it('closes a confirmation left open when the page moves to another campaign', async () => {
    const view = await renderNotice();
    fireEvent.click(screen.getByTestId('failed-summaries-retry'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    view.rerender(<FailedSummariesNotice campaignId="camp-2" onRetried={view} />);
    await act(async () => {});
    expect(screen.getByTestId('failed-summaries-notice')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks about the whole account on All calls', async () => {
    mocks.getAnalysisFailures.mockResolvedValue({ campaign_id: null, retryable: 1, days: 30 });
    await renderNotice(null);
    expect(mocks.getAnalysisFailures).toHaveBeenCalledWith(null, 't-1', 'a-1');
    expect(screen.getByTestId('failed-summaries-notice').textContent).toContain('1 call summary could not be created in the last 30 days.');
  });

  it('says how many are left when one press does not take them all', async () => {
    mocks.retryFailedAnalyses.mockResolvedValue({ campaign_id: 'camp-1', requeued: 2000, remaining: 340 });
    await renderNotice();
    fireEvent.click(screen.getByTestId('failed-summaries-retry'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try them again' }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith(
      '2,000 call summaries will be tried again, after new calls’ summaries. 340 more are left: try them once these have run.',
      'success',
    ));
  });

  it('says why a retry was refused', async () => {
    mocks.retryFailedAnalyses.mockRejectedValue(new ApiError(403, { error: 'capability_disabled', code: 'capability_disabled' }));
    await renderNotice();
    fireEvent.click(screen.getByTestId('failed-summaries-retry'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try them again' }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith(
      'Call summaries are switched off in this account’s settings.',
      'error',
    ));
  });

  it.each(['operator', 'viewer', 'agent'] as const)('shows a %s nothing, and asks for nothing', async (role) => {
    mocks.useTenant.mockReturnValue({ tenantId: 't-1', accountId: 'a-1', role });
    await renderNotice();
    expect(screen.queryByTestId('failed-summaries-notice')).toBeNull();
    expect(mocks.getAnalysisFailures).not.toHaveBeenCalled();
  });

  it('shows nothing, and asks nothing, while the tenant’s call analysis flag is off', async () => {
    mocks.flags = new Set();
    await renderNotice();
    expect(screen.queryByTestId('failed-summaries-notice')).toBeNull();
    expect(mocks.getAnalysisFailures).not.toHaveBeenCalled();
  });

  it('drops a count that lands after the page moved to another campaign', async () => {
    let answerA: (v: unknown) => void = () => {};
    mocks.getAnalysisFailures.mockReset();
    mocks.getAnalysisFailures
      .mockReturnValueOnce(new Promise((resolve) => { answerA = resolve; }))
      .mockResolvedValueOnce({ campaign_id: 'camp-2', retryable: 0, days: 30 });
    const onRetried = vi.fn();
    const view = render(<FailedSummariesNotice campaignId="camp-1" onRetried={onRetried} />);
    view.rerender(<FailedSummariesNotice campaignId="camp-2" onRetried={onRetried} />);
    await act(async () => {});
    // Campaign 1's answer arrives last: campaign 2 has nothing to retry, and must not show 9.
    await act(async () => { answerA({ campaign_id: 'camp-1', retryable: 9, days: 30 }); });
    expect(screen.queryByTestId('failed-summaries-notice')).toBeNull();
    expect(mocks.getAnalysisFailures).toHaveBeenLastCalledWith('camp-2', 't-1', 'a-1');
  });

  it('a retry that finishes after the page moved to another campaign neither toasts nor reloads the new list', async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.retryFailedAnalyses.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const onRetried = vi.fn();
    const view = render(<FailedSummariesNotice campaignId="camp-1" onRetried={onRetried} />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('failed-summaries-retry'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try them again' }));
    view.rerender(<FailedSummariesNotice campaignId="camp-2" onRetried={onRetried} />);
    await act(async () => { finish({ campaign_id: 'camp-1', requeued: 12, remaining: 0 }); });
    expect(mocks.retryFailedAnalyses).toHaveBeenCalledWith('camp-1', 't-1', 'a-1');
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(onRetried).not.toHaveBeenCalled();
  });

  it('shows nothing while the account’s analytics is off', async () => {
    mocks.isEnabled.mockImplementation((c: string) => c !== 'agency.analytics');
    await renderNotice();
    expect(screen.queryByTestId('failed-summaries-notice')).toBeNull();
    expect(mocks.getAnalysisFailures).not.toHaveBeenCalled();
  });

  it('shows nothing when nothing failed, or the count cannot be read', async () => {
    mocks.getAnalysisFailures.mockResolvedValue({ campaign_id: 'camp-1', retryable: 0, days: 30 });
    await renderNotice();
    expect(screen.queryByTestId('failed-summaries-notice')).toBeNull();
    cleanup();

    mocks.getAnalysisFailures.mockRejectedValue(new Error('down'));
    await renderNotice();
    expect(screen.queryByTestId('failed-summaries-notice')).toBeNull();
  });

  it('words one and many', () => {
    expect(summariesPhrase(1)).toBe('1 call summary');
    expect(summariesPhrase(125000)).toBe('1,25,000 call summaries');
  });
});
