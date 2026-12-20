/**
 * The super-admin TOTP secret at rest (docs/security.md SEC42).
 *
 * Sealed with the server's credential sealer (`telephony/credentials/configured-sealer.ts`):
 * envelope AES-256-GCM, a fresh data key per seal wrapped under the active master key, the same
 * key, rotation and move to KMS as tenants' carrier credentials and MagickVoice keys. With
 * `TELEPHONY_CREDENTIAL_KMS_KEY_ID` new secrets are wrapped by KMS and the env keyring, while still
 * set, only opens the older ones; the key move (`rewrap-telephony-credentials`) re-wraps them too,
 * so the keyring can go without locking any super-admin out (SEC53). The seal context binds the purpose (`provider` = `super_admin_totp`, `tenantId`
 * = `platform`, since a super-admin belongs to no tenant), the admin's id and the secret version,
 * so a sealed secret copied to another admin, another purpose or an earlier enrolment does not
 * open.
 *
 * With no key (neither KMS nor the keyring) there is nothing to seal with: enrolment and the second step fail closed
 * (`MfaStoreUnavailableError`), and boot logs an error (SEC52).
 */
import { config } from '../config/index.js';
import { CredentialSealError, type CredentialSealer } from '../telephony/credentials/credential-sealer.js';
import { buildSealerFromConfig } from '../telephony/credentials/configured-sealer.js';
import { mfaSealContext } from './super-admin-mfa-seal.js';

export { MFA_SEAL_PROVIDER, MFA_SEAL_TENANT, mfaSealContext } from './super-admin-mfa-seal.js';

export class MfaStoreUnavailableError extends Error {
  constructor() {
    super('Two-step sign-in has no key to seal with (TELEPHONY_CREDENTIAL_KMS_KEY_ID or TELEPHONY_CREDENTIAL_KEYS)');
    this.name = 'MfaStoreUnavailableError';
  }
}

let override: CredentialSealer | null | undefined;
let built: CredentialSealer | null | undefined;

/**
 * The sealer, or null when no key is configured. Built once from config by the server's own
 * builder (`buildSealerFromConfig`), so the TOTP secrets follow the credential key wherever it
 * goes: KMS when `TELEPHONY_CREDENTIAL_KMS_KEY_ID` is set, the env keyring otherwise.
 */
export function getMfaSealer(): CredentialSealer | null {
  if (override !== undefined) return override;
  if (built === undefined) built = buildSealerFromConfig(config.telephonyCredentials);
  return built;
}

/** Tests: the sealer to use (null: no key; undefined: back to the configured one). */
export function setMfaSealerForTests(sealer: CredentialSealer | null | undefined): void {
  override = sealer;
}

export interface SealedMfaSecret { kek_id: string; wrapped_dek: Buffer; ciphertext: Buffer }

export async function sealMfaSecret(adminId: string, secretVersion: number, secret: Buffer): Promise<SealedMfaSecret> {
  const sealer = getMfaSealer();
  if (!sealer) throw new MfaStoreUnavailableError();
  const sealed = await sealer.seal({ totp: secret.toString('base64') }, mfaSealContext(adminId, secretVersion));
  return { kek_id: sealed.kekId, wrapped_dek: sealed.wrappedDek, ciphertext: sealed.ciphertext };
}

/** Opens the secret; throws `CredentialSealError` when it does not open, `MfaStoreUnavailableError` without a key. */
export async function openMfaSecret(adminId: string, secretVersion: number, sealed: SealedMfaSecret): Promise<Buffer> {
  const sealer = getMfaSealer();
  if (!sealer) throw new MfaStoreUnavailableError();
  const opened = await sealer.open(
    { kekId: sealed.kek_id, wrappedDek: sealed.wrapped_dek, ciphertext: sealed.ciphertext },
    mfaSealContext(adminId, secretVersion),
  );
  const b64 = opened['totp'];
  if (typeof b64 !== 'string') throw new CredentialSealError();
  return Buffer.from(b64, 'base64');
}
