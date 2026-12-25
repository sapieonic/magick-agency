/**
 * What is kept of a call: its recording, its transcript and summary, a summary that failed and is
 * tried again (one call, then all of them), and the campaign's call log exported.
 */
import { readFile } from 'node:fs/promises';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { analysisOn } from '../src/fixtures/call-analysis.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';
import type { Page } from '@playwright/test';

/** Take the next call, talk long enough to be read (3 s and more), and file it. */
async function talkAndFile(page: Page, station: Station, name: string, then: 'next' | 'break'): Promise<void> {
  await station.expectOnCallWith(name);
  await page.waitForTimeout(3_500);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', then);
}

interface Row { id: string; phone_e164: string; webrtc_call_id: string }

test('a recorded call: played, read, summarised, and exported; an agent cannot fetch the recording', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  await sim.scriptAnalysis({ common: { summary: 'The customer will pay on Friday.' } });
  const { id } = await supervisorApi.createCampaign(world, { name: 'Kept', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]], fields: await analysisOn(world, supervisorApi) });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await talkAndFile(page, station, 'Anil Kumar', 'break');

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/calls'));
  await sup.getByRole('link', { name: 'Open call' }).click();
  await expect(async () => {
    await sup.reload();
    await expect(sup.getByRole('main')).toContainText('The customer will pay on Friday.', { timeout: 3_000 });
  }).toPass({ timeout: 40_000 });
  await expect(sup.getByRole('main')).toContainText('Shall I call at eleven?');
  await sup.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(sup.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();

  const { rows } = await supervisorApi.req<{ rows: Row[] }>('GET', '/proxy/agency/calls?limit=5');
  const recording = `/proxy/agency/campaigns/${id}/attempts/${rows[0]!.id}/recording`;
  expect((await supervisorApi.raw('GET', recording)).status).toBe(200);
  expect((await (await ConsoleApi.as(world, world.agents[1])).raw('GET', recording)).status).toBe(403);
  const csv = await supervisorApi.raw('GET', `/proxy/agency/campaigns/${id}/attempts.csv`);
  expect(csv.status).toBe(200);
  expect(csv.text).toContain(`+91${phone}`);
  expect(csv.text).toContain('voicemail');
});

test('Export with fields: the summary and a question of the account’s own are added to the campaign’s file', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  await sim.scriptAnalysis({ common: { summary: '=The customer paid.' }, custom: { already_paid: true } });
  const { id } = await supervisorApi.createCampaign(world, { name: 'Fields', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]], fields: await analysisOn(world, supervisorApi) });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await talkAndFile(page, station, 'Anil Kumar', 'break');
  await expect.poll(async () => (await supervisorApi.raw('GET', `/proxy/agency/campaigns/${id}/attempts.csv?fields=ai_summary`)).text, { timeout: 40_000 }).toContain('The customer paid.');

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, `/agency/campaigns/${id}/attempts`));
  await sup.getByTestId('call-log-export-more').click();
  await sup.getByRole('menuitem', { name: /^Export with fields/ }).click();
  await expect(sup.getByTestId('export-fields-download')).toBeDisabled();
  await sup.locator('input[data-field="ai_summary"]').check();
  await sup.locator('input[data-field="dim_already_paid"]').check();
  const download = sup.waitForEvent('download');
  await sup.getByTestId('export-fields-download').click();
  const lines = (await readFile(await (await download).path(), 'utf8')).trim().split(/\r?\n/);
  const header = lines.findIndex((l) => l.endsWith(',ai_summary,dim_already_paid'));
  expect(header, lines.join('\n')).toBeGreaterThanOrEqual(0);
  // What the AI wrote is text in the sheet, never a formula.
  expect(lines[header + 1]).toMatch(/[^,=]=The customer paid\.[^,]*,true$/);
  expect(lines[header + 1]).toContain(`+91${phone}`);
});

test('a summary that could not be made is tried again: one call from its page, the rest from the list', async ({ page, world, supervisorApi, newUserPage }) => {
  const contacts = ['Asif Ali', 'Bela Bose'].map((name) => ({ name, phone: phoneWithPersona('01') }));
  await sim.failVendor('openai', 400, 100);
  await supervisorApi.createCampaign(world, { name: 'Unread', contacts, agents: [world.agents[0]], fields: await analysisOn(world, supervisorApi) });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await talkAndFile(page, station, '', 'next');
  await talkAndFile(page, station, '', 'break');
  const failures = async () => (await supervisorApi.raw('GET', '/proxy/agency/calls/analysis-failures')).text;
  await expect.poll(failures, { timeout: 45_000 }).toMatch(/:2[,}]/);

  await sim.clearFaults();
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/calls'));
  await expect(sup.getByRole('main')).toContainText('2 call summaries could not be created');
  await sup.getByRole('link', { name: 'Open call' }).first().click();
  await expect(sup.getByRole('main')).toContainText('We couldn\'t create a summary for this call.');
  await sup.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(failures, { timeout: 30_000 }).toMatch(/:1[,}]/);
  await sup.goto(scoped(world, '/agency/calls'));
  await sup.getByRole('button', { name: 'Try them again' }).click();
  const ask = sup.getByRole('dialog');
  if (await ask.isVisible().catch(() => false)) await ask.getByRole('button', { name: /try/i }).click();
  await expect.poll(failures, { timeout: 30_000 }).toMatch(/:0[,}]/);
  expect((await (await ConsoleApi.as(world, world.agents[0])).raw('POST', '/proxy/agency/calls/analysis-failures/retry', {})).status).toBe(403);
});

test('an account that may not record: the setting is refused, and its calls have no recording', async ({ page, world, supervisorApi }) => {
  const refused = await supervisorApi.raw('POST', '/proxy/agency/campaigns', { name: 'Not allowed', caller_ids: [world.callerIds[0]], telephony_provider: 'voicelink', record_calls: true });
  expect(refused.status).toBe(403);
  expect(refused.json).toMatchObject({ error: 'capability_disabled', capability: 'agency.recording' });
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Plain', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await talkAndFile(page, station, 'Anil Kumar', 'break');
  const { rows } = await supervisorApi.req<{ rows: Array<Row & { campaign_id: string }> }>('GET', '/proxy/agency/calls?limit=5');
  const recording = await supervisorApi.raw('GET', `/proxy/agency/campaigns/${rows[0]!.campaign_id}/attempts/${rows[0]!.id}/recording`);
  expect(recording.status).toBeGreaterThanOrEqual(400);
  expect(recording.status).toBeLessThan(500);
});
