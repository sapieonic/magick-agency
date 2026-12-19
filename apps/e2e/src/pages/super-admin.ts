/** The super-admin console (its own origin), signed in as the run's super-admin. */
import { expect, type Page } from '@playwright/test';
import { SUPER_ADMIN, urls } from '../env.js';
import { superAdminTotpSecret } from '../fixtures/world.js';
import { totpCode, waitForNextStep } from '../fixtures/totp.js';

/**
 * Both steps of the sign-in (docs/security.md §3): the password, then a code from the run's
 * authenticator. A code already used in this 30-second step (another sign-in of the run) is
 * refused, so it tries the next step's code.
 */
export async function signInSuperAdmin(page: Page): Promise<void> {
  const secret = superAdminTotpSecret();
  if (!secret) throw new Error('signInSuperAdmin: no authenticator secret was handed over (E2E_SUPER_ADMIN_TOTP_SECRET)');
  await page.goto(`${urls.superAdmin}/login`);
  await page.locator('#email').fill(SUPER_ADMIN.email);
  await page.locator('#password').fill(SUPER_ADMIN.password);
  await page.getByRole('button', { name: 'Sign In as Admin' }).click();

  const tenants = page.getByRole('heading', { name: 'Tenants' });
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.locator('#mfa-code').fill(totpCode(secret));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const alert = page.getByRole('alert');
    await expect(tenants.or(alert)).toBeVisible();
    if (await tenants.isVisible()) return;
    await waitForNextStep();
  }
  await expect(tenants).toBeVisible();
}
