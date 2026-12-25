/**
 * Rules after each call and what an automation does (docs/integrations.md MV162–MV169, MV176–MV183):
 *
 *  - a supervisor adds a rule under "After each call" (campaign Settings › Purpose & buttons) on an
 *    automation MagickVoice describes: its steps numbered, Ready to run, the list's columns picked
 *    for its details, "Once per contact in this campaign", and only the calls where someone was
 *    spoken to until the person says otherwise; the agent's call ends and the outcome is saved:
 *    MagickVoice receives one start for `call.finished` with only the details this customer has (no
 *    email address: left out, not a failed run); once MagickVoice says how each step went, the
 *    Automations tab and the call's own page say it for this customer, in one line;
 *  - the sender logged out: the rule still saves, the editor and the campaign's pages say what is not
 *    sent and that the rest goes, and Refresh says Ready to run once it is linked again;
 *  - an older MagickVoice, which does not say what an automation does: the editor says Agency cannot
 *    check it, and its values are mapped by hand, as before.
 */
import type { Locator, Page } from '@playwright/test';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { DEFAULT_OUTCOMES, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import type { World } from '../src/fixtures/world.js';
import { afterCallAutomation, connectWebhook, expectRunInLog, linkAccount, runsOf } from '../src/fixtures/automations.js';
import { Station } from '../src/pages/station.js';

/** An outcome of a call where someone was spoken to: a new rule starts with it ticked (MV182). */
const WILL_PAY = { code: 'will_pay', label: 'Will pay' };
const FOLLOW_UP = { id: 'auto_follow_up', name: 'Follow up after a call' };

/** Settings › Purpose & buttons › After each call: a new rule on `automation`, its editor open. */
async function addRule(page: Page, world: World, campaignId: string, automation: string): Promise<Locator> {
  await page.goto(scoped(world, `/agency/campaigns/${campaignId}/settings`));
  await page.getByRole('tab', { name: /^Purpose & buttons/ }).click();
  await page.getByRole('button', { name: 'Add a rule after each call' }).click();
  const editor = page.getByTestId('after-each-call');
  // Nothing is called wrong, and no value is asked for, before the person has done anything (MV182).
  await expect(editor.getByText('For calls where someone was spoken to. Change or remove these if you want other calls.')).toBeVisible();
  await expect(editor.getByText('Pick the MagickVoice automation to start.')).toHaveCount(0);
  await expect(editor.getByLabel('Name of a new value', { exact: true })).toHaveCount(0);
  await editor.getByLabel('Then run', { exact: true }).selectOption({ label: automation });
  return editor;
}

async function saveSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByText('Campaign settings saved.')).toBeVisible({ timeout: 15_000 });
}

test('a rule after each call starts a described automation, and the log says what this customer was sent', async ({ page, world, supervisorApi, newUserPage }) => {
  test.setTimeout(240_000);
  const key = await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_after', name: 'Collections follow-up' },
    automations: [afterCallAutomation(FOLLOW_UP.id, FOLLOW_UP.name)],
  });
  const prefix = key.slice(0, 15);
  await connectWebhook(supervisorApi, key);
  const phone = phoneWithPersona('01');
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Dues follow-up', contacts: [{ name: 'Anil Kumar', phone, city: 'Pune', email: '' }], agents: [world.agents[0]], start: false,
    outcomes: [WILL_PAY, ...DEFAULT_OUTCOMES],
  });
  const sup = await newUserPage(world.supervisor);

  await test.step('a supervisor adds a rule after each call', async () => {
    const editor = await addRule(sup, world, campaign.id, FOLLOW_UP.name);
    const steps = editor.getByRole('list', { name: 'What it does' }).getByRole('listitem');
    await expect(steps).toHaveCount(2);
    await expect(steps.first()).toContainText('1.');
    await expect(steps.first()).toContainText('Sales phone');
    await expect(steps.nth(1)).toContainText('Your dues');
    await expect(editor.getByText('Ready to run', { exact: true })).toBeVisible();
    // The customer's number is filled from the call; the list's own columns are picked for the rest.
    await expect(editor.getByText('Agency fills in from the call: Customer’s number.')).toBeVisible();
    await expect(editor.getByLabel('Customer’s email', { exact: true })).toHaveValue('email');
    await expect(editor.getByLabel('City', { exact: true })).toHaveValue('city');
    await expect(editor.getByLabel('How often', { exact: true })).toHaveValue('once_per_contact');
    await expect(sup.getByTestId('after-call-sentence-0')).toContainText(FOLLOW_UP.name);
    await saveSettings(sup);
  });
  const { automation_rules: saved } = await supervisorApi.req<{ automation_rules: unknown[] }>('GET', `/proxy/agency/campaigns/${campaign.id}`);
  expect(saved).toEqual([expect.objectContaining({
    enabled: true,
    trigger: { kind: 'call.finished' },
    action: {
      kind: 'run_automation',
      automation_id: FOLLOW_UP.id,
      automation_name: FOLLOW_UP.name,
      missing_values: 'leave_out',
      variables: {
        customer_number: { source: 'fact', fact: 'customer_number' },
        customer_email: { source: 'contact_field', field: 'email' },
        city: { source: 'contact_field', field: 'city' },
      },
    },
    frequency: { mode: 'once_per_contact' },
    // What a new rule starts with: a button for someone spoken to, and some talk (MV182).
    conditions: [
      { fact: 'outcome_code', op: 'in', value: ['will_pay', 'callback'] },
      { fact: 'talk_seconds', op: 'gte', value: 1 },
    ],
  })]);

  await supervisorApi.req('POST', `/proxy/agency/campaigns/${campaign.id}/start`);
  const station = new Station(page);
  await signIn(page, world.agents[0]);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  // Someone is spoken to: at least a second of talk, counted in whole seconds.
  await expect(page.getByTestId('talk-timer')).toHaveText(/:(0[2-9]|[1-5]\d)$/);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome(WILL_PAY.label, 'break');

  await expect.poll(async () => (await sim.integrationRunStarts(prefix)).length, { timeout: 30_000 }).toBe(1);
  const [start] = await sim.integrationRunStarts(prefix);
  const [run] = await runsOf(supervisorApi, campaign.id);
  expect(start).toMatchObject({ automationId: FOLLOW_UP.id, status: 202, idempotencyKey: `run_${run!.id}` });
  // This customer's email address is blank: that detail is left out, and the rest still goes (MV165).
  expect(start!.body).toMatchObject({ event_name: 'call.finished', data: { trigger: 'call.finished' } });
  expect((start!.body as { variables: unknown }).variables).toEqual({ customer_number: `+91${phone}`, city: 'Pune' });

  const { delivery } = await sim.finishIntegrationRun(start!.runId!, 'succeeded', { steps: [{ index: 1, status: 'failed', error_code: 'recipient_missing' }] });
  expect(delivery).toMatchObject({ status: 200 });
  const LINE = '1 of 2 sent. Email not sent: no email address for this contact.';
  await expectRunInLog(sup, world, campaign.id, 'Partly sent', ['Anil Kumar', `MagickVoice automation ‘${FOLLOW_UP.name}’`, LINE], 15_000);

  await test.step('the call’s own page says the same', async () => {
    const attempt = (start!.body as { data: { attempt_id: string } }).data.attempt_id;
    await sup.goto(scoped(world, `/agency/campaigns/${campaign.id}/attempts/${attempt}`));
    await expect(sup.getByTestId('call-automation-runs').getByTestId('automation-run-line')).toHaveText(LINE);
  });
});

test('a sender logged out is said where the rule is made and on the campaign, and holds no save', async ({ world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_out', name: 'Collections logged out' },
    automations: [afterCallAutomation(FOLLOW_UP.id, FOLLOW_UP.name, { loggedOut: true })],
  });
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Logged out sender', contacts: [{ name: 'Bina Rao', phone: phoneWithPersona('01'), city: 'Nagpur', email: 'bina@example.com' }], agents: [world.agents[0]],
  });
  const sup = await newUserPage(world.supervisor);
  const editor = await addRule(sup, world, campaign.id, FOLLOW_UP.name);
  await expect(editor.getByText('Needs attention', { exact: true })).toBeVisible();
  await expect(editor.getByText(/^Sales phone is logged out\./)).toBeVisible();
  await saveSettings(sup);

  await sup.goto(scoped(world, `/agency/campaigns/${campaign.id}`));
  const attention = sup.getByTestId('automations-need-attention');
  await expect(attention).toContainText(FOLLOW_UP.name);
  await expect(attention).toContainText('Sales phone is logged out.');
  await attention.getByRole('link', { name: 'Open the rules' }).click();
  // The closed rule says it, before anything is opened (MV180).
  await expect(sup.getByTestId('after-call-attention-0')).toContainText('Needs attention: Sales phone is logged out.');
  await sup.getByTestId('after-call-edit-0').click();
  await expect(sup.getByTestId('after-each-call').getByText('Needs attention', { exact: true })).toBeVisible();

  // Linked again in MagickVoice, so Refresh asks it now, not the answer kept from before.
  await sim.editIntegrationAutomation(key, FOLLOW_UP.id, { ready: true, problems: [] });
  await sup.getByTestId('after-each-call').getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(sup.getByText('Ready to run', { exact: true })).toBeVisible();
});

test('an older MagickVoice does not say what an automation does: that is said, and its values are mapped by hand', async ({ world, supervisorApi, newUserPage }) => {
  await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_older', name: 'Collections older' },
    automations: [{ id: 'auto_plain', name: 'Plain follow-up', sample_payload: { variables: { agent: 'Asha Rao' } } }],
  });
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Older MagickVoice', contacts: [{ name: 'Chitra Nair', phone: phoneWithPersona('01'), city: 'Kochi' }], agents: [world.agents[0]],
  });
  const sup = await newUserPage(world.supervisor);
  const editor = await addRule(sup, world, campaign.id, 'Plain follow-up');
  await expect(editor.getByText(/^Agency cannot check this automation\./)).toBeVisible();
  await editor.getByLabel('agent', { exact: true }).selectOption({ label: 'Agent’s name' });
  await saveSettings(sup);
  const { automation_rules: [rule] } = await supervisorApi.req<{ automation_rules: Array<{ action: unknown }> }>('GET', `/proxy/agency/campaigns/${campaign.id}`);
  // Every value is expected of a rule on one of these, as before: nothing is left out in silence.
  expect(rule!.action).toEqual({ kind: 'run_automation', automation_id: 'auto_plain', automation_name: 'Plain follow-up', variables: { agent: { source: 'fact', fact: 'agent_name' } } });
});

test('a rule from before is saved as it was, beside a new one with a column still to pick', async ({ world, supervisorApi, newUserPage }, testInfo) => {
  await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_before', name: 'Collections before' },
    automations: [afterCallAutomation(FOLLOW_UP.id, FOLLOW_UP.name)],
  });
  // As a rule was saved before "how often" and "leave out what has no value" existed: it says neither.
  const before = {
    id: 'rule_from_before', name: 'Old follow-up', enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: [DEFAULT_OUTCOMES[0]!.code] },
    conditions: [{ fact: 'contact_field', field: 'city', op: 'neq', value: 'Goa' }],
    action: { kind: 'run_automation', automation_id: FOLLOW_UP.id, variables: { customer_number: { source: 'fact', fact: 'customer_number' }, note: { source: 'literal', value: 'By phone' } } },
  };
  // Its list has no column for the customer's email.
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Rules from before', contacts: [{ name: 'Devika Menon', phone: phoneWithPersona('01'), city: 'Thane' }], agents: [world.agents[0]], start: false,
    fields: { automation_rules: [before] },
  });
  const rulesNow = async () => (await supervisorApi.req<{ automation_rules: unknown[] }>('GET', `/proxy/agency/campaigns/${campaign.id}`)).automation_rules;
  expect(await rulesNow()).toEqual([before]);

  const sup = await newUserPage(world.supervisor);
  const editor = await addRule(sup, world, campaign.id, FOLLOW_UP.name);
  const warning = 'Choose the column that holds the customer’s email. Until you do, the email “Your dues” is not sent.';
  await expect(editor.getByText(warning).first()).toBeVisible();
  await expect(editor.getByText('Needs attention', { exact: true })).toBeVisible();
  await expect(editor.getByText('Ready to run', { exact: true })).toHaveCount(0);
  // The old rule's own editor, opened too: opening writes nothing.
  await sup.getByRole('button', { name: `Edit ${DEFAULT_OUTCOMES[0]!.label}`, exact: true }).click();
  await expect(sup.getByRole('group', { name: `MagickVoice automation after ${DEFAULT_OUTCOMES[0]!.label}`, exact: true }).getByLabel('How often', { exact: true })).toHaveValue('every_call');

  // The outcomes to tick, which every new rule opens on: each box beside its own words, none over another's.
  const ticks = editor.getByRole('group', { name: 'Condition 1: the value', exact: true });
  const badTicks = await ticks.evaluate((root) => {
    const labels = Array.from(root.querySelectorAll('label'));
    const at = labels.map((el) => el.getBoundingClientRect());
    return labels.flatMap((el, i) => {
      const box = el.querySelector('input')!.getBoundingClientRect();
      const words = document.createRange();
      words.selectNodeContents(el);
      words.setStartAfter(el.querySelector('input')!);
      const text = words.getBoundingClientRect();
      const mine = at[i]!;
      const over = at.some((o, n) => n !== i && o.left < mine.right - 1 && mine.left < o.right - 1 && o.top < mine.bottom - 1 && mine.top < o.bottom - 1);
      return box.width > 24 || box.right > text.left || text.right > mine.right + 1 || over ? [el.textContent] : [];
    });
  });
  expect(badTicks).toEqual([]);

  for (const theme of ['light', 'dark']) {
    await sup.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    // Buttons fade to the new theme's colours: what they settle on is what is read.
    // Asked again until none runs: a fade restarted on the way (a colour inherited from an element
    // that fades too) leaves a `finished` promise that never settles.
    await expect.poll(() => sup.evaluate(() => document.getAnimations()
      .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).length)).toBe(0);
    // Every line of the editor stands out from what is behind it (WCAG AA, 4.5 to 1).
    const faint = await editor.evaluate((root) => {
      const rgba = (c: string) => (/rgba?\(([^)]+)\)/.exec(c)?.[1] ?? '0,0,0,0').split(/[ ,/]+/).filter(Boolean).map(Number);
      const lum = (c: number[]) => {
        const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const ground = (el: Element | null): number[] => {
        if (!el) return [255, 255, 255];
        const c = rgba(getComputedStyle(el).backgroundColor);
        const a = c[3] ?? 1;
        if (a === 1) return c;
        const under = ground(el.parentElement);
        return a === 0 ? under : [0, 1, 2].map((i) => c[i]! * a + under[i]! * (1 - a));
      };
      return Array.from(root.querySelectorAll('p, label, li, button, select, legend')).flatMap((el) => {
        const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent!.trim() !== '');
        if (!own || el.getClientRects().length === 0 || (el as HTMLButtonElement).disabled) return [];
        const [a, b] = [lum(rgba(getComputedStyle(el).color)), lum(ground(el))];
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        return ratio < 4.5 ? [`${ratio.toFixed(2)} ${el.textContent!.trim().slice(0, 60)}`] : [];
      });
    });
    expect(faint, theme).toEqual([]);
    await editor.screenshot({ path: testInfo.outputPath(`after-each-call-${theme}.png`) });
  }

  await saveSettings(sup);
  expect(await rulesNow()).toEqual([before, expect.objectContaining({
    trigger: { kind: 'call.finished' },
    frequency: { mode: 'once_per_contact' },
    action: {
      kind: 'run_automation', automation_id: FOLLOW_UP.id, automation_name: FOLLOW_UP.name, missing_values: 'leave_out',
      variables: { customer_number: { source: 'fact', fact: 'customer_number' }, city: { source: 'contact_field', field: 'city' } },
    },
  })]);
});
