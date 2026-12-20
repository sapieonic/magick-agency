/**
 * What a super-admin's sealed TOTP secret is bound to (docs/security.md SEC42): the purpose
 * (`provider` = `super_admin_totp`), `tenantId` = `platform` (a super-admin belongs to no
 * tenant), the admin's id and the secret version. Config-free, so the one-off key move
 * (`scripts/rewrap-telephony-credentials.ts`) re-wraps these rows under exactly the context the
 * sign-in seals and opens them with.
 */
import type { SealContext } from '../telephony/credentials/credential-sealer.js';

export const MFA_SEAL_PROVIDER = 'super_admin_totp';
export const MFA_SEAL_TENANT = 'platform';

export function mfaSealContext(adminId: string, secretVersion: number): SealContext {
  return { tenantId: MFA_SEAL_TENANT, credentialId: adminId, provider: MFA_SEAL_PROVIDER, secretVersion };
}
