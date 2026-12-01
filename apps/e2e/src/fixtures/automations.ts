/**
 * What the specs of MagickVoice automations and signed events share (17, 18): a key for the
 * simulator, the account's link made through the console API, the signing secret saved and the
 * simulator's webhook pointed at the link's receiver URL, the campaign's runs read through the API
 * and its Automations tab read in the UI.
 */
import { randomBytes } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { scoped } from './test.js';
import { sim } from './sim-client.js';
import type { ConsoleApi } from './console-api.js';
import type { World } from './world.js';
import type { SimIdentityInput } from '../sim/integrations.js';

export const newIntegrationKey = (): string => `mvk_live_${randomBytes(20).toString('hex')}`;
/** A signing secret as MagickVoice shows one: 24 to 256 printable characters, no spaces (MV108). */
export const newSigningSecret = (): string => `whsec_${randomBytes(18).toString('hex')}`;

/** Every scope phase 3 reads with: messages, automations (read, start) and events. */
export const ALL_SCOPES = ['messaging.send', 'messaging.read', 'automations.read', 'automations.trigger', 'events.read'];

export interface AutomationRunRow {
  id: string;
  status: string;
  reason: string | null;
  action_kind: string;
  external_id?: string | null;
  pause_reason?: string | null;
}

export interface AgencyLinkWire {
  id: string;
  webhook: { receiver_url: string | null; secret: { fingerprint: string } | null };
}

/** The account's MagickVoice link, made through the console API as Settings › Integrations makes it (15 drives the page). */
export async function linkAccount(api: ConsoleApi, input: SimIdentityInput): Promise<string> {
  const key = newIntegrationKey();
  await sim.registerIntegrationKey(key, { scopes: ALL_SCOPES, ...input });
  await api.req('POST', '/proxy/agency/integrations/magickvoice', { api_key: key });
  return key;
}

export const linkOf = async (api: ConsoleApi): Promise<AgencyLinkWire> =>
  (await api.req<{ link: AgencyLinkWire }>('GET', '/proxy/agency/integrations/magickvoice')).link;

/**
 * The admin's two halves of the webhook: the signing secret saved on Agency (through the API here;
 * 17's first test types it on the page) and, on MagickVoice, the link's receiver URL with that
 * secret. Answers the receiver URL.
 */
export async function connectWebhook(api: ConsoleApi, key: string, secret = newSigningSecret()): Promise<string> {
  await api.req('PUT', '/proxy/agency/integrations/magickvoice/signing-secret', { signing_secret: secret });
  const url = (await linkOf(api)).webhook.receiver_url;
  if (!url) throw new Error('e2e: the link has no receiver URL (AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL)');
  await sim.setIntegrationWebhook(key, { url, secret });
  return url;
}

export const runsOf = async (api: ConsoleApi, campaignId: string): Promise<AutomationRunRow[]> =>
  (await api.req<{ rows: AutomationRunRow[] }>('GET', `/proxy/agency/campaigns/${campaignId}/automation-runs`)).rows;

/** The campaign's Automations tab, refreshed until its one row shows `status` and every text. */
export async function expectRunInLog(page: Page, world: World, campaignId: string, status: string, texts: string[], timeout = 45_000): Promise<void> {
  if (!page.url().includes(`/agency/campaigns/${campaignId}/automations`)) {
    await page.goto(scoped(world, `/agency/campaigns/${campaignId}/automations`));
  }
  const rows = page.getByTestId('automation-run-row');
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh automations' }).click();
    await expect(rows).toHaveCount(1, { timeout: 2_000 });
    await expect(rows.first().getByTestId('automation-run-status')).toHaveText(status, { timeout: 2_000 });
  }).toPass({ timeout });
  for (const t of texts) await expect(rows.first()).toContainText(t);
}
