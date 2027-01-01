// Settings and a sealer for the SIP trunk tests (docs/gossip.md §2).
import crypto from 'node:crypto';
import type { GossipTrunkSettings } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { CredentialSealer, EnvKeyringWrapper } from '../../src/telephony/credentials/credential-sealer.js';

export const digestSettings = (over: Partial<GossipTrunkSettings> = {}): GossipTrunkSettings => ({
  host: 'sip.example.com', port: 5060, transport: 'udp',
  auth: { mode: 'digest', username: 'agency' },
  register: { enabled: false },
  number_format: 'e164_plus', country_code: '91', caller_id_header: 'from', allowed_prefixes: ['+91'],
  max_channels: 10, cps: 2, options: { enabled: true, interval_s: 30 },
  ...over,
});

export const ipSettings = (over: Partial<GossipTrunkSettings> = {}): GossipTrunkSettings => digestSettings({ auth: { mode: 'ip' }, ...over });

export const testSealer = (keyId = 'v1'): CredentialSealer =>
  new CredentialSealer(new EnvKeyringWrapper(`${keyId}:${crypto.randomBytes(32).toString('base64')}`, keyId));
