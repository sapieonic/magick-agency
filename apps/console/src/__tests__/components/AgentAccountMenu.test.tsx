import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  useTenant: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: mocks.useAuth }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));

import { initialTheme, ThemeProvider, THEME_CHOICE_KEY } from '../../contexts/ThemeContext';
import { AgentAccountMenu, AGENT_ACCOUNT_COPY, AGENT_SWITCH_PATH } from '../../components/agency/AgentAccountMenu';

const TENANT = { id: 't-1', name: 'sreenidhi_pune' };
const OTHER_TENANT = { id: 't-2', name: 'sreenidhi' };
const DEFAULT_ACCOUNT = { id: 'a-1', name: 'Default' };
const IDFC_ACCOUNT = { id: 'a-2', name: 'IDFC BL' };

const logout = vi.fn();
const setActiveAccountId = vi.fn();
const setActiveTenantId = vi.fn();

function setup({
  tenants = [TENANT],
  accounts = [DEFAULT_ACCOUNT],
  accountId = DEFAULT_ACCOUNT.id as string | null,
  lockedReason = null as string | null,
  withTheme = true,
} = {}) {
  mocks.useAuth.mockReturnValue({
    user: { display_name: 'Asha Phadtare', email: 'asha@example.com' },
    tenants,
    logout,
  });
  mocks.useTenant.mockReturnValue({
    tenantId: TENANT.id,
    accountId,
    activeTenant: TENANT,
    accounts,
    setActiveAccountId,
    setActiveTenantId,
  });
  const menu = <AgentAccountMenu lockedReason={lockedReason} />;
  return render(withTheme ? <ThemeProvider>{menu}</ThemeProvider> : menu);
}

function open() {
  fireEvent.click(screen.getByTestId('agent-account-trigger'));
}

describe('AgentAccountMenu', () => {
  beforeEach(() => {
    logout.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.removeItem(THEME_CHOICE_KEY);
  });

  it('names the open account on the trigger, and who is signed in once open', () => {
    setup();
    const trigger = screen.getByTestId('agent-account-trigger');
    expect(trigger.textContent).toContain('Default');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('agent-account-panel')).toBeNull();

    open();

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByTestId('agent-account-panel');
    expect(panel.textContent).toContain('Asha Phadtare');
    expect(panel.textContent).toContain('asha@example.com');
    // One organisation and one account: plain lines, nothing to choose.
    expect(screen.getByTestId('agent-account-tenants-current').textContent).toBe('sreenidhi_pune');
    expect(screen.getByTestId('agent-account-accounts-current').textContent).toBe('Default');
    expect(screen.queryAllByTestId('agent-account-accounts-option')).toHaveLength(0);
    expect(screen.queryByText(AGENT_ACCOUNT_COPY.switchHint)).toBeNull();
  });

  it('signs out', async () => {
    setup();
    open();
    fireEvent.click(screen.getByTestId('agent-sign-out'));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  });

  it('says so and lets the agent try again when sign-out fails', async () => {
    logout.mockRejectedValueOnce(new Error('auth/network-request-failed'));
    setup();
    open();
    fireEvent.click(screen.getByTestId('agent-sign-out'));

    expect(await screen.findByTestId('agent-sign-out-failed')).toBeTruthy();
    const button = screen.getByTestId('agent-sign-out') as HTMLButtonElement;
    expect(button.disabled).toBe(false);

    fireEvent.click(button);
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(2));
  });

  it('switches to another account the agent belongs to, opening their work list there', () => {
    setup({ accounts: [DEFAULT_ACCOUNT, IDFC_ACCOUNT] });
    open();

    const options = screen.getAllByTestId('agent-account-accounts-option') as HTMLButtonElement[];
    expect(options.map((o) => o.textContent)).toEqual([`Default ${AGENT_ACCOUNT_COPY.current}`, 'IDFC BL']);
    // The open account is marked and cannot be chosen again.
    expect(options[0]!.getAttribute('aria-current')).toBe('true');
    expect(options[0]!.disabled).toBe(true);
    expect(screen.getByText(AGENT_ACCOUNT_COPY.switchHint)).toBeTruthy();

    fireEvent.click(options[1]!);

    expect(setActiveAccountId).toHaveBeenCalledWith(IDFC_ACCOUNT.id, { path: AGENT_SWITCH_PATH });
    expect(AGENT_SWITCH_PATH).toBe('/dialer');
    expect(screen.queryByTestId('agent-account-panel')).toBeNull();
  });

  it('switches organisation when the agent is in more than one', () => {
    setup({ tenants: [TENANT, OTHER_TENANT] });
    open();

    const options = screen.getAllByTestId('agent-account-tenants-option') as HTMLButtonElement[];
    expect(options).toHaveLength(2);
    fireEvent.click(options[1]!);

    expect(setActiveTenantId).toHaveBeenCalledWith(OTHER_TENANT.id);
  });

  it('holds switching and sign-out while leaving would cut a call off, and says why', () => {
    const reason = 'Finish this call first. Leaving now would cut the customer off.';
    setup({ accounts: [DEFAULT_ACCOUNT, IDFC_ACCOUNT], lockedReason: reason });
    open();

    expect(screen.getByTestId('agent-account-locked').textContent).toBe(reason);
    const signOut = screen.getByTestId('agent-sign-out') as HTMLButtonElement;
    const other = screen.getAllByTestId('agent-account-accounts-option')[1] as HTMLButtonElement;
    expect(signOut.disabled).toBe(true);
    expect(other.disabled).toBe(true);
    expect(signOut.getAttribute('aria-describedby')).toBe(screen.getByTestId('agent-account-locked').id);

    fireEvent.click(signOut);
    fireEvent.click(other);
    expect(logout).not.toHaveBeenCalled();
    expect(setActiveAccountId).not.toHaveBeenCalled();
  });

  it('offers the other screen in the station’s words, keeps the choice, and stays open', () => {
    setup();
    open();
    const item = () => screen.getByTestId('agent-account-theme');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(item().textContent).toBe('Dark screen');

    fireEvent.click(item());

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(initialTheme()).toBe('dark');
    expect(screen.getByTestId('agent-account-panel')).toBeTruthy();
    expect(item().textContent).toBe('Light screen');

    fireEvent.click(item());
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('still changes the screen while switching and sign-out are held for a call', () => {
    setup({ lockedReason: 'Finish this call first. Leaving now would cut the customer off.' });
    open();
    const item = screen.getByTestId('agent-account-theme') as HTMLButtonElement;
    expect(item.disabled).toBe(false);
    fireEvent.click(item);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('leaves only the screen choice out without a theme provider', () => {
    setup({ withTheme: false });
    open();
    expect(screen.queryByTestId('agent-account-theme')).toBeNull();
    expect(screen.getByTestId('agent-sign-out')).toBeTruthy();
  });

  it('closes on Escape and returns focus to the trigger', () => {
    setup();
    open();
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(screen.queryByTestId('agent-account-panel')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('agent-account-trigger'));
  });

  it('renders nothing outside the auth and tenant providers', () => {
    mocks.useAuth.mockImplementation(() => {
      throw new Error('useAuth must be used within AuthProvider');
    });
    mocks.useTenant.mockImplementation(() => {
      throw new Error('useTenant must be used within TenantProvider');
    });
    const { container } = render(<AgentAccountMenu />);
    expect(container.innerHTML).toBe('');
  });
});
