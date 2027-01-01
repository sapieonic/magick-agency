// `GET /proxy/agency/carriers` (decisions B18–B22, CR10): the service's own carriers, then the
// tenant's ACTIVE credentials on active carriers that take them, with id, carrier and label
// only. Which kind a carrier is comes from its catalogue entry's account modes, not its name:
// read here from a catalogue double (`test/helpers/carrier-catalog-double.ts`) that pins
// VoiceLink service-only unless a test makes it take both modes. The RBAC floor
// (`agency.campaigns.read`) is pinned by `proxy-agency-campaigns.routes.test.ts`.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CarrierOverride } from '../../../helpers/carrier-catalog-double.js';
import Fastify, { type FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => ({
  providers: vi.fn(),
  credentials: vi.fn(),
  dialReady: vi.fn((_provider: string, _account: 'service' | 'tenant') => true),
  serviceReady: vi.fn((_provider: string) => true),
  numbers: vi.fn(),
  mediaWorkers: 0,
}));

// Whether this server runs media workers (PD5): predictive dials 1:1 on it (docs/predictive.md §3).
vi.mock('../../../../src/config/index.js', () => ({
  config: { processes: { get mediaWorkers() { return mocks.mediaWorkers; } }, telephony: {} },
}));

// Whether a carrier can dial from this server (PL12) is its own module's question
// (`carrier-dial-readiness.test.ts`); here it is scripted.
vi.mock('../../../../src/telephony/carrier-dial-readiness.js', () => ({
  carrierDialReady: mocks.dialReady, serviceAccountDialReady: mocks.serviceReady,
}));

const carriers = vi.hoisted(() => ({} as Record<string, CarrierOverride | undefined>));
vi.mock('../../../../src/telephony/carrier-catalog.js', async (importOriginal) =>
  (await import('../../../helpers/carrier-catalog-double.js')).catalogDouble(await importOriginal(), carriers));

vi.mock('../../../../src/rbac/rbac.middleware.js', () => ({ requirePermission: () => async () => {} }));
vi.mock('../../../../src/db/repositories/telephony-provider.repository.js', () => ({
  telephonyProviderRepository: { findAll: mocks.providers },
}));
vi.mock('@magick-agency/db/repositories/telephony-credential.repository', () => ({
  telephonyCredentialRepository: { list: mocks.credentials },
}));
vi.mock('@magick-agency/db/repositories/tenant-phone-assignment.repository', () => ({
  tenantPhoneAssignmentRepository: { findByTenantId: mocks.numbers },
}));

import { registerCarrierRoutes } from '../../../../src/api/routes/proxy-agency-campaigns/carriers.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

const cred = (o: Record<string, unknown>) => ({
  id: 'c', tenant_id: TENANT, provider: 'plivo', label: 'L', status: 'active', account_ref: 'MAXXXXXXXXXXXXXXXXXX',
  public_config: { auth_id: 'MAXXXXXXXXXXXXXXXXXX' }, secret_hint: '6789', ...o,
});

// Each carrier's real declarations (the conformance test pins them): VoiceLink cannot cancel a
// ringing call or detect machines; Plivo does both (PD3, PR2; stage 8, PR44).
const VOICELINK_CAPS = { supports_predictive: false, supports_machine_detection: false, supports_recording: true };
const PLIVO_CAPS = { supports_predictive: true, supports_machine_detection: true, supports_recording: true };

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.mediaWorkers = 0;
  carriers['voicelink'] = { accounts: { service: true, tenant: false } };
  mocks.dialReady.mockImplementation(() => true);
  mocks.serviceReady.mockImplementation(() => true);
  mocks.numbers.mockResolvedValue([]);
  mocks.providers.mockResolvedValue([{ name: 'plivo', status: 'active' }, { name: 'voicelink', status: 'active' }]);
  mocks.credentials.mockResolvedValue([
    cred({ id: 'cred-1', label: 'Main' }),
    cred({ id: 'cred-2', label: 'Spare', status: 'disabled' }),
    cred({ id: 'cred-3', label: 'Broken', status: 'invalid' }),
    cred({ id: 'cred-4', label: 'Second' }),
  ]);
  app = Fastify();
  app.addHook('onRequest', async (req) => { (req as unknown as { tenantId: string }).tenantId = TENANT; });
  await app.register(registerCarrierRoutes, { prefix: '/proxy/agency' });
  await app.ready();
});

describe('GET /proxy/agency/carriers', () => {
  it('lists the service carrier, then the tenant\'s active credentials; never the account id, config or hint', async () => {
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      carriers: [
        { telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', ...VOICELINK_CAPS },
        { telephony_provider: 'plivo', telephony_credential_id: 'cred-1', label: 'Main', status: 'active', ...PLIVO_CAPS },
        { telephony_provider: 'plivo', telephony_credential_id: 'cred-4', label: 'Second', status: 'active', ...PLIVO_CAPS },
      ],
      media_workers: false,
    });
    expect(mocks.providers).toHaveBeenCalledWith('active');
    // The tenant's own credentials only (the repository filters by tenant; revoked are excluded there).
    expect(mocks.credentials).toHaveBeenCalledWith({ tenantId: TENANT });
    expect(res.body).not.toContain('MAXXXXXXXXXXXXXXXXXX');
    expect(res.body).not.toContain('6789');
  });

  it('a carrier whose provider row is inactive is not listed, nor are credentials on it', async () => {
    mocks.providers.mockResolvedValue([{ name: 'voicelink', status: 'active' }]);
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.json().carriers).toEqual([
      { telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', ...VOICELINK_CAPS },
    ]);
  });

  it('a tenant-account carrier that cannot dial from this server (no webhook base) offers none of its accounts (PL12)', async () => {
    mocks.dialReady.mockImplementation((provider: string) => provider !== 'plivo');
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.json().carriers).toEqual([
      { telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', ...VOICELINK_CAPS },
    ]);
    expect(mocks.dialReady).toHaveBeenCalledWith('plivo', 'tenant');
  });

  it('a service account that cannot dial from this server (optional and not configured, TW3) is not offered; its tenant accounts still are', async () => {
    carriers['voicelink'] = { accounts: { service: true, tenant: true } };
    mocks.serviceReady.mockImplementation((provider: string) => provider !== 'voicelink');
    mocks.credentials.mockResolvedValue([cred({ id: 'vl-1', provider: 'voicelink', label: 'Own line' })]);
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.json().carriers).toEqual([
      { telephony_provider: 'voicelink', telephony_credential_id: 'vl-1', label: 'Own line', status: 'active', ...VOICELINK_CAPS },
    ]);
    expect(mocks.serviceReady).toHaveBeenCalledWith('voicelink');
    // A carrier with no service account is never asked.
    expect(mocks.serviceReady).not.toHaveBeenCalledWith('plivo');
  });

  it('a carrier dialled from our own numbers only (GS5) is offered to a tenant with a number on it, last; nobody else sees it', async () => {
    mocks.providers.mockResolvedValue([{ name: 'gossip', status: 'active' }, { name: 'plivo', status: 'active' }, { name: 'voicelink', status: 'active' }]);
    const listed = async () => ((await app.inject({ method: 'GET', url: '/proxy/agency/carriers' })).json() as { carriers: Array<{ telephony_provider: string }> })
      .carriers.map((c) => c.telephony_provider);
    mocks.numbers.mockResolvedValue([{ provider_name: 'voicelink' }]);
    expect(await listed()).toEqual(['voicelink', 'plivo', 'plivo']);
    mocks.numbers.mockResolvedValue([{ provider_name: 'voicelink' }, { provider_name: 'gossip' }]);
    expect(await listed()).toEqual(['voicelink', 'plivo', 'plivo', 'gossip']);
    expect(mocks.numbers).toHaveBeenCalledWith(TENANT);
  });

  it('the numbers are not read while no such carrier can dial', async () => {
    await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(mocks.numbers).not.toHaveBeenCalled();
  });

  it('a tenant with no credentials sees only the service carrier', async () => {
    mocks.credentials.mockResolvedValue([]);
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.json().carriers).toHaveLength(1);
  });

  it('a carrier with both modes offers its service account AND the tenant`s active credentials on it (CR10)', async () => {
    carriers['voicelink'] = { accounts: { service: true, tenant: true } };
    mocks.credentials.mockResolvedValue([
      cred({ id: 'cred-1', label: 'Main' }),
      cred({ id: 'vl-1', provider: 'voicelink', label: 'Own line' }),
      cred({ id: 'vl-2', provider: 'voicelink', label: 'Old line', status: 'disabled' }),
    ]);
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.json().carriers).toEqual([
      // The service's account carries no label: the console names it by the carrier's alias alone.
      { telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', ...VOICELINK_CAPS },
      { telephony_provider: 'plivo', telephony_credential_id: 'cred-1', label: 'Main', status: 'active', ...PLIVO_CAPS },
      { telephony_provider: 'voicelink', telephony_credential_id: 'vl-1', label: 'Own line', status: 'active', ...VOICELINK_CAPS },
    ]);
    expect(mocks.dialReady).toHaveBeenCalledWith('voicelink', 'tenant');
  });

  it('a service-only carrier offers none of a tenant`s credentials on it (none can be made, but one stored is not offered)', async () => {
    mocks.credentials.mockResolvedValue([cred({ id: 'vl-1', provider: 'voicelink', label: 'Own line' })]);
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers' });
    expect(res.json().carriers).toEqual([
      { telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', ...VOICELINK_CAPS },
    ]);
  });

  it('says what each carrier can do from its declaration, never its name (docs/predictive.md §3)', async () => {
    carriers['voicelink'] = { accounts: { service: true, tenant: false }, cancelsRinging: true, machineDetection: true };
    carriers['plivo'] = { accounts: { service: false, tenant: true }, cancelsRinging: false, machineDetection: false };
    const body = (await app.inject({ method: 'GET', url: '/proxy/agency/carriers' })).json();
    expect(body.carriers.map((c: Record<string, unknown>) => [c['telephony_provider'], c['supports_predictive'], c['supports_machine_detection']]))
      .toEqual([['voicelink', true, true], ['plivo', false, false], ['plivo', false, false]]);
    delete carriers['plivo'];
  });

  it('says GosSIP records none while it has no bucket, and that it can be predictive (docs/gossip.md GS9, GS11)', async () => {
    mocks.numbers.mockResolvedValue([{ provider_name: 'gossip' }]);
    mocks.providers.mockResolvedValue([{ name: 'gossip', status: 'active' }]);
    mocks.credentials.mockResolvedValue([]);
    const body = (await app.inject({ method: 'GET', url: '/proxy/agency/carriers' })).json();
    expect(body.carriers).toEqual([{
      telephony_provider: 'gossip', telephony_credential_id: null, label: null, status: 'active',
      supports_predictive: true, supports_machine_detection: false, supports_recording: false,
    }]);
  });

  it('says whether this server runs media workers (PD5): predictive dials 1:1 on it', async () => {
    mocks.mediaWorkers = 2;
    expect((await app.inject({ method: 'GET', url: '/proxy/agency/carriers' })).json().media_workers).toBe(true);
    mocks.mediaWorkers = 0;
    expect((await app.inject({ method: 'GET', url: '/proxy/agency/carriers' })).json().media_workers).toBe(false);
  });
});
