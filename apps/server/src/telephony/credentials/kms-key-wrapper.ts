// The master key in AWS KMS instead of the env keyring (SEC128, docs/security.md §7).
//
// `TELEPHONY_CREDENTIAL_KEYS` sits in the same env file as DATABASE_URL, so whoever reads that
// file can open every sealed secret in the database. With `TELEPHONY_CREDENTIAL_KMS_KEY_ID` the
// data key of each new seal is wrapped by KMS instead: the master key never leaves KMS, every
// unwrap is a KMS call that IAM can refuse and CloudTrail records, and the env file alone opens
// nothing. The seal format, the columns and the AAD binding are unchanged: the AAD each layer is
// bound to is passed to KMS as the encryption context, so a wrapped key copied to another row,
// tenant, provider or version fails to unwrap there exactly as an env-wrapped one does.
//
// Rows record the key as `kms:<key ARN>`. Seals under the env keyring stay readable while the
// keyring is still set (`ChainedKeyWrapper`); `dist/rewrap-telephony-credentials.js` moves them
// across (docs/operations.md "Moving the credential key to KMS").
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { keyringEntries } from '../../config/blocks/voice.js';
import { CredentialSealer, CredentialSealError, EnvKeyringWrapper, type KeyWrapper } from './credential-sealer.js';

export const KMS_SCHEME = 'kms:';

/** A symmetric KMS key's ARN: the only form accepted, so a row names the exact key it needs. */
export const KMS_KEY_ARN = /^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[A-Za-z0-9-]{1,128}$/;

/** The encryption-context key the AAD travels under; the key policy may require it. */
export const KMS_CONTEXT_KEY = 'magick-agency:aad';

/** The two KMS calls the wrapper makes (a seam for tests). */
export interface KmsLike {
  encrypt(input: { KeyId: string; Plaintext: Uint8Array; EncryptionContext: Record<string, string> }): Promise<{ CiphertextBlob?: Uint8Array | undefined; KeyId?: string | undefined }>;
  decrypt(input: { KeyId: string; CiphertextBlob: Uint8Array; EncryptionContext: Record<string, string> }): Promise<{ Plaintext?: Uint8Array | undefined; KeyId?: string | undefined }>;
}

/** The SDK's client as a `KmsLike`, in the key's own region (read from its ARN). */
export function sdkKms(
  keyArn: string,
  credentials: { credentials: { accessKeyId: string; secretAccessKey: string } } | Record<string, never> = {},
): KmsLike {
  const region = keyArn.split(':')[3];
  const client = new KMSClient({ ...(region ? { region } : {}), ...credentials });
  return {
    encrypt: (input) => client.send(new EncryptCommand(input)),
    decrypt: (input) => client.send(new DecryptCommand(input)),
  };
}

const context = (aad: Buffer): Record<string, string> => ({ [KMS_CONTEXT_KEY]: aad.toString('base64') });

export class KmsKeyWrapper implements KeyWrapper {
  readonly activeKeyId: string;

  constructor(private readonly keyArn: string, private readonly kms: KmsLike) {
    if (!KMS_KEY_ARN.test(keyArn)) throw new Error('TELEPHONY_CREDENTIAL_KMS_KEY_ID must be a KMS key ARN');
    this.activeKeyId = KMS_SCHEME + keyArn;
  }

  /** Any KMS key: whether this process may use it is KMS's answer, given at the first unwrap. */
  canUnwrap(kekId: string): boolean {
    return kekId.startsWith(KMS_SCHEME) && KMS_KEY_ARN.test(kekId.slice(KMS_SCHEME.length));
  }

  async wrap(dek: Buffer, aad: Buffer): Promise<{ kekId: string; wrapped: Buffer }> {
    const out = await this.kms.encrypt({ KeyId: this.keyArn, Plaintext: dek, EncryptionContext: context(aad) });
    if (!out.CiphertextBlob?.length) throw new Error('KMS returned no ciphertext');
    // The row names the key that wrapped it, which is the configured one (an ARN, never an alias).
    return { kekId: this.activeKeyId, wrapped: Buffer.from(out.CiphertextBlob) };
  }

  async unwrap(kekId: string, wrapped: Buffer, aad: Buffer): Promise<Buffer> {
    if (!this.canUnwrap(kekId)) throw new CredentialSealError();
    let out: { Plaintext?: Uint8Array | undefined };
    try {
      // KeyId pins the key the row names: KMS refuses a blob wrapped under any other.
      out = await this.kms.decrypt({ KeyId: kekId.slice(KMS_SCHEME.length), CiphertextBlob: wrapped, EncryptionContext: context(aad) });
    } catch (err) {
      // A wrong context, key or blob is a seal that does not open; anything else (no network,
      // no permission, throttling) is an outage and propagates as itself.
      const name = (err as { name?: string } | null)?.name;
      if (name === 'InvalidCiphertextException' || name === 'IncorrectKeyException') throw new CredentialSealError();
      throw err;
    }
    if (!out.Plaintext || out.Plaintext.length !== 32) throw new CredentialSealError();
    return Buffer.from(out.Plaintext);
  }
}

/**
 * One wrapper that seals with `active` and opens with whichever of `active` and `readers` holds
 * the row's key: KMS for new seals while the env keyring still opens the older ones.
 */
export class ChainedKeyWrapper implements KeyWrapper {
  constructor(private readonly active: KeyWrapper, private readonly readers: readonly KeyWrapper[]) {}

  get activeKeyId(): string {
    return this.active.activeKeyId;
  }

  canUnwrap(kekId: string): boolean {
    return this.owner(kekId) !== undefined;
  }

  wrap(dek: Buffer, aad: Buffer): Promise<{ kekId: string; wrapped: Buffer }> {
    return this.active.wrap(dek, aad);
  }

  async unwrap(kekId: string, wrapped: Buffer, aad: Buffer): Promise<Buffer> {
    const owner = this.owner(kekId);
    if (!owner) throw new CredentialSealError();
    return owner.unwrap(kekId, wrapped, aad);
  }

  private owner(kekId: string): KeyWrapper | undefined {
    return [this.active, ...this.readers].find((w) => w.canUnwrap(kekId));
  }
}

/**
 * The sealer for a master-key config, or null when it names none. With a KMS key, new seals are
 * wrapped by KMS and the env keyring, while still set, only opens what it sealed before (until
 * the rewrap script has moved every row). Without one, the env keyring as before. Config-free,
 * so the rewrap script builds the same sealer the server does.
 */
export function sealerFor(
  cfg: { keyring: string; activeKeyId: string; kmsKeyId?: string | undefined },
  kms: (keyArn: string) => KmsLike,
): CredentialSealer | null {
  const env = keyringEntries(cfg.keyring).length > 0 ? new EnvKeyringWrapper(cfg.keyring, cfg.activeKeyId) : null;
  if (cfg.kmsKeyId) return new CredentialSealer(new ChainedKeyWrapper(new KmsKeyWrapper(cfg.kmsKeyId, kms(cfg.kmsKeyId)), env ? [env] : []));
  return env ? new CredentialSealer(env) : null;
}
