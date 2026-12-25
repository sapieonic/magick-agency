import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyCampaignAutomationCheck } from '../../../types/integrations';

/**
 * "Needs attention" on a campaign's pages (`docs/integrations.md` MV180): only what the server found
 * wrong, in its words; nothing for an automation nobody could check, a campaign that ended, a role
 * below the read's floor, or a read that failed.
 */
const mocks = vi.hoisted(() => ({ getCampaignAutomationChecks: vi.fn(), flagOn: true }));
vi.mock('../../../contexts/TenantContext', () => ({ useTenant: () => ({ tenantId: 't-1', accountId: 'a-1' }) }));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ isEnabled: () => mocks.flagOn }) }));
vi.mock('../../../api/automationRuns', () => ({ getCampaignAutomationChecks: mocks.getCampaignAutomationChecks }));

import { AutomationsNeedAttention } from '../../../components/agency/automations/AutomationsNeedAttention';
import { ruleAttention } from '../../../components/agency/automations/useAutomationChecks';

const RULE: AgencyAutomationRule = {
  id: 'r-1', name: 'Follow up', enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
  action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
};
const CAMPAIGN = { id: 'c-1', status: 'running' as const, automation_rules: [RULE] };
const check = (over: Partial<AgencyCampaignAutomationCheck>): AgencyCampaignAutomationCheck => ({
  rule_id: 'r-1', automation_id: 'auto_1', automation_name: 'Dues flow', state: 'ready', problems: [], ...over,
});
const LOGGED_OUT = { text: 'Sales phone is logged out. Ask your MagickVoice admin to link it again.', effect: 'Until then the WhatsApp message in step 1 is not sent.' };

type Props = Parameters<typeof AutomationsNeedAttention>[0];
const view = (over: Partial<Props> = {}) => (
  <MemoryRouter><AutomationsNeedAttention campaign={CAMPAIGN} role="account_admin" asOf={null} {...over} /></MemoryRouter>
);
async function show(over: Partial<Props> = {}) {
  const shown = render(view(over));
  await act(async () => {});
  return shown;
}
const banner = () => screen.queryByTestId('automations-need-attention');

beforeEach(() => {
  mocks.flagOn = true;
  mocks.getCampaignAutomationChecks.mockReset().mockResolvedValue({ rules: [check({ state: 'needs_attention', problems: [LOGGED_OUT] })] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('Needs attention (MV180)', () => {
  it('names the automation and says the server’s words, with the way to the rules', async () => {
    await show();
    expect(mocks.getCampaignAutomationChecks).toHaveBeenCalledWith('c-1', 't-1', 'a-1');
    expect(screen.getByTestId('automation-attention-r-1').textContent).toBe(`Dues flow: ${LOGGED_OUT.text} ${LOGGED_OUT.effect}`);
    expect(screen.getByRole('link', { name: 'Open the rules' }).getAttribute('href')).toBe('/agency/campaigns/c-1/settings#wrap-up');
  });

  it('one switched off, and a difference on one that is ready, are said too', async () => {
    mocks.getCampaignAutomationChecks.mockResolvedValue({ rules: [
      check({ state: 'paused' }),
      check({ rule_id: 'r-2', automation_name: null, problems: [{ text: 'This automation now also needs Customer’s email. Choose its column in the rule, then save.', effect: '' }] }),
    ] });
    await show();
    expect(banner()!.textContent).toContain('Needs attention: 2 automations of this campaign');
    expect(screen.getByTestId('automation-attention-r-1').textContent).toBe('Dues flow: Switched off in MagickVoice. Calls that finish now are not sent later.');
    expect(screen.getByTestId('automation-attention-r-2').textContent).toMatch(/^An automation: This automation now also needs/);
  });

  it('nothing for a ready one, or one that could not be checked', async () => {
    mocks.getCampaignAutomationChecks.mockResolvedValue({ rules: [check({}), check({ rule_id: 'r-2', state: 'not_checked' }), check({ rule_id: 'r-3', state: 'not_described' })] });
    await show();
    expect(banner()).toBeNull();
  });

  it('a failed read (an older server’s 404 too) says nothing', async () => {
    mocks.getCampaignAutomationChecks.mockRejectedValue(new Error('x'));
    await show();
    expect(banner()).toBeNull();
  });

  it.each<[string, Partial<Props>, boolean]>([
    ['the flag off', {}, false],
    ['a campaign that ended', { campaign: { ...CAMPAIGN, status: 'completed' } }, true],
    ['no automation rule switched on', { campaign: { ...CAMPAIGN, automation_rules: [{ ...RULE, enabled: false }] } }, true],
    ['a role below the read’s floor', { role: 'operator' }, true],
  ])('reads nothing with %s', async (_what, over, flagOn) => {
    mocks.flagOn = flagOn;
    await show(over);
    expect(mocks.getCampaignAutomationChecks).not.toHaveBeenCalled();
  });

  it('is read again as the page re-reads the campaign, at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T09:00:00Z') });
    const { rerender } = await show({ asOf: new Date() });
    vi.setSystemTime(new Date('2026-12-24T09:00:10Z'));
    rerender(view({ asOf: new Date() }));
    await act(async () => {});
    expect(mocks.getCampaignAutomationChecks).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-24T09:01:01Z'));
    rerender(view({ asOf: new Date() }));
    await act(async () => {});
    expect(mocks.getCampaignAutomationChecks).toHaveBeenCalledTimes(2);
  });

  it('is read again as soon as the rules were saved, however recent the last read', async () => {
    const { rerender } = await show({ asOf: new Date() });
    const renamed = { ...CAMPAIGN, automation_rules: [{ ...RULE, name: 'Renamed' }] };
    rerender(view({ campaign: renamed, asOf: new Date() }));
    await act(async () => {});
    expect(mocks.getCampaignAutomationChecks).toHaveBeenCalledTimes(2);
  });
});

describe('one rule’s own words, for its closed row in Settings (MV180)', () => {
  const WRONG = [check({ state: 'needs_attention', problems: [LOGGED_OUT] })];
  it('what is wrong with it, while it is on and starts the automation that was checked', () => {
    expect(ruleAttention(RULE, WRONG)).toBe(`Needs attention: ${LOGGED_OUT.text} ${LOGGED_OUT.effect}`);
    expect(ruleAttention({ ...RULE, enabled: false }, WRONG)).toBeNull();
    expect(ruleAttention({ ...RULE, id: 'r-9' }, WRONG)).toBeNull();
    expect(ruleAttention({ ...RULE, action: { kind: 'run_automation', automation_id: 'auto_2', variables: {} } }, WRONG)).toBeNull();
    expect(ruleAttention(RULE, [check({ state: 'not_checked' })])).toBeNull();
  });
});
