// The conformance guard (docs/carriers.md §4, CR14): every per-carrier list is held equal to
// the carrier catalogue (`telephony/carrier-catalog.ts`), so a carrier added to the catalogue
// with a piece missing for a mode it declares, or a piece registered for a mode it does not
// declare, goes red here rather than at its first call. The lists: the carrier modules, the
// service and tenant adapter maps (`factory.ts`), the credential specs, the recording access
// entries per mode (`recording-access.ts`), and the inbound registry
// (`telephony/inbound/inbound-carriers.ts`, docs/twilio.md TW19).
//
// The current modes are pinned too: VoiceLink takes both the service's account and tenants'
// (docs/carriers.md step 2, CR2–CR5), Plivo tenant accounts only, Twilio both (docs/twilio.md TW1);
// GosSIP the service's own account only (docs/gossip.md GS1), with the three opt-outs no other carrier
// declares (GS5, GS9, GS11); Plivo and Twilio take inbound calls on tenant accounts (CR11, TW19).
import { describe, it, expect } from 'vitest';
import type { AppConfig } from '../../../src/config/index.js';
import { telephonySchema } from '../../../src/config/blocks/voice.js';
import {
  carrierAccountModeAllowed,
  carrierCallerIdsFromInventoryOnly,
  carrierCancelsRinging,
  carrierChargesUnknownDials,
  carrierHoldsBusyCallerIds,
  carrierTrunkFaultsPause,
  carrierDetectsMachines,
  carrierSupportsPredictive,
  carrierHasServiceAccount,
  carrierNames,
  carrierRecordsCalls,
  carrierSupportsInbound,
  carrierTakesTenantAccounts,
  findCarrier,
  type TelephonyConfig,
} from '../../../src/telephony/carrier-catalog.js';
import { carrierModuleNames, findCarrierModule } from '../../../src/telephony/carrier-modules.js';
import {
  findServiceAdapterFactory,
  findTenantAdapterFactory,
  serviceProviderNames,
  tenantProviderNames,
} from '../../../src/telephony/factory.js';
import { accountRefReserved, credentialSpecs, findCredentialSpec } from '../../../src/telephony/credentials/credential-specs.js';
import { createRecordingAccessResolver, recordingAccessModes, recordingAccessProviders } from '../../../src/telephony/recording-access.js';
import type { ResolvedCredential } from '../../../src/telephony/credentials/credential-service.js';
import type { InboundCarrierApi } from '../../../src/telephony/inbound/inbound-carrier-api.js';
import { findInboundCarrier, inboundCarrierNames } from '../../../src/telephony/inbound/inbound-carriers.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
import { recordsOnDemand, type CallEvent, type OutboundCallRequest, type TelephonyProvider } from '../../../src/telephony/types.js';
import { setPlivoTransportForTests, type PlivoFetch } from '../../../src/telephony/plivo/plivo.adapter.js';
import { normalizePlivoCallback, plivoCallEvent } from '../../../src/telephony/plivo/plivo.webhook.js';
import { setTwilioTransportForTests, type TwilioFetch } from '../../../src/telephony/twilio/twilio.adapter.js';
import { normalizeTwilioCallback, twilioCallEvent } from '../../../src/telephony/twilio/twilio.webhook.js';

const sorted = (names: Iterable<string>) => [...new Set(names)].sort();

/** A distinct webhook base per carrier, so a descriptor reading another carrier's block shows. */
const baseFor = (name: string) => `https://srv.test/api/v1/webhooks/${name}-from-env`;

/** The service's own Twilio pair under {@link CONFIG}, built from pieces (no literal Twilio-shaped id). */
const TWILIO_SERVICE_SID = `AC${'5e'.repeat(16)}`;
const TWILIO_SERVICE_TOKEN = 'a1'.repeat(16);

/** Inert env for every carrier: each adapter constructor only stores what it is given. */
const CONFIG = {
  telephony: {
    requireVoicelink: false,
    voicelink: {
      baseUrl: 'https://vl.test', username: 'Service-VL-Login', password: 'service-vl-password',
      webhookBaseUrl: baseFor('voicelink'), defaultCountryCode: '91',
    },
    plivo: { webhookBaseUrl: baseFor('plivo') },
    twilio: {
      webhookBaseUrl: baseFor('twilio'), accountSid: TWILIO_SERVICE_SID, authToken: TWILIO_SERVICE_TOKEN,
      callsPerSecond: 1, dialRateMaxWaitMs: 5000, requestTimeoutMs: 15000, ringTimeoutSeconds: 45, inboundFallbackUrl: '',
    },
    gossip: {
      webhookBaseUrl: baseFor('gossip'), baseUrl: 'http://edge.test:8080', consumer: 'agency-test', token: 'service-gossip-token',
      callbackSecrets: ['s'.repeat(32)], ringTimeoutSeconds: 45, reconnectWindowMs: 10_000,
    },
  },
} as unknown as AppConfig;

/**
 * The service account's own account ref and secrets under {@link CONFIG}, per carrier that
 * supports the service's account and tenant accounts both. A carrier added with both modes must
 * be added here, or the tests below fail for it.
 */
const SERVICE_ACCOUNT: Record<string, { ref: string; secrets: string[] }> = {
  voicelink: { ref: 'Service-VL-Login', secrets: ['Service-VL-Login', 'service-vl-password'] },
  // The Auth Token is held in a `Secret` (a private field no walk can reach), so only the SID is
  // searched for here; `twilio/twilio-adapter.test.ts` shows the tenant adapter signs and
  // authenticates with the credential's token, never the service's.
  twilio: { ref: TWILIO_SERVICE_SID, secrets: [TWILIO_SERVICE_SID] },
};

/**
 * A well-formed value per field for a carrier whose spec and adapter check shapes; any other
 * carrier's fields all take one plain token ({@link credentialFor}).
 */
const CREDENTIAL_VALUES: Record<string, Record<string, string>> = {
  twilio: { account_sid: `AC${'7c'.repeat(16)}`, auth_token: 'b2'.repeat(16) },
};

/** Every string reachable from `root` through own properties, Maps, Sets and arrays (cycles cut). */
function reachableStrings(root: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') { out.push(v); return; }
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (v instanceof Map) { for (const [k, x] of v) { visit(k); visit(x); } return; }
    if (v instanceof Set || Array.isArray(v)) { for (const x of v) visit(x); return; }
    for (const key of Object.getOwnPropertyNames(v)) visit((v as Record<string, unknown>)[key]);
  };
  visit(root);
  return out;
}

/** A credential for `provider` built from its spec's own fields, every value one plain token. */
function credentialFor(provider: string): ResolvedCredential {
  const spec = findCredentialSpec(provider)!;
  const value = (key: string) => CREDENTIAL_VALUES[provider]?.[key] ?? 'MAABCDEFGHIJKLMNOPQR';
  const publicConfig = Object.fromEntries(spec.fields.filter((f) => !f.secret).map((f) => [f.key, value(f.key)]));
  const secret = Object.fromEntries(spec.fields.filter((f) => f.secret).map((f) => [f.key, value(f.key)]));
  return {
    id: 'cred-1', tenantId: 't1', provider, accountRef: spec.accountRef(publicConfig), publicConfig,
    version: 1, secret: new Secret(secret), previous: [],
  };
}

/** Every member an inbound client serves (`InboundCarrierApi`), listed whole. */
const INBOUND_METHODS = [
  'createInboundApplication', 'getInboundApplication', 'updateInboundApplication', 'deleteInboundApplication',
  'findInboundApplications', 'getNumberApp', 'setNumberApp',
] as const satisfies ReadonlyArray<keyof InboundCarrierApi>;
type UnlistedInboundMethod = Exclude<keyof InboundCarrierApi, (typeof INBOUND_METHODS)[number]>;
const _everyInboundMethodListed: [UnlistedInboundMethod] extends [never] ? true : false = true;
void _everyInboundMethodListed;

describe('carrier conformance: every list equals the catalogue', () => {
  const names = carrierNames();
  const declaring = (mode: 'service' | 'tenant') => sorted(names.filter((n) => findCarrier(n)!.accounts[mode]));

  it('the catalogue is keyed by each carrier’s own name, and every carrier supports at least one mode', () => {
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const c = findCarrier(name)!;
      expect(c.name).toBe(name);
      expect(c.accounts.service || c.accounts.tenant, name).toBe(true);
    }
  });

  it('a carrier module for every catalogue entry, and a catalogue entry for every module', () => {
    expect(sorted(carrierModuleNames())).toEqual(sorted(names));
  });

  it('a service adapter exactly for the carriers declaring a service account', () => {
    expect(sorted(serviceProviderNames())).toEqual(declaring('service'));
  });

  it('a tenant adapter exactly for the carriers declaring tenant accounts', () => {
    expect(sorted(tenantProviderNames())).toEqual(declaring('tenant'));
  });

  it('a credential spec exactly for the carriers declaring tenant accounts', () => {
    expect(sorted(credentialSpecs().map((s) => s.provider))).toEqual(declaring('tenant'));
    for (const name of declaring('tenant')) expect(findCredentialSpec(name)?.provider, name).toBe(name);
  });

  it('a recording entry for each mode a carrier declares, and none for a mode it does not', () => {
    expect(sorted(recordingAccessProviders())).toEqual(sorted(names));
    for (const name of names) {
      expect(recordingAccessModes(name), name).toEqual(findCarrier(name)!.accounts);
    }
    expect(recordingAccessModes('nope')).toEqual({ service: false, tenant: false });
  });

  it('every adapter states the ringing behaviour its catalogue entry declares', () => {
    const built: Array<[string, TelephonyProvider]> = [
      ...serviceProviderNames().map((n): [string, TelephonyProvider] => [n, findServiceAdapterFactory(n)!(CONFIG)]),
      ...tenantProviderNames().map((n): [string, TelephonyProvider] => [n, findTenantAdapterFactory(n)!(credentialFor(n), CONFIG)]),
    ];
    expect(built.length).toBe(serviceProviderNames().length + tenantProviderNames().length);
    for (const [name, adapter] of built) {
      expect(adapter.name, name).toBe(name);
      expect(adapter.capabilities?.cancelRinging, name).toBe(findCarrier(name)!.cancelsRinging);
    }
  });

  it('a carrier module declares limitsInboundCallDuration exactly when its adapters implement limitCallDuration', () => {
    const built: Array<[string, TelephonyProvider]> = [
      ...serviceProviderNames().map((n): [string, TelephonyProvider] => [n, findServiceAdapterFactory(n)!(CONFIG)]),
      ...tenantProviderNames().map((n): [string, TelephonyProvider] => [n, findTenantAdapterFactory(n)!(credentialFor(n), CONFIG)]),
    ];
    for (const [name, adapter] of built) {
      expect(findCarrierModule(name)!.limitsInboundCallDuration === true, name).toBe(typeof adapter.limitCallDuration === 'function');
    }
    // Today: Twilio only (its inbound TwiML cannot bound the call; Plivo's answer does).
    expect(sorted(carrierModuleNames().filter((n) => findCarrierModule(n)!.limitsInboundCallDuration))).toEqual(['twilio']);
  });

  it('a lifecycle that classifies the ring deadline`s carrier state never settles a call the carrier has not ended', () => {
    const classifying = carrierModuleNames().filter((n) => findCarrierModule(n)!.lifecycle?.classifyEndedState);
    // Today: Twilio (docs/twilio.md §2.5) and GosSIP, whose adapter hands on a verdict only for an
    // ended call (docs/gossip.md §5); Plivo and VoiceLink read the bridge's table. That
    // each verdict is the carrier's own terminal classification is its fixture test's to show.
    expect(sorted(classifying)).toEqual(['gossip', 'twilio']);
    for (const name of classifying) {
      const classify = findCarrierModule(name)!.lifecycle!.classifyEndedState!;
      // Still live, not placed yet, or nothing known: the bridge must end and hang it up itself.
      for (const status of ['', 'unknown', 'live', 'queued', 'initiated', 'ringing', 'in-progress', 'exploded']) {
        expect(classify({ status }), `${name}: ${status}`).toBeNull();
        expect(classify({ status, duration: 30 }), `${name}: ${status} with a duration`).toBeNull();
      }
    }
  });

  it('a carrier with both modes reserves its service account`s ref, so no tenant credential can name it (CR3)', () => {
    const both = names.filter((n) => findCarrier(n)!.accounts.service && findCarrier(n)!.accounts.tenant);
    expect(both.length).toBeGreaterThan(0);
    for (const name of both) {
      const spec = findCredentialSpec(name)!;
      const own = SERVICE_ACCOUNT[name];
      expect(own, `${name}: list its service account under SERVICE_ACCOUNT`).toBeDefined();
      expect(typeof spec.reservedAccountRefs, name).toBe('function');
      const telephony = CONFIG.telephony as TelephonyConfig;
      expect(spec.reservedAccountRefs!(telephony), name).toContain(own!.ref);
      // And a tenant's form naming it, in any case, is refused: as reserved, or by the form's own
      // shape (Twilio's SID takes lower-case hex only). The ref as written must parse and be reserved.
      const field = spec.fields.find((f) => !f.secret)!.key;
      expect(accountRefReserved(spec, spec.accountRef(spec.publicSchema.parse({ [field]: own!.ref })), telephony), name).toBe(true);
      for (const typed of [own!.ref, own!.ref.toUpperCase(), ` ${own!.ref.toLowerCase()} `]) {
        const parsed = spec.publicSchema.safeParse({ [field]: typed });
        if (!parsed.success) continue;
        expect(accountRefReserved(spec, spec.accountRef(parsed.data), telephony), `${name}: ${typed}`).toBe(true);
      }
    }
  });

  it('a tenant adapter holds none of the service account`s login: it is built from the credential alone', () => {
    const both = tenantProviderNames().filter((n) => findCarrier(n)!.accounts.service);
    expect(both.length).toBeGreaterThan(0);
    for (const name of both) {
      const own = SERVICE_ACCOUNT[name]!;
      // Positive control: the service adapter does carry them, so the search can see them.
      const service = reachableStrings(findServiceAdapterFactory(name)!(CONFIG));
      for (const secret of own.secrets) expect(service, `${name} service adapter`).toContain(secret);
      const tenant = reachableStrings(findTenantAdapterFactory(name)!(credentialFor(name), CONFIG));
      for (const secret of own.secrets) {
        expect(tenant.some((v) => v.includes(secret)), `${name} tenant adapter holds the service's ${secret}`).toBe(false);
      }
    }
  });

  it('inbound is declared exactly by the carriers in the inbound registry, on tenant accounts, each client serving it', () => {
    const inbound = sorted(names.filter((n) => findCarrier(n)!.inbound));
    expect(sorted(inboundCarrierNames())).toEqual(inbound);
    for (const name of inbound) {
      expect(carrierTakesTenantAccounts(name), name).toBe(true);
      const entry = findInboundCarrier(name)!;
      expect(entry.provider, name).toBe(name);
      const client = entry.client(credentialFor(name), CONFIG) as unknown as Record<string, unknown>;
      for (const method of INBOUND_METHODS) expect(typeof client[method], `${name}.${method}`).toBe('function');
      // Its settings are its own env block's (the webhook base the URLs are built on).
      expect(entry.settings(CONFIG.telephony).webhookBaseUrl, name).toBe(baseFor(name));
      // A connected inbound call is recorded from its bind (docs/inbound.md §5), by the tenant adapter.
      const adapter = findTenantAdapterFactory(name)!(credentialFor(name), CONFIG);
      expect(recordsOnDemand(adapter), name).toBe(true);
    }
  });

  it('every carrier declares machine detection as a boolean (PD6), never by omission', () => {
    for (const name of carrierNames()) {
      expect(typeof findCarrier(name)!.machineDetection, name).toBe('boolean');
    }
  });

  it('predictive is offered exactly on the carriers that can cancel a ringing call (PD3, §4), less those that opt out (GS9)', () => {
    for (const name of carrierNames()) {
      const { cancelsRinging, predictive } = findCarrier(name)!;
      // An opt-out only: it says no for a carrier the rule would offer, and can say nothing else.
      expect([undefined, false], name).toContain(predictive);
      if (predictive === false) expect(cancelsRinging, `${name}: an opt-out the rule already gives`).toBe(true);
      expect(carrierSupportsPredictive(name), name).toBe(cancelsRinging && predictive !== false);
    }
    expect(names.filter((n) => findCarrier(n)!.predictive === false)).toEqual(['gossip']);
  });

  it('a carrier that records nothing says so, gives its adapter no way to, and has every fetch refused (GS11)', async () => {
    const silent = names.filter((n) => !carrierRecordsCalls(n));
    expect(silent).toEqual(['gossip']);
    for (const name of names) expect(carrierRecordsCalls(name), name).toBe(findCarrier(name)!.recording !== false);
    const access = createRecordingAccessResolver({ voicelinkHosts: [], credentials: () => { throw new Error('not asked'); } });
    for (const name of silent) {
      expect(findCarrier(name)!.recordingsArePublic, name).toBe(false);
      expect(findCarrierModule(name)!.recoversMissingRecordings ?? false, name).toBe(false);
      const adapter = findServiceAdapterFactory(name)!(CONFIG);
      expect(recordsOnDemand(adapter), name).toBe(false);
      expect(await adapter.getRecordingUrl('any'), name).toBeNull();
      await expect(access({ provider: name, telephony_credential_id: null, tenant_id: 't1' }), name)
        .rejects.toMatchObject({ reason: 'not_recorded' });
    }
  });

  it('only GosSIP holds a busy trunk`s numbers, charges an unknown dial and pauses on trunk faults (docs/gossip.md §5)', () => {
    for (const says of [carrierHoldsBusyCallerIds, carrierChargesUnknownDials, carrierTrunkFaultsPause]) {
      expect(names.filter((n) => says(n)), says.name).toEqual(['gossip']);
      expect(says('nobody')).toBe(false);
      expect(says(null)).toBe(false);
    }
    expect(names.filter((n) => findCarrierModule(n)!.namedMeansPlaced === true)).toEqual(['gossip']);
  });

  it('caller IDs come from the inventory alone only on a carrier with a service account (GS5)', () => {
    const only = names.filter((n) => carrierCallerIdsFromInventoryOnly(n));
    expect(only).toEqual(['gossip']);
    // The rule is the service account's: a tenant account's numbers always were inventory rows.
    for (const name of only) expect(findCarrier(name)!.accounts.service, name).toBe(true);
  });

  it('a carrier whose media reconnects can be hung up by request, whatever state the call is in (GS14)', () => {
    const reconnecting = names.filter((n) => findCarrierModule(n)!.media.reconnectWindowMs);
    expect(reconnecting).toEqual(['gossip']);
    for (const name of reconnecting) {
      // Closing our socket does not end such a call, so the hang-up must.
      expect(findCarrierModule(name)!.answeredHangup, name).toBe('rest');
      expect(findCarrier(name)!.cancelsRinging, name).toBe(true);
      expect(findCarrierModule(name)!.media.reconnectWindowMs!(CONFIG.telephony as TelephonyConfig), name).toBeGreaterThan(0);
    }
  });

  it('each carrier’s webhook base is its own env block’s', () => {
    for (const name of names) {
      expect(findCarrier(name)!.webhookBaseUrl(CONFIG.telephony as TelephonyConfig), name).toBe(baseFor(name));
    }
  });

  // docs/twilio.md TW3: a carrier whose service account is optional judges it from env. Only a
  // carrier with a service adapter may declare it, and with nothing configured it says not ready
  // (the service account is then neither offered nor dialled), never throwing.
  it('serviceAccountReady is declared only by a carrier with a service adapter, and is false on an empty env', () => {
    const empty = telephonySchema.parse({}) as TelephonyConfig;
    for (const name of names) {
      const descriptor = findCarrier(name)!;
      if (!descriptor.serviceAccountReady) continue;
      expect(descriptor.accounts.service, `${name}: serviceAccountReady without a service account`).toBe(true);
      expect(findServiceAdapterFactory(name), `${name}: serviceAccountReady without a service adapter`).toBeDefined();
      expect(() => descriptor.serviceAccountReady!(empty), name).not.toThrow();
      expect(descriptor.serviceAccountReady(empty), name).toBe(false);
    }
  });
});

/**
 * How to drive one carrier's answering-machine detection (docs/predictive.md stage 8): where its
 * create-call goes in a test, how it reads, which of its fields are the detection, and a
 * machine's and a person's answer callback as its own route parses them. A carrier declaring
 * `machineDetection` must have an entry, and an entry is only for such a carrier.
 */
interface MachineDetectionProbe {
  /** Route the carrier's adapters' REST requests through `fetch` (null restores it). */
  transport(fetch: ((url: string, init: RequestInit) => Promise<{ status: number; text: () => Promise<string> }>) | null): void;
  /** The create-call's answer for `url`, or a 404 for any other request it makes. */
  answer(url: string): { status: number; body: string };
  /** Whether `url` is the create-call. */
  isCreateCall(url: string): boolean;
  /** The detection fields a create-call body sent. */
  detectionFields(init: RequestInit): Record<string, string>;
  /** The answer callback with the carrier's verdict, parsed as its route parses it. */
  answerEvent(machine: boolean): CallEvent;
}

const TWILIO_TEST_CALL_SID = `CA${'3b'.repeat(16)}`;
const MACHINE_DETECTION_PROBES: Record<string, MachineDetectionProbe> = {
  plivo: {
    transport: (f) => setPlivoTransportForTests(f as PlivoFetch | null),
    answer: (url) => (url.endsWith('/Call/')
      ? { status: 201, body: JSON.stringify({ request_uuid: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4' }) }
      : { status: 404, body: '' }),
    isCreateCall: (url) => url.endsWith('/Call/'),
    detectionFields: (init) => Object.fromEntries(Object.entries(JSON.parse(String(init.body)) as Record<string, unknown>)
      .filter(([k]) => k.startsWith('machine_detection')).map(([k, v]) => [k, String(v)])),
    answerEvent: (machine) => plivoCallEvent(normalizePlivoCallback('answer', {
      CallUUID: '4f6a2c1e-8b3d-4e5f-9a1b-2c3d4e5f6a7b', CallStatus: 'in-progress', Machine: machine ? 'true' : 'false',
    }), 'call-1')!,
  },
  twilio: {
    transport: (f) => setTwilioTransportForTests(f as TwilioFetch | null),
    answer: (url) => (url.endsWith('/Calls.json')
      ? { status: 201, body: JSON.stringify({ sid: TWILIO_TEST_CALL_SID, status: 'queued' }) }
      : { status: 404, body: '' }),
    isCreateCall: (url) => url.endsWith('/Calls.json'),
    detectionFields: (init) => Object.fromEntries([...new URLSearchParams(String(init.body)).entries()]
      .filter(([k]) => k.startsWith('MachineDetection') || k.startsWith('AsyncAmd'))),
    answerEvent: (machine) => twilioCallEvent(normalizeTwilioCallback('answer', {
      CallSid: TWILIO_TEST_CALL_SID, CallStatus: 'in-progress', AnsweredBy: machine ? 'machine_start' : 'human',
    }), 'call-1')!,
  },
};

describe('carrier conformance: answering-machine detection (docs/predictive.md stage 8)', () => {
  it('a probe exactly for the carriers declaring machineDetection', () => {
    expect(sorted(Object.keys(MACHINE_DETECTION_PROBES)))
      .toEqual(sorted(carrierNames().filter((n) => findCarrier(n)!.machineDetection)));
  });

  const dialFor = (name: string, machineDetection: boolean): OutboundCallRequest => ({
    callId: 'c0ffee00-0000-4000-8000-000000000001',
    to: '+919812345678',
    from: '+918035550100',
    webhookUrl: `${baseFor(name)}/webrtc-answer/c0ffee00-0000-4000-8000-000000000001/answer-tok`,
    statusCallbackUrl: `${baseFor(name)}/webrtc-status/c0ffee00-0000-4000-8000-000000000001/status-tok`,
    maxDuration: 600,
    machineDetection,
  });

  it.each(Object.keys(MACHINE_DETECTION_PROBES))('%s sends detection on a dial that asks, and none on one that does not', async (name) => {
    const probe = MACHINE_DETECTION_PROBES[name]!;
    const sent: RequestInit[] = [];
    probe.transport(async (url, init) => {
      if (probe.isCreateCall(url)) sent.push(init);
      const { status, body } = probe.answer(url);
      return { status, text: async () => body };
    });
    try {
      const adapter = findTenantAdapterFactory(name)!(credentialFor(name), CONFIG);
      await adapter.initiateCall(dialFor(name, true));
      await adapter.initiateCall(dialFor(name, false));
    } finally {
      probe.transport(null);
    }
    expect(sent).toHaveLength(2);
    expect(Object.keys(probe.detectionFields(sent[0]!)).length, name).toBeGreaterThan(0);
    expect(probe.detectionFields(sent[1]!), name).toEqual({});
  });

  it.each(Object.keys(MACHINE_DETECTION_PROBES))('%s: its lifecycle reads a machine\'s answer as one, and a person\'s as none', (name) => {
    const probe = MACHINE_DETECTION_PROBES[name]!;
    const lifecycle = findCarrierModule(name)!.lifecycle!;
    const machine = probe.answerEvent(true);
    const person = probe.answerEvent(false);
    // Both are the carrier's answer: the bridge, which knows whether the call asked, decides.
    expect(machine.eventType).toBe('answer');
    expect(person.eventType).toBe('answer');
    expect(lifecycle.readEvent(machine).answeredByMachine).toBe(true);
    expect(lifecycle.readEvent(person).answeredByMachine ?? false).toBe(false);
  });

  it('a carrier that does not declare it is not probed, and carrierDetectsMachines is false for it', () => {
    for (const name of carrierNames().filter((n) => !findCarrier(n)!.machineDetection)) {
      expect(MACHINE_DETECTION_PROBES[name], name).toBeUndefined();
      expect(carrierDetectsMachines(name), name).toBe(false);
    }
  });
});

describe('carrier conformance: the modes today', () => {
  it('VoiceLink is the service’s account and tenants’ own (CR1), not inbound (CR11), its recordings public', () => {
    expect(findCarrier('voicelink')).toMatchObject({
      accounts: { service: true, tenant: true }, inbound: false, recordingsArePublic: true, cancelsRinging: false,
      machineDetection: false,
    });
    // Its service account is judged as before, by its own env checks at boot (TW3).
    expect(findCarrier('voicelink')!.serviceAccountReady).toBeUndefined();
  });

  it('Plivo is tenant accounts only, inbound, never a public recording', () => {
    expect(findCarrier('plivo')).toMatchObject({
      accounts: { service: false, tenant: true }, inbound: true, recordingsArePublic: false, cancelsRinging: true,
      // Synchronous detection on its create-call, the verdict on the answer callback (stage 8).
      machineDetection: true,
    });
  });

  it('Twilio is the service’s account and tenants’ own (TW1), inbound on tenant accounts (TW19), never a public recording (TW13)', () => {
    expect(findCarrier('twilio')).toMatchObject({
      accounts: { service: true, tenant: true }, inbound: true, recordingsArePublic: false, cancelsRinging: true,
      // Synchronous detection on its create-call, the verdict as `AnsweredBy` (TW11 amended, stage 8).
      machineDetection: true,
    });
    // Its service account is optional (TW3): judged from env, ready only with both halves.
    const ready = findCarrier('twilio')!.serviceAccountReady!;
    expect(ready(CONFIG.telephony as TelephonyConfig)).toBe(true);
    const half = { ...CONFIG.telephony, twilio: { ...(CONFIG.telephony as TelephonyConfig).twilio, authToken: '' } } as TelephonyConfig;
    expect(ready(half)).toBe(false);
    // A tenant account needs nothing more from env: the API host is a constant (TW5).
    expect(findCarrier('twilio')!.tenantAccountsReady).toBeUndefined();
  });

  it('GosSIP is the service’s account only (GS1), outbound only (GS2), with no recording and no predictive', () => {
    expect(findCarrier('gossip')).toMatchObject({
      accounts: { service: true, tenant: false }, inbound: false, recordingsArePublic: false, cancelsRinging: true,
      machineDetection: false, predictive: false, recording: false, callerIdsFromInventoryOnly: true, numbersNeedTrunk: true,
    });
    const ready = findCarrier('gossip')!.serviceAccountReady!;
    expect(ready(CONFIG.telephony as TelephonyConfig)).toBe(true);
  });

  it('the other three declare none of the opt-outs', () => {
    for (const name of ['voicelink', 'plivo', 'twilio']) {
      const c = findCarrier(name)!;
      expect([c.predictive, c.recording, c.callerIdsFromInventoryOnly, c.numbersNeedTrunk], name).toEqual([undefined, undefined, undefined, undefined]);
      const m = findCarrierModule(name)!;
      expect([m.mediaUpgrade, m.tellsUnheardAnswers, m.media.readInbound, m.media.reconnectWindowMs], name).toEqual([undefined, undefined, undefined, undefined]);
    }
  });
});

describe('carrier catalogue: the mode helpers', () => {
  it.each([
    ['voicelink', { service: true, tenant: true, inbound: false, predictive: false, machines: false }],
    ['plivo', { service: false, tenant: true, inbound: true, predictive: true, machines: true }],
    // Twilio can cancel a ringing call (TW10), so the capability rule offers it predictive too (PR2).
    ['twilio', { service: true, tenant: true, inbound: true, predictive: true, machines: true }],
    // GosSIP can cancel one too, and opts out of predictive (GS9).
    ['gossip', { service: true, tenant: false, inbound: false, predictive: false, machines: false }],
  ] as const)('%s reads its own entry', (name, want) => {
    expect(carrierHasServiceAccount(name)).toBe(want.service);
    expect(carrierTakesTenantAccounts(name)).toBe(want.tenant);
    expect(carrierSupportsInbound(name)).toBe(want.inbound);
    // Predictive wherever a ringing call can be cancelled: Plivo and Twilio (PD3, PR2, PR3); machine
    // detection where it is wired (stage 8): Plivo and Twilio, not VoiceLink (PD6).
    expect(carrierSupportsPredictive(name)).toBe(want.predictive);
    expect(carrierDetectsMachines(name)).toBe(want.machines);
  });

  it('a row’s account mode: a null credential needs a service account, a set one tenant accounts', () => {
    expect(carrierAccountModeAllowed('voicelink', null)).toBe(true);
    expect(carrierAccountModeAllowed('voicelink', 'cred-1')).toBe(true);
    expect(carrierAccountModeAllowed('plivo', null)).toBe(false);
    expect(carrierAccountModeAllowed('plivo', 'cred-1')).toBe(true);
    expect(carrierAccountModeAllowed('twilio', null)).toBe(true);
    expect(carrierAccountModeAllowed('twilio', 'cred-1')).toBe(true);
    expect(carrierAccountModeAllowed('gossip', null)).toBe(true);
    expect(carrierAccountModeAllowed('gossip', 'cred-1')).toBe(false);
  });

  it.each(['nope', '', 'Plivo', 'VOICELINK', 'Twilio', '__proto__', 'constructor', null, undefined])(
    'a name no carrier answers to (%j) is false everywhere', (name) => {
      expect(findCarrier(name)).toBeUndefined();
      expect(carrierHasServiceAccount(name)).toBe(false);
      expect(carrierTakesTenantAccounts(name)).toBe(false);
      expect(carrierSupportsInbound(name)).toBe(false);
      expect(carrierCancelsRinging(name)).toBe(false);
      expect(carrierDetectsMachines(name)).toBe(false);
      expect(carrierSupportsPredictive(name)).toBe(false);
      expect(carrierAccountModeAllowed(name, null)).toBe(false);
      expect(carrierAccountModeAllowed(name, 'cred-1')).toBe(false);
    });
});
