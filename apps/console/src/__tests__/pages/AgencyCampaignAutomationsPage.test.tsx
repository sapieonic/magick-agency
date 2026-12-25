import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent, cleanup, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';

/**
 * A campaign's Automations tab (`docs/integrations.md` §7, MV62): the run log newest first, each
 * status a chip in plain words (never colour alone), the reason line, the customer, the rule and the
 * time in house style; filters for status and rule; Show more on the server's cursor; the empty
 * states; with the automations flag off, a line that nothing new is sent and the list still shown.
 */

const mocks = vi.hoisted(() => ({
  getCampaignAutomationRuns: vi.fn(),
  flagOn: true,
  campaign: null as unknown,
}));

vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: 'account_admin' }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ status: 'ready', isEnabled: (flag: string) => mocks.flagOn && flag === 'agency_automations_enabled' }),
}));
vi.mock('../../hooks/useCampaignCrumbs', () => ({ useCampaignCrumbs: vi.fn() }));
vi.mock('../../api/automationRuns', () => ({ getCampaignAutomationRuns: mocks.getCampaignAutomationRuns }));
vi.mock('../../pages/agency/campaign-detail/CampaignWorkspace', () => ({
  CampaignWorkspace: ({ children }: { children: (campaign: unknown) => ReactNode }) => <div>{children(mocks.campaign)}</div>,
}));

import AgencyCampaignAutomationsPage, { ruleFilterOptions } from '../../pages/agency/AgencyCampaignAutomationsPage';
import type { AgencyAutomationRunRow } from '../../types/automation-runs';
import { formatRunWhen } from '../../utils/integrations/automationRunsCopy';

function run(over: Partial<AgencyAutomationRunRow> = {}): AgencyAutomationRunRow {
  return {
    id: 'r-1', rule_id: 'thanks', rule_name: 'Thank payers', trigger: 'call.dispositioned', action_kind: 'whatsapp_template',
    call_type: 'campaign', status: 'sent', reason: null, detail: null, tries: 1,
    next_attempt_at: '2026-11-20T09:30:00.000Z', sent_at: '2026-11-20T09:30:05.000Z', finished_at: '2026-11-20T09:30:05.000Z',
    created_at: '2026-11-20T09:30:00.000Z', external_id: 'msg_1', attempt_id: 'att-1', transition_at: null, pause_reason: null,
    contact: { contact_id: 'k-1', name: 'Meera Iyer', phone_e164: '+919811122233' },
    whatsapp: { template_name: 'payment_thanks', language: 'en', connection_id: 'conn_1' },
    automation: null,
    ...over,
  };
}

const FAILED = run({
  id: 'r-2', status: 'failed', reason: 'integration_not_linked', detail: 'this account is not connected to MagickVoice',
  created_at: '2026-11-20T10:00:00.000Z',
});
const WAITING = run({
  id: 'r-3', status: 'pending', tries: 2, reason: 'rate_limited', detail: null, next_attempt_at: '2026-11-20T11:15:00.000Z',
  rule_id: 'remind', rule_name: null, contact: { contact_id: 'k-2', name: null, phone_e164: '+919800000002' },
});
const CAMPAIGN_RUN = run({
  id: 'r-4', trigger: 'campaign.completed', action_kind: 'run_automation', attempt_id: null, transition_at: '2026-11-20T12:00:00.000Z',
  contact: null, whatsapp: null, automation: { automation_id: 'auto_1' }, status: 'skipped', reason: 'variable_unavailable', detail: null,
});

async function renderPage() {
  render(
    <MemoryRouter initialEntries={['/agency/campaigns/c-1/automations']}>
      <Routes>
        <Route path="/agency/campaigns/:id/automations" element={<AgencyCampaignAutomationsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
}

const lastCall = () => mocks.getCampaignAutomationRuns.mock.calls.at(-1)!;

beforeEach(() => {
  mocks.flagOn = true;
  mocks.campaign = { id: 'c-1', name: 'Diwali dues', automation_rules: [{ id: 'thanks', name: 'Thank payers' }, { id: 'remind' }] };
  mocks.getCampaignAutomationRuns.mockReset();
});
afterEach(cleanup);

describe('the Automations tab', () => {
  it('lists the runs: status in words, the reason, the customer, the rule, the time', async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [FAILED, run(), WAITING, CAMPAIGN_RUN], next_cursor: null, limit: 50 });
    await renderPage();
    expect(lastCall()[0]).toBe('c-1');
    expect(lastCall()[1]).toMatchObject({ statuses: [], limit: 50 });

    const rows = screen.getAllByTestId('automation-run-row');
    expect(rows).toHaveLength(4);
    const [failed, sent, waiting, campaignRun] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    expect(within(failed).getByTestId('automation-run-status').textContent).toBe('Failed');
    // The page's own words lead; the server's line is only the muted Details line under them.
    expect(failed.textContent).toContain('This account is not connected to MagickVoice.');
    expect(within(failed).getByTestId('automation-run-detail').textContent).toBe('Details: this account is not connected to MagickVoice');
    expect(failed.textContent).toContain(formatRunWhen(FAILED.created_at));
    expect(formatRunWhen(FAILED.created_at)).toMatch(/^\d{1,2} Nov, \d{1,2}:\d{2} (AM|PM)$/);
    expect(sent.textContent).toContain('Meera Iyer');
    expect(sent.textContent).toContain('+919811122233');
    expect(sent.textContent).toContain('Thank payers');
    expect(sent.textContent).toContain('After an outcome');
    expect(sent.textContent).toContain('WhatsApp: payment_thanks (en)');
    expect(within(sent).getByTestId('automation-run-status').textContent).toBe('Sent');
    expect(within(waiting).getByTestId('automation-run-status').textContent).toBe('Waiting');
    expect(waiting.textContent).toContain('remind');
    expect(waiting.textContent).toContain('No name');
    expect(waiting.textContent).toContain(`MagickVoice asked us to slow down. It will be tried again at ${formatRunWhen(WAITING.next_attempt_at)}.`);
    expect(within(waiting).queryByTestId('automation-run-detail')).toBeNull();
    expect(campaignRun.textContent).toContain('The campaign');
    expect(campaignRun.textContent).toContain('When the campaign is completed');
    expect(within(campaignRun).getByRole('cell', { name: 'MagickVoice automation' })).not.toBeNull();
    expect(campaignRun.textContent).not.toContain('auto_1');
    expect(campaignRun.textContent).toContain('A value the message needs was missing for this customer.');
    expect(within(campaignRun).getByTestId('automation-run-status').textContent).toBe('Skipped');
  });

  it('an automation is named as its run kept it; with no name kept, plain words and never its id (MV181)', async () => {
    const auto = (automation_name?: string | null) => ({
      action_kind: 'run_automation' as const, whatsapp: null, automation: { automation_id: 'auto_7', ...(automation_name === undefined ? {} : { automation_name }) },
    });
    mocks.getCampaignAutomationRuns.mockResolvedValue({
      rows: [run({ id: 'n-1', ...auto('Dues follow-up') }), run({ id: 'n-2', ...auto(null) }), run({ id: 'n-3', ...auto() })], next_cursor: null, limit: 50,
    });
    await renderPage();
    const rows = screen.getAllByTestId('automation-run-row');
    expect(within(rows[0]!).getByRole('cell', { name: 'MagickVoice automation ‘Dues follow-up’' })).not.toBeNull();
    for (const row of rows.slice(1)) expect(within(row).getByRole('cell', { name: 'MagickVoice automation' })).not.toBeNull();
    expect(screen.getByRole('table').textContent).not.toContain('auto_7');
  });

  it('an automation’s runs: Started and Completed, its failure in words, and a pause’s run with the pause’s reason (MV115, MV116, MV144)', async () => {
    const auto = { action_kind: 'run_automation' as const, whatsapp: null, automation: { automation_id: 'auto_7' } };
    mocks.getCampaignAutomationRuns.mockResolvedValue({
      rows: [
        run({ id: 'a-1', ...auto, status: 'sent' }),
        run({ id: 'a-2', ...auto, status: 'delivered' }),
        run({ id: 'a-3', ...auto, status: 'failed', reason: 'automation_failed', detail: 'The MagickVoice automation failed (step_error)' }),
        run({ id: 'a-4', ...auto, status: 'cancelled', reason: 'automation_cancelled', detail: null }),
        run({
          id: 'a-5', ...auto, trigger: 'campaign.paused', attempt_id: null, transition_at: '2026-11-20T12:00:00.000Z', contact: null,
          status: 'sent', pause_reason: 'abandonment_ceiling',
        }),
        run({ id: 'a-6', ...auto, trigger: 'campaign.stopped', attempt_id: null, transition_at: '2026-11-20T13:00:00.000Z', contact: null, status: 'delivered' }),
      ],
      next_cursor: null,
      limit: 50,
    });
    await renderPage();
    const rows = screen.getAllByTestId('automation-run-row');
    const status = (i: number) => within(rows[i]!).getByTestId('automation-run-status').textContent;
    expect([0, 1, 2, 3, 4, 5].map(status)).toEqual(['Started', 'Completed', 'Failed', 'Cancelled', 'Started', 'Completed']);
    expect(within(rows[0]!).getByRole('cell', { name: 'MagickVoice automation' })).not.toBeNull();
    expect(screen.getByRole('table').textContent).not.toContain('auto_7');
    expect(rows[2]!.textContent).toContain('The MagickVoice automation failed.');
    expect(within(rows[2]!).getByTestId('automation-run-detail').textContent).toBe('Details: The MagickVoice automation failed (step_error)');
    expect(rows[3]!.textContent).toContain('The MagickVoice automation was cancelled on MagickVoice.');
    expect(within(rows[4]!).getByTestId('automation-run-trigger').textContent)
      .toBe('When the campaign is paused: paused because too many calls were abandoned');
    expect(rows[4]!.textContent).toContain('The campaign');
    expect(within(rows[5]!).getByTestId('automation-run-trigger').textContent).toBe('When the campaign is stopped');
  });

  it('an automation’s own line for the customer, in the server’s words, once (MV169)', async () => {
    const auto = (line: string | null) => ({ action_kind: 'run_automation' as const, whatsapp: null, automation: { automation_id: 'auto_7', line, waiting_until: null } });
    mocks.getCampaignAutomationRuns.mockResolvedValue({
      rows: [
        run({ id: 'a-1', ...auto('WhatsApp and email sent'), status: 'delivered' }),
        run({ id: 'a-2', ...auto('WhatsApp sent. Waiting until 26 Dec, 3:00 PM to send the email.'), status: 'sent' }),
        run({ id: 'a-3', ...auto('1 of 2 sent. Email not sent: no email address for this contact.'), status: 'delivered' }),
        run({ id: 'a-4', ...auto('Skipped. Already ran for this contact.'), status: 'skipped', reason: 'already_ran_for_contact', detail: 'Already ran for this contact' }),
        run({ id: 'a-5', ...auto(null), status: 'skipped', reason: 'already_ran_for_contact', detail: null }),
      ],
      next_cursor: null,
      limit: 50,
    });
    await renderPage();
    const last = screen.getAllByTestId('automation-run-row').map((row) => row.lastElementChild!.textContent);
    expect(last).toEqual([
      'WhatsApp and email sent',
      'WhatsApp sent. Waiting until 26 Dec, 3:00 PM to send the email.',
      '1 of 2 sent. Email not sent: no email address for this contact.',
      'Skipped. Already ran for this contact.',
      'It already ran for this contact, or is waiting to.',
    ]);
  });

  it('a run that sent something, then failed or was cancelled, says what went and why it ended (MV169)', async () => {
    const auto = { action_kind: 'run_automation' as const, whatsapp: null, automation: { automation_id: 'auto_7', line: 'WhatsApp sent.', waiting_until: null } };
    mocks.getCampaignAutomationRuns.mockResolvedValue({
      rows: [
        run({ id: 'a-1', ...auto, status: 'failed', reason: 'automation_failed', detail: 'The MagickVoice automation failed (step_error)' }),
        run({ id: 'a-2', ...auto, status: 'cancelled', reason: 'automation_cancelled', detail: 'The MagickVoice automation was cancelled on MagickVoice' }),
      ],
      next_cursor: null,
      limit: 50,
    });
    await renderPage();
    const rows = screen.getAllByTestId('automation-run-row');
    expect(rows.map((row) => within(row).getByTestId('automation-run-status').textContent)).toEqual(['Failed', 'Cancelled']);
    expect(rows.map((row) => within(row).getByTestId('automation-run-line').textContent)).toEqual(['WhatsApp sent.', 'WhatsApp sent.']);
    expect(rows[0]!.lastElementChild!.textContent).toContain('WhatsApp sent. The MagickVoice automation did not finish.');
    expect(rows[1]!.lastElementChild!.textContent).toContain('WhatsApp sent. The MagickVoice automation was cancelled on MagickVoice.');
    expect(rows.map((row) => within(row).getByTestId('automation-run-detail').textContent)).toEqual([
      'Details: The MagickVoice automation failed (step_error)',
      'Details: The MagickVoice automation was cancelled on MagickVoice',
    ]);
  });

  it('every status chip carries its word and an icon, not colour alone', async () => {
    const statuses = ['pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled'] as const;
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: statuses.map((status, i) => run({ id: `r-${i}`, status })), next_cursor: null, limit: 50 });
    await renderPage();
    const chips = screen.getAllByTestId('automation-run-status');
    expect(chips.map((c) => c.textContent)).toEqual(['Waiting', 'Sending', 'Sent', 'Delivered', 'Read', 'Failed', 'Skipped', 'Cancelled']);
    for (const chip of chips) expect(chip.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('the badge says what the automation came to, as the Result beside it does, and the filter lists by the badge (MV184)', async () => {
    const auto = (result: 'partly_sent' | 'not_sent' | 'waiting' | 'sent', line: string) => ({
      action_kind: 'run_automation' as const, whatsapp: null, automation: { automation_id: 'auto_7', line, result, waiting_until: null },
    });
    mocks.getCampaignAutomationRuns.mockResolvedValue({
      rows: [
        run({ id: 'a-1', ...auto('not_sent', 'Email not sent: no email address for this contact.'), status: 'delivered' }),
        run({ id: 'a-2', ...auto('partly_sent', '1 of 2 sent.'), status: 'delivered' }),
        run({ id: 'a-3', ...auto('waiting', 'Waiting until 26 Dec, 3:00 PM.'), status: 'sent' }),
        run({ id: 'a-4', ...auto('sent', 'WhatsApp sent.'), status: 'delivered' }),
      ],
      next_cursor: null, limit: 50,
    });
    await renderPage();
    const chips = screen.getAllByTestId('automation-run-status');
    expect(chips.map((c) => c.textContent)).toEqual(['Not sent', 'Partly sent', 'Waiting', 'Completed']);
    for (const chip of chips) expect(chip.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Status/ }));
    for (const [choice, statuses] of [['Not sent', ['not_sent']], ['Waiting', ['pending', 'waiting', 'not_sent']]] as const) {
      await act(async () => { fireEvent.click(screen.getByLabelText(choice)); });
      expect(lastCall()[1]).toMatchObject({ statuses });
    }
  });

  it('one nobody can confirm says so in amber with a warning sign, never Completed or Not sent, and is listed by itself (MV184, MV185)', async () => {
    const auto = (result: 'partly_sent' | 'not_confirmed' | 'sent' | 'failed' | null, line: string | null) => ({
      action_kind: 'run_automation' as const, whatsapp: null, automation: { automation_id: 'auto_7', line, result, waiting_until: null },
    });
    mocks.getCampaignAutomationRuns.mockResolvedValue({
      rows: [
        run({ id: 'c-1', ...auto('not_confirmed', 'WhatsApp: we could not confirm whether it was sent.'), status: 'delivered' }),
        run({ id: 'c-2', ...auto('not_confirmed', 'Email not sent: no email address for this contact. WhatsApp: we could not confirm whether it was sent.'), status: 'delivered' }),
        run({ id: 'c-3', ...auto('not_confirmed', 'Web address: we could not confirm the call.'), status: 'delivered' }),
        run({ id: 'c-4', ...auto('partly_sent', 'Email sent. WhatsApp: we could not confirm whether it was sent.'), status: 'delivered' }),
        run({ id: 'c-5', ...auto('sent', 'WhatsApp sent. Web address: we could not confirm the call.'), status: 'delivered' }),
        run({ id: 'c-6', ...auto('failed', 'WhatsApp: we could not confirm whether it was sent.'), status: 'failed', reason: 'automation_failed' }),
        run({ id: 'c-7', ...auto(null, 'WhatsApp: we could not confirm whether it was sent.'), status: 'cancelled', reason: 'automation_cancelled' }),
        run({ id: 'c-8', ...auto(null, null), status: 'delivered' }),
      ],
      next_cursor: null, limit: 50,
    });
    await renderPage();
    const chips = screen.getAllByTestId('automation-run-status');
    expect(chips.map((c) => c.textContent)).toEqual([
      'Not confirmed', 'Not confirmed', 'Not confirmed', 'Partly sent', 'Completed', 'Failed', 'Cancelled', 'Completed',
    ]);
    expect(chips[0]!.querySelector('svg')!.getAttribute('class')).toContain('lucide-triangle-alert');
    expect((chips[0]!.firstElementChild as HTMLElement).style.color).toBe('var(--warning)');
    fireEvent.click(screen.getByRole('button', { name: /Status/ }));
    await act(async () => { fireEvent.click(screen.getByLabelText('Not confirmed')); });
    expect(lastCall()[1]).toMatchObject({ statuses: ['not_confirmed'] });
  });

  it('a table with a caption and column headers', async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [run()], next_cursor: null, limit: 50 });
    await renderPage();
    const table = screen.getByRole('table', { name: 'Automations' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['When', 'Status', 'Rule', 'Customer', 'What it does', 'Result']);
    expect(screen.getByRole('heading', { level: 2, name: 'Automations' })).toBeTruthy();
  });

  it('filters by status and by rule, and reads again for each', async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [run()], next_cursor: null, limit: 50 });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Status/ }));
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Failed'));
    });
    expect(lastCall()[1]).toMatchObject({ statuses: ['failed'] });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Skipped'));
    });
    expect(lastCall()[1]).toMatchObject({ statuses: ['failed', 'skipped'] });

    const select = screen.getByLabelText('Rule') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Every rule', 'Thank payers', 'remind']);
    await act(async () => {
      fireEvent.change(select, { target: { value: 'remind' } });
    });
    expect(lastCall()[1]).toMatchObject({ statuses: ['failed', 'skipped'], ruleId: 'remind' });
  });

  it('pages on the cursor with Show more', async () => {
    mocks.getCampaignAutomationRuns
      .mockResolvedValueOnce({ rows: [run()], next_cursor: 'cur-1', limit: 50 })
      .mockResolvedValueOnce({ rows: [FAILED], next_cursor: null, limit: 50 });
    await renderPage();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    });
    expect(lastCall()[1]).toMatchObject({ cursor: 'cur-1' });
    expect(screen.getAllByTestId('automation-run-row')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('a failed read under new filters drops the old rows and cursor, so Show more never mixes two lists', async () => {
    mocks.getCampaignAutomationRuns
      .mockResolvedValueOnce({ rows: [run()], next_cursor: 'cur-old', limit: 50 })
      .mockRejectedValueOnce(new Error('boom'));
    await renderPage();
    expect(screen.getByRole('button', { name: 'Show more' })).toBeTruthy();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Rule'), { target: { value: 'remind' } });
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryAllByTestId('automation-run-row')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('says when nothing was sent, and offers Clear when the filters match nothing', async () => {
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [], next_cursor: null, limit: 50 });
    await renderPage();
    expect(screen.getByText('Nothing has been sent yet')).toBeTruthy();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Rule'), { target: { value: 'thanks' } });
    });
    expect(screen.getByText('Nothing matches those filters')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    });
    expect(lastCall()[1]).not.toHaveProperty('ruleId');
    expect(screen.getByText('Nothing has been sent yet')).toBeTruthy();
  });

  it('with the automations off, still lists what was sent and says nothing new is', async () => {
    mocks.flagOn = false;
    mocks.getCampaignAutomationRuns.mockResolvedValue({ rows: [run()], next_cursor: null, limit: 50 });
    await renderPage();
    expect(screen.getByTestId('automations-flag-off').textContent).toContain('Nothing new is sent');
    expect(screen.getAllByTestId('automation-run-row')).toHaveLength(1);
  });

  it('a failed read says so, with Try again', async () => {
    mocks.getCampaignAutomationRuns.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ rows: [run()], next_cursor: null, limit: 50 });
    await renderPage();
    expect(screen.getByRole('alert')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Try again|Retry/ }));
    });
    expect(screen.getAllByTestId('automation-run-row')).toHaveLength(1);
  });
});

describe('ruleFilterOptions', () => {
  it("the campaign's rules first, then a removed rule its runs still name", () => {
    expect(ruleFilterOptions(
      { automation_rules: [{ id: 'thanks', name: ' Thank payers ' }] } as never,
      [run({ rule_id: 'old_rule', rule_name: 'Old rule' }), run()],
    )).toEqual([{ value: 'thanks', label: 'Thank payers' }, { value: 'old_rule', label: 'Old rule' }]);
    expect(ruleFilterOptions(null, [])).toEqual([]);
  });
});
