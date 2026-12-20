// The process's credential sealer, built from config: the one builder every sealed secret the
// server keeps goes through (tenants' carrier credentials, MagickVoice keys and signing secrets,
// super-admins' TOTP secrets; SEC42, SEC128). Kept apart from `index.ts` so a caller that needs
// only the sealer (the super-admin two-step sign-in) does not pull in the credential service's
// repositories.
import { config } from '../../config/index.js';
import type { CredentialSealer } from './credential-sealer.js';
import { sdkKms, sealerFor, type KmsLike } from './kms-key-wrapper.js';
import { staticAwsCredentials } from '../../storage/s3.js';

/**
 * The sealer for the configured master key (the KMS key, else the env keyring), or null when
 * neither is set: no `TELEPHONY_CREDENTIAL_KMS_KEY_ID` and `TELEPHONY_CREDENTIAL_KEYS` has no
 * entries. "No entries" is the config schema's own test (`keyringEntries`), so a blank,
 * whitespace or comma-only value the schema accepts as "store off" is off here too,
 * instead of reaching `EnvKeyringWrapper` and throwing on the first call (which
 * `startVoice` makes unconditionally).
 */
export function buildSealerFromConfig(
  cfg: { keyring: string; activeKeyId: string; kmsKeyId?: string | undefined },
  kms: (keyArn: string) => KmsLike = (keyArn) => sdkKms(keyArn, staticAwsCredentials(config.s3)),
): CredentialSealer | null {
  // SEC128: with a KMS key, new seals are wrapped by KMS (`sealerFor`).
  return sealerFor(cfg, kms);
}
