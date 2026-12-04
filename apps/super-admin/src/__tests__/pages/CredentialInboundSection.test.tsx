import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import type { TelephonyCredential } from '@magick-agency/contracts/api/platform/super-admin-telephony-credentials';
import type { TelephonyCredentialInboundResponse } from '@magick-agency/contracts/api/platform/super-admin-inbound';

const mocks = vi.hoisted(() => ({
  getCredentialInbound: vi.fn(),
  enableCredentialInbound: vi.fn(),
  disableCredentialInbound: vi.fn(),
  repointCredentialInbound: vi.fn(),
  checkCredentialInboundHealth: vi.fn(),
}));
vi.mock('../../api/super-admin', () => ({ ...mocks }));

import { CredentialInboundSection } from '../../pages/super-admin/telephony-credentials/CredentialInboundSection';

const CRED: TelephonyCredential = {
  id: 'cred-1', tenant_id: 't-1', provider: 'plivo', label: 'Acme main', status: 'active',
  account_ref: 'MAXXXXXXXXXXXXXXXXXX', public_config: {}, secret_version: 1, secret_hint: 'ab12', verified_at: null,
  last_error: null, max_concurrent_calls: null, created_by: null, updated_by: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
  revoked_at: null, shredded_at: null,
};

const TWILIO_CRED: TelephonyCredential = { ...CRED, provider: 'twilio', account_ref: `AC${'0'.repeat(32)}` };

const OFF: TelephonyCredentialInboundResponse = {
  inbound: { enabled: false, app_id: null, enabled_at: null, linked_numbers: 0, previous_token_expires_at: null },
  webhook_base_configured: true,
  connects_agents: true,
  numbers: [{
    phone_number_id: 'pn-1', phone_number: '+14155550101', status: 'active', assigned: true,
    link: { linked: false, linked_at: null, previous_app_id: null, route: null },
  }],
};
const ON = (linked = 0): TelephonyCredentialInboundResponse => ({
  inbound: { enabled: true, app_id: '20372631212782780', enabled_at: '2026-11-09T10:00:00Z', linked_numbers: linked, previous_token_expires_at: null },
  webhook_base_configured: true,
  connects_agents: true,
  numbers: [{
    phone_number_id: 'pn-1', phone_number: '+14155550101', status: 'active', assigned: true,
    link: linked
      ? { linked: true, linked_at: '2026-11-09T10:05:00Z', previous_app_id: '18000000000000001', route: { id: 'r-1', name: 'Main line', account_id: 'a-1' } }
      : { linked: false, linked_at: null, previous_app_id: null, route: null },
  }],
});

const refusal = (error: string, message = 'server says no') => Object.assign(new Error(message), { details: { error, message } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCredentialInbound.mockResolvedValue(OFF);
});
afterEach(() => cleanup());

async function confirmDialog(label: string) {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: label }));
}

describe('CredentialInboundSection', () => {
  it('shows inbound not enabled with the credential`s numbers, and enables it after a confirmation', async () => {
    render(<CredentialInboundSection credential={CRED} />);
    expect(await screen.findByText('Not enabled')).toBeTruthy();
    expect(screen.getByText('+14155550101')).toBeTruthy();
    mocks.enableCredentialInbound.mockResolvedValue(ON());
    fireEvent.click(screen.getByRole('button', { name: /Enable inbound/ }));
    // The dialog names the carrier as operators know it (PL16).
    expect(within(await screen.findByRole('dialog')).getByText(/Pravah \(Plivo\) account/)).toBeTruthy();
    await confirmDialog('Enable inbound');
    await waitFor(() => expect(mocks.enableCredentialInbound).toHaveBeenCalledWith('cred-1'));
    expect(await screen.findByText('Enabled')).toBeTruthy();
    expect(screen.getByText('20372631212782780')).toBeTruthy();
  });

  it('cannot enable on a credential that is not active, or with no callback address', async () => {
    const { unmount } = render(<CredentialInboundSection credential={{ ...CRED, status: 'disabled' }} />);
    expect((await screen.findByRole('button', { name: /Enable inbound/ }) as HTMLButtonElement).disabled).toBe(true);
    unmount();
    mocks.getCredentialInbound.mockResolvedValue({ ...OFF, webhook_base_configured: false });
    render(<CredentialInboundSection credential={CRED} />);
    expect(await screen.findByText(/no public callback address/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /Enable inbound/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Disable is offered only once no number is linked; the linked number shows its route', async () => {
    mocks.getCredentialInbound.mockResolvedValue(ON(1));
    render(<CredentialInboundSection credential={CRED} />);
    const disable = await screen.findByRole('button', { name: /Disable inbound/ }) as HTMLButtonElement;
    expect(disable.disabled).toBe(true);
    expect(disable.title).toBe('Unlink every number first');
    expect(screen.getByText('Linked')).toBeTruthy();
    expect(screen.getByText(/Main line/)).toBeTruthy();
  });

  it('disables after a confirmation', async () => {
    mocks.getCredentialInbound.mockResolvedValue(ON(0));
    mocks.disableCredentialInbound.mockResolvedValue(OFF);
    render(<CredentialInboundSection credential={CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Disable inbound/ }));
    await confirmDialog('Disable inbound');
    await waitFor(() => expect(mocks.disableCredentialInbound).toHaveBeenCalledWith('cred-1'));
    expect(await screen.findByText('Not enabled')).toBeTruthy();
  });

  it.each([
    ['ok', [], true, /Healthy/],
    ['url_mismatch', ['answer_url', 'hangup_url'], true, /answer URL, hangup URL were changed in Pravah \(Plivo\)\. Re-point/],
    ['app_missing', [], true, /no longer has this inbound app \(deleted in its console\?\)/],
    ['unreachable', [], true, /could not be reached/],
    ['ok', [], false, /callback URLs have changed since.*Re-point/],
  ])('Check health %s (%j, stored URLs current: %s) says what to do', async (health, mismatched, current, text) => {
    mocks.getCredentialInbound.mockResolvedValue(ON(0));
    mocks.checkCredentialInboundHealth.mockResolvedValue({
      inbound: ON(0).inbound, health: { health, mismatched, stored_urls_current: current, numbers_on_trunk: [], numbers_off_app: [], checked_at: '2026-11-09T10:10:00Z' },
    });
    render(<CredentialInboundSection credential={CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Check health/ }));
    expect((await screen.findByTestId('inbound-health')).textContent).toMatch(text);
  });

  // SIP trunks are Twilio's (TW33): only a Twilio credential's health ever names numbers on one.
  // The remedy given is one that works: off the trunk, then Re-point (it puts the number back).
  it.each([
    [['+14155550101'], [], /\+14155550101 is attached to a SIP trunk in Tarang \(Twilio\), which sends its calls to the trunk, not to the inbound app\. To take its calls here, take it off the trunk in Tarang \(Twilio\)’s console, then Re-point\. To leave it on the trunk, unlink it\.$/],
    [['+14155550101', '+14155550102'], [], /\+14155550101, \+14155550102 are attached to a SIP trunk in Tarang \(Twilio\), which sends their calls .* take them off the trunk in Tarang \(Twilio\)’s console, then Re-point\. To leave them on the trunk, unlink them\.$/],
    [[], ['+14155550103'], /^Healthy: [^+]*\+14155550103 is linked but not on the inbound app in Tarang \(Twilio\) \(moved to another app, or to none\), so its calls do not reach this service\. Re-point to put it back\.$/],
    [['+14155550101'], ['+14155550103', '+14155550104'], /unlink it\. \+14155550103, \+14155550104 are linked but not on the inbound app .* so their calls do not reach this service\. Re-point to put them back\.$/],
  ])('Check health names linked numbers on a SIP trunk (%j) and off the app (%j), after the app`s own verdict', async (onTrunk, offApp, text) => {
    mocks.getCredentialInbound.mockResolvedValue(ON(1));
    mocks.checkCredentialInboundHealth.mockResolvedValue({
      inbound: ON(1).inbound, health: { health: 'ok', mismatched: [], stored_urls_current: true, numbers_on_trunk: onTrunk, numbers_off_app: offApp, checked_at: '2026-11-09T10:10:00Z' },
    });
    render(<CredentialInboundSection credential={TWILIO_CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Check health/ }));
    const said = (await screen.findByTestId('inbound-health')).querySelector('p')!.textContent ?? '';
    expect(said).toMatch(/^Healthy/);
    expect(said).toMatch(text);
  });

  it('a Re-point refused for a linked number on a SIP trunk (TW33) says the server`s words, naming the number', async () => {
    const said = '+14155550101 is linked to inbound but attached to a SIP trunk in Twilio now. Moving it onto the new inbound app would take it off the trunk. Nothing was changed.';
    mocks.getCredentialInbound.mockResolvedValue(ON(1));
    mocks.repointCredentialInbound.mockRejectedValue(refusal('phone_number_not_linkable', said));
    render(<CredentialInboundSection credential={TWILIO_CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Re-point/ }));
    await confirmDialog('Re-point');
    expect((await screen.findByTestId('inbound-error')).textContent).toBe(said);
  });

  it('re-points after a confirmation; with nothing done to a number, nothing more is said', async () => {
    mocks.getCredentialInbound.mockResolvedValue(ON(1));
    mocks.repointCredentialInbound.mockResolvedValue({
      ...ON(1), inbound: { ...ON(1).inbound, previous_token_expires_at: '2099-01-01T00:00:00Z' },
      repoint: { recreated: false, numbers_restored: [], numbers_on_trunk: [], numbers_not_checked: [] },
    });
    render(<CredentialInboundSection credential={CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Re-point/ }));
    expect((await screen.findByRole('dialog')).textContent).toMatch(/A linked number found off the inbound app is put back on it; one on a SIP trunk is left there\./);
    await confirmDialog('Re-point');
    await waitFor(() => expect(mocks.repointCredentialInbound).toHaveBeenCalledWith('cred-1'));
    expect(await screen.findByText('Previous token accepted until')).toBeTruthy();
    expect(screen.queryByTestId('inbound-repoint')).toBeNull();
  });

  it('says which linked numbers a Re-point put back, left on a trunk, or could not check', async () => {
    mocks.getCredentialInbound.mockResolvedValue(ON(1));
    mocks.repointCredentialInbound.mockResolvedValue({
      ...ON(1),
      repoint: { recreated: false, numbers_restored: ['+14155550101'], numbers_on_trunk: ['+14155550102'], numbers_not_checked: ['+14155550103', '+14155550104'] },
    });
    render(<CredentialInboundSection credential={TWILIO_CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Re-point/ }));
    await confirmDialog('Re-point');
    expect((await screen.findByTestId('inbound-repoint')).textContent).toBe(
      'Re-pointed. +14155550101 was put back on the inbound app. '
      + '+14155550102 is on a SIP trunk in Tarang (Twilio) and was left there: take it off the trunk, then Re-point again, or unlink it. '
      + '+14155550103, +14155550104 were not checked: Tarang (Twilio) failed while checking, or one Re-point checks only the first 25 linked numbers. '
      + 'Re-point again shortly. A number past the first 25 is put back by unlinking it and linking it again.',
    );
    // Check health replaces it.
    mocks.checkCredentialInboundHealth.mockResolvedValue({
      inbound: ON(1).inbound, health: { health: 'ok', mismatched: [], stored_urls_current: true, numbers_on_trunk: [], numbers_off_app: [], checked_at: '2026-11-09T10:10:00Z' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Check health/ }));
    await screen.findByTestId('inbound-health');
    expect(screen.queryByTestId('inbound-repoint')).toBeNull();
  });

  it.each([
    ['inbound_unconfigured', /no public callback address/],
    ['carrier_unreachable', /could not be reached\. Nothing was changed/],
    // docs/carriers.md CR11: a carrier without inbound (a stale page can still ask).
    ['inbound_not_supported', /^This carrier does not take inbound calls here, so inbound cannot be set up on it\. Nothing was changed\.$/],
    ['something_else', /server says no/],
  ])('a refusal %s is said in words an operator can act on', async (code, text) => {
    mocks.enableCredentialInbound.mockRejectedValue(refusal(code));
    render(<CredentialInboundSection credential={CRED} />);
    fireEvent.click(await screen.findByRole('button', { name: /Enable inbound/ }));
    await confirmDialog('Enable inbound');
    expect((await screen.findByTestId('inbound-error')).textContent).toMatch(text);
  });

  it('says plainly when this deployment cannot put callers through to agents (media workers on), only with inbound enabled', async () => {
    mocks.getCredentialInbound.mockResolvedValue({ ...ON(1), connects_agents: false });
    render(<CredentialInboundSection credential={CRED} />);
    expect((await screen.findByTestId('inbound-no-connect')).textContent).toMatch(/Calls can’t be put through to agents: media workers are on/);
    cleanup();
    mocks.getCredentialInbound.mockResolvedValue(ON(1));
    render(<CredentialInboundSection credential={CRED} />);
    expect(await screen.findByText('Enabled')).toBeTruthy();
    expect(screen.queryByTestId('inbound-no-connect')).toBeNull();
    cleanup();
    mocks.getCredentialInbound.mockResolvedValue({ ...OFF, connects_agents: false });
    render(<CredentialInboundSection credential={CRED} />);
    expect(await screen.findByText('Not enabled')).toBeTruthy();
    expect(screen.queryByTestId('inbound-no-connect')).toBeNull();
  });

  it('speaks of any carrier’s inbound app, never one carrier’s word for it (TW19: Twilio, a TwiML App)', async () => {
    const twilio = TWILIO_CRED;
    mocks.getCredentialInbound.mockResolvedValue(ON(0));
    mocks.checkCredentialInboundHealth.mockResolvedValue({
      inbound: ON(0).inbound, health: { health: 'app_missing', mismatched: [], stored_urls_current: true, numbers_on_trunk: [], numbers_off_app: [], checked_at: '2026-11-09T10:10:00Z' },
    });
    render(<CredentialInboundSection credential={twilio} />);
    expect(await screen.findByText('Inbound app on Tarang (Twilio)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Check health/ }));
    expect((await screen.findByTestId('inbound-health')).textContent)
      .toMatch(/^Tarang \(Twilio\) no longer has this inbound app \(deleted in its console\?\)\. Re-point to create it again and move the linked numbers onto it\.Checked /);
    fireEvent.click(screen.getByRole('button', { name: /Re-point/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/^Re-point the inbound app\?The inbound app gets this server’s callback URLs/);
    expect(document.body.textContent).not.toMatch(/Application|Plivo|Pravah/);
  });

  it('marks a linked number no route answers', async () => {
    const on = ON(1);
    on.numbers[0]!.link = { ...on.numbers[0]!.link, route: null };
    mocks.getCredentialInbound.mockResolvedValue(on);
    render(<CredentialInboundSection credential={CRED} />);
    expect(await screen.findByText('no route: callers hear the closed message')).toBeTruthy();
  });
});
