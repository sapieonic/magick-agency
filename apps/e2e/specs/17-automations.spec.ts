/**
 * MagickVoice automations started by Agency's rules (docs/integrations.md §10–§12, MV105–MV146):
 *
 *  - an account admin saves the signing secret on Settings › Integrations and gives MagickVoice
 *    the receiver URL the page shows; a supervisor adds "Then run automation" on the Interested
 *    button (campaign Settings › Purpose & buttons), picking the automation from the list the
 *    server read from the simulator (a paused one listed but not offered) and mapping its values;
 *    the agent saves Interested; MagickVoice receives one start under the run's `run_<id>` key with
 *    the rendered values and the event's data; the run log says Started, and once MagickVoice
 *    posts the run's signed `automation_run.finished`, Completed, with no look at the run made;
 *  - the campaign's own automation (Settings › Agents & timing › Advanced, "When this campaign is
 *    paused"): a supervisor's pause starts it with the reason (`pause_reason` `supervisor`) in its
 *    values and its data, and the run log says why it fired; a failed finish reads Failed.
 *
 * The events sweep never runs during a run (MV129), so each move here came through the receiver.
 */
import type { Page } from '@playwright/test';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { DEFAULT_OUTCOMES, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import type { World } from '../src/fixtures/world.js';
import { connectWebhook, expectRunInLog, linkAccount, newSigningSecret, runsOf } from '../src/fixtures/automations.js';
import { Station } from '../src/pages/station.js';

const OUTCOMES = [...DEFAULT_OUTCOMES, { code: 'interested', label: 'Interested' }];
const THANKS = { id: 'auto_thanks', name: 'Thank interested customers' };
/** The receiver's route on this server, before the link's id (MV106). */
const RECEIVER_ROUTE = '/api/v1/webhooks/magickvoice';
const NOTE = 'Call back on Friday';

/** Settings › Integrations: the signing secret typed and saved; the receiver URL as the page shows it. */
async function saveSecretOnPage(page: Page, world: World, secret: string): Promise<string> {
  await page.goto(scoped(world, '/settings/integrations'));
  const events = page.getByTestId('integration-events');
  await expect(events).toContainText('Delivery updates from MagickVoice');
  await events.getByLabel('MagickVoice signing secret').fill(secret);
  await events.getByRole('button', { name: 'Save secret', exact: true }).click();
  await expect(page.getByTestId('integration-secret-state')).toContainText('Signing secret saved');
  // The page never shows the secret again.
  await expect(page.locator('body')).not.toContainText(secret);
  const url = await page.getByTestId('integration-receiver-url').textContent();
  expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+${RECEIVER_ROUTE}/[0-9a-f-]{36}$`));
  return url!;
}

test('an outcome rule starts a MagickVoice automation, and its signed finish marks it Completed', async ({ page, world, supervisorApi, newUserPage }) => {
  test.setTimeout(240_000);
  const key = await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_auto', name: 'Collections automations' },
    automations: [
      { ...THANKS, event_names: ['call.dispositioned'], sample_payload: { variables: { agent: 'Asha Rao', outcome: 'Will pay' } } },
      { id: 'auto_old', name: 'Old flow', status: 'paused' },
    ],
  });
  const prefix = key.slice(0, 15);
  const sup = await newUserPage(world.supervisor);

  await test.step('the account admin saves the signing secret and gives MagickVoice the receiver URL', async () => {
    const secret = newSigningSecret();
    const url = await saveSecretOnPage(sup, world, secret);
    await sim.setIntegrationWebhook(key, { url, secret });
  });

  const phone = phoneWithPersona('01');
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Automation follow-up', contacts: [{ name: 'Anil Kumar', phone, city: 'Pune' }], agents: [world.agents[0]], outcomes: OUTCOMES, start: false,
  });

  await test.step('a supervisor adds "Then run automation" on Interested', async () => {
    await sup.goto(scoped(world, `/agency/campaigns/${campaign.id}/settings`));
    await sup.getByRole('tab', { name: /^Purpose & buttons/ }).click();
    await sup.getByRole('button', { name: 'Edit Interested', exact: true }).click();
    const list = sup.waitForResponse((res) =>
      new URL(res.url()).pathname.endsWith('/proxy/agency/integrations/magickvoice/automations') && res.request().method() === 'GET');
    await sup.getByRole('button', { name: 'Then run automation after Interested', exact: true }).click();
    expect((await list).status()).toBe(200);

    const editor = sup.getByRole('group', { name: 'MagickVoice automation after Interested', exact: true });
    const picker = editor.getByLabel('MagickVoice automation to start');
    // A paused automation is listed, greyed with its word, and cannot be picked.
    await expect(picker.getByRole('option', { name: 'Old flow (paused)' })).toBeDisabled();
    await picker.selectOption({ label: THANKS.name });
    // The automation's sample payload offers its names, as rows not mapped yet (MV142).
    await expect(editor.getByTestId(/^rule-var-\d+-agent$/)).toBeVisible();
    await editor.getByLabel('agent', { exact: true }).selectOption({ label: 'Agent’s name' });
    await editor.getByLabel('outcome', { exact: true }).selectOption({ label: 'Outcome' });
    await editor.getByLabel('Name of a new value').fill('note');
    await editor.getByLabel('Name of a new value').press('Enter');
    await editor.getByLabel('note', { exact: true }).selectOption({ label: 'Fixed text' });
    await editor.getByLabel('Text for note', { exact: true }).fill(NOTE);
    await sup.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(sup.getByText('Campaign settings saved.')).toBeVisible({ timeout: 15_000 });
  });
  const { automation_rules: saved } = await supervisorApi.req<{ automation_rules: unknown[] }>('GET', `/proxy/agency/campaigns/${campaign.id}`);
  expect(saved).toEqual([expect.objectContaining({
    enabled: true,
    trigger: { kind: 'call.dispositioned', codes: ['interested'] },
    action: {
      kind: 'run_automation',
      automation_id: THANKS.id,
      automation_name: THANKS.name,
      variables: {
        agent: { source: 'fact', fact: 'agent_name' },
        outcome: { source: 'fact', fact: 'disposition_label' },
        note: { source: 'literal', value: NOTE },
      },
    },
  })]);

  await supervisorApi.req('POST', `/proxy/agency/campaigns/${campaign.id}/start`);
  const station = new Station(page);
  await signIn(page, world.agents[0]);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Interested', 'break');

  // MagickVoice received one start, under the run's own key, with the values and the event's data.
  await expect.poll(async () => (await sim.integrationRunStarts(prefix)).length, { timeout: 30_000 }).toBe(1);
  const [start] = await sim.integrationRunStarts(prefix);
  const [run] = await runsOf(supervisorApi, campaign.id);
  expect(start).toMatchObject({ automationId: THANKS.id, status: 202, replayed: false, idempotencyKey: `run_${run!.id}` });
  expect(start!.body).toEqual({
    event_name: 'call.dispositioned',
    variables: { agent: world.agents[0].name, outcome: 'Interested', note: NOTE },
    // Agency's ids and names only (MV117): `outcome` is the call's, `disposition_code` the agent's.
    data: {
      campaign_id: campaign.id, campaign_name: 'Automation follow-up', trigger: 'call.dispositioned',
      attempt_id: expect.stringMatching(/^[0-9a-f-]{36}$/), contact_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      outcome: 'connected', disposition_code: 'interested',
    },
  });
  await expectRunInLog(sup, world, campaign.id, 'Started', ['Anil Kumar', 'MagickVoice automation']);

  // MagickVoice finishes the run and posts its signed automation_run.finished to the receiver.
  const { delivery } = await sim.finishIntegrationRun(start!.runId!, 'succeeded');
  expect(delivery).toMatchObject({ kind: 'signed', status: 200, eventType: 'automation_run.finished' });
  await expectRunInLog(sup, world, campaign.id, 'Completed', ['Anil Kumar'], 15_000);
  expect((await runsOf(supervisorApi, campaign.id))[0]).toMatchObject({ status: 'delivered', external_id: start!.runId });
  // The event moved it: the status check never looked at the run (its first look is 15 minutes out, MV127).
  expect((await sim.integrationRequests()).filter((r) => r.keyPrefix === prefix && r.path.startsWith('/integrations/v1/automation-runs/'))).toEqual([]);
  expect(await sim.integrationRunStarts(prefix)).toHaveLength(1);
});

test('pausing a campaign starts its own automation with the reason', async ({ world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_pause', name: 'Collections pauses' },
    automations: [{ id: 'auto_paused', name: 'Tell the team lead' }],
  });
  const prefix = key.slice(0, 15);
  await connectWebhook(supervisorApi, key);
  const name = 'Paused with automation';
  const campaign = await supervisorApi.createCampaign(world, {
    name, contacts: [{ name: 'Bina Rao', phone: phoneWithPersona('01'), city: 'Nagpur' }], agents: [world.agents[0]], outcomes: OUTCOMES,
  });
  const sup = await newUserPage(world.supervisor);

  await test.step('a supervisor adds "When this campaign is paused" › "Then run automation" under Agents & timing › Advanced', async () => {
    await sup.goto(scoped(world, `/agency/campaigns/${campaign.id}/settings`));
    await sup.getByRole('tab', { name: /^Agents & timing/ }).click();
    await sup.getByTestId('advanced-settings').getByText('Advanced settings (most campaigns don’t need these)').click();
    await sup.getByRole('button', { name: 'Then run automation when the campaign is paused', exact: true }).click();
    const editor = sup.getByRole('group', { name: 'MagickVoice automation when the campaign is paused', exact: true });
    await editor.getByLabel('MagickVoice automation to start').selectOption({ label: 'Tell the team lead' });
    for (const [value, source] of [['reason', 'Why the campaign was paused'], ['campaign', 'Campaign name']] as const) {
      await editor.getByLabel('Name of a new value').fill(value);
      await editor.getByRole('button', { name: 'Add value' }).click();
      await editor.getByLabel(value, { exact: true }).selectOption({ label: source });
    }
    await sup.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(sup.getByText('Campaign settings saved.')).toBeVisible({ timeout: 15_000 });
  });

  await supervisorApi.req('POST', `/proxy/agency/campaigns/${campaign.id}/pause`);

  await expect.poll(async () => (await sim.integrationRunStarts(prefix)).length, { timeout: 30_000 }).toBe(1);
  const [start] = await sim.integrationRunStarts(prefix);
  const [run] = await runsOf(supervisorApi, campaign.id);
  expect(run).toMatchObject({ action_kind: 'run_automation', pause_reason: 'supervisor' });
  expect(start).toMatchObject({ automationId: 'auto_paused', status: 202, idempotencyKey: `run_${run!.id}` });
  expect(start!.body).toEqual({
    event_name: 'campaign.paused',
    variables: { reason: 'supervisor', campaign: name },
    data: expect.objectContaining({ campaign_id: campaign.id, campaign_name: name, trigger: 'campaign.paused', transition: 'paused', pause_reason: 'supervisor' }),
  });
  await expectRunInLog(sup, world, campaign.id, 'Started', ['When the campaign is paused: paused by a supervisor', 'MagickVoice automation']);

  const { delivery } = await sim.finishIntegrationRun(start!.runId!, 'failed', { error: { code: 'engine_error', message: 'The team lead has no number.' } });
  expect(delivery).toMatchObject({ status: 200 });
  await expectRunInLog(sup, world, campaign.id, 'Failed', ['When the campaign is paused: paused by a supervisor'], 15_000);
  expect((await runsOf(supervisorApi, campaign.id))[0]).toMatchObject({ status: 'failed', reason: 'automation_failed' });
  // MagickVoice's own words for the failure never reach the page.
  await expect(sup.locator('body')).not.toContainText('The team lead has no number.');
});
