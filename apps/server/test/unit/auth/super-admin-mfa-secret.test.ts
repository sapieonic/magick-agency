// The super-admin TOTP secret follows the credential key to KMS (docs/security.md SEC42, SEC53).
// With TELEPHONY_CREDENTIAL_KMS_KEY_ID set, `getMfaSealer` is the server's KMS-aware sealer: a new
// secret is wrapped by KMS under the MFA seal context, and a secret sealed earlier under the env
// keyring still opens while the keyring is set. Mutation-checked: building the MFA sealer over
// `EnvKeyringWrapper` alone (as before SEC53) reds "seals a new secret under the KMS key".
import { beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import type { KmsLike } from '../../../src/telephony/credentials/kms-key-wrapper.js';

const ARN = 'arn:aws:kms:ap-south-1:123456789012:key/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
const KEYRING = `v1:${Buffer.alloc(32, 3).toString('base64')}`;
const ADMIN = '33333333-3333-4333-8333-333333333333';

/** KMS as the wrapper sees it: one symmetric key, the encryption context authenticated. */
const kms = vi.hoisted(() => {
  const calls: Array<{ op: string; EncryptionContext: Record<string, string> }> = [];
  return { calls, impl: null as KmsLike | null };
});

vi.mock('../../../src/config/index.js', () => ({
  config: {
    telephonyCredentials: { keyring: KEYRING, activeKeyId: 'v1', kmsKeyId: ARN },
    s3: {},
  },
}));
vi.mock('../../../src/telephony/credentials/kms-key-wrapper.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/telephony/credentials/kms-key-wrapper.js')>()),
  sdkKms: () => kms.impl!,
}));

const { getMfaSealer, openMfaSecret, sealMfaSecret, setMfaSealerForTests, mfaSealContext } = await import('../../../src/auth/super-admin-mfa-secret.js');
const { CredentialSealer, EnvKeyringWrapper } = await import('../../../src/telephony/credentials/credential-sealer.js');

function fakeKms(): KmsLike {
  const key = crypto.randomBytes(32);
  const aadOf = (c: Record<string, string>) => Buffer.from(JSON.stringify(Object.entries(c).sort()));
  return {
    async encrypt({ Plaintext, EncryptionContext }) {
      kms.calls.push({ op: 'encrypt', EncryptionContext });
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(aadOf(EncryptionContext));
      const ct = Buffer.concat([c.update(Plaintext), c.final()]);
      return { CiphertextBlob: Buffer.concat([iv, ct, c.getAuthTag()]) };
    },
    async decrypt({ CiphertextBlob, EncryptionContext }) {
      kms.calls.push({ op: 'decrypt', EncryptionContext });
      const blob = Buffer.from(CiphertextBlob);
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
        d.setAAD(aadOf(EncryptionContext));
        d.setAuthTag(blob.subarray(blob.length - 16));
        return { Plaintext: Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]) };
      } catch {
        throw Object.assign(new Error('InvalidCiphertextException'), { name: 'InvalidCiphertextException' });
      }
    },
  };
}

beforeEach(() => {
  kms.calls.length = 0;
  kms.impl = fakeKms();
  setMfaSealerForTests(undefined);
});

describe('getMfaSealer with a KMS key configured (SEC53)', () => {
  it('seals a new secret under the KMS key, bound to the MFA context, and opens it', async () => {
    expect(getMfaSealer()?.activeKeyId).toBe(`kms:${ARN}`);
    const totp = crypto.randomBytes(20);
    const sealed = await sealMfaSecret(ADMIN, 2, totp);
    expect(sealed.kek_id).toBe(`kms:${ARN}`);
    expect(kms.calls.map((c) => c.op)).toEqual(['encrypt']);
    expect(await openMfaSecret(ADMIN, 2, sealed)).toEqual(totp);
    // Another version (an earlier enrolment) does not open under KMS either.
    await expect(openMfaSecret(ADMIN, 1, sealed)).rejects.toThrow();
  });

  it('still opens a secret sealed under the env keyring before the move', async () => {
    const totp = crypto.randomBytes(20);
    const envSealer = new CredentialSealer(new EnvKeyringWrapper(KEYRING, 'v1'));
    const s = await envSealer.seal({ totp: totp.toString('base64') }, mfaSealContext(ADMIN, 1));
    expect(s.kekId).toBe('env:v1');
    expect(await openMfaSecret(ADMIN, 1, { kek_id: s.kekId, wrapped_dek: s.wrappedDek, ciphertext: s.ciphertext })).toEqual(totp);
    expect(kms.calls).toEqual([]);
  });
});
