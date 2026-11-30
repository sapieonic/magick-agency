import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * Settings › Integrations (`docs/integrations.md` §4): the account's link to MagickVoice. Not
 * connected: a key form (a password field; the shape is checked before anything is sent).
 * Connected: what MagickVoice said about the key, in plain words, with Re-check, Replace key and
 * Disconnect (asked first). Not working: the server's words and Try again. Account admins only.
 * Automations off (MV19): the page says so, and a link already made is shown with Disconnect only.
 */

const mocks = vi.hoisted(() => ({
  role: 'account_admin' as string,
  getIntegrationLink: vi.fn(),
  connectIntegration: vi.fn(),
  verifyIntegration: vi.fn(),
  rotateIntegrationKey: vi.fn(),
  disconnectIntegration: vi.fn(),
  saveSigningSecret: vi.fn(),
  removeSigningSecret: vi.fn(),
  showToast: vi.fn(),
  flagsOn: true,
  flagStatus: 'ready' as 'ready' | 'loading' | 'error',
  reloadFlags: vi.fn(),
}));

vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: mocks.role }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({
    flags: {},
    status: mocks.flagStatus,
    reload: mocks.reloadFlags,
    isEnabled: (flag: string) => mocks.flagStatus === 'ready' && mocks.flagsOn && flag === 'agency_automations_enabled',
  }),
}));
vi.mock('../../components/common/PageDescription', () => ({ PageDescription: () => null }));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast, showErrorToast: vi.fn() }),
}));
vi.mock('../../api/integrations', () => ({
  getIntegrationLink: mocks.getIntegrationLink,
  connectIntegration: mocks.connectIntegration,
  verifyIntegration: mocks.verifyIntegration,
  rotateIntegrationKey: mocks.rotateIntegrationKey,
  disconnectIntegration: mocks.disconnectIntegration,
  saveSigningSecret: mocks.saveSigningSecret,
  removeSigningSecret: mocks.removeSigningSecret,
}));

import IntegrationsSettingsPage from '../../pages/settings/IntegrationsSettingsPage';
import type { AgencyIntegrationLink } from '../../types/integrations';
import { INTEGRATIONS_COPY as COPY, formatCheckedAt } from '../../utils/integrations/integrationsCopy';

const KEY = `mvk_live_${'a1'.repeat(20)}`;
const RECEIVER = 'https://agency.example.com/api/v1/webhooks/magickvoice/0b7e1f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
const NEW_KEY = `mvk_live_${'b2'.repeat(20)}`;

/** MagickVoice's `/me` capabilities: its whole catalogue of features, by dotted key (MV17). */
const CAPABILITIES: Record<string, boolean> = {
  calls: true, 'calls.analytics': true, 'calls.recording': true, 'calls.dialer': false, 'calls.dialer.analytics': false,
  sip: false, messaging: true, 'messaging.whatsapp': true, 'messaging.telegram': true, 'messaging.email': true,
  'messaging.whatsapp_personal': false, 'messaging.whatsapp_personal_groups': false, ivr: true, campaigns: true,
  scheduling: true, automations: false, 'automations.branching': false, knowledge_bases: false, escalation: false,
  integrations: true,
};

const LINK: AgencyIntegrationLink = {
  id: 'l-1',
  provider: 'magickvoice',
  status: 'connected',
  integration: { id: 'int_1', name: 'Agency link' },
  account: { id: 'acc_1', name: 'Collections' },
  key_prefix: 'mvk_live_a1a1a1',
  key_version: 1,
  scopes: ['messaging.send', 'automations.trigger', 'future.scope'],
  capabilities: CAPABILITIES,
  last_verified_at: '2026-11-20T09:30:00.000Z',
  last_checked_at: '2026-11-20T09:30:00.000Z',
  last_error: null,
  connected_at: '2026-11-20T09:30:00.000Z',
  updated_at: '2026-11-20T09:30:00.000Z',
  webhook: { receiver_url: RECEIVER, secret: null, previous_secret_until: null },
};

const FAILED: AgencyIntegrationLink = {
  ...LINK,
  status: 'failed',
  last_checked_at: '2026-11-21T10:00:00.000Z',
  last_error: { code: 'unauthenticated', retryable: false, message: 'MagickVoice did not accept this key. Check that you copied all of it, that it has not been revoked, and that its integration has not been disabled or deleted on MagickVoice.' },
};

async function renderPage(link: AgencyIntegrationLink | null = null) {
  mocks.getIntegrationLink.mockResolvedValue({ link });
  render(
    <MemoryRouter>
      <IntegrationsSettingsPage />
    </MemoryRouter>,
  );
  await act(async () => {});
}

const keyInput = () => screen.getByTestId('integration-key-input') as HTMLInputElement;

async function typeAndSubmit(value: string, button: string) {
  fireEvent.change(keyInput(), { target: { value } });
  await act(async () => {
    fireEvent.click(screen.getByTestId(button));
  });
}

beforeEach(() => {
  mocks.role = 'account_admin';
  mocks.flagsOn = true;
  mocks.flagStatus = 'ready';
  for (const fn of [mocks.getIntegrationLink, mocks.connectIntegration, mocks.verifyIntegration, mocks.rotateIntegrationKey, mocks.disconnectIntegration, mocks.saveSigningSecret, mocks.removeSigningSecret, mocks.showToast, mocks.reloadFlags]) {
    fn.mockReset();
  }
});
afterEach(cleanup);

describe('Settings › Integrations: not connected', () => {
  it('offers a password field and Connect, and says what the key is', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { level: 1, name: 'Integrations' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'MagickVoice' })).toBeTruthy();
    expect(screen.getByTestId('integration-status').textContent).toBe('Not connected');
    expect(keyInput().type).toBe('password');
    expect(screen.getByLabelText('MagickVoice integration key')).toBe(keyInput());
    expect(document.body.textContent).toContain('It starts with mvk_live_. The key is saved securely and is never shown again.');
    expect((screen.getByTestId('integration-connect') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the card and the key field out of PostHog\'s capture', async () => {
    await renderPage();
    expect(screen.getByTestId('integration-magickvoice').classList.contains('ph-no-capture')).toBe(true);
    expect(keyInput().classList.contains('ph-no-capture')).toBe(true);
    expect(keyInput().classList.contains('ph-sensitive')).toBe(true);
    expect(keyInput().parentElement?.closest('.ph-no-capture')).toBe(screen.getByTestId('integration-magickvoice'));
  });

  it('keeps the Replace key field out of capture too', async () => {
    await renderPage(LINK);
    fireEvent.click(screen.getByTestId('integration-replace'));
    expect(keyInput().classList.contains('ph-sensitive')).toBe(true);
    expect(keyInput().closest('.ph-no-capture')).not.toBeNull();
  });

  it('checks the shape before sending anything', async () => {
    await renderPage();
    await typeAndSubmit('mvk_live_123', 'integration-connect');
    expect(mocks.connectIntegration).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(
      'This does not look like a MagickVoice key. A key starts with mvk_live_ followed by 40 characters (0 to 9 and a to f).',
    );
    expect(keyInput().getAttribute('aria-invalid')).toBe('true');
  });

  it('connects with the trimmed key, clears the field and shows the link', async () => {
    mocks.connectIntegration.mockResolvedValue({ ok: true, link: LINK });
    await renderPage();
    await typeAndSubmit(`  ${KEY}\n`, 'integration-connect');
    expect(mocks.connectIntegration).toHaveBeenCalledWith(KEY, 't-1', 'a-1');
    expect(mocks.showToast).toHaveBeenCalledWith('MagickVoice is connected.', 'success');
    expect(screen.getByTestId('integration-status').textContent).toBe('Connected');
    expect(screen.queryByTestId('integration-key-input')).toBeNull();
    expect(document.body.textContent).not.toContain(KEY);
  });

  it('says "Checking the key…" while MagickVoice is asked', async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.connectIntegration.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await renderPage();
    await typeAndSubmit(KEY, 'integration-connect');
    expect(screen.getByTestId('integration-connect').textContent).toBe('Checking the key…');
    expect((screen.getByTestId('integration-connect') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish({ ok: true, link: LINK }));
  });

  it('shows the server’s words when MagickVoice refuses the key, and keeps the field', async () => {
    mocks.connectIntegration.mockResolvedValue({
      ok: false,
      refusal: { code: 'integration_key_refused', status: 422, message: 'Integrations are not switched on for this MagickVoice account. Ask MagickVoice to switch them on, then try again.' },
    });
    await renderPage();
    await typeAndSubmit(KEY, 'integration-connect');
    expect(screen.getByRole('alert').textContent).toContain('Integrations are not switched on for this MagickVoice account.');
    expect(keyInput().value).toBe(KEY);
  });
});

describe('Settings › Integrations: connected', () => {
  it('shows the account, integration, key prefix, scopes in plain words, capabilities and when it was checked', async () => {
    await renderPage(LINK);
    const facts = within(screen.getByTestId('integration-facts'));
    expect(facts.getByText('Collections')).toBeTruthy();
    expect(facts.getByText('Agency link')).toBeTruthy();
    expect(facts.getByText('mvk_live_a1a1a1…')).toBeTruthy();
    expect(within(screen.getByTestId('integration-scopes')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Send WhatsApp and other messages', 'Start automations', 'future.scope',
    ]);
    expect(within(screen.getByTestId('integration-capabilities')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Integrations: On', 'WhatsApp messages: On', 'Automations: Off',
    ]);
    expect(screen.getByTestId('integration-checked').textContent).toBe(formatCheckedAt(LINK.last_checked_at));
  });

  it('shows only the three features that matter to the link, off when MagickVoice does not say true', async () => {
    await renderPage({ ...LINK, capabilities: { 'calls.dialer': true, 'messaging.telegram': true, 'messaging.whatsapp': true } });
    const items = within(screen.getByTestId('integration-capabilities')).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['Integrations: Off', 'WhatsApp messages: On', 'Automations: Off']);
    expect(screen.getByTestId('integration-facts').textContent).not.toMatch(/calls\.dialer|telegram|Softphone/i);
  });

  it('says Connected from the check, never from a capability: integrations off still reads Connected', async () => {
    await renderPage({ ...LINK, capabilities: { ...CAPABILITIES, integrations: false } });
    expect(screen.getByText(COPY.connected)).toBeTruthy();
    expect(screen.queryByTestId('integration-problem')).toBeNull();
    expect(within(screen.getByTestId('integration-capabilities')).getAllByRole('listitem')[0]!.textContent).toBe('Integrations: Off');
  });

  it('writes the time as "20 Nov, 9:30 AM"', () => {
    // The suite runs in UTC (vite.config.ts).
    expect(formatCheckedAt('2026-11-20T09:30:00.000Z')).toBe('20 Nov, 9:30 AM');
    expect(formatCheckedAt('2026-11-20T15:00:00.000Z')).toBe('20 Nov, 3:00 PM');
  });

  it('Re-check asks MagickVoice and shows the result', async () => {
    mocks.verifyIntegration.mockResolvedValue({ ok: true, link: { ...LINK, account: { id: 'acc_1', name: 'Collections North' } } });
    await renderPage(LINK);
    await act(async () => {
      fireEvent.click(screen.getByTestId('integration-recheck'));
    });
    expect(mocks.verifyIntegration).toHaveBeenCalledWith('t-1', 'a-1');
    expect(screen.getByText('Collections North')).toBeTruthy();
    expect(mocks.showToast).toHaveBeenCalledWith('MagickVoice accepted the key.', 'success');
  });

  it('a check that did not reach MagickVoice says so, the link still connected', async () => {
    await renderPage({ ...LINK, last_error: { code: 'timeout', retryable: true, message: 'Could not reach MagickVoice. Try again in a minute.' } });
    expect(screen.getByTestId('integration-status').textContent).toBe('Connected');
    expect(screen.getByTestId('integration-passing').textContent).toBe(
      'The last check did not reach MagickVoice. The link still uses the saved key. Could not reach MagickVoice. Try again in a minute.',
    );
  });

  it('Replace key opens a password field and sends the new key', async () => {
    mocks.rotateIntegrationKey.mockResolvedValue({ ok: true, link: { ...LINK, key_prefix: 'mvk_live_b2b2b2', key_version: 2 } });
    await renderPage(LINK);
    fireEvent.click(screen.getByTestId('integration-replace'));
    expect(keyInput().type).toBe('password');
    await typeAndSubmit(NEW_KEY, 'integration-save-key');
    expect(mocks.rotateIntegrationKey).toHaveBeenCalledWith(NEW_KEY, 't-1', 'a-1');
    expect(screen.getByText('mvk_live_b2b2b2…')).toBeTruthy();
    expect(mocks.showToast).toHaveBeenCalledWith('The new key is saved.', 'success');
    expect(screen.queryByTestId('integration-key-input')).toBeNull();
  });

  it('a key for another integration is refused with the server’s words, the old key kept', async () => {
    mocks.rotateIntegrationKey.mockResolvedValue({
      ok: false,
      refusal: { code: 'integration_mismatch', status: 409, message: 'This key is for a different MagickVoice integration or account. Paste a key made for Agency link on Collections, or disconnect and connect again.' },
    });
    await renderPage(LINK);
    fireEvent.click(screen.getByTestId('integration-replace'));
    await typeAndSubmit(NEW_KEY, 'integration-save-key');
    expect(screen.getByRole('alert').textContent).toContain('Paste a key made for Agency link on Collections');
    expect(screen.getByText('mvk_live_a1a1a1…')).toBeTruthy();
  });

  it('Disconnect asks first, then disconnects', async () => {
    mocks.disconnectIntegration.mockResolvedValue({ ok: true, link: null });
    await renderPage(LINK);
    fireEvent.click(screen.getByTestId('integration-disconnect'));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Disconnect MagickVoice?')).toBeTruthy();
    expect(dialog.textContent).toContain('It does not delete the key on MagickVoice. Revoke it there if you no longer need it.');
    expect(mocks.disconnectIntegration).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    });
    expect(mocks.disconnectIntegration).toHaveBeenCalledWith('t-1', 'a-1');
    expect(screen.getByTestId('integration-status').textContent).toBe('Not connected');
    expect(mocks.showToast).toHaveBeenCalledWith('MagickVoice is disconnected.', 'success');
  });

  it('Cancel in the dialog keeps the link', async () => {
    await renderPage(LINK);
    fireEvent.click(screen.getByTestId('integration-disconnect'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(mocks.disconnectIntegration).not.toHaveBeenCalled();
    expect(screen.getByTestId('integration-status').textContent).toBe('Connected');
  });
});

describe('Settings › Integrations: not working', () => {
  it('shows why, with Try again, Replace key and Disconnect', async () => {
    mocks.verifyIntegration.mockResolvedValue({ ok: true, link: LINK });
    await renderPage(FAILED);
    expect(screen.getByTestId('integration-status').textContent).toBe('Not working');
    expect(screen.getByTestId('integration-problem').textContent).toContain('MagickVoice did not accept this key.');
    expect(screen.queryByTestId('integration-recheck')).toBeNull();
    expect(screen.getByTestId('integration-replace')).toBeTruthy();
    expect(screen.getByTestId('integration-disconnect')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('integration-try-again'));
    });
    expect(mocks.verifyIntegration).toHaveBeenCalled();
    expect(screen.getByTestId('integration-status').textContent).toBe('Connected');
  });
});

describe('Settings › Integrations: refusals retrying cannot fix', () => {
  const refusedWith = (statusCode: number, details: Record<string, unknown>) =>
    Object.assign(new Error('Insufficient permissions'), { statusCode, details });

  it.each([
    [403, { error: 'Forbidden', message: 'Insufficient permissions' }, 'Only account admins can connect integrations. Ask an account admin to do this.'],
    [403, { code: 'feature_disabled', message: 'x' }, 'Integrations are not switched on for this account. Contact support to switch them on.'],
    [400, { code: 'account_scope_required', message: 'x' }, 'Integrations belong to one account. Choose an account first.'],
  ])('a read refused %i %j says why, with no Try again', async (status, details, words) => {
    mocks.getIntegrationLink.mockRejectedValue(refusedWith(status, details));
    render(<MemoryRouter><IntegrationsSettingsPage /></MemoryRouter>);
    await act(async () => {});
    expect(document.body.textContent).toContain(words);
    expect(screen.queryByRole('button', { name: /try again|retry/i })).toBeNull();
  });

  it('a write refused because the flag went off shows the page’s words', async () => {
    mocks.connectIntegration.mockResolvedValue({
      ok: false, refusal: { code: 'feature_disabled', status: 403, message: 'Integrations are not switched on for this account. Contact support to switch them on.' },
    });
    await renderPage();
    await typeAndSubmit(KEY, 'integration-connect');
    expect(screen.getByRole('alert').textContent).toBe('Integrations are not switched on for this account. Contact support to switch them on.');
  });

  it('announces the status line politely', async () => {
    await renderPage(LINK);
    const status = screen.getByTestId('integration-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
  });
});

describe('Settings › Integrations: who and failures', () => {
  it.each(['operator', 'viewer', 'agent'])('a %s is told only account admins connect, and nothing is read', async (role) => {
    mocks.role = role;
    await renderPage(LINK);
    expect(document.body.textContent).toContain('Only account admins can connect integrations.');
    expect(mocks.getIntegrationLink).not.toHaveBeenCalled();
  });

  it('a failed read offers to try again', async () => {
    mocks.getIntegrationLink.mockRejectedValue(new Error('Network down'));
    render(<MemoryRouter><IntegrationsSettingsPage /></MemoryRouter>);
    await act(async () => {});
    expect(document.body.textContent).toContain('Network down');
    mocks.getIntegrationLink.mockResolvedValue({ link: null });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    });
    expect(screen.getByTestId('integration-status').textContent).toBe('Not connected');
  });
});

describe('Settings › Integrations: automations switched off (MV19)', () => {
  beforeEach(() => { mocks.flagsOn = false; });

  it('with nothing linked: says integrations are not switched on, and offers no key field', async () => {
    await renderPage(null);
    expect(mocks.getIntegrationLink).toHaveBeenCalledWith('t-1', 'a-1');
    expect(document.body.textContent).toContain(COPY.switchedOff);
    expect(screen.queryByTestId('integration-key-input')).toBeNull();
    expect(screen.queryByTestId('integration-connect')).toBeNull();
  });

  it('with a link: shows it and offers Disconnect only', async () => {
    await renderPage(LINK);
    expect(screen.getByTestId('integration-status').textContent).toBe('Connected');
    expect(within(screen.getByTestId('integration-facts')).getByText('mvk_live_a1a1a1…')).toBeTruthy();
    expect(screen.getByTestId('integration-switched-off').textContent).toBe(
      'Integrations are not switched on for this account, so nothing is sent to MagickVoice. You can still disconnect to remove the saved key.',
    );
    expect(screen.getByTestId('integration-disconnect')).toBeTruthy();
    expect(screen.queryByTestId('integration-recheck')).toBeNull();
    expect(screen.queryByTestId('integration-replace')).toBeNull();
  });

  it('a link that is not working: its words, but no Try again', async () => {
    await renderPage(FAILED);
    expect(screen.getByTestId('integration-problem').textContent).toContain('MagickVoice did not accept this key.');
    expect(screen.queryByTestId('integration-try-again')).toBeNull();
    expect(screen.getByTestId('integration-disconnect')).toBeTruthy();
  });

  it('Disconnect asks first, erases the link, and the page then says integrations are off', async () => {
    mocks.disconnectIntegration.mockResolvedValue({ ok: true, link: null });
    await renderPage(LINK);
    fireEvent.click(screen.getByTestId('integration-disconnect'));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect' }));
    });
    expect(mocks.disconnectIntegration).toHaveBeenCalledWith('t-1', 'a-1');
    expect(mocks.showToast).toHaveBeenCalledWith('MagickVoice is disconnected.', 'success');
    expect(document.body.textContent).toContain(COPY.switchedOff);
    expect(screen.queryByTestId('integration-key-input')).toBeNull();
  });

  it('while the flags are read: nothing is offered yet', async () => {
    mocks.flagStatus = 'loading';
    await renderPage(LINK);
    expect(screen.queryByTestId('integration-disconnect')).toBeNull();
    expect(screen.queryByTestId('integration-key-input')).toBeNull();
  });

  it('a failed read of the flags offers to try again, never reads as off', async () => {
    mocks.flagStatus = 'error';
    await renderPage(LINK);
    expect(document.body.textContent).not.toContain(COPY.switchedOff);
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(mocks.reloadFlags).toHaveBeenCalled();
  });
});

describe('Settings › Integrations: delivery updates from MagickVoice (MV106–MV110)', () => {
  const SECRET = 'whsec_pasted_secret_000000000000';
  const SAVED: AgencyIntegrationLink = {
    ...LINK,
    webhook: { receiver_url: RECEIVER, secret: { fingerprint: '3fa9c1d2e4b5', set_at: '2026-11-30T09:30:00.000Z' }, previous_secret_until: null },
  };
  const secretInput = () => screen.getByTestId('integration-secret-input') as HTMLInputElement;

  it('shows the address to paste into MagickVoice with Copy, and a password field for the secret', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderPage(LINK);
    const events = screen.getByTestId('integration-events');
    expect(within(events).getByRole('heading', { level: 3, name: COPY.eventsTitle })).toBeTruthy();
    expect(screen.getByTestId('integration-receiver-url').textContent).toBe(RECEIVER);
    expect(screen.getByTestId('integration-secret-state').textContent).toBe(COPY.secretNone);
    // MV109 amended (MV120): only pushed updates are turned away; the regular check still brings them.
    expect(COPY.secretNone).toBe('No signing secret saved. Updates MagickVoice pushes are turned away, but they still arrive '
      + 'through the regular check with your key within about a minute, if the key can read events.');
    expect(secretInput().type).toBe('password');
    expect(secretInput().classList.contains('ph-sensitive')).toBe(true);
    expect(screen.getByLabelText(COPY.secretLabel)).toBe(secretInput());
    await act(async () => { fireEvent.click(screen.getByTestId('integration-copy-receiver')); });
    expect(writeText).toHaveBeenCalledWith(RECEIVER);
    expect(screen.getByTestId('integration-copy-receiver').textContent).toBe(COPY.copied);
  });

  it('says when the server has no address for MagickVoice', async () => {
    await renderPage({ ...LINK, webhook: { ...LINK.webhook, receiver_url: null } });
    expect(screen.getByTestId('integration-receiver-missing').textContent).toBe(COPY.receiverMissing);
  });

  it('checks the shape first and sends nothing for a secret that cannot be one', async () => {
    await renderPage(LINK);
    fireEvent.change(secretInput(), { target: { value: 'too short' } });
    await act(async () => { fireEvent.click(screen.getByTestId('integration-save-secret')); });
    expect(mocks.saveSigningSecret).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(COPY.secretShape);
  });

  it('saves the secret trimmed, then shows its fingerprint only, with Replace secret and Remove secret', async () => {
    mocks.saveSigningSecret.mockResolvedValue({ ok: true, link: SAVED });
    await renderPage(LINK);
    fireEvent.change(secretInput(), { target: { value: `  ${SECRET}\n` } });
    await act(async () => { fireEvent.click(screen.getByTestId('integration-save-secret')); });
    expect(mocks.saveSigningSecret).toHaveBeenCalledWith(SECRET, 't-1', 'a-1');
    expect(mocks.showToast).toHaveBeenCalledWith(COPY.secretSavedToast, 'success');
    expect(screen.queryByTestId('integration-secret-input')).toBeNull();
    const state = screen.getByTestId('integration-secret-state').textContent!;
    expect(state).toContain('3fa9c1d2e4b5');
    expect(state).toContain(formatCheckedAt('2026-11-30T09:30:00.000Z'));
    expect(document.body.textContent).not.toContain(SECRET);
    expect(screen.getByTestId('integration-replace-secret')).toBeTruthy();
  });

  it("a refused save shows the server's words under the field", async () => {
    mocks.saveSigningSecret.mockResolvedValue({ ok: false, refusal: { code: 'integration_changed', status: 409, message: 'The MagickVoice link was changed while this was being saved.' } });
    await renderPage(LINK);
    fireEvent.change(secretInput(), { target: { value: SECRET } });
    await act(async () => { fireEvent.click(screen.getByTestId('integration-save-secret')); });
    expect(screen.getByRole('alert').textContent).toContain('The MagickVoice link was changed while this was being saved.');
  });

  it('Replace secret opens the field with its 24-hour words; the old secret\'s grace is shown', async () => {
    await renderPage({ ...SAVED, webhook: { ...SAVED.webhook, previous_secret_until: '2026-12-01T09:30:00.000Z' } });
    expect(screen.getByTestId('integration-secret-previous').textContent).toContain(formatCheckedAt('2026-12-01T09:30:00.000Z'));
    fireEvent.click(screen.getByTestId('integration-replace-secret'));
    expect(document.body.textContent).toContain(COPY.replaceSecretHelp);
    expect(secretInput()).toBeTruthy();
  });

  it('Remove secret asks first, then removes it', async () => {
    mocks.removeSigningSecret.mockResolvedValue({ ok: true, link: LINK });
    await renderPage(SAVED);
    fireEvent.click(screen.getByTestId('integration-remove-secret'));
    expect(mocks.removeSigningSecret).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain(COPY.removeSecretMessage);
    expect(COPY.removeSecretMessage).toContain('They still arrive through the regular check with your key within about a minute');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: COPY.removeSecret })); });
    expect(mocks.removeSigningSecret).toHaveBeenCalledWith('t-1', 'a-1');
    expect(screen.getByTestId('integration-secret-state').textContent).toBe(COPY.secretNone);
  });

  it('with automations off: no field and no Replace secret, but Remove secret stays (erasing never needs the flag)', async () => {
    mocks.flagsOn = false;
    await renderPage(SAVED);
    expect(screen.queryByTestId('integration-secret-input')).toBeNull();
    expect(screen.queryByTestId('integration-replace-secret')).toBeNull();
    expect(screen.getByTestId('integration-remove-secret')).toBeTruthy();
    cleanup();
    await renderPage(LINK);
    expect(screen.queryByTestId('integration-secret-input')).toBeNull();
  });

  it('names the automations scope in plain words', async () => {
    await renderPage({ ...LINK, scopes: ['automations.read'] });
    expect(screen.getByTestId('integration-scopes').textContent).toBe('Read automations and how their runs went');
  });
});
