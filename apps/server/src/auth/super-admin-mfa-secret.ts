/**
 * The super-admin TOTP secret at rest (docs/security.md SEC42).
 *
 * Sealed with the server's credential sealer (`telephony/credentials/credential-sealer.ts`,
 * `TELEPHONY_CREDENTIAL_KEYS`): envelope AES-256-GCM, a fresh data key per seal wrapped under the
 * keyring's active master key, the same keyring and rotation as tenants' carrier credentials and
 * MagickVoice keys. The seal context binds the purpose (`provider` = `super_admin_totp`, `tenantId`
 * = `platform`, since a super-admin belongs to no tenant), the admin's id and the secret version,
 * so a sealed secret copied to another admin, another purpose or an earlier enrolment does not
 * open.
 *
 * With no keyring there is nothing to seal with: enrolment and the second step fail closed
 * (`MfaStoreUnavailableError`), and boot logs an error (SEC52).
 */
import { config } from '../config/index.js';
import { keyringEntries } from '../config/blocks/voice.js';
import {
  CredentialSealError, CredentialSealer, EnvKeyringWrapper, type SealContext,
} from '../telephony/credentials/credential-sealer.js';

export const MFA_SEAL_PROVIDER = 'super_admin_totp';
export const MFA_SEAL_TENANT = 'platform';

export class MfaStoreUnavailableError extends Error {
  constructor() {
    super('Two-step sign-in has no key to seal with (TELEPHONY_CREDENTIAL_KEYS)');
    this.name = 'MfaStoreUnavailableError';
  }
}

let override: CredentialSealer | null | undefined;
let built: CredentialSealer | null | undefined;

/** The sealer, or null when the keyring is not configured. Built once from config. */
export function getMfaSealer(): CredentialSealer | null {
  if (override !== undefined) return override;
  if (built === undefined) {
    // The same rule as `buildSealerFromConfig` (`telephony/credentials/index.ts`), without that
    // module's repositories: no entries = no keyring.
    const cfg = config.telephonyCredentials;
    built = keyringEntries(cfg.keyring).length === 0 ? null : new CredentialSealer(new EnvKeyringWrapper(cfg.keyring, cfg.activeKeyId));
  }
  return built;
}

/** Tests: the sealer to use (null: no keyring; undefined: back to the configured one). */
export function setMfaSealerForTests(sealer: CredentialSealer | null | undefined): void {
  override = sealer;
}

export function mfaSealContext(adminId: string, secretVersion: number): SealContext {
  return { tenantId: MFA_SEAL_TENANT, credentialId: adminId, provider: MFA_SEAL_PROVIDER, secretVersion };
}

export interface SealedMfaSecret { kek_id: string; wrapped_dek: Buffer; ciphertext: Buffer }

export async function sealMfaSecret(adminId: string, secretVersion: number, secret: Buffer): Promise<SealedMfaSecret> {
  const sealer = getMfaSealer();
  if (!sealer) throw new MfaStoreUnavailableError();
  const sealed = await sealer.seal({ totp: secret.toString('base64') }, mfaSealContext(adminId, secretVersion));
  return { kek_id: sealed.kekId, wrapped_dek: sealed.wrappedDek, ciphertext: sealed.ciphertext };
}

/** Opens the secret; throws `CredentialSealError` when it does not open, `MfaStoreUnavailableError` without a keyring. */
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
