// The SIP trunks page (docs/gossip.md §3): the list with its status in words, the form, on and off,
// delete and "Send again". The rules are the server's; here: what is sent and what is said.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import type { GossipEdgeStatus, GossipTrunk, GossipTrunksResponse } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';

const mocks = vi.hoisted(() => ({
  listGossipTrunks: vi.fn(),
  createGossipTrunk: vi.fn(),
  updateGossipTrunk: vi.fn(),
  deleteGossipTrunk: vi.fn(),
  sendGossipTrunksAgain: vi.fn(),
  listTenants: vi.fn(),
}));
vi.mock('../../api/super-admin', () => ({ ...mocks }));

import SAGossipTrunksPage from '../../pages/super-admin/SAGossipTrunksPage';
import { edgeProblemText, trunkStatusText } from '../../utils/trunkStatus';

const EDGE: GossipEdgeStatus = { reachable: true, draining: false, contested: false, sync: 'synced', problem: null, last_synced_at: '2026-12-01T09:30:00Z' };
const UP: GossipTrunk['status'] = { sync: 'synced', code: null, field: null, state: 'up', registration: 'registered', active_calls: 3 };

function makeTrunk(over: Partial<GossipTrunk> = {}): GossipTrunk {
  return {
    id: 't-1', tenant_id: null, tenant_name: null, tenant_deleted: false, label: 'Mumbai main', enabled: true,
    settings: {
      host: 'sip.example.com', port: 5060, transport: 'udp', auth: { mode: 'digest', username: 'agency' }, register: { enabled: false },
      number_format: 'e164_plus', country_code: '91', caller_id_header: 'from', allowed_prefixes: ['+91'], max_channels: 30, cps: 2,
      options: { enabled: true, interval_s: 30 },
    },
    password_set: true, number_count: 0, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00.123Z', status: UP, ...over,
  };
}
const answer = (over: Partial<GossipTrunksResponse> = {}): GossipTrunksResponse =>
  ({ configured: true, store_available: true, edge: EDGE, trunks: [makeTrunk()], ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listGossipTrunks.mockResolvedValue(answer());
  mocks.listTenants.mockResolvedValue({ tenants: [{ id: 'tenant-acme', name: 'Acme', slug: 'acme' }] });
  for (const m of [mocks.createGossipTrunk, mocks.updateGossipTrunk]) m.mockResolvedValue(makeTrunk());
  mocks.deleteGossipTrunk.mockResolvedValue(undefined);
});
afterEach(() => cleanup());

async function open(over: Partial<GossipTrunksResponse> = {}) {
  mocks.listGossipTrunks.mockResolvedValue(answer(over));
  render(<SAGossipTrunksPage />);
  await screen.findByRole('heading', { name: /^SIP Trunks/, level: 1 });
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

describe('SAGossipTrunksPage', () => {
  it('lists each trunk with its server, whom it is for, and its status in words', async () => {
    await open({ trunks: [
      makeTrunk({ number_count: 4 }),
      makeTrunk({ id: 't-2', label: 'Acme line', tenant_id: 'tenant-acme', tenant_name: 'Acme', status: { ...UP, sync: 'refused', code: 'invalid_request', field: 'auth.realm', state: null, active_calls: null } }),
    ] });
    const rows = screen.getAllByRole('row');
    expect(rows[1]!.textContent).toContain('sip.example.com:5060');
    expect(rows[1]!.textContent).toContain('All tenants');
    expect(within(rows[1]!).getByText('Working')).toBeTruthy();
    // Its numbers must go first.
    expect((within(rows[1]!).getByRole('button', { name: /delete/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(rows[2]!.textContent).toContain('Only Acme');
    expect(rows[2]!.textContent).toContain('does not accept the realm');
    expect(screen.queryByTestId('edge-problem')).toBeNull();
  });

  it('a trunk reserved for a deleted tenant reads as off, says why, and cannot be turned on', async () => {
    const gone = { tenant_id: 'tenant-acme', tenant_name: 'Acme', tenant_deleted: true };
    const off = { ...UP, sync: 'off' as const, state: null, active_calls: null };
    await open({ trunks: [makeTrunk({ ...gone, status: off, number_count: 2 }), makeTrunk({ ...gone, id: 't-2', label: 'Acme two', status: { ...off, sync: 'pending' } })] });
    const rows = screen.getAllByRole('row');
    expect(rows[1]!.textContent).toContain('Only Acme, deleted');
    expect(within(rows[1]!).getByText('Off')).toBeTruthy();
    expect(rows[1]!.textContent).toContain('Its tenant is deleted, so nobody can call on it. Move or delete its numbers, then delete the trunk.');
    expect(within(rows[1]!).queryByRole('button', { name: /turn/i })).toBeNull();
    expect(within(rows[2]!).getByText('Turning off')).toBeTruthy();
  });

  it('adds a trunk, with the firewall hint in view', async () => {
    await open({ trunks: [] });
    fireEvent.click(screen.getByRole('button', { name: /add trunk/i }));
    expect(screen.getByTestId('firewall-hint').textContent).toMatch(/person must also allow/);
    type('Name', ' Delhi ');
    type('Server', 'sip.delhi.example.com');
    type('Username', 'agency');
    type('Password', 'a pass word ');
    type('Numbers it may call', '+91, +971');
    save();
    await waitFor(() => expect(mocks.createGossipTrunk).toHaveBeenCalledTimes(1));
    expect(mocks.createGossipTrunk).toHaveBeenCalledWith({
      label: 'Delhi', tenant_id: null, enabled: true, password: 'a pass word ',
      settings: {
        host: 'sip.delhi.example.com', port: 5060, transport: 'udp', auth: { mode: 'digest', username: 'agency' }, register: { enabled: false },
        number_format: 'e164_plus', country_code: '91', caller_id_header: 'from', allowed_prefixes: ['+91', '+971'], max_channels: 10, cps: 1,
        options: { enabled: true, interval_s: 30 },
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('status').textContent).toMatch(/firewalls/);
  });

  it('an edit keeps the saved password while its field is empty, and asks again when where or as whom it is used changes', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /edit mumbai main/i }));
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    expect(password.value).toBe('');
    expect(password.required).toBe(false);
    type('Server', 'SIP.example.com');
    expect(password.required).toBe(false);
    type('Server', 'other.example.com');
    expect(password.required).toBe(true);
    expect(screen.getByTestId('password-hint').textContent).toMatch(/enter the password again/);
    type('Server', 'sip.example.com');
    type('Username', 'someone');
    expect(password.required).toBe(true);
    type('Username', 'agency');
    fireEvent.click(screen.getByRole('button', { name: /advanced settings/i }));
    for (const [label, other, back] of [['Port', '5099', '5060'], ['Transport', 'tcp', 'udp'], ['Realm (optional)', 'r', '']] as const) {
      expect(password.required).toBe(false);
      type(label, other);
      expect(password.required, label).toBe(true);
      type(label, back);
    }
    type('Calls at once', '40');
    save();
    await waitFor(() => expect(mocks.updateGossipTrunk).toHaveBeenCalledTimes(1));
    const [id, body] = mocks.updateGossipTrunk.mock.calls[0]!;
    expect(id).toBe('t-1');
    expect(body).toEqual({ label: 'Mumbai main', enabled: true, expected_updated_at: '2026-12-01T00:00:00.123Z', settings: { ...makeTrunk().settings, max_channels: 40 } });
  });

  it('sends no typed password for a trunk that knows us by address', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /edit mumbai main/i }));
    type('Password', 'typed-then-dropped');
    type('How the trunk knows us', 'ip');
    expect(screen.queryByLabelText('Password')).toBeNull();
    save();
    await waitFor(() => expect(mocks.updateGossipTrunk).toHaveBeenCalledTimes(1));
    const body = mocks.updateGossipTrunk.mock.calls[0]![1];
    expect(body).not.toHaveProperty('password');
    expect(body.settings).toMatchObject({ auth: { mode: 'ip' }, register: { enabled: false } });
  });

  it('shows every problem the server names and keeps the form open', async () => {
    await open();
    mocks.updateGossipTrunk.mockRejectedValue(Object.assign(new Error('x'), {
      details: { error: 'invalid_input', message: 'Check the settings.', details: [{ path: ['a'], message: 'First problem.' }, { path: ['b'], message: 'Second problem.' }] },
    }));
    fireEvent.click(screen.getByRole('button', { name: /edit mumbai main/i }));
    save();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('First problem.');
    expect(alert.textContent).toContain('Second problem.');
    // Listed below a long form: focus goes to it, so it is seen and read out.
    expect(document.activeElement).toBe(alert);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('asks before turning a trunk off, and sends its settings as they are', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /turn off mumbai main/i }));
    expect(mocks.updateGossipTrunk).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(mocks.updateGossipTrunk).toHaveBeenCalledWith('t-1', {
      label: 'Mumbai main', enabled: false, settings: makeTrunk().settings, expected_updated_at: '2026-12-01T00:00:00.123Z',
    }));
  });

  it('deletes after a confirmation, and a refusal stays on the page after the list is read again', async () => {
    await open();
    mocks.deleteGossipTrunk.mockRejectedValue(new Error('A number is on this trunk.'));
    fireEvent.click(screen.getByRole('button', { name: /delete mumbai main/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByText('A number is on this trunk.');
    expect(mocks.deleteGossipTrunk).toHaveBeenCalledWith('t-1');
    expect(mocks.listGossipTrunks).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ outcome: 'complete', pushed: 2, problems: 0 }, 'All trunks were sent.'],
    [{ outcome: 'complete', pushed: 1, problems: 1 }, 'Sent. 1 trunk has a problem: see its status below.'],
    [{ outcome: 'running', pushed: 0, problems: 0 }, 'Still sending. Refresh in a little while.'],
    [{ outcome: 'unreachable', pushed: 0, problems: 0 }, 'The trunks could not be sent. They are tried again soon.'],
  ])('"Send again" says how it went: %o', async (result, words) => {
    await open();
    mocks.sendGossipTrunksAgain.mockResolvedValue(result);
    fireEvent.click(screen.getByRole('button', { name: /send again/i }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(words));
  });

  it('not configured: says so and offers no change', async () => {
    await open({ configured: false, edge: null });
    expect(screen.getByTestId('not-configured')).toBeTruthy();
    for (const name of [/add trunk/i, /send again/i, /edit/i, /delete/i, /turn off/i]) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('says that the edge cannot be reached, above the list', async () => {
    await open({ edge: { ...EDGE, reachable: false, sync: 'failing', problem: 'unreachable' } });
    expect(screen.getByTestId('edge-problem').textContent).toMatch(/cannot be reached/);
    expect(screen.getByText('Mumbai main')).toBeTruthy();
  });
});

describe('the status in words', () => {
  const of = (status: Partial<GossipTrunk['status']>) => trunkStatusText({ ...makeTrunk(), status: { ...UP, ...status } }).label;
  it('reads what was sent first, then the login, then whether it answers', () => {
    expect(of({ sync: 'off' })).toBe('Off');
    expect(of({ sync: 'pending' })).toBe('Not sent yet');
    expect(of({ sync: 'failed' })).toBe('Not sent, trying again');
    expect(of({ sync: 'refused' })).toBe('Refused');
    expect(of({ sync: 'password_unreadable' })).toBe('Password cannot be read');
    expect(of({ registration: 'failed', state: 'down' })).toBe('Login failed');
    expect(of({ state: 'down' })).toBe('Not answering');
    expect(of({ state: 'unknown', registration: null })).toBe('Sent, not checked yet');
  });
  it('a trunk that answers with a login nobody has tried is not called working', () => {
    for (const registration of [null, 'disabled'] as const) expect(of({ registration })).toBe('Answering, login not tested');
    const { settings } = makeTrunk();
    expect(trunkStatusText({ enabled: true, settings: { ...settings, auth: { mode: 'ip' } }, status: { ...UP, registration: null } }).label).toBe('Working');
  });
  it('an edit the edge did not take leaves the old settings in use, and says so', () => {
    const hint = (status: Partial<GossipTrunk['status']>) => trunkStatusText({ ...makeTrunk(), status: { ...UP, ...status } }).hint;
    for (const status of [
      { sync: 'refused', code: 'invalid_trunk_host' }, { sync: 'refused', code: 'invalid_request', field: 'auth.realm' }, { sync: 'password_unreadable' },
    ] as const) expect(hint(status)).toMatch(/calls still use its old settings/);
    expect(hint({})).toBeNull();
  });
  it('with the check off, says that nobody checks, unless the login shows that it works', () => {
    const { settings } = makeTrunk();
    const unchecked = (registration: GossipTrunk['status']['registration']) =>
      trunkStatusText({ enabled: true, settings: { ...settings, options: { enabled: false, interval_s: 30 } }, status: { ...UP, state: 'unknown', registration } }).label;
    expect(unchecked('disabled')).toBe('Sent, checks are off');
    expect(unchecked('registering')).toBe('Logging in');
    expect(unchecked('registered')).toBe('Working');
    expect(unchecked('failed')).toBe('Login failed');
  });
  it('a trunk that is off reads so only once the server says it is', () => {
    const off = (sync: GossipTrunk['status']['sync']) => trunkStatusText({ ...makeTrunk(), enabled: false, status: { ...UP, sync } }).label;
    expect([off('off'), off('pending'), off('failed')]).toEqual(['Off', 'Turning off', 'Turning off, trying again']);
  });
  it('names the setting to check for each problem of the token', () => {
    expect(edgeProblemText({ ...EDGE, sync: 'failing', problem: 'unauthorized' })).toMatch(/GOSSIP_TOKEN/);
    expect(edgeProblemText({ ...EDGE, sync: 'failing', problem: 'wrong_consumer' })).toMatch(/GOSSIP_CONSUMER/);
    expect(edgeProblemText({ ...EDGE, sync: 'degraded', contested: true })).toMatch(/Somebody else keeps changing our trunks/);
    expect(edgeProblemText({ ...EDGE, draining: true })).toMatch(/restart/);
    expect(edgeProblemText(EDGE)).toBeNull();
  });
});
