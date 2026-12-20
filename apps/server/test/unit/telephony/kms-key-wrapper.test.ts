// The KMS-backed master key (SEC128, docs/security.md §7) against a fake KMS: a data key wraps
// and unwraps only under the context it was sealed for, env-sealed rows stay readable while the
// keyring is set, the rewrap moves them across, and a KMS outage is not mistaken for a bad seal.
// Mutation-checked: replacing the encryption context with a constant reds "binds the AAD";
// making ChainedKeyWrapper unwrap only with the active wrapper reds the env-row cases.
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import {
  CredentialSealer, CredentialSealError, EnvKeyringWrapper, sealAad, type SealContext,
} from '../../../src/telephony/credentials/credential-sealer.js';
import {
  ChainedKeyWrapper, KMS_CONTEXT_KEY, KmsKeyWrapper, sealerFor, type KmsLike,
} from '../../../src/telephony/credentials/kms-key-wrapper.js';
import { telephonyCredentialsSchema } from '../../../src/config/blocks/voice.js';

const ARN = 'arn:aws:kms:ap-south-1:123456789012:key/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
const OTHER_ARN = 'arn:aws:kms:ap-south-1:123456789012:key/ffffffff-4f50-6172-8394-a5b6c7d8e9f0';
const envKey = crypto.randomBytes(32).toString('base64');
const CTX: SealContext = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  credentialId: '22222222-2222-4222-8222-222222222222',
  provider: 'plivo',
  secretVersion: 1,
};
const SECRET = { auth_token: 'tok_canary_9f3b' };

/**
 * KMS as far as these calls see it: a symmetric key per ARN, the blob naming its key, the
 * encryption context authenticated, and the errors KMS gives for a wrong key or context.
 */
function fakeKms(fail?: { name: string }) {
  const keys = new Map([[ARN, crypto.randomBytes(32)], [OTHER_ARN, crypto.randomBytes(32)]]);
  const calls: Array<{ op: string; KeyId: string; EncryptionContext: Record<string, string> }> = [];
  const err = (name: string) => Object.assign(new Error(name), { name });
  const aadOf = (c: Record<string, string>) => Buffer.from(JSON.stringify(Object.entries(c).sort()));
  const kms: KmsLike = {
    async encrypt({ KeyId, Plaintext, EncryptionContext }) {
      calls.push({ op: 'encrypt', KeyId, EncryptionContext });
      if (fail) throw err(fail.name);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', keys.get(KeyId)!, iv);
      c.setAAD(aadOf(EncryptionContext));
      const ct = Buffer.concat([c.update(Plaintext), c.final()]);
      const name = Buffer.from(KeyId.padEnd(100));
      return { CiphertextBlob: Buffer.concat([name, iv, ct, c.getAuthTag()]), KeyId };
    },
    async decrypt({ KeyId, CiphertextBlob, EncryptionContext }) {
      calls.push({ op: 'decrypt', KeyId, EncryptionContext });
      if (fail) throw err(fail.name);
      const blob = Buffer.from(CiphertextBlob);
      const named = blob.subarray(0, 100).toString().trim();
      if (named !== KeyId) throw err('IncorrectKeyException');
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', keys.get(named)!, blob.subarray(100, 112));
        d.setAAD(aadOf(EncryptionContext));
        d.setAuthTag(blob.subarray(blob.length - 16));
        return { Plaintext: Buffer.concat([d.update(blob.subarray(112, blob.length - 16)), d.final()]), KeyId };
      } catch {
        throw err('InvalidCiphertextException');
      }
    },
  };
  return { kms, calls };
}

describe('KmsKeyWrapper', () => {
  it('round-trips a secret, recording the key ARN', async () => {
    const { kms } = fakeKms();
    const s = new CredentialSealer(new KmsKeyWrapper(ARN, kms));
    const sealed = await s.seal(SECRET, CTX);
    expect(sealed.kekId).toBe(`kms:${ARN}`);
    expect(sealed.kekId.length).toBeLessThanOrEqual(200); // the kek_id columns are VARCHAR(200)
    expect(sealed.ciphertext.toString('latin1')).not.toContain('tok_canary');
    expect(await s.open(sealed, CTX)).toEqual(SECRET);
  });

  it('binds the AAD as the encryption context: another row, tenant or version does not open', async () => {
    const { kms, calls } = fakeKms();
    const s = new CredentialSealer(new KmsKeyWrapper(ARN, kms));
    const sealed = await s.seal(SECRET, CTX);
    expect(calls[0]!.EncryptionContext).toEqual({ [KMS_CONTEXT_KEY]: sealAad(CTX, 'dek').toString('base64') });
    // At the wrapper itself: the data key unwraps only under the AAD it was wrapped with.
    const w = new KmsKeyWrapper(ARN, kms);
    const { kekId, wrapped } = await w.wrap(Buffer.alloc(32, 7), sealAad(CTX, 'dek'));
    expect(await w.unwrap(kekId, wrapped, sealAad(CTX, 'dek'))).toEqual(Buffer.alloc(32, 7));
    await expect(w.unwrap(kekId, wrapped, sealAad({ ...CTX, secretVersion: 2 }, 'dek'))).rejects.toBeInstanceOf(CredentialSealError);
    for (const other of [{ ...CTX, tenantId: '33333333-3333-4333-8333-333333333333' }, { ...CTX, secretVersion: 2 }, { ...CTX, provider: 'twilio' }]) {
      await expect(s.open(sealed, other)).rejects.toBeInstanceOf(CredentialSealError);
    }
  });

  it('pins the key the row names: a blob under another key does not open', async () => {
    const { kms } = fakeKms();
    const sealed = await new CredentialSealer(new KmsKeyWrapper(OTHER_ARN, kms)).seal(SECRET, CTX);
    const s = new CredentialSealer(new KmsKeyWrapper(ARN, kms));
    await expect(s.open({ ...sealed, kekId: `kms:${ARN}` }, CTX)).rejects.toBeInstanceOf(CredentialSealError);
    // The row's own key id opens it (KMS allows any key the process may use).
    expect(await s.open(sealed, CTX)).toEqual(SECRET);
  });

  it('lets a KMS outage through as itself, not as a seal that does not open', async () => {
    const { kms } = fakeKms();
    const sealed = await new CredentialSealer(new KmsKeyWrapper(ARN, kms)).seal(SECRET, CTX);
    const down = new CredentialSealer(new KmsKeyWrapper(ARN, fakeKms({ name: 'AccessDeniedException' }).kms));
    await expect(down.open(sealed, CTX)).rejects.toMatchObject({ name: 'AccessDeniedException' });
    await expect(down.seal(SECRET, CTX)).rejects.toMatchObject({ name: 'AccessDeniedException' });
  });

  it('takes a key ARN only (an alias can point at another key later)', () => {
    const { kms } = fakeKms();
    expect(() => new KmsKeyWrapper('alias/magick-agency-credentials', kms)).toThrow(/ARN/);
    expect(new KmsKeyWrapper(ARN, kms).canUnwrap('env:v1')).toBe(false);
  });
});

describe('moving from the env keyring to KMS', () => {
  const envSealer = () => new CredentialSealer(new EnvKeyringWrapper(`v1:${envKey}`, 'v1'));

  it('seals new secrets under KMS and still opens env-sealed ones while the keyring is set', async () => {
    const { kms } = fakeKms();
    const old = await envSealer().seal(SECRET, CTX);
    const s = sealerFor({ keyring: `v1:${envKey}`, activeKeyId: 'v1', kmsKeyId: ARN }, () => kms)!;
    expect(s.activeKeyId).toBe(`kms:${ARN}`);
    expect(s.canUnwrap('env:v1')).toBe(true);
    expect(await s.open(old, CTX)).toEqual(SECRET);
    expect((await s.seal(SECRET, CTX)).kekId).toBe(`kms:${ARN}`);
  });

  it('rewraps an env-sealed data key under KMS, leaving the ciphertext as it was', async () => {
    const { kms } = fakeKms();
    const old = await envSealer().seal(SECRET, CTX);
    const s = sealerFor({ keyring: `v1:${envKey}`, activeKeyId: 'v1', kmsKeyId: ARN }, () => kms)!;
    const moved = await s.rewrap(old, CTX);
    expect(moved?.kekId).toBe(`kms:${ARN}`);
    const kmsOnly = sealerFor({ keyring: '', activeKeyId: '', kmsKeyId: ARN }, () => kms)!;
    expect(await kmsOnly.open({ ciphertext: old.ciphertext, ...moved! }, CTX)).toEqual(SECRET);
    // Already under the active key: nothing to do.
    expect(await s.rewrap({ kekId: moved!.kekId, wrappedDek: moved!.wrappedDek }, CTX)).toBeNull();
    // Bound like the seal: the wrong context does not move.
    await expect(s.rewrap(old, { ...CTX, secretVersion: 9 })).rejects.toBeInstanceOf(CredentialSealError);
  });

  it('without the keyring, env-sealed rows are what the boot check reports missing', async () => {
    const { kms } = fakeKms();
    const old = await envSealer().seal(SECRET, CTX);
    const s = sealerFor({ keyring: '', activeKeyId: '', kmsKeyId: ARN }, () => kms)!;
    expect(s.canUnwrap('env:v1')).toBe(false);
    await expect(s.open(old, CTX)).rejects.toBeInstanceOf(CredentialSealError);
  });

  it('no key at all is no sealer; the env keyring alone is as before', () => {
    expect(sealerFor({ keyring: '', activeKeyId: '' }, () => { throw new Error('no KMS without a key id'); })).toBeNull();
    expect(sealerFor({ keyring: `v1:${envKey}`, activeKeyId: 'v1' }, () => { throw new Error('no KMS without a key id'); })?.activeKeyId).toBe('env:v1');
  });

  it('ChainedKeyWrapper refuses a key id none of its wrappers holds', async () => {
    const chain = new ChainedKeyWrapper(new EnvKeyringWrapper(`v1:${envKey}`, 'v1'), []);
    expect(chain.canUnwrap('env:v2')).toBe(false);
    await expect(chain.unwrap('env:v2', Buffer.alloc(60), Buffer.alloc(0))).rejects.toBeInstanceOf(CredentialSealError);
  });
});

describe('TELEPHONY_CREDENTIAL_KMS_KEY_ID', () => {
  it('takes a key ARN, with or without the env keyring; refuses an alias', () => {
    expect(telephonyCredentialsSchema.safeParse({ kmsKeyId: ARN }).success).toBe(true);
    expect(telephonyCredentialsSchema.safeParse({ kmsKeyId: ARN, keyring: `v1:${envKey}`, activeKeyId: 'v1' }).success).toBe(true);
    expect(telephonyCredentialsSchema.safeParse({ kmsKeyId: '' }).data?.kmsKeyId).toBeUndefined();
    const alias = telephonyCredentialsSchema.safeParse({ kmsKeyId: 'alias/magick-agency-credentials' });
    expect(alias.success).toBe(false);
    expect(alias.error?.issues[0]?.message).toMatch(/must be a KMS key ARN/);
  });
});
