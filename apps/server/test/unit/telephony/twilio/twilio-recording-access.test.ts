// Twilio's recording access (docs/twilio.md §2.8, TW13, TW14): Basic auth to exactly
// `api.twilio.com`, on both account modes, and the path bound: the credentialed first request may
// go only to one of THAT account's recordings as we build its URL, never to another account's
// recording or to any other path of the API the same host serves.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createRecordingAccessResolver,
  RecordingAccessRefusedError,
  recordingAccessModes,
  twilioServiceRecordingAccount,
  type RecordingAccess,
  type RecordingAccessDeps,
} from '../../../../src/telephony/recording-access.js';
import type { ResolvedCredential } from '../../../../src/telephony/credentials/credential-service.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { recordingFirstUrlAllowed } from '../../../../src/utils/recording-proxy.js';
import { isTwilioRecordingUrlOf, twilioRecordingUrl } from '../../../../src/telephony/twilio/twilio-ids.js';

const SERVICE_SID = `AC${'5e'.repeat(16)}`;
const SERVICE_TOKEN = 'a1'.repeat(16);
const TENANT_SID = `AC${'0f'.repeat(16)}`;
const TENANT_TOKEN = 'c3'.repeat(16);
const OTHER_SID = `AC${'9a'.repeat(16)}`;
const REC = `RE${'2d'.repeat(16)}`;
const TENANT = 'ten-1';

const basic = (sid: string, token: string) => `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
const recUrl = (sid: string, rec = REC) => twilioRecordingUrl(sid, rec)!;

function cred(over: Partial<ResolvedCredential> = {}): ResolvedCredential {
  return {
    id: 'cred-1', tenantId: TENANT, provider: 'twilio', accountRef: TENANT_SID, publicConfig: { account_sid: TENANT_SID },
    version: 1, secret: new Secret({ auth_token: TENANT_TOKEN }), previous: [], ...over,
  };
}

function deps(over: Partial<RecordingAccessDeps> = {}): RecordingAccessDeps {
  return {
    voicelinkHosts: ['voicelink.test'],
    twilioService: { accountSid: SERVICE_SID, authToken: SERVICE_TOKEN },
    credentials: () => ({ resolve: vi.fn(async () => cred()) }),
    ...over,
  };
}

const serviceCall = { provider: 'twilio', telephony_credential_id: null, tenant_id: TENANT };
const tenantCall = { provider: 'twilio', telephony_credential_id: 'cred-1', tenant_id: TENANT };

async function refusal(p: Promise<unknown>): Promise<RecordingAccessRefusedError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(RecordingAccessRefusedError);
  return err as RecordingAccessRefusedError;
}

describe('Twilio recording access, both account modes', () => {
  it('has an entry on both modes', () => {
    expect(recordingAccessModes('twilio')).toEqual({ service: true, tenant: true });
  });

  it("the service account: its env pair, to exactly api.twilio.com, no redirect host unless configured", async () => {
    const access = await createRecordingAccessResolver(deps())(serviceCall);
    expect(access.allowedHosts).toEqual(['api.twilio.com']);
    expect(access.exactHosts).toBe(true);
    expect(access.headers).toEqual({ Authorization: basic(SERVICE_SID, SERVICE_TOKEN) });
    expect(access.redirectHosts).toBeUndefined();
    expect(access.urlAllowed!(new URL(recUrl(SERVICE_SID)))).toBe(true);
    expect(access.urlAllowed!(new URL(recUrl(TENANT_SID)))).toBe(false);
  });

  it("a tenant's account: the pinned credential's pair, and its redirect hosts from config", async () => {
    const access = await createRecordingAccessResolver(deps({ twilioRedirectHosts: ['media.twiliocdn.example'] }))(tenantCall);
    expect(access.headers).toEqual({ Authorization: basic(TENANT_SID, TENANT_TOKEN) });
    expect(access.exactHosts).toBe(true);
    expect(access.redirectHosts).toEqual(['media.twiliocdn.example']);
    expect(access.urlAllowed!(new URL(recUrl(TENANT_SID)))).toBe(true);
    expect(access.urlAllowed!(new URL(recUrl(SERVICE_SID)))).toBe(false);
  });

  it('the service account not configured is refused as an operator fault (store_unconfigured), not permanent', async () => {
    for (const twilioService of [null, undefined, { accountSid: 'AC1', authToken: SERVICE_TOKEN }, { accountSid: SERVICE_SID, authToken: '' }]) {
      const err = await refusal(createRecordingAccessResolver(deps({ twilioService }))(serviceCall));
      expect(err.reason).toBe('credential_unavailable');
      expect(err.credentialKind).toBe('store_unconfigured');
      expect(err.permanent).toBe(false);
      expect(err.message).not.toContain(SERVICE_TOKEN);
    }
    expect(twilioServiceRecordingAccount({ accountSid: SERVICE_SID, authToken: '' })).toBeNull();
    expect(twilioServiceRecordingAccount({ accountSid: SERVICE_SID, authToken: SERVICE_TOKEN }))
      .toEqual({ accountSid: SERVICE_SID, authToken: SERVICE_TOKEN });
  });

  it('a tenant credential with no token or a malformed Account SID is refused', async () => {
    for (const c of [cred({ secret: new Secret({}) as never }), cred({ accountRef: 'AC1' })]) {
      const err = await refusal(createRecordingAccessResolver(deps({ credentials: () => ({ resolve: async () => c }) }))(tenantCall));
      expect(err.reason).toBe('credential_unavailable');
      expect(err.credentialKind).toBe('no_current_secret');
    }
  });

  it("another tenant's or another carrier's credential is a mismatch", async () => {
    for (const c of [cred({ tenantId: 'ten-2' }), cred({ provider: 'plivo' })]) {
      const err = await refusal(createRecordingAccessResolver(deps({ credentials: () => ({ resolve: async () => c }) }))(tenantCall));
      expect(err.reason).toBe('credential_mismatch');
    }
  });
});

describe('the path bound (TW14)', () => {
  const root = `https://api.twilio.com/2010-04-01/Accounts/${TENANT_SID}`;
  let access: RecordingAccess;
  const allowed = (url: string) => recordingFirstUrlAllowed(url, access);

  beforeAll(async () => {
    access = await createRecordingAccessResolver(deps())(tenantCall);
  });

  it("allows exactly one of this account's recordings as we build it", () => {
    expect(allowed(recUrl(TENANT_SID))).toBe(true);
    expect(allowed(`${root}/Recordings/RE${'ab'.repeat(16)}.mp3`)).toBe(true);
    // The explicit default port is the same URL once parsed.
    expect(allowed(`https://api.twilio.com:443/2010-04-01/Accounts/${TENANT_SID}/Recordings/${REC}.mp3`)).toBe(true);
  });

  it.each([
    ["another account's recording", recUrl(OTHER_SID)],
    ['the account itself (its body holds the Auth Token)', `${root}.json`],
    ['the call list', `${root}/Calls.json`],
    ['the number list', `${root}/IncomingPhoneNumbers.json`],
    ['the recording list', `${root}/Recordings.json`],
    ["the recording's JSON", `${root}/Recordings/${REC}.json`],
    ['the recording with no extension', `${root}/Recordings/${REC}`],
    ['a wav', `${root}/Recordings/${REC}.wav`],
    ['a recording under a call', `${root}/Calls/CA${'1e'.repeat(16)}/Recordings/${REC}.mp3`],
    ['a malformed Recording SID', `${root}/Recordings/RE${'2d'.repeat(15)}.mp3`],
    ['an upper-case Recording SID', `${root}/Recordings/RE${'2D'.repeat(16)}.mp3`],
    ['dot segments to the account', `${root}/Recordings/../../${TENANT_SID}.json`],
    ['dot segments to another account', `${root}/../${OTHER_SID}/Recordings/${REC}.mp3`],
    ['an escaped slash', `${root}/Recordings/${REC}%2F..%2F..%2FCalls.mp3`],
    ['a query', `${recUrl(TENANT_SID)}?Page=1`],
    ['an empty query', `${recUrl(TENANT_SID)}?`],
    ['a fragment', `${recUrl(TENANT_SID)}#x`],
    ['an empty fragment', `${recUrl(TENANT_SID)}#`],
    ['another port', `https://api.twilio.com:8443/2010-04-01/Accounts/${TENANT_SID}/Recordings/${REC}.mp3`],
    ['user info', `https://u:p@api.twilio.com/2010-04-01/Accounts/${TENANT_SID}/Recordings/${REC}.mp3`],
    ['http', recUrl(TENANT_SID).replace('https:', 'http:')],
    ['another host', recUrl(TENANT_SID).replace('api.twilio.com', 'api.twilio.com.evil.example')],
    ['a subdomain', recUrl(TENANT_SID).replace('api.twilio.com', 'x.api.twilio.com')],
    ['another API version', recUrl(TENANT_SID).replace('2010-04-01', '2008-08-01')],
    ['not a URL', 'nope'],
  ])('refuses %s', (_name, url) => {
    expect(allowed(url)).toBe(false);
  });

  it('a malformed account allows nothing', () => {
    expect(isTwilioRecordingUrlOf(new URL(recUrl(TENANT_SID)), 'AC1')).toBe(false);
    expect(twilioRecordingUrl('AC1', REC)).toBeNull();
    expect(twilioRecordingUrl(TENANT_SID, 'RE1')).toBeNull();
  });
});
