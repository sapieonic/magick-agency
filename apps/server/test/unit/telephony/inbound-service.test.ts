// `TelephonyInboundService` against fakes (the repositories, the carrier, the transaction): the
// rules the integration suite (`test/integration/telephony/plivo-inbound-admin.test.ts`) does not
// reach through the mock carrier — the external fallback URL and its GET method, the health
// check's "stored URLs current", a link to a number already on the Application, which numbers
// the §8.2 cascade releases for each cause, and that the cascade never throws.
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// `quiet`: a made-up carrier on tenant accounts that takes no inbound calls (CR11). Plivo is real.
const carriers = vi.hoisted(() => ({ quiet: { accounts: { service: false, tenant: true }, inbound: false } }));
vi.mock('../../../src/telephony/carrier-catalog.js', async (importOriginal) =>
  (await import('../../helpers/carrier-catalog-double.js')).catalogDouble(await importOriginal(), carriers));

import type { PhoneNumberInboundLinkRecord } from '@magick-agency/db/models/phone-number.model';
import type { TelephonyCredentialInboundRecord } from '@magick-agency/db/models/telephony-credential.model';
import {
  INBOUND_HEALTH_NUMBERS_MAX,
  TelephonyInboundService,
  inboundApplicationName,
  inboundLinkBlocker,
  type InboundCarrierApi,
} from '../../../src/telephony/credentials/inbound-service.js';
import { hashInboundToken } from '../../../src/telephony/plivo/inbound-token.js';
import { splitInboundToken } from '../../../src/telephony/plivo/inbound-urls.js';
import { PlivoApiError } from '../../../src/telephony/plivo/plivo-inbound.wire.js';

const CRED = '0f9c2a4e-6b1d-4c3e-9a8f-1b2c3d4e5f60';
const TENANT = '11111111-1111-4111-8111-111111111111';
const BASE = 'https://agency.example.com/api/v1/webhooks/plivo';
const EXTERNAL = 'https://static.example.net/plivo/inbound-fallback.xml';
const ACTOR = { adminId: 'admin-1', adminEmail: 'admin@example.com' };

function inboundRecord(over: Partial<TelephonyCredentialInboundRecord> = {}): TelephonyCredentialInboundRecord {
  return {
    credential_id: CRED, tenant_id: TENANT, provider: 'plivo', status: 'active', app_id: null,
    answer_url: null, hangup_url: null, fallback_answer_url: null, enabled_at: null,
    previous_token_expires_at: null, linked_numbers: 0, ...over,
  };
}

function numberRecord(over: Partial<PhoneNumberInboundLinkRecord> = {}): PhoneNumberInboundLinkRecord {
  return {
    phone_number_id: 'pn-1', phone_number: '+14155550101', status: 'active', provider_name: 'plivo', telephony_credential_id: CRED,
    inbound_linked_at: null, inbound_previous_app_id: null, credential_label: 'Main', credential_status: 'active',
    credential_tenant_id: TENANT, credential_app_id: 'app-1', assigned: true, route_id: null, route_name: null,
    route_account_id: null, ...over,
  };
}

let settings: { webhookBaseUrl: string; inboundFallbackAnswerUrl: string; mediaWorkers: number };
let stored: TelephonyCredentialInboundRecord;
let numbers: PhoneNumberInboundLinkRecord[];
let tokens: Set<string>;
let carrier: { [K in keyof InboundCarrierApi]: ReturnType<typeof vi.fn> };
let audit: ReturnType<typeof vi.fn<(entry: { action: string; resource_id?: string; details?: Record<string, unknown> }) => void>>;
let svc: TelephonyInboundService;
let unrouted: { open_count: number; latest_arrived_at: Date | null; latest_from_e164: string | null };
let unroutedAsked: Array<[string, string]>;

beforeEach(() => {
  settings = { webhookBaseUrl: BASE, inboundFallbackAnswerUrl: '', mediaWorkers: 0 };
  unrouted = { open_count: 0, latest_arrived_at: null, latest_from_e164: null };
  stored = inboundRecord();
  numbers = [];
  unroutedAsked = [];
  tokens = new Set();
  audit = vi.fn();
  carrier = {
    createInboundApplication: vi.fn().mockResolvedValue('app-1'),
    getInboundApplication: vi.fn(),
    updateInboundApplication: vi.fn().mockResolvedValue('updated'),
    deleteInboundApplication: vi.fn().mockResolvedValue('deleted'),
    findInboundApplications: vi.fn().mockResolvedValue([]),
    getNumberApp: vi.fn().mockResolvedValue({ appId: null }),
    setNumberApp: vi.fn().mockResolvedValue('updated'),
  };
  svc = new TelephonyInboundService({
    credentials: { resolve: vi.fn().mockResolvedValue({ id: CRED }) } as never,
    repo: {
      findById: vi.fn(),
      findInbound: vi.fn(async () => stored),
      lockInbound: vi.fn(async () => stored),
      enableInbound: vi.fn(async (_id, input: { appId: string; answerUrl: string; hangupUrl: string; fallbackAnswerUrl: string; tokenHash: string }) => {
        tokens.add(input.tokenHash);
        stored = inboundRecord({ app_id: input.appId, answer_url: input.answerUrl, hangup_url: input.hangupUrl, fallback_answer_url: input.fallbackAnswerUrl, enabled_at: new Date() });
        return stored;
      }),
      repointInbound: vi.fn(),
      disableInbound: vi.fn(),
      inboundTokenMatches: vi.fn(async (_id: string, hash: string) => tokens.has(hash)),
    } as never,
    numbers: {
      findInboundLink: vi.fn(async (id: string) => numbers.find((n) => n.phone_number_id === id) ?? null),
      findUnroutedMissed: vi.fn(async (tenantId: string, id: string) => { unroutedAsked.push([tenantId, id]); return unrouted; }),
      listInboundForCredential: vi.fn(async () => numbers),
      linkInbound: vi.fn(async (input: { phoneNumberId: string; previousAppId: string | null }) => {
        const n = numbers.find((x) => x.phone_number_id === input.phoneNumberId)!;
        n.inbound_linked_at = new Date();
        n.inbound_previous_app_id = input.previousAppId;
        return { id: n.phone_number_id };
      }),
      clearInboundLink: vi.fn(async (id: string) => {
        const n = numbers.find((x) => x.phone_number_id === id);
        if (!n?.inbound_linked_at) return null;
        const was = { phone_number_id: id, phone_number: n.phone_number, status: n.status, telephony_credential_id: CRED, inbound_linked_at: n.inbound_linked_at, inbound_previous_app_id: n.inbound_previous_app_id };
        n.inbound_linked_at = null;
        n.inbound_previous_app_id = null;
        return was;
      }),
    } as never,
    routes: { detachNumberEverywhere: vi.fn().mockResolvedValue(null) } as never,
    calls: { anyLiveArrivedBefore: vi.fn().mockResolvedValue(false) },
    carrierFor: () => carrier as unknown as InboundCarrierApi,
    settings: () => settings,
    audit,
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }) } as never,
  });
});

type Deps = ConstructorParameters<typeof TelephonyInboundService>[0];
const depsOf = (s: TelephonyInboundService): Deps => (s as unknown as { deps: Deps }).deps;

/** The service on a pool whose statements are recorded: where each transaction begins and commits. */
function withRecordedPool() {
  const query = vi.fn(async (_sql: string) => ({ rows: [] }));
  const s = new TelephonyInboundService({ ...depsOf(svc), pool: { connect: async () => ({ query, release: () => undefined }) } as never });
  return { s, query };
}

/** The call orders of the recorded statements starting with `word` (`BEGIN`, `COMMIT`). */
const orderOf = (query: ReturnType<typeof vi.fn>, word: string): number[] =>
  query.mock.calls.flatMap(([sql], i) => (String(sql).startsWith(word) ? [query.mock.invocationCallOrder[i]!] : []));

describe('TelephonyInboundService', () => {
  it('names the Application after the credential (how an orphan is found again)', () => {
    expect(inboundApplicationName(CRED)).toBe(`inbound-${CRED}`);
  });

  it('gives an operator-hosted fallback answer URL, fetched with GET, when one is configured; our own route, POSTed, otherwise', async () => {
    settings.inboundFallbackAnswerUrl = EXTERNAL;
    expect((await svc.enable(CRED, ACTOR)).ok).toBe(true);
    const urls = carrier.createInboundApplication.mock.calls[0]![1];
    expect(urls).toEqual({
      answerUrl: `${BASE}/inbound-answer/${CRED}`, hangupUrl: `${BASE}/inbound-status/${CRED}`,
      fallbackAnswerUrl: EXTERNAL, fallbackMethod: 'GET',
    });
    expect(stored.fallback_answer_url).toBe(EXTERNAL);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'telephony_credential.inbound_enabled', details: expect.objectContaining({ fallback: 'external' }) }));
  });

  it('health compares address, method and token; the fallback`s method follows whose it is; "stored URLs current" follows env', async () => {
    settings.inboundFallbackAnswerUrl = EXTERNAL;
    await svc.enable(CRED, ACTOR);
    const [, urls, token] = carrier.createInboundApplication.mock.calls[0]!;
    const live = {
      appId: 'app-1', appName: inboundApplicationName(CRED),
      answerUrl: `${urls.answerUrl}?token=${token}`, answerMethod: 'POST',
      hangupUrl: `${urls.hangupUrl}?token=${token}`, hangupMethod: 'POST',
      fallbackAnswerUrl: EXTERNAL, fallbackMethod: 'GET',
    };
    carrier.getInboundApplication.mockResolvedValue(live);
    const check = async () => { const r = await svc.health(CRED); if (!r.ok) throw new Error(r.code); return r.value.health; };
    expect(await check()).toMatchObject({ health: 'ok', mismatched: [], stored_urls_current: true });

    carrier.getInboundApplication.mockResolvedValue({ ...live, hangupMethod: 'GET', fallbackMethod: 'POST' });
    expect(await check()).toMatchObject({ health: 'url_mismatch', mismatched: ['hangup_url', 'fallback_answer_url'] });
    carrier.getInboundApplication.mockResolvedValue({ ...live, answerUrl: urls.answerUrl });
    expect((await check()).mismatched).toEqual(['answer_url']); // no token at all

    // The deployment moved: the Application still matches what is stored, but a Re-point is due.
    carrier.getInboundApplication.mockResolvedValue(live);
    settings.webhookBaseUrl = 'https://new-host.example.com/api/v1/webhooks/plivo';
    expect(await check()).toMatchObject({ health: 'ok', stored_urls_current: false });
    settings.webhookBaseUrl = '';
    expect((await check()).stored_urls_current).toBe(false);
  });

  it('health: a carrier that refuses the credential is a refusal (rotate it), not "unreachable"', async () => {
    stored = inboundRecord({ app_id: 'app-1', answer_url: 'a', hangup_url: 'h', fallback_answer_url: 'f', enabled_at: new Date() });
    carrier.getInboundApplication.mockRejectedValue(new PlivoApiError('auth_rejected', 'op', 401, 'no'));
    expect(await svc.health(CRED)).toMatchObject({ ok: false, code: 'carrier_rejected' });
    carrier.getInboundApplication.mockRejectedValue(new PlivoApiError('unreachable', 'op', null, 'down'));
    expect(await svc.health(CRED)).toMatchObject({ ok: true, value: { health: { health: 'unreachable' } } });
  });

  it('the carrier\'s read-only answers come before the transaction opens; only the carrier writes run inside it (m5)', async () => {
    const connect = vi.fn(async () => ({ query: async () => ({ rows: [] }), release: () => undefined }));
    const deps = (svc as unknown as { deps: ConstructorParameters<typeof TelephonyInboundService>[0] }).deps;
    const s = new TelephonyInboundService({ ...deps, pool: { connect } as never });
    await s.enable(CRED, ACTOR);
    const opened = connect.mock.invocationCallOrder[0]!;
    expect(carrier.findInboundApplications.mock.invocationCallOrder[0]!).toBeLessThan(opened);
    expect(carrier.createInboundApplication.mock.invocationCallOrder[0]!).toBeGreaterThan(opened);

    numbers = [numberRecord()];
    await s.link('pn-1', ACTOR);
    const linkOpened = connect.mock.invocationCallOrder[1]!;
    expect(carrier.getNumberApp.mock.invocationCallOrder[0]!).toBeLessThan(linkOpened);
    expect(carrier.setNumberApp.mock.invocationCallOrder[0]!).toBeGreaterThan(linkOpened);
  });

  it('Re-point asks whether a call from before the last Re-point is live only while the previous token is in its grace', async () => {
    const deps = (svc as unknown as { deps: ConstructorParameters<typeof TelephonyInboundService>[0] }).deps;
    const anyLiveArrivedBefore = vi.fn().mockResolvedValue(true);
    const s = new TelephonyInboundService({ ...deps, calls: { anyLiveArrivedBefore } });
    stored = inboundRecord({ app_id: 'app-1', previous_token_expires_at: null });
    (deps.repo.repointInbound as ReturnType<typeof vi.fn>).mockResolvedValue(stored);
    expect((await s.repoint(CRED, ACTOR)).ok).toBe(true);
    expect(anyLiveArrivedBefore).not.toHaveBeenCalled();
    const expires = new Date(Date.now() + 3_600_000);
    stored = inboundRecord({ app_id: 'app-1', previous_token_expires_at: expires });
    expect(await s.repoint(CRED, ACTOR)).toMatchObject({ ok: false, code: 'inbound_previous_token_in_use' });
    // The last Re-point was the grace before the expiry.
    expect(anyLiveArrivedBefore).toHaveBeenCalledWith(CRED, new Date(expires.getTime() - 24 * 3600 * 1000), expect.anything());
    expect(carrier.updateInboundApplication).toHaveBeenCalledTimes(1);
  });

  it('Link refuses a number the carrier says is on a SIP trunk (TW33): nothing stored, nothing posted to the carrier', async () => {
    numbers = [numberRecord({ provider_name: 'twilio' })];
    carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: true });
    const r = await svc.link('pn-1', ACTOR);
    expect(r).toMatchObject({ ok: false, code: 'phone_number_not_linkable', message: expect.stringMatching(/SIP trunk in Twilio\. Linking it would take it off the trunk.*Nothing was changed/) });
    expect(numbers[0]!.inbound_linked_at).toBeNull();
    expect(carrier.setNumberApp).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    // Off the trunk (or a carrier that says nothing of trunks), the same number links.
    carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
    expect((await svc.link('pn-1', ACTOR)).ok).toBe(true);
  });

  it('Link: a number put on a SIP trunk after the read is refused the same way (the carrier wrote nothing: on_trunk)', async () => {
    numbers = [numberRecord({ provider_name: 'twilio' })];
    carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
    carrier.setNumberApp.mockResolvedValue('on_trunk');
    expect(await svc.link('pn-1', ACTOR)).toMatchObject({ ok: false, code: 'phone_number_not_linkable', message: expect.stringMatching(/SIP trunk in Twilio/) });
    expect(audit).not.toHaveBeenCalled();
  });

  describe('Re-point of an Application gone from the account, with a linked number on a SIP trunk now (TW33)', () => {
    let repointInbound: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      stored = inboundRecord({ provider: 'twilio', app_id: 'app-old', answer_url: 'a', hangup_url: 'h', fallback_answer_url: 'f', enabled_at: new Date(), linked_numbers: 2 });
      const deps = (svc as unknown as { deps: ConstructorParameters<typeof TelephonyInboundService>[0] }).deps;
      repointInbound = deps.repo.repointInbound as ReturnType<typeof vi.fn>;
      repointInbound.mockResolvedValue(stored);
      carrier.updateInboundApplication.mockResolvedValue('not_found');
      carrier.createInboundApplication.mockResolvedValue('app-new');
      numbers = [
        numberRecord({ phone_number_id: 'pn-1', phone_number: '+14155550101', provider_name: 'twilio', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-2', phone_number: '+14155550102', provider_name: 'twilio', inbound_linked_at: new Date() }),
      ];
    });

    it('is refused before anything is written, naming the number: moving it would take it off the trunk', async () => {
      carrier.getNumberApp.mockImplementation(async (e164: string) => ({ appId: null, onTrunk: e164 === '+14155550102' }));
      const r = await svc.repoint(CRED, ACTOR);
      expect(r).toMatchObject({
        ok: false, code: 'phone_number_not_linkable',
        message: expect.stringMatching(/^\+14155550102 is linked to inbound but attached to a SIP trunk in Twilio now\. Moving it onto the new inbound app would take it off the trunk\. Nothing was changed\. Unlink it/),
      });
      expect(carrier.findInboundApplications).not.toHaveBeenCalled();
      expect(carrier.createInboundApplication).not.toHaveBeenCalled();
      expect(carrier.setNumberApp).not.toHaveBeenCalled();
      expect(repointInbound).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it('one put on a trunk between the check and its move refuses it too, and the App it made is deleted', async () => {
      carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
      carrier.setNumberApp.mockImplementation(async (e164: string) => (e164 === '+14155550102' ? 'on_trunk' : 'updated'));
      expect(await svc.repoint(CRED, ACTOR)).toMatchObject({ ok: false, code: 'phone_number_not_linkable', message: expect.stringMatching(/^\+14155550102 is linked/) });
      expect(carrier.deleteInboundApplication).toHaveBeenCalledWith('app-new');
      expect(repointInbound).not.toHaveBeenCalled();
    });

    it('off the trunk, every linked number is moved onto the new App (the answer names them)', async () => {
      carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
      const r = await svc.repoint(CRED, ACTOR);
      if (!r.ok) throw new Error(r.code);
      expect(carrier.setNumberApp.mock.calls).toEqual([['+14155550101', 'app-new'], ['+14155550102', 'app-new']]);
      expect(r.value.repoint).toEqual({ recreated: true, numbers_restored: ['+14155550101', '+14155550102'], numbers_on_trunk: [], numbers_not_checked: [] });
    });
  });

  it('Unlink and the cascade of a number on a SIP trunk now: the link is released, the number left on its trunk (skipped_on_trunk, audited)', async () => {
    numbers = [
      numberRecord({ phone_number_id: 'pn-1', provider_name: 'twilio', inbound_linked_at: new Date(), inbound_previous_app_id: 'their-app' }),
      numberRecord({ phone_number_id: 'pn-2', phone_number: '+14155550102', provider_name: 'twilio', inbound_linked_at: new Date(), inbound_previous_app_id: 'their-app', assigned: false }),
    ];
    carrier.setNumberApp.mockResolvedValue('on_trunk');
    expect((await svc.unlink('pn-1', ACTOR)).ok).toBe(true);
    expect(numbers[0]!.inbound_linked_at).toBeNull();
    expect(await svc.reconcileNumber('pn-2', 'unassigned', ACTOR)).toBe(true);
    const released = audit.mock.calls.map(([e]) => e).filter((e) => e.action === 'phone_number.inbound_unlinked');
    expect(released.map((e) => [e.resource_id, e.details?.['carrier'], e.details?.['previous_app_id']])).toEqual([
      ['pn-1', 'skipped_on_trunk', 'their-app'],
      ['pn-2', 'skipped_on_trunk', 'their-app'],
    ]);
  });

  describe('linked numbers whose calls do not reach us: on a SIP trunk, or off the Application', () => {
    const check = async () => { const r = await svc.health(CRED); if (!r.ok) throw new Error(r.code); return r.value.health; };
    beforeEach(() => {
      stored = inboundRecord({ provider: 'twilio', app_id: 'app-1', answer_url: 'a', hangup_url: 'h', fallback_answer_url: 'f', enabled_at: new Date() });
      carrier.getInboundApplication.mockResolvedValue(null);
      numbers = [
        numberRecord({ phone_number_id: 'pn-1', phone_number: '+14155550101', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-2', phone_number: '+14155550102', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-3', phone_number: '+14155550103', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-4', phone_number: '+14155550104', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-5', phone_number: '+14155550105', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-6', phone_number: '+14155550106' }), // not linked
        numberRecord({ phone_number_id: 'pn-7', phone_number: '+14155550107', inbound_linked_at: new Date(), status: 'retired' }),
      ];
      // 101 on ours; 102 on a trunk; 103 on another app; 104 on none (taken off a trunk); 105 gone from the account.
      carrier.getNumberApp.mockImplementation(async (e164: string) => ({
        '+14155550101': { appId: 'app-1', onTrunk: false },
        '+14155550102': { appId: null, onTrunk: true },
        '+14155550103': { appId: 'their-app', onTrunk: false },
        '+14155550104': { appId: null, onTrunk: false },
      } as Record<string, unknown>)[e164] ?? null);
    });

    it('health names each linked, active number on a trunk and each on no app or another one, one read each', async () => {
      expect(await check()).toMatchObject({ health: 'app_missing', numbers_on_trunk: ['+14155550102'], numbers_off_app: ['+14155550103', '+14155550104'] });
      expect(carrier.getNumberApp.mock.calls.map(([e]) => e)).toEqual(['+14155550101', '+14155550102', '+14155550103', '+14155550104', '+14155550105']);
      expect(carrier.setNumberApp).not.toHaveBeenCalled(); // a check writes nothing
    });

    it('on Plivo, whose numbers have no trunk, a number on another Application is off it all the same', async () => {
      stored = { ...stored, provider: 'plivo' };
      carrier.getNumberApp.mockImplementation(async (e164: string) => ({ appId: e164 === '+14155550103' ? 'their-app' : 'app-1' }));
      expect(await check()).toMatchObject({ numbers_on_trunk: [], numbers_off_app: ['+14155550103'] });
    });

    it('the carrier failing on the numbers claims none (the Application`s verdict stands); unreachable on the Application asks no number', async () => {
      carrier.getNumberApp.mockRejectedValueOnce(new PlivoApiError('unreachable', 'op', null, 'down'));
      expect(await check()).toMatchObject({ health: 'app_missing', numbers_on_trunk: [], numbers_off_app: [] });
      carrier.getNumberApp.mockClear();
      carrier.getInboundApplication.mockRejectedValue(new PlivoApiError('unreachable', 'op', null, 'down'));
      expect(await check()).toMatchObject({ health: 'unreachable', numbers_on_trunk: [], numbers_off_app: [] });
      expect(carrier.getNumberApp).not.toHaveBeenCalled();
    });

    it('nothing linked: nothing asked; past the bound, only the first numbers are read', async () => {
      numbers = [];
      expect(await check()).toMatchObject({ numbers_on_trunk: [], numbers_off_app: [] });
      expect(carrier.getNumberApp).not.toHaveBeenCalled();
      numbers = Array.from({ length: INBOUND_HEALTH_NUMBERS_MAX + 3 }, (_, i) =>
        numberRecord({ phone_number_id: `pn-${i}`, phone_number: `+1415555${String(1000 + i)}`, inbound_linked_at: new Date() }));
      carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
      expect((await check()).numbers_off_app).toHaveLength(INBOUND_HEALTH_NUMBERS_MAX);
      expect(carrier.getNumberApp).toHaveBeenCalledTimes(INBOUND_HEALTH_NUMBERS_MAX);
    });

    describe('Re-point with its Application still there', () => {
      let repointInbound: ReturnType<typeof vi.fn>;
      beforeEach(() => {
        const deps = (svc as unknown as { deps: ConstructorParameters<typeof TelephonyInboundService>[0] }).deps;
        repointInbound = deps.repo.repointInbound as ReturnType<typeof vi.fn>;
        repointInbound.mockResolvedValue(stored);
      });

      it('puts each linked number off it back on it, leaves one on a trunk alone and skips one gone; the answer and the audit name them', async () => {
        const r = await svc.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        expect(carrier.setNumberApp.mock.calls).toEqual([['+14155550103', 'app-1'], ['+14155550104', 'app-1']]);
        expect(r.value.repoint).toEqual({
          recreated: false, numbers_restored: ['+14155550103', '+14155550104'], numbers_on_trunk: ['+14155550102'], numbers_not_checked: [],
        });
        expect(repointInbound).toHaveBeenCalledTimes(1);
        const row = audit.mock.calls.map(([e]) => e).find((e) => e.action === 'telephony_credential.inbound_repointed')!;
        expect(row.details).toMatchObject({
          app_id: 'app-1', restored_numbers: ['+14155550103', '+14155550104'], numbers_left_on_trunk: ['+14155550102'], numbers_not_checked: [],
        });
        expect(row.details).not.toHaveProperty('replaced_app_id');
      });

      it('one put on a trunk between the read and the write is left there (the carrier wrote nothing)', async () => {
        carrier.setNumberApp.mockImplementation(async (e164: string) => (e164 === '+14155550104' ? 'on_trunk' : 'updated'));
        const r = await svc.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        expect(r.value.repoint).toMatchObject({ numbers_restored: ['+14155550103'], numbers_on_trunk: ['+14155550102', '+14155550104'] });
      });

      it('the carrier failing on a number does not fail the Re-point: that number and the rest are named not checked, nothing more asked', async () => {
        carrier.setNumberApp.mockRejectedValueOnce(new PlivoApiError('unreachable', 'op', null, 'down'));
        const r = await svc.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        expect(r.value.repoint).toEqual({
          recreated: false, numbers_restored: [], numbers_on_trunk: ['+14155550102'], numbers_not_checked: ['+14155550103', '+14155550104', '+14155550105'],
        });
        expect(carrier.getNumberApp).toHaveBeenCalledTimes(3);
        expect(repointInbound).toHaveBeenCalledTimes(1);
      });

      it('every number already on it: nothing written', async () => {
        carrier.getNumberApp.mockResolvedValue({ appId: 'app-1', onTrunk: false });
        const r = await svc.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        expect(carrier.setNumberApp).not.toHaveBeenCalled();
        expect(r.value.repoint.numbers_restored).toEqual([]);
      });

      it('only the Application`s update runs inside the transaction; the walk over the numbers runs after its commit', async () => {
        const { s, query } = withRecordedPool();
        const r = await s.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        const commit = orderOf(query, 'COMMIT')[0]!;
        expect(orderOf(query, 'BEGIN')).toHaveLength(1);
        expect(carrier.updateInboundApplication.mock.invocationCallOrder[0]!).toBeLessThan(commit);
        expect(repointInbound.mock.invocationCallOrder[0]!).toBeLessThan(commit);
        expect(Math.min(...carrier.getNumberApp.mock.invocationCallOrder)).toBeGreaterThan(commit);
        expect(Math.min(...carrier.setNumberApp.mock.invocationCallOrder)).toBeGreaterThan(commit);
        // The audit row is written once the walk is done, and names what it did.
        expect(audit.mock.invocationCallOrder[0]!).toBeGreaterThan(Math.max(...carrier.setNumberApp.mock.invocationCallOrder));
      });

      it('a failure after the commit that is not the carrier`s does not fail the Re-point either: the numbers are named not checked, the audit row is written', async () => {
        carrier.getNumberApp.mockRejectedValueOnce(new TypeError('a bug in the walk'));
        const r = await svc.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        expect(repointInbound).toHaveBeenCalledTimes(1);
        const all = ['+14155550101', '+14155550102', '+14155550103', '+14155550104', '+14155550105'];
        expect(r.value.repoint).toEqual({ recreated: false, numbers_restored: [], numbers_on_trunk: [], numbers_not_checked: all });
        const row = audit.mock.calls.map(([e]) => e).find((e) => e.action === 'telephony_credential.inbound_repointed')!;
        expect(row.details).toMatchObject({ restored_numbers: [], numbers_not_checked: all });
      });

      it('the walk is bounded as the health check is: past the bound, numbers are named not checked and nothing is asked about them', async () => {
        numbers = Array.from({ length: INBOUND_HEALTH_NUMBERS_MAX + 3 }, (_, i) =>
          numberRecord({ phone_number_id: `pn-${i}`, phone_number: `+1415555${String(1000 + i)}`, inbound_linked_at: new Date() }));
        carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
        const r = await svc.repoint(CRED, ACTOR);
        if (!r.ok) throw new Error(r.code);
        expect(carrier.getNumberApp).toHaveBeenCalledTimes(INBOUND_HEALTH_NUMBERS_MAX);
        expect(carrier.setNumberApp).toHaveBeenCalledTimes(INBOUND_HEALTH_NUMBERS_MAX);
        expect(r.value.repoint.numbers_restored).toHaveLength(INBOUND_HEALTH_NUMBERS_MAX);
        expect(r.value.repoint.numbers_not_checked).toEqual(numbers.slice(INBOUND_HEALTH_NUMBERS_MAX).map((n) => n.phone_number));
      });
    });
  });

  describe('Re-point of an Application gone from the account: what runs under the lock', () => {
    let repointInbound: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      stored = inboundRecord({ provider: 'twilio', app_id: 'app-old', answer_url: 'a', hangup_url: 'h', fallback_answer_url: 'f', enabled_at: new Date(), linked_numbers: 2 });
      repointInbound = depsOf(svc).repo.repointInbound as ReturnType<typeof vi.fn>;
      repointInbound.mockResolvedValue(stored);
      carrier.updateInboundApplication.mockResolvedValue('not_found');
      carrier.createInboundApplication.mockResolvedValue('app-new');
      carrier.getNumberApp.mockResolvedValue({ appId: null, onTrunk: false });
      numbers = [
        numberRecord({ phone_number_id: 'pn-1', phone_number: '+14155550101', provider_name: 'twilio', inbound_linked_at: new Date() }),
        numberRecord({ phone_number_id: 'pn-2', phone_number: '+14155550102', provider_name: 'twilio', inbound_linked_at: new Date() }),
      ];
    });

    it('the trunk check and the find-by-name are read between the two locks; the App`s make and the moves run under the second', async () => {
      const { s, query } = withRecordedPool();
      const r = await s.repoint(CRED, ACTOR);
      if (!r.ok) throw new Error(r.code);
      const [begin1, begin2] = orderOf(query, 'BEGIN');
      const [commit1, commit2] = orderOf(query, 'COMMIT');
      // The first transaction: the update the carrier answered "not found", nothing stored.
      expect(carrier.updateInboundApplication.mock.invocationCallOrder[0]!).toBeGreaterThan(begin1!);
      expect(carrier.updateInboundApplication.mock.invocationCallOrder[0]!).toBeLessThan(commit1!);
      for (const order of [...carrier.getNumberApp.mock.invocationCallOrder, ...carrier.findInboundApplications.mock.invocationCallOrder]) {
        expect(order).toBeGreaterThan(commit1!);
        expect(order).toBeLessThan(begin2!);
      }
      for (const order of [...carrier.createInboundApplication.mock.invocationCallOrder, ...carrier.setNumberApp.mock.invocationCallOrder, ...repointInbound.mock.invocationCallOrder]) {
        expect(order).toBeGreaterThan(begin2!);
        expect(order).toBeLessThan(commit2!);
      }
      expect(repointInbound).toHaveBeenCalledTimes(1);
      expect(repointInbound.mock.calls[0]![1]).toMatchObject({ appId: 'app-new' });
      expect(r.value.repoint).toEqual({ recreated: true, numbers_restored: ['+14155550101', '+14155550102'], numbers_on_trunk: [], numbers_not_checked: [] });
    });

    it('another Re-point that made an App between the two locks: refused (version_conflict), this one makes and moves nothing', async () => {
      const lockInbound = depsOf(svc).repo.lockInbound as ReturnType<typeof vi.fn>;
      lockInbound.mockResolvedValueOnce(stored).mockResolvedValueOnce({ ...stored, app_id: 'app-theirs' });
      expect(await svc.repoint(CRED, ACTOR)).toMatchObject({ ok: false, code: 'version_conflict' });
      expect(carrier.createInboundApplication).not.toHaveBeenCalled();
      expect(carrier.setNumberApp).not.toHaveBeenCalled();
      expect(repointInbound).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });
  });

  it('a number already on the Application is linked with no previous app (it cannot be known)', async () => {
    numbers = [numberRecord()];
    carrier.getNumberApp.mockResolvedValue({ appId: 'app-1' });
    expect((await svc.link('pn-1', ACTOR)).ok).toBe(true);
    expect(numbers[0]!.inbound_previous_app_id).toBeNull();
  });

  it.each([
    [{ telephony_credential_id: null }, 'not_synced'],
    [{ status: 'retired' as const }, 'not_active'],
    [{ assigned: false }, 'not_assigned'],
    [{ credential_status: 'disabled' }, 'credential_not_active'],
    [{ credential_app_id: null }, 'inbound_not_enabled'],
    [{}, null],
  ])('a number %o is %s for a link', (over, blocker) => {
    expect(inboundLinkBlocker(numberRecord(over))).toBe(blocker);
  });

  it('the cascade for one number releases it only when it is linked and may no longer be (not active, or not assigned)', async () => {
    numbers = [
      numberRecord({ phone_number_id: 'kept', inbound_linked_at: new Date() }),
      numberRecord({ phone_number_id: 'unassigned', inbound_linked_at: new Date(), assigned: false, inbound_previous_app_id: 'theirs' }),
      numberRecord({ phone_number_id: 'retired', inbound_linked_at: new Date(), status: 'retired' }),
      numberRecord({ phone_number_id: 'never-linked', assigned: false }),
      // A credential the carrier refused keeps its links (§10): only its disable releases them.
      numberRecord({ phone_number_id: 'invalid-credential', inbound_linked_at: new Date(), credential_status: 'invalid' }),
    ];
    expect(await svc.reconcileNumber('kept', 'unassigned', ACTOR)).toBe(false);
    expect(await svc.reconcileNumber('never-linked', 'unassigned', ACTOR)).toBe(false);
    expect(await svc.reconcileNumber('invalid-credential', 'retired', ACTOR)).toBe(false);
    expect(await svc.reconcileNumber('unassigned', 'unassigned', ACTOR)).toBe(true);
    expect(carrier.setNumberApp).toHaveBeenCalledWith('+14155550101', 'theirs');
    carrier.setNumberApp.mockClear();
    expect(await svc.reconcileNumber('retired', 'retired', ACTOR)).toBe(true);
    expect(carrier.setNumberApp).not.toHaveBeenCalled(); // not the account's any more
    expect(audit.mock.calls.map(([e]) => [e.resource_id, e.details!.cause, e.details!.carrier])).toEqual([
      ['unassigned', 'unassigned', 'restored'], ['retired', 'retired', 'skipped_not_active'],
    ]);
  });

  it('the cascade for a credential: after a sync, the retired (as retired_by_sync) and the unassigned (as unassigned); the kept stay', async () => {
    const fresh = () => [
      numberRecord({ phone_number_id: 'kept', inbound_linked_at: new Date() }),
      numberRecord({ phone_number_id: 'gone', inbound_linked_at: new Date(), status: 'retired' }),
      numberRecord({ phone_number_id: 'unassigned', inbound_linked_at: new Date(), assigned: false }),
    ];
    numbers = fresh();
    expect(await svc.reconcileCredential(CRED, ACTOR)).toBe(2);
    expect(audit.mock.calls.map(([e]) => [e.resource_id, e.details!.cause])).toEqual([['gone', 'retired_by_sync'], ['unassigned', 'unassigned']]);
    expect(numbers.find((n) => n.phone_number_id === 'kept')!.inbound_linked_at).not.toBeNull();
  });

  it('the cascade never throws: a failing read or write is logged and counted as not released', async () => {
    numbers = [numberRecord({ inbound_linked_at: new Date(), assigned: false })];
    const failing = new TelephonyInboundService({
      ...(svc as unknown as { deps: ConstructorParameters<typeof TelephonyInboundService>[0] }).deps,
      numbers: { findInboundLink: vi.fn().mockRejectedValue(new Error('db down')), listInboundForCredential: vi.fn().mockRejectedValue(new Error('db down')) } as never,
    });
    await expect(failing.reconcileNumber('pn-1', 'unassigned', ACTOR)).resolves.toBe(false);
    await expect(failing.reconcileCredential(CRED, ACTOR)).resolves.toBe(0);
  });

  it('the token given to the carrier is the one whose hash is stored, and never audited', async () => {
    await svc.enable(CRED, ACTOR);
    const token = carrier.createInboundApplication.mock.calls[0]![2] as string;
    expect(tokens.has(hashInboundToken(token))).toBe(true);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(token);
    expect(splitInboundToken(`${BASE}/inbound-answer/${CRED}?token=${token}`)).toEqual({ stored: `${BASE}/inbound-answer/${CRED}`, token });
  });

  it('the credential state says whether this deployment connects agents: not with media workers on (IB8)', async () => {
    const on = await svc.state(CRED);
    expect(on.ok && on.value.connects_agents).toBe(true);
    settings.mediaWorkers = 2;
    const off = await svc.state(CRED);
    expect(off.ok && off.value.connects_agents).toBe(false);
  });

  it('a synced number carries its open tenant-default Missed rows (its credential`s tenant); one on the service`s account none', async () => {
    numbers = [numberRecord({ inbound_linked_at: new Date(), phone_number_id: 'pn-1' })];
    unrouted = { open_count: 2, latest_arrived_at: new Date('2026-11-08T10:00:00Z'), latest_from_e164: '+447700900123' };
    const r = await svc.numberState('pn-1');
    expect(r.ok && r.value.unrouted_missed).toEqual({ open: 2, latest_at: '2026-11-08T10:00:00.000Z', latest_from: '+447700900123' });
    expect(unroutedAsked).toEqual([[TENANT, 'pn-1']]);

    numbers = [numberRecord({ phone_number_id: 'own', telephony_credential_id: null, credential_tenant_id: null, credential_app_id: null, credential_label: null, credential_status: null, assigned: false })];
    const own = await svc.numberState('own');
    expect(own.ok && own.value.unrouted_missed).toBeNull();
    expect(unroutedAsked).toHaveLength(1);
  });

  it('a carrier without inbound (CR11): every action, Link included, is refused inbound_not_supported and nothing reaches the carrier; the reads still answer', async () => {
    stored = inboundRecord({ provider: 'quiet', app_id: 'app-1' });
    numbers = [
      numberRecord({ phone_number_id: 'pn-q', provider_name: 'quiet' }),
      numberRecord({ phone_number_id: 'pn-ql', provider_name: 'quiet', inbound_linked_at: new Date() }),
    ];
    const results = [
      await svc.enable(CRED, ACTOR), await svc.disable(CRED, ACTOR), await svc.repoint(CRED, ACTOR), await svc.health(CRED),
      await svc.link('pn-q', ACTOR), await svc.unlink('pn-ql', ACTOR),
    ];
    for (const r of results) {
      expect(r).toEqual({
        ok: false, code: 'inbound_not_supported',
        message: 'This carrier does not take inbound calls here, so inbound cannot be set up on it. Nothing was changed.',
      });
    }
    for (const call of Object.values(carrier)) expect(call).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect((await svc.state(CRED)).ok).toBe(true);
    expect((await svc.numberState('pn-q')).ok).toBe(true);
  });

  it('Plivo takes inbound: the same actions reach the carrier (the gate is the catalogue, not the name)', async () => {
    numbers = [numberRecord({ phone_number_id: 'pn-p', provider_name: 'plivo' })];
    expect((await svc.enable(CRED, ACTOR)).ok).toBe(true);
    expect((await svc.link('pn-p', ACTOR)).ok).toBe(true);
    expect(carrier.setNumberApp).toHaveBeenCalled();
  });
});
