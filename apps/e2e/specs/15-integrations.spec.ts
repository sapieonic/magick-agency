/**
 * An account admin links the account to MagickVoice in Settings › Integrations: the key is
 * checked by the server's real fetch transport against the simulator's v1 API (`GET /me`), and
 * the page shows "Connected" with the MagickVoice account, the scopes and the three features in
 * plain words. A revoked key is refused with the server's words, and nothing is stored.
 */
import { randomBytes } from 'node:crypto';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { sim } from '../src/fixtures/sim-client.js';

const newKey = () => `mvk_live_${randomBytes(20).toString('hex')}`;

test('an account admin connects MagickVoice with a key and sees it connected', async ({ page, world }) => {
  const key = newKey();
  await sim.registerIntegrationKey(key, {
    integration: { id: 'int_e2e', name: 'Agency link' },
    account: { id: 'acc_e2e', name: 'Collections North' },
    scopes: ['messaging.send', 'automations.trigger'],
    // The rest of MagickVoice's catalogue as the simulator answers it (`SIM_CAPABILITIES`).
    capabilities: { automations: false },
  });

  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/integrations'));
  await page.getByLabel('MagickVoice integration key').fill(key);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 });
  const facts = page.getByTestId('integration-facts');
  await expect(facts.getByText('Collections North')).toBeVisible();
  await expect(facts.getByText('Agency link')).toBeVisible();
  await expect(facts.getByText(`${key.slice(0, 15)}…`)).toBeVisible();
  await expect(page.getByTestId('integration-scopes').getByRole('listitem'))
    .toHaveText(['Send WhatsApp and other messages', 'Start automations']);
  await expect(page.getByTestId('integration-capabilities').getByRole('listitem'))
    .toHaveText(['Integrations: On', 'WhatsApp messages: On', 'Automations: Off']);
  // The rest of MagickVoice's catalogue is not shown.
  await expect(facts).not.toContainText('calls.dialer');
  // The page never shows the key again.
  await expect(page.locator('body')).not.toContainText(key);

  const requests = (await sim.integrationRequests()).filter((r) => r.keyPrefix === key.slice(0, 15));
  expect(requests).toEqual([{ method: 'GET', path: '/integrations/v1/me', keyPrefix: key.slice(0, 15), status: 200 }]);
});

test('a revoked key is refused with the words to act on, and nothing is connected', async ({ page, world }) => {
  const key = newKey();
  await sim.registerIntegrationKey(key, { refusal: 'revoked' });

  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/integrations'));
  await page.getByLabel('MagickVoice integration key').fill(key);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(page.getByRole('alert').filter({ hasText: 'MagickVoice did not accept this key' })).toHaveText(
    'MagickVoice did not accept this key. Check that you copied all of it, that it has not been revoked, and that its '
      + 'integration has not been disabled or deleted on MagickVoice.',
    { timeout: 15_000 },
  );
  await expect(page.getByText('Not connected', { exact: true })).toBeVisible();
  await expect(page.getByTestId('integration-facts')).toHaveCount(0);
  // MagickVoice's own message ("This integration key has been revoked.") stays in the logs.
  await expect(page.locator('body')).not.toContainText('has been revoked.');

  const requests = (await sim.integrationRequests()).filter((r) => r.keyPrefix === key.slice(0, 15));
  expect(requests).toEqual([{ method: 'GET', path: '/integrations/v1/me', keyPrefix: key.slice(0, 15), status: 401 }]);
});
