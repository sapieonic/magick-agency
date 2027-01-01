import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { AgencyCarrier } from '../../types/agency-campaign';
import { applied, renderPage, staffingHook } from './campaignBuilderFixtures';

/**
 * The builder's carrier choice (decisions B18–B22), at the page level: on Name & number beside
 * the numbers (CS13), shown only when the tenant has more than one carrier account, sent in full
 * (carrier AND credential), the caller IDs filtered by it, locked once the draft exists, and a
 * carrier refusal said in words.
 */

const CRED_A = '11111111-1111-4111-8111-111111111111';

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  useAgencyCarriers: vi.fn(),
  getIngestLimits: vi.fn(),
  createAgencyCampaign: vi.fn(),
  updateAgencyCampaign: vi.fn(),
  applyStaffing: vi.fn(),
  // The account's numbers; a test may drop the service's own to see the default move.
  phoneNumbers: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/GovernanceContext', () => ({
  useGovernance: () => ({ isEnabled: () => true, map: {}, loading: false, refresh: vi.fn() }),
}));
vi.mock('../../hooks/useAgencyCarriers', () => ({ useAgencyCarriers: mocks.useAgencyCarriers }));
const ALL_NUMBERS = [
  {
    phone_number_id: 'pn-1',
    phone_number: '+912200000001',
    provider_name: 'voicelink',
    provider_display_name: 'VoiceLink',
    telephony_credential_id: null,
    label: 'Outbound 1',
    is_default: true,
  },
  {
    phone_number_id: 'pn-2',
    phone_number: '+14155550102',
    provider_name: 'plivo',
    provider_display_name: 'Plivo',
    telephony_credential_id: CRED_A,
    label: 'Own 1',
    is_default: false,
  },
];
vi.mock('../../hooks/usePhoneNumbers', () => ({
  usePhoneNumbers: () => ({
    phoneNumbers: mocks.phoneNumbers,
    loading: false,
    error: null,
    reload: vi.fn(),
    defaultNumber: '+912200000001',
  }),
}));
vi.mock('../../hooks/useCampaignStaffing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useCampaignStaffing')>()),
  useCampaignStaffing: () => staffingHook(mocks.applyStaffing),
}));
vi.mock('../../api/agencyCampaigns', () => ({
  getIngestLimits: mocks.getIngestLimits,
  uploadCustomerFile: vi.fn(),
  analyzeRosterColumns: vi.fn(),
  startRosterIngest: vi.fn(),
  getIngestJob: vi.fn(),
  cancelIngestJob: vi.fn(),
  downloadRejectedRows: vi.fn(),
  downloadSkippedRows: vi.fn(),
  importCheckedFile: vi.fn(),
  transitionAgencyCampaign: vi.fn(),
  createAgencyCampaign: mocks.createAgencyCampaign,
  updateAgencyCampaign: mocks.updateAgencyCampaign,
}));

const SERVICE: AgencyCarrier = { telephony_provider: 'voicelink', telephony_credential_id: null, label: null, status: 'active', supports_predictive: false, supports_machine_detection: false, supports_recording: true };
const OWN_A: AgencyCarrier = { telephony_provider: 'plivo', telephony_credential_id: CRED_A, label: 'Acme main', status: 'active', supports_predictive: true, supports_machine_detection: false, supports_recording: true };

const carrierSelect = () => screen.queryByLabelText(/^Carrier/) as HTMLSelectElement | null;
/** A number's card, matched on its digits whatever the grouping it is shown in. */
const numberBox = (phone: RegExp) =>
  screen.queryByRole('checkbox', { name: (name) => phone.test(name.replace(/[\s-]/g, '')) }) as HTMLInputElement | null;

function save() {
  fireEvent.change(screen.getByLabelText(/Campaign name/), { target: { value: 'Collections' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }));
}

/** Shaped like the `ApiError` the client throws. */
function apiError(statusCode: number, code: string) {
  return Object.assign(new Error('server words'), { statusCode, details: { error: 'Conflict', code, message: 'server words' } });
}

beforeEach(() => {
  mocks.phoneNumbers = ALL_NUMBERS;
  mocks.useTenant.mockReturnValue({ tenantId: 't1', accountId: 'a1' });
  mocks.useAgencyCarriers.mockReturnValue({ carriers: [SERVICE, OWN_A], error: null });
  mocks.getIngestLimits.mockRejectedValue(new Error('not needed here'));
  mocks.createAgencyCampaign.mockResolvedValue({ id: 'camp-1', name: 'Collections', status: 'draft' });
  mocks.updateAgencyCampaign.mockResolvedValue({ id: 'camp-1', name: 'Collections', status: 'draft' });
  mocks.applyStaffing.mockResolvedValue(applied());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the builder’s default carrier', () => {
  it('is the first carrier account with a number available to this account, not the service’s with none', async () => {
    mocks.phoneNumbers = ALL_NUMBERS.filter((n) => n.provider_name !== 'voicelink');
    await renderPage();
    expect(carrierSelect()!.value).toBe(`plivo:${CRED_A}`);
    fireEvent.click(numberBox(/\+14155550102/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      caller_ids: ['+14155550102'], telephony_provider: 'plivo', telephony_credential_id: CRED_A,
    });
  // The first test here also loads New campaign itself: about 5 s run alone, at Vitest’s default.
  }, 30_000);

  it('stays the first listed when it has numbers', async () => {
    await renderPage();
    expect(carrierSelect()!.value).toBe('voicelink:');
  });
});

describe('the builder’s carrier choice', () => {
  it('is not shown with one carrier account, and the campaign takes that one', async () => {
    mocks.useAgencyCarriers.mockReturnValue({ carriers: [SERVICE], error: null });
    await renderPage();
    expect(carrierSelect()).toBeNull();

    fireEvent.click(numberBox(/\+912200000001/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      telephony_provider: 'voicelink',
      telephony_credential_id: null,
    });
  });

  it('sends the single carrier account it has, credential included, when that is a tenant’s own', async () => {
    mocks.useAgencyCarriers.mockReturnValue({ carriers: [OWN_A], error: null });
    await renderPage();
    expect(carrierSelect()).toBeNull();
    // Only that account's numbers are offered.
    expect(numberBox(/\+912200000001/)).toBeNull();

    fireEvent.click(numberBox(/\+14155550102/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      caller_ids: ['+14155550102'],
      telephony_provider: 'plivo',
      telephony_credential_id: CRED_A,
    });
  });

  it('falls back to the service’s own account when the list cannot be read', async () => {
    mocks.useAgencyCarriers.mockReturnValue({ carriers: null, error: 'Could not load the carriers' });
    await renderPage();
    expect(carrierSelect()).toBeNull();
    fireEvent.click(numberBox(/\+912200000001/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      telephony_provider: 'voicelink',
      telephony_credential_id: null,
    });
  });

  it('is shown with more than one, named by alias and label, never a vendor name', async () => {
    await renderPage();
    const select = carrierSelect()!;
    expect(select).toBeTruthy();
    const names = Array.from(select.options).map((o) => o.textContent);
    expect(names).toEqual(['Swar', 'Pravah (Acme main)']);
    expect(document.body.textContent).not.toMatch(/plivo|voicelink/i);
    // The service's own account is the default, and only its numbers are offered.
    expect(numberBox(/\+912200000001/)).toBeTruthy();
    expect(numberBox(/\+14155550102/)).toBeNull();
  });

  it('filters the caller IDs by the chosen account, clears the ones that no longer fit, and sends the choice', async () => {
    await renderPage();
    fireEvent.click(numberBox(/\+912200000001/)!);
    expect(numberBox(/\+912200000001/)!.checked).toBe(true);

    fireEvent.change(carrierSelect()!, { target: { value: `plivo:${CRED_A}` } });

    // The service number is gone from the list AND from the selection.
    expect(numberBox(/\+912200000001/)).toBeNull();
    const own = numberBox(/\+14155550102/)!;
    expect(own.checked).toBe(false);
    await waitFor(() => expect(screen.getByText(/Pick at least one number/)).toBeTruthy());

    fireEvent.click(own);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      caller_ids: ['+14155550102'],
      telephony_provider: 'plivo',
      telephony_credential_id: CRED_A,
    });
  });

  it('says why a create was refused for its carrier account, on the step that has the choice', async () => {
    mocks.createAgencyCampaign.mockRejectedValue(apiError(409, 'telephony_credential_not_active'));
    await renderPage();
    fireEvent.change(carrierSelect()!, { target: { value: `plivo:${CRED_A}` } });
    fireEvent.click(numberBox(/\+14155550102/)!);
    save();
    const alert = await screen.findByTestId('builder-error');
    expect(alert.textContent).toMatch(/carrier account is not active/);
    expect(alert.textContent).toMatch(/Contact support to have it re-enabled/);
    expect(screen.getByTestId('builder-step').getAttribute('data-step')).toBe('basics');
  });

  it('says why a save was refused for its carrier account, and takes the operator back to Name & number', async () => {
    mocks.updateAgencyCampaign.mockRejectedValue(apiError(409, 'telephony_credential_not_found'));
    await renderPage();
    fireEvent.click(numberBox(/\+912200000001/)!);
    fireEvent.change(screen.getByLabelText(/Campaign name/), { target: { value: 'Collections' } });
    fireEvent.click(screen.getByRole('button', { name: 'Agents & timing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }));
    const alert = await screen.findByTestId('builder-error');
    expect(alert.textContent).toMatch(/carrier account no longer exists/);
    expect(screen.getByTestId('builder-step').getAttribute('data-step')).toBe('basics');
  });

  it('is locked once the draft exists, with where to change it', async () => {
    await renderPage();
    fireEvent.click(numberBox(/\+912200000001/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    await waitFor(() => expect(carrierSelect()!.disabled).toBe(true));
    expect(screen.getByText('The draft is saved on this carrier. Change it in the campaign’s settings.')).toBeTruthy();
  });
});

/**
 * A carrier offered both on the service's own account and on a tenant's own (docs/twilio.md TW18,
 * docs/carriers.md CR10), beside the service's usual carrier: Twilio's service account reads as
 * its alias alone, the tenant's as alias and label, and no vendor is named anywhere.
 */
describe('the builder’s carrier choice with one carrier on both account modes (CR10, TW18)', () => {
  const CRED_TW = '55555555-5555-4555-8555-555555555555';
  const TW_SERVICE: AgencyCarrier = { telephony_provider: 'twilio', telephony_credential_id: null, label: null, status: 'active', supports_predictive: true, supports_machine_detection: false, supports_recording: true };
  const TW_OWN: AgencyCarrier = { telephony_provider: 'twilio', telephony_credential_id: CRED_TW, label: 'Acme US line', status: 'active', supports_predictive: true, supports_machine_detection: false, supports_recording: true };
  const TW_NUMBERS = [
    { phone_number_id: 'pn-tw-1', phone_number: '+14155550201', provider_name: 'twilio', provider_display_name: 'Twilio', telephony_credential_id: null, label: 'Service US', is_default: false },
    { phone_number_id: 'pn-tw-2', phone_number: '+14155550202', provider_name: 'twilio', provider_display_name: 'Twilio', telephony_credential_id: CRED_TW, label: 'Own US', is_default: false },
  ];

  beforeEach(() => {
    mocks.phoneNumbers = [...ALL_NUMBERS, ...TW_NUMBERS];
    mocks.useAgencyCarriers.mockReturnValue({ carriers: [SERVICE, TW_SERVICE, OWN_A, TW_OWN], error: null });
  });

  it('names the service’s and the tenant’s account on it apart, by alias alone and by alias and label, never a vendor', async () => {
    await renderPage();
    const select = carrierSelect()!;
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ['voicelink:', 'Swar'],
      ['twilio:', 'Tarang'],
      [`plivo:${CRED_A}`, 'Pravah (Acme main)'],
      [`twilio:${CRED_TW}`, 'Tarang (Acme US line)'],
    ]);
    expect(document.body.textContent).not.toMatch(/twilio|plivo|voicelink/i);
  });

  it('offers each account only its own numbers, and sends a null credential for the service’s', async () => {
    await renderPage();
    fireEvent.change(carrierSelect()!, { target: { value: 'twilio:' } });
    expect(numberBox(/\+14155550202/)).toBeNull();
    expect(numberBox(/\+912200000001/)).toBeNull();
    fireEvent.click(numberBox(/\+14155550201/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      caller_ids: ['+14155550201'], telephony_provider: 'twilio', telephony_credential_id: null,
    });
  });

  it('moving to the tenant’s own account on it drops the service’s number and sends carrier AND credential', async () => {
    await renderPage();
    fireEvent.change(carrierSelect()!, { target: { value: 'twilio:' } });
    fireEvent.click(numberBox(/\+14155550201/)!);
    fireEvent.change(carrierSelect()!, { target: { value: `twilio:${CRED_TW}` } });
    expect(numberBox(/\+14155550201/)).toBeNull();
    const own = numberBox(/\+14155550202/)!;
    expect(own.checked).toBe(false);
    fireEvent.click(own);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      caller_ids: ['+14155550202'], telephony_provider: 'twilio', telephony_credential_id: CRED_TW,
    });
  });
});

describe('the account’s default number (AN8)', () => {
  const withDefault = (phone: string) => ALL_NUMBERS.map((n) => ({ ...n, account_default: n.phone_number === phone }));

  it('is ticked for a new campaign, and sent on the create', async () => {
    mocks.phoneNumbers = withDefault('+912200000001');
    await renderPage();
    await waitFor(() => expect(numberBox(/\+912200000001/)!.checked).toBe(true));
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({ caller_ids: ['+912200000001'] });
  });

  it('stays unticked once the operator unticks it', async () => {
    mocks.phoneNumbers = withDefault('+912200000001');
    await renderPage();
    await waitFor(() => expect(numberBox(/\+912200000001/)!.checked).toBe(true));
    fireEvent.click(numberBox(/\+912200000001/)!);
    await new Promise((r) => setTimeout(r, 20));
    expect(numberBox(/\+912200000001/)!.checked).toBe(false);
  });

  it('is not filled in when it is on another carrier account than the campaign’s (the service’s account never takes a number of the organisation’s own, CR9)', async () => {
    mocks.phoneNumbers = withDefault('+14155550102');
    await renderPage();
    expect(carrierSelect()!.value).toBe('voicelink:');
    await new Promise((r) => setTimeout(r, 20));
    // The default itself is not put in the pool: it is not offered on this carrier account, and
    // not kept as a selected number that is no longer available either.
    expect(numberBox(/\+14155550102/)).toBeNull();
    expect(screen.queryByTestId('caller-id-unavailable')).toBeNull();
    expect(numberBox(/\+912200000001/)!.checked).toBe(false);
    // Nothing is sent for it: once the operator picks a number, only that one goes.
    fireEvent.click(numberBox(/\+912200000001/)!);
    save();
    await waitFor(() => expect(mocks.createAgencyCampaign).toHaveBeenCalled());
    expect(mocks.createAgencyCampaign.mock.calls[0]![0]).toMatchObject({
      caller_ids: ['+912200000001'], telephony_provider: 'voicelink', telephony_credential_id: null,
    });
  });

  it('is filled in once the campaign is on the default’s own carrier account', async () => {
    mocks.phoneNumbers = withDefault('+14155550102');
    await renderPage();
    fireEvent.change(carrierSelect()!, { target: { value: `plivo:${CRED_A}` } });
    await waitFor(() => expect(numberBox(/\+14155550102/)!.checked).toBe(true));
  });

  it('is not a change of the operator’s: no leave guard for it', async () => {
    mocks.phoneNumbers = withDefault('+912200000001');
    await renderPage();
    await waitFor(() => expect(numberBox(/\+912200000001/)!.checked).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Jump' }));
    expect(screen.getByText('Campaigns list')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves the numbers empty, as before, when the account has no default (the organisation’s does not count)', async () => {
    mocks.phoneNumbers = ALL_NUMBERS.map((n) => ({ ...n, account_default: false }));
    await renderPage();
    await new Promise((r) => setTimeout(r, 20));
    expect(numberBox(/\+912200000001/)!.checked).toBe(false);
  });
});
