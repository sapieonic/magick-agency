/**
 * A feature off for the organisation: its menu entry goes, its page says so in place, and its API
 * refuses. The rest of the console stays.
 */
import type { Page } from '@playwright/test';
import { test, expect, scoped } from '../src/fixtures/test.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { setFlag } from '../src/fixtures/world.js';

const links = (page: Page) => page.getByRole('navigation').getByRole('link');
const UNAVAILABLE = /Not available for your account/;

test('each supervisor feature: on, its entry shows; off, the entry is gone, the page says so and the API refuses', async ({ world, supervisorApi, newUserPage }) => {
  const campaign = await supervisorApi.createCampaign(world, { name: 'Flagged', contacts: [{ name: 'A', phone: phoneWithPersona('01') }], start: false });
  const overview = `/agency/campaigns/${campaign.id}/overview`;
  const features = [
    { flag: 'agency_inbound_enabled', at: '/settings/profile', link: 'Inbound routing', page: '/settings/inbound', api: '/proxy/agency/inbound/routes', code: 'inbound_disabled' },
    { flag: 'agency_softphone_enabled', at: '/settings/profile', link: 'Soft phone', page: '/settings/softphone', api: '/proxy/agency/softphone/settings', code: 'softphone_disabled' },
    { flag: 'agency_campaign_templates_enabled', at: '/settings/profile', link: 'Campaign templates', page: '/settings/campaign-templates', api: '/proxy/agency/campaign-templates', code: 'feature_disabled' },
    { flag: 'agency_reports_enabled', at: '/agency/analytics', link: 'Exports', page: '/agency/reports', api: '/proxy/agency/reports', code: 'feature_disabled' },
    { flag: 'agency_compare_enabled', at: '/agency/analytics', link: 'Compare agents', page: '/agency/compare', api: '/proxy/agency/compare/views', code: 'feature_disabled' },
    { flag: 'agency_team_performance_enabled', at: '/agency/analytics', link: 'Team performance', page: '/agency/team-performance', api: `/proxy/agency/team-performance?from=${day(-1)}&to=${day()}&timezone=${ZONE}`, code: 'feature_disabled' },
    { flag: 'agency_talking_style_enabled', at: '/agency/analytics', link: 'Coaching', page: '/agency/coaching', api: '/proxy/agency/coaching/plans', code: 'feature_disabled' },
    { flag: 'agency_automations_enabled', at: overview, link: 'Automations', page: null, api: null, code: null },
  ] as const;
  for (const f of features) await setFlag(world, f.flag, true);
  const page = await newUserPage(world.supervisor);
  const entry = async (f: (typeof features)[number], settleMs = 0) => {
    if (!page.url().endsWith(f.at)) {
      await page.goto(scoped(world, f.at));
      await expect(links(page).first()).toBeVisible();
      // Entries come once the flags are read: time for one that should not to show itself.
      await page.waitForTimeout(settleMs);
    }
    return links(page).filter({ hasText: new RegExp(`^${f.link}$`) });
  };
  for (const f of features) {
    await expect(await entry(f), `${f.flag} on`).toHaveCount(1);
    if (f.api) expect(await supervisorApi.statusOf(f.api), `${f.flag} on`).toBe(200);
  }

  for (const f of features) await setFlag(world, f.flag, false);
  await expect.poll(() => supervisorApi.statusOf('/proxy/agency/reports')).toBe(403);
  for (const f of features) {
    if (f.api) await expect.poll(async () => (await supervisorApi.raw('GET', f.api)), { message: f.flag }).toMatchObject({ status: 403, json: { code: f.code } });
    if (f.page) {
      await page.goto(scoped(world, f.page));
      await expect(page.getByText(UNAVAILABLE).first(), f.flag).toBeVisible();
    }
  }
  await page.goto('about:blank');
  for (const f of features) await expect(await entry(f, 1_500), `${f.flag} off`).toHaveCount(0);
  // What is not behind them stays.
  await expect(links(page).filter({ hasText: /^Campaigns$/ }).first()).toBeVisible();
});

test('live listening off: no live calls list, no listening; automations off: MagickVoice cannot be linked', async ({ world, supervisorApi }) => {
  expect(await supervisorApi.statusOf('/proxy/agency/live-calls')).toBe(200);
  await setFlag(world, 'agency_live_listen_enabled', false);
  await setFlag(world, 'agency_automations_enabled', false);
  await expect.poll(async () => supervisorApi.raw('GET', '/proxy/agency/live-calls')).toMatchObject({ status: 403, json: { code: 'feature_disabled' } });
  expect(await supervisorApi.raw('POST', '/proxy/agency/live-calls/00000000-0000-4000-8000-000000000000/listen', {})).toMatchObject({ status: 403, json: { code: 'feature_disabled' } });
  await expect.poll(async () => supervisorApi.raw('POST', '/proxy/agency/integrations/magickvoice', { api_key: `mvk_live_${'0'.repeat(40)}` }))
    .toMatchObject({ status: 403, json: { code: 'feature_disabled' } });
  // The page may still say whether a link is there.
  expect(await supervisorApi.statusOf('/proxy/agency/integrations/magickvoice')).toBe(200);
});

test('the dialler off: nobody works, no campaign is read or started, and both are told', async ({ world, supervisorApi, newUserPage }) => {
  const campaign = await supervisorApi.createCampaign(world, { name: 'Switched off', contacts: [{ name: 'A', phone: phoneWithPersona('01') }], start: false });
  const agent = await ConsoleApi.as(world, world.agents[0]);
  await setFlag(world, 'agency_dialer_enabled', false);
  const refused = { status: 403, json: { code: 'feature_disabled' } };
  await expect.poll(async () => supervisorApi.raw('GET', '/proxy/agency/home')).toMatchObject(refused);
  for (const path of ['/proxy/agency/campaigns', `/proxy/agency/campaigns/${campaign.id}`]) expect(await supervisorApi.raw('GET', path), path).toMatchObject(refused);
  expect(await supervisorApi.raw('POST', `/proxy/agency/campaigns/${campaign.id}/start`)).toMatchObject(refused);
  expect(await supervisorApi.raw('POST', '/proxy/agency/customers/search', { by: 'phone', value: '9000000001' })).toMatchObject(refused);
  expect((await agent.raw('POST', '/proxy/agency/customers/search', { by: 'phone', value: '9000000001' }))).toMatchObject(refused);
  for (const [user, path] of [[world.supervisor, '/agency/campaigns'], [world.agents[0], '/station']] as const) {
    const page = await newUserPage(user);
    await page.goto(scoped(world, path));
    await expect(page.getByText(UNAVAILABLE).first(), path).toBeVisible();
    await expect(page.getByRole('button', { name: /^Start work/ })).toHaveCount(0);
  }
  await setFlag(world, 'agency_dialer_enabled', true);
  await expect.poll(async () => (await supervisorApi.raw('POST', `/proxy/agency/campaigns/${campaign.id}/start`)).status).toBeLessThan(300);
});
