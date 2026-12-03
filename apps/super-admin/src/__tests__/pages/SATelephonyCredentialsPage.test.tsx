import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { TelephonyCredential } from '@magick-agency/contracts/api/platform/super-admin-telephony-credentials';

const mocks = vi.hoisted(() => ({
  listTelephonyCredentials: vi.fn(),
  // The page reads the list with the live calls each capped credential counts (CR13): the
  // rows come from `listTelephonyCredentials` above, so every test sets those as before.
  listTelephonyCredentialsWithUsage: vi.fn(),
  inUse: {} as Record<string, number>,
  setTelephonyCredentialConcurrency: vi.fn(),
  listTelephonyCredentialProviders: vi.fn(),
  getTelephonyCredential: vi.fn(),
  createTelephonyCredential: vi.fn(),
  renameTelephonyCredential: vi.fn(),
  rotateTelephonyCredentialSecret: vi.fn(),
  verifyTelephonyCredential: vi.fn(),
  disableTelephonyCredential: vi.fn(),
  enableTelephonyCredential: vi.fn(),
  revokeTelephonyCredential: vi.fn(),
  syncTelephonyCredentialNumbers: vi.fn(),
  listTenants: vi.fn(),
  // The expanded row's inbound section (its own suite: CredentialInboundSection.test.tsx).
  getCredentialInbound: vi.fn(),
  enableCredentialInbound: vi.fn(),
  disableCredentialInbound: vi.fn(),
  repointCredentialInbound: vi.fn(),
  checkCredentialInboundHealth: vi.fn(),
}));

vi.mock('../../api/super-admin', () => ({ ...mocks }));

import SATelephonyCredentialsPage from '../../pages/super-admin/SATelephonyCredentialsPage';

const TENANT = { id: '11111111-1111-4111-8111-111111111111', name: 'Acme', slug: 'acme' };

function makeCred(over: Partial<TelephonyCredential> = {}): TelephonyCredential {
  return {
    id: 'cred-1', tenant_id: TENANT.id, provider: 'plivo', label: 'Acme main', status: 'active',
    account_ref: 'MAXXXXXXXXXXXXXXXXXX', public_config: { auth_id: 'MAXXXXXXXXXXXXXXXXXX' },
    secret_version: 2, secret_hint: 'ab12', verified_at: '2026-10-10T00:00:00Z', last_error: null, max_concurrent_calls: null,
    created_by: null, updated_by: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-10T00:00:00Z',
    revoked_at: null, shredded_at: null, ...over,
  };
}

/** Numbers synced from the account, inbound taken (docs/carriers.md CR6, CR11). */
const PLIVO = {
  provider: 'plivo', display_name: 'Plivo', number_source: 'sync' as const, supports_inbound: true,
  fields: [
    { key: 'auth_id', label: 'Auth ID', secret: false },
    { key: 'auth_token', label: 'Auth Token', secret: true },
  ],
};
/** Numbers added by hand, no inbound (CR2, CR6, CR11). */
const VOICELINK = {
  provider: 'voicelink', display_name: 'VoiceLink', number_source: 'manual' as const, supports_inbound: false,
  fields: [
    { key: 'username', label: 'Username', secret: false, help: 'The username the tenant signs in with.' },
    { key: 'password', label: 'Password', secret: true },
  ],
};
const VL_CRED = { id: 'cred-vl', provider: 'voicelink', label: 'Acme direct', account_ref: 'acme-direct', public_config: { username: 'acme-direct' } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inUse = {};
  mocks.listTelephonyCredentialsWithUsage.mockImplementation(async (filters: unknown) => ({
    credentials: await mocks.listTelephonyCredentials(filters),
    concurrent_calls_in_use: mocks.inUse,
  }));
  mocks.listTenants.mockResolvedValue({ tenants: [TENANT] });
  mocks.listTelephonyCredentials.mockResolvedValue([makeCred()]);
  mocks.listTelephonyCredentialProviders.mockResolvedValue({
    store_available: true,
    providers: [PLIVO, VOICELINK],
  });
  mocks.getTelephonyCredential.mockResolvedValue({ credential: makeCred(), usage: { campaigns: 1, in_flight_calls: 0 } });
  mocks.createTelephonyCredential.mockResolvedValue(makeCred({ id: 'cred-2' }));
  mocks.rotateTelephonyCredentialSecret.mockResolvedValue(makeCred({ secret_version: 3, secret_hint: 'zz99' }));
  mocks.disableTelephonyCredential.mockResolvedValue(makeCred({ status: 'disabled' }));
  mocks.revokeTelephonyCredential.mockResolvedValue(makeCred({ status: 'revoked', revoked_at: '2026-10-11T00:00:00Z' }));
  mocks.getCredentialInbound.mockResolvedValue({
    inbound: { enabled: false, app_id: null, enabled_at: null, linked_numbers: 0, previous_token_expires_at: null },
    webhook_base_configured: true, numbers: [],
  });
});
afterEach(() => cleanup());

describe('SATelephonyCredentialsPage', () => {
  it('lists credentials with the tenant name and only a four-character hint of the secret', async () => {
    render(<SATelephonyCredentialsPage />);
    expect(await screen.findByText('Acme main')).toBeTruthy();
    expect(await screen.findByText('Acme')).toBeTruthy();
    expect(screen.getByText('••••ab12')).toBeTruthy();
    // PL16: the alias, then the vendor operators need to find the account in its own console.
    expect(screen.getByText('Pravah (Plivo)')).toBeTruthy();
  });

  it('renders the secret field as a password input and sends the provider fields on create', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add credential/i }));

    // Pick the tenant through the combobox.
    const picker = screen.getByLabelText('Tenant');
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'Acme' } });
    fireEvent.click(await screen.findByRole('option', { name: /Acme/ }));

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Acme main' } });
    fireEvent.change(screen.getByLabelText('Auth ID'), { target: { value: 'MAXXXXXXXXXXXXXXXXXX' } });
    const token = screen.getByLabelText('Auth Token') as HTMLInputElement;
    expect(token.type).toBe('password');
    fireEvent.change(token, { target: { value: 'secret-token-value-123' } });
    fireEvent.click(screen.getByRole('button', { name: /verify and save/i }));

    // No cap typed: none is sent (CR13).
    await waitFor(() => expect(mocks.createTelephonyCredential).toHaveBeenCalledWith({
      tenant_id: TENANT.id, provider: 'plivo', label: 'Acme main',
      fields: { auth_id: 'MAXXXXXXXXXXXXXXXXXX', auth_token: 'secret-token-value-123' },
    }));
    // The typed secret is not left on screen.
    await waitFor(() => expect(screen.queryByDisplayValue('secret-token-value-123')).toBeNull());
  });

  it('shows usage only for the row it was fetched for', async () => {
    let answerFirst!: (v: unknown) => void;
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred(), makeCred({ id: 'cred-2', label: 'Acme backup', account_ref: 'MAYYYYYYYYYYYYYYYYYY' })]);
    mocks.getTelephonyCredential
      .mockImplementationOnce(() => new Promise((r) => { answerFirst = r; }))
      .mockResolvedValueOnce({ credential: makeCred({ id: 'cred-2' }), usage: { campaigns: 0, in_flight_calls: 0 } });
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByText('Acme backup'));
    await waitFor(() => expect(mocks.getTelephonyCredential).toHaveBeenCalledTimes(2));
    answerFirst({ credential: makeCred(), usage: { campaigns: 7, in_flight_calls: 0 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('7')).toBeNull();
  });

  it('rotates with only the secret fields and the version the form was opened at', async () => {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /rotate secret/i }));
    expect(screen.queryByLabelText(/Auth ID/)).toBeNull();
    fireEvent.change(screen.getByLabelText('New Auth Token'), { target: { value: 'new-secret-token-456' } });
    fireEvent.click(screen.getByRole('button', { name: /verify and rotate/i }));
    await waitFor(() => expect(mocks.rotateTelephonyCredentialSecret).toHaveBeenCalledWith('cred-1', {
      fields: { auth_token: 'new-secret-token-456' }, expected_version: 2,
    }));
    expect(await screen.findByText('••••zz99')).toBeTruthy();
  });

  it('shows usage on expand and asks before revoking', async () => {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    await waitFor(() => expect(mocks.getTelephonyCredential).toHaveBeenCalledWith('cred-1'));
    fireEvent.click(await screen.findByRole('button', { name: /^revoke$/i }));
    expect(mocks.revokeTelephonyCredential).not.toHaveBeenCalled();
    expect(await screen.findByText(/stops dialling for good/)).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: /^revoke$/i });
    fireEvent.click(buttons[buttons.length - 1]!);
    await waitFor(() => expect(mocks.revokeTelephonyCredential).toHaveBeenCalledWith('cred-1'));
    await waitFor(() => expect(screen.queryByText('Acme main')).toBeNull());
  });

  it('expands a row from its label button, which reports aria-expanded (keyboard reachable)', async () => {
    render(<SATelephonyCredentialsPage />);
    const toggle = await screen.findByRole('button', { name: /acme main/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    // One toggle per activation: the row's own click handler must not undo it.
    expect(mocks.getTelephonyCredential).toHaveBeenCalledTimes(1);
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBeTruthy();
    expect(await screen.findByRole('button', { name: /^revoke$/i })).toBeTruthy();
  });

  it('shows the rows of the latest filter when an earlier load answers last', async () => {
    render(<SATelephonyCredentialsPage />);
    expect(await screen.findByText('Acme main')).toBeTruthy();
    let answerSlow!: (rows: TelephonyCredential[]) => void;
    mocks.listTelephonyCredentials
      .mockImplementationOnce(() => new Promise<TelephonyCredential[]>((r) => { answerSlow = r; }))
      .mockResolvedValueOnce([makeCred({ label: 'Latest filter row' })]);
    const showRevoked = screen.getByRole('checkbox', { name: /show revoked/i });
    fireEvent.click(showRevoked); // load 2: slow
    fireEvent.click(showRevoked); // load 3: answers first
    expect(await screen.findByText('Latest filter row')).toBeTruthy();
    answerSlow([makeCred({ id: 'cred-r', label: 'Superseded row', status: 'revoked' })]);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Superseded row')).toBeNull();
    expect(screen.getByText('Latest filter row')).toBeTruthy();
  });

  it('refuses to add a credential when the server has no keyring', async () => {
    mocks.listTelephonyCredentialProviders.mockResolvedValue({ store_available: false, providers: [] });
    render(<SATelephonyCredentialsPage />);
    expect(await screen.findByText(/no credential keyring/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: /add credential/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Sync numbers', () => {
  /** Shaped like the `SuperAdminApiError` `saFetch` throws. */
  function saError(statusCode: number, code: string, message = 'server words') {
    return Object.assign(new Error(message), { statusCode, details: { error: code, message } });
  }

  async function openRow() {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
  }

  it('syncs an active credential and reads out what changed, reasons included', async () => {
    mocks.syncTelephonyCredentialNumbers.mockResolvedValue({
      credential: makeCred({ verified_at: '2026-10-12T00:00:00Z' }),
      sync: {
        listed: 7,
        added: ['+14155550101', '+14155550102'],
        reactivated: ['+14155550103'],
        taken_over: ['+14155550110'],
        unchanged: ['+14155550104'],
        retired: ['+14155550199'],
        skipped: [
          { number: '14155550105', reason: 'not_voice' }, { number: 'abc', reason: 'invalid_number' },
          { number: '14155550108', reason: 'other_account' },
        ],
        conflicts: [
          { phone_number: '+14155550106', reason: 'registered_elsewhere' },
          { phone_number: '+14155550107', reason: 'deleted' },
        ],
        active_numbers: 4,
        campaigns_holding_retired: [{
          campaign_id: 'camp-1', campaign_name: 'Collections', account_id: 'acct-1', account_name: 'North',
          status: 'running', retired_caller_ids: ['+14155550199'],
        }],
      },
    });
    await openRow();
    fireEvent.click(await screen.findByRole('button', { name: /sync numbers/i }));
    await waitFor(() => expect(mocks.syncTelephonyCredentialNumbers).toHaveBeenCalledWith('cred-1'));

    const result = await screen.findByTestId('sync-result');
    expect(result.textContent).toContain(
      'Synced. 4 active numbers on this account (the carrier listed 7): 2 added, 1 reactivated, 1 taken over, 1 retired, 1 unchanged.',
    );
    // A number moved from a revoked registration of the same account, listed by name.
    expect(result.textContent).toContain('Taken over from a revoked credential of this account+14155550110');
    expect(result.textContent).toContain('+14155550101, +14155550102');
    expect(result.textContent).toContain('+14155550199');
    expect(result.textContent).toContain('14155550105: cannot carry voice calls');
    expect(result.textContent).toContain('abc: not a valid phone number');
    expect(result.textContent).toContain('14155550108: transferred to another account (a subaccount); never taken into this one');
    expect(result.textContent).toContain('+14155550106: already in the inventory on another carrier account');
    expect(result.textContent).toContain('+14155550107: deleted from the inventory; a sync does not bring it back');
    // The campaigns that still name a retired number, so the operator can tell the tenant (PL13).
    const holding = screen.getByTestId('sync-campaigns-holding-retired');
    expect(holding.textContent).toContain('Tell the tenant to replace them');
    expect(holding.textContent).toContain('Collections (North, running): +14155550199');
  });

  it.each([
    ['credential_not_active', 409, /Only an active credential can sync its numbers/],
    ['too_many_numbers', 422, /more numbers than one sync can read, so nothing was changed/],
    ['carrier_rejected', 400, /carrier refused the stored credentials/],
    ['carrier_unreachable', 502, /carrier could not be reached/],
  ])('says what to do when the sync is refused with %s', async (code, status, copy) => {
    mocks.syncTelephonyCredentialNumbers.mockRejectedValue(saError(status, code));
    await openRow();
    fireEvent.click(await screen.findByRole('button', { name: /sync numbers/i }));
    const alert = await screen.findByTestId('sync-error');
    expect(alert.textContent).toMatch(copy);
    expect(screen.queryByTestId('sync-result')).toBeNull();
  });

  it('shows the server’s message for any other refusal', async () => {
    mocks.syncTelephonyCredentialNumbers.mockRejectedValue(saError(503, 'credential_store_unavailable', 'The credential store is unavailable.'));
    await openRow();
    fireEvent.click(await screen.findByRole('button', { name: /sync numbers/i }));
    expect((await screen.findByTestId('sync-error')).textContent).toBe('The credential store is unavailable.');
  });

  it('is offered only on an active credential', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred({ status: 'disabled' })]);
    await openRow();
    expect(await screen.findByRole('button', { name: /verify now/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /sync numbers/i })).toBeNull();
  });
});

describe('what a row offers follows its carrier (docs/carriers.md CR6, CR11)', () => {
  it('a carrier whose numbers are added by hand: no Sync numbers, says where numbers come from, no inbound section', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred(VL_CRED)]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme direct'));
    expect(await screen.findByRole('button', { name: /verify now/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /sync numbers/i })).toBeNull();
    expect(screen.getByTestId('numbers-by-hand').textContent)
      .toBe('Numbers on this carrier are added by hand: Phone numbers, Add number, then pick this account.');
    // CR11: no inbound on this carrier, so the section is not drawn and its state is never asked for.
    expect(screen.queryByText(/Enable inbound/)).toBeNull();
    expect(mocks.getCredentialInbound).not.toHaveBeenCalled();
    // PL16: the alias, then the vendor.
    expect(screen.getByText('Swar (VoiceLink)')).toBeTruthy();
  });

  it('a carrier whose numbers sync: Sync numbers and the inbound section, and no by-hand note', async () => {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    expect(await screen.findByRole('button', { name: /sync numbers/i })).toBeTruthy();
    expect(screen.queryByTestId('numbers-by-hand')).toBeNull();
    await waitFor(() => expect(mocks.getCredentialInbound).toHaveBeenCalledWith('cred-1'));
  });

  it('the confirmations speak of inbound only on a carrier that takes it', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred(VL_CRED)]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme direct'));
    fireEvent.click(await screen.findByRole('button', { name: /^disable$/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/until a supervisor resumes each one\./);
    expect(dialog.textContent).not.toMatch(/inbound/i);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^revoke$/i }));
    expect((await screen.findByRole('dialog')).textContent).toMatch(/must be moved first\.Cancel/);
  });

  it('the create form renders the carrier’s own fields: VoiceLink’s username as text, its password as a password', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add credential/i }));
    const picker = screen.getByLabelText('Tenant');
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'Acme' } });
    fireEvent.click(await screen.findByRole('option', { name: /Acme/ }));
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'voicelink' } });
    expect(screen.queryByLabelText('Auth ID')).toBeNull();
    expect(screen.getByText('The username the tenant signs in with.')).toBeTruthy();
    const username = screen.getByLabelText('Username') as HTMLInputElement;
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    expect(username.type).toBe('text');
    expect(password.type).toBe('password');
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Acme direct' } });
    fireEvent.change(username, { target: { value: 'acme-direct' } });
    fireEvent.change(password, { target: { value: 'pw-123456' } });
    fireEvent.click(screen.getByRole('button', { name: /verify and save/i }));
    await waitFor(() => expect(mocks.createTelephonyCredential).toHaveBeenCalledWith({
      tenant_id: TENANT.id, provider: 'voicelink', label: 'Acme direct',
      fields: { username: 'acme-direct', password: 'pw-123456' },
    }));
  });
});

/**
 * A Twilio-shaped carrier (docs/twilio.md §2.2, TW4, TW19): Account SID public, Auth Token
 * sealed, numbers synced, inbound not yet taken. Nothing on the page reads its name: the form
 * comes from the server's `fields`, Sync from `number_source`, inbound from `supports_inbound`.
 */
describe('a carrier with an Account SID and an Auth Token, numbers synced (TW4, TW15, TW19)', () => {
  const TWILIO = {
    provider: 'twilio', display_name: 'Twilio', number_source: 'sync' as const, supports_inbound: false,
    fields: [
      { key: 'account_sid', label: 'Account SID', secret: false, help: 'Starts with AC. A subaccount’s SID works too.' },
      { key: 'auth_token', label: 'Auth Token', secret: true },
    ],
  };
  const SID = `AC${'0123456789abcdef'.repeat(2)}`;
  const TW_CRED = { id: 'cred-tw', provider: 'twilio', label: 'Acme Twilio', account_ref: SID, public_config: { account_sid: SID } };

  beforeEach(() => {
    mocks.listTelephonyCredentialProviders.mockResolvedValue({ store_available: true, providers: [PLIVO, VOICELINK, TWILIO] });
  });

  it('the create form renders its fields: the Account SID as text with its help, the Auth Token as a password', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add credential/i }));
    const picker = screen.getByLabelText('Tenant');
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'Acme' } });
    fireEvent.click(await screen.findByRole('option', { name: /Acme/ }));
    expect(screen.getByRole('option', { name: 'Tarang (Twilio)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'twilio' } });
    expect(screen.queryByLabelText('Auth ID')).toBeNull();
    expect(screen.getByText('Starts with AC. A subaccount’s SID works too.')).toBeTruthy();
    const sid = screen.getByLabelText('Account SID') as HTMLInputElement;
    const token = screen.getByLabelText('Auth Token') as HTMLInputElement;
    expect(sid.type).toBe('text');
    expect(token.type).toBe('password');
    expect(token.autocomplete).toBe('new-password');
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Acme Twilio' } });
    fireEvent.change(sid, { target: { value: SID } });
    fireEvent.change(token, { target: { value: 'f'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: /verify and save/i }));
    await waitFor(() => expect(mocks.createTelephonyCredential).toHaveBeenCalledWith({
      tenant_id: TENANT.id, provider: 'twilio', label: 'Acme Twilio',
      fields: { account_sid: SID, auth_token: 'f'.repeat(32) },
    }));
    await waitFor(() => expect(screen.queryByDisplayValue('f'.repeat(32))).toBeNull());
  });

  it('a row: named Tarang (Twilio), Sync numbers offered, no by-hand note, and no inbound section while it takes no inbound calls', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred(TW_CRED)]);
    mocks.getTelephonyCredential.mockResolvedValue({ credential: makeCred(TW_CRED), usage: { campaigns: 0, in_flight_calls: 0 } });
    render(<SATelephonyCredentialsPage />);
    expect(await screen.findByText('Tarang (Twilio)')).toBeTruthy();
    fireEvent.click(await screen.findByText('Acme Twilio'));
    expect(await screen.findByRole('button', { name: /sync numbers/i })).toBeTruthy();
    expect(screen.queryByTestId('numbers-by-hand')).toBeNull();
    expect(screen.queryByTestId('credential-inbound')).toBeNull();
    expect(mocks.getCredentialInbound).not.toHaveBeenCalled();
  });

  it('a row: the inbound section once the carrier takes inbound calls', async () => {
    mocks.listTelephonyCredentialProviders.mockResolvedValue({
      store_available: true, providers: [PLIVO, VOICELINK, { ...TWILIO, supports_inbound: true }],
    });
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred(TW_CRED)]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme Twilio'));
    await waitFor(() => expect(mocks.getCredentialInbound).toHaveBeenCalledWith('cred-tw'));
    expect(await screen.findByTestId('credential-inbound')).toBeTruthy();
  });

  it('rotate asks only for a new Auth Token', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred(TW_CRED)]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme Twilio'));
    fireEvent.click(await screen.findByRole('button', { name: /rotate secret/i }));
    expect(screen.queryByLabelText(/Account SID/)).toBeNull();
    fireEvent.change(screen.getByLabelText('New Auth Token'), { target: { value: 'e'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: /verify and rotate/i }));
    await waitFor(() => expect(mocks.rotateTelephonyCredentialSecret).toHaveBeenCalledWith('cred-tw', {
      fields: { auth_token: 'e'.repeat(32) }, expected_version: 2,
    }));
  });
});

describe('what the page says while an action runs, and before one', () => {
  it('Verify says it is verifying and never relabels Sync numbers "Syncing…"', async () => {
    let answer!: (v: TelephonyCredential) => void;
    mocks.verifyTelephonyCredential.mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /verify now/i }));
    expect(await screen.findByRole('button', { name: /verifying…/i })).toBeTruthy();
    const sync = screen.getByRole('button', { name: /sync numbers/i }) as HTMLButtonElement;
    expect(sync.textContent).not.toMatch(/Syncing/);
    // Every action on the row waits while one runs.
    expect(sync.disabled).toBe(true);
    answer(makeCred());
    await waitFor(() => expect(screen.getByRole('button', { name: /verify now/i })).toBeTruthy());
  });

  it('Enable relabels neither Verify nor anything else', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred({ status: 'disabled' })]);
    let answer!: (v: TelephonyCredential) => void;
    mocks.enableTelephonyCredential.mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /^enable$/i }));
    await waitFor(() => expect(mocks.enableTelephonyCredential).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /verify now/i })).toBeTruthy();
    expect(screen.queryByText(/Syncing|Verifying/)).toBeNull();
    answer(makeCred());
  });

  it('the disable confirmation says running campaigns pause and a supervisor resumes them', async () => {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /^disable$/i }));
    expect(await screen.findByText(/Running campaigns on it pause automatically, and stay paused after you enable it again until a supervisor resumes each one\./)).toBeTruthy();
  });

  it('the usage count does not call a draft "dialling"', async () => {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    expect(await screen.findByText('Campaigns using it (not finished)')).toBeTruthy();
    expect(screen.queryByText(/Campaigns dialling/)).toBeNull();
  });

  it('the empty state no longer says the dial path has not shipped', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([]);
    render(<SATelephonyCredentialsPage />);
    expect(await screen.findByText(/Sync its numbers, or add them by hand on Phone numbers where the carrier cannot list them, then the tenant’s campaigns and soft phone can dial on it\./)).toBeTruthy();
    expect(screen.queryByText(/dial path ships/)).toBeNull();
  });

  it('names the carrier as alias (vendor) in the picker; our own placeholder names no vendor (PL16)', async () => {
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add credential/i }));
    expect(screen.getByRole('option', { name: 'Pravah (Plivo)' })).toBeTruthy();
    expect((screen.getByLabelText('Label') as HTMLInputElement).placeholder).toBe('e.g. Acme main account');
  });
});

describe('a carrier account\'s own concurrency cap (CR13)', () => {
  it('shows "No limit of its own", or the calls in use against the cap', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([
      makeCred(), makeCred({ id: 'cred-2', label: 'Acme capped', max_concurrent_calls: 5 }),
      makeCred({ id: 'cred-3', label: 'Acme unread', max_concurrent_calls: 4 }),
    ]);
    mocks.inUse = { 'cred-2': 2 };
    render(<SATelephonyCredentialsPage />);
    expect(await screen.findByText('Acme capped')).toBeTruthy();
    expect(screen.getByTestId('concurrency-cred-1').textContent).toBe('No limit of its own');
    expect(screen.getByTestId('concurrency-cred-2').textContent).toBe('2 of 5 in use');
    // The count could not be read: the cap alone.
    expect(screen.getByTestId('concurrency-cred-3').textContent).toBe('Up to 4');
  });

  async function fillCreate(limit: string) {
    mocks.listTelephonyCredentials.mockResolvedValue([]);
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add credential/i }));
    const picker = screen.getByLabelText('Tenant');
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'Acme' } });
    fireEvent.click(await screen.findByRole('option', { name: /Acme/ }));
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Acme main' } });
    fireEvent.change(screen.getByLabelText('Auth ID'), { target: { value: 'MAXXXXXXXXXXXXXXXXXX' } });
    fireEvent.change(screen.getByLabelText('Auth Token'), { target: { value: 'secret-token-value-123' } });
    fireEvent.change(screen.getByLabelText('Concurrent calls (optional)'), { target: { value: limit } });
    fireEvent.click(screen.getByRole('button', { name: /verify and save/i }));
  }

  it('create sends the cap typed, and explains what it caps', async () => {
    await fillCreate('3');
    await waitFor(() => expect(mocks.createTelephonyCredential).toHaveBeenCalledWith(expect.objectContaining({ max_concurrent_calls: 3 })));
  });

  it('create refuses a cap that is not a whole number from 1 to 1,000, without sending', async () => {
    await fillCreate('0');
    expect(await screen.findByText(/Enter a number from 1 to 1,000/)).toBeTruthy();
    expect(screen.getAllByText(/across all of the tenant’s accounts/).length).toBeGreaterThan(0);
    expect(mocks.createTelephonyCredential).not.toHaveBeenCalled();
  });

  it('"Set limit" sets the cap and updates the row', async () => {
    mocks.setTelephonyCredentialConcurrency.mockResolvedValue(makeCred({ max_concurrent_calls: 4 }));
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /set limit/i }));
    expect(screen.getByText(/Lowering it does not end calls in progress/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Concurrent calls'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mocks.setTelephonyCredentialConcurrency).toHaveBeenCalledWith('cred-1', { max_concurrent_calls: 4 }));
    await waitFor(() => expect(screen.getByTestId('concurrency-cred-1').textContent).toBe('Up to 4'));
  });

  it('"Set limit" with the field emptied clears the cap', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred({ max_concurrent_calls: 2 })]);
    mocks.setTelephonyCredentialConcurrency.mockResolvedValue(makeCred());
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /set limit/i }));
    const field = screen.getByLabelText('Concurrent calls') as HTMLInputElement;
    expect(field.value).toBe('2');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mocks.setTelephonyCredentialConcurrency).toHaveBeenCalledWith('cred-1', { max_concurrent_calls: null }));
  });

  it('"Set limit" shows the server\'s refusal and keeps the dialog open', async () => {
    mocks.setTelephonyCredentialConcurrency.mockRejectedValue(new Error('A revoked credential cannot be changed'));
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    fireEvent.click(await screen.findByRole('button', { name: /set limit/i }));
    fireEvent.change(screen.getByLabelText('Concurrent calls'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    expect(await screen.findByText('A revoked credential cannot be changed')).toBeTruthy();
  });

  it('the expanded row shows the live calls the detail read', async () => {
    mocks.listTelephonyCredentials.mockResolvedValue([makeCred({ max_concurrent_calls: 3 })]);
    mocks.getTelephonyCredential.mockResolvedValue({
      credential: makeCred({ max_concurrent_calls: 3 }), usage: { campaigns: 1, in_flight_calls: 1, concurrent_calls_in_use: 1 },
    });
    render(<SATelephonyCredentialsPage />);
    fireEvent.click(await screen.findByText('Acme main'));
    expect(await screen.findByText('1 of 3 in use')).toBeTruthy();
  });
});
