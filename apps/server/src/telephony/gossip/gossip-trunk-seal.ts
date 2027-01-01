// What a trunk's SIP password is sealed to (docs/gossip.md GS6), in one place for the service that
// seals it, the sync that opens it and the key move (`scripts/rewrap-telephony-credentials.ts`,
// which is why this imports nothing at run time).
import type { SealContext } from '../credentials/credential-sealer.js';

export function trunkSealContext(trunkId: string, tenantId: string | null, passwordVersion: number): SealContext {
  return { provider: 'gossip', credentialId: trunkId, tenantId: tenantId ?? 'shared', secretVersion: passwordVersion };
}
