// The notice to an invitation's sender when an agent accepts it on another address
// (`team.member.joined_with_other_address`, docs/security.md SEC32): its copy (both addresses, the
// Team link in the seat's account), who it goes to (the sender only, while they may still invite
// onto that seat and have not turned it off), once per invitation, and that it never throws.
// Transport, ledger and repositories are fakes.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  sendEmail: vi.fn(async (_params: { to: Array<{ email: string }>; subject: string; textBody: string; htmlBody: string }) => true),
  claim: vi.fn(async (input: { recipients: string[] }) => input.recipients.map((r, i) => ({ id: `d${i}`, recipient: r }))),
  recordOutcome: vi.fn(async () => {}),
  prefs: vi.fn(async () => [] as Array<{ user_id: string; enabled: boolean }>),
  seats: vi.fn(async () => [] as Array<{ role: string; account_id: string | null; status: string }>),
  findUser: vi.fn(async () => ({ id: 'x', email: 'Owner@Example.com', status: 'active' }) as unknown),
  findTenant: vi.fn(async () => ({ id: 't', name: 'Acme Collections' }) as unknown),
  config: {
    mailjet: { apiKey: 'k' } as unknown,
    brand: { name: 'Magick Agency', accent: '#1f3bd6' },
    consoleBaseUrl: 'https://console.example.com/' as string | undefined,
  },
}));

vi.mock('../../../src/config/index.js', () => ({ config: m.config }));
vi.mock('../../../src/notifications/mailjet.client.js', () => ({ sendEmail: m.sendEmail }));
vi.mock('../../../src/db/repositories/notification-delivery.repository.js', () => ({
  notificationDeliveryRepository: { claim: m.claim, recordOutcome: m.recordOutcome },
}));
vi.mock('../../../src/db/repositories/notification-preference.repository.js', () => ({
  notificationPreferenceRepository: { findForUsersAndEvent: m.prefs },
}));
vi.mock('@magick-agency/db/repositories/membership.repository', () => ({
  membershipRepository: { findByUserAndTenant: m.seats },
}));
vi.mock('@magick-agency/db/repositories/user.repository', () => ({
  userRepository: { findById: m.findUser },
}));
vi.mock('@magick-agency/db/repositories/tenant.repository', () => ({
  tenantRepository: { findById: m.findTenant },
}));

import {
  INVITE_CLAIMED_OTHER_ADDRESS_EVENT,
  notifyInviterOfOtherAddressClaim,
} from '../../../src/notifications/invite-claimed-other-address.js';
import { renderInviteClaimedOtherAddressEmail, teamPageUrl } from '../../../src/notifications/templates/invite-claimed-other-address.template.js';
import { findNotificationEvent } from '../../../src/notifications/engine/catalog.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const OTHER_ACCOUNT = '33333333-3333-4333-8333-333333333333';
const INVITE = '44444444-4444-4444-8444-444444444444';
const INVITER = '55555555-5555-4555-8555-555555555555';

const notice = (overrides: Partial<Parameters<typeof notifyInviterOfOtherAddressClaim>[0]> = {}) => ({
  inviteId: INVITE,
  tenantId: TENANT,
  accountId: ACCOUNT as string | null,
  invitedBy: INVITER as string | null,
  invitedEmail: 'priya@acme.example',
  claimedEmail: 'priya.personal@gmail.test' as string | null,
  claimantName: 'Priya S' as string | null,
  ...overrides,
});

const seat = (role: string, account_id: string | null = ACCOUNT, status = 'active') => ({ role, account_id, status });

beforeEach(() => {
  vi.clearAllMocks();
  m.config.mailjet = { apiKey: 'k' };
  m.config.consoleBaseUrl = 'https://console.example.com/';
  m.seats.mockResolvedValue([seat('account_admin')]);
  m.findUser.mockResolvedValue({ id: INVITER, email: 'Owner@Example.com', status: 'active' });
  m.sendEmail.mockResolvedValue(true);
  m.prefs.mockResolvedValue([]);
});

describe('renderInviteClaimedOtherAddressEmail', () => {
  it('names both addresses, the organisation, and says what to do', () => {
    const out = renderInviteClaimedOtherAddressEmail({
      tenantId: TENANT, accountId: ACCOUNT, organisationName: 'Acme Collections',
      invitedEmail: 'priya@acme.example', claimedEmail: 'priya.personal@gmail.test', claimantName: 'Priya S',
      brandName: 'Magick Agency',
    }, 'https://console.example.com/');

    expect(out.subject).toBe('An agent invitation was accepted with a different email address');
    expect(out.textBody).toContain(
      'The agent invitation to Acme Collections you sent to priya@acme.example was accepted by Priya S, signed in with priya.personal@gmail.test.',
    );
    expect(out.textBody).toContain('If not, remove them from Team straight away.');
    expect(out.url).toBe(`https://console.example.com/t/${TENANT}/a/${ACCOUNT}/settings/team`);
    expect(out.textBody).toContain(`Open Team: ${out.url}`);
  });

  it('says so when the sign-in carried no address, and escapes what it is given', () => {
    const out = renderInviteClaimedOtherAddressEmail({
      tenantId: TENANT, accountId: null, organisationName: null,
      invitedEmail: 'a@b.example', claimedEmail: null, claimantName: '<b>x</b>',
      brandName: 'Magick Agency',
    }, undefined);

    expect(out.textBody).toContain('accepted by <b>x</b>, signed in without an email address.');
    expect(out.htmlBody).not.toContain('<b>x</b>');
    expect(out.htmlBody).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(out.url).toBeNull();
  });

  it('links Team unscoped for an organisation-wide seat', () => {
    expect(teamPageUrl({ tenantId: TENANT, accountId: null }, 'https://c.example')).toBe('https://c.example/settings/team');
  });
});

describe('the catalog entry', () => {
  it('is on by default, shown to the roles that can invite', () => {
    expect(findNotificationEvent(INVITE_CLAIMED_OTHER_ADDRESS_EVENT)).toMatchObject({
      category: 'team', cadence: 'immediate', defaultEnabled: true,
      audience: { kind: 'role_floor', minimumRole: 'account_admin' },
    });
  });
});

describe('notifyInviterOfOtherAddressClaim (SEC32)', () => {
  it('mails the sender once, claimed per invitation, and records the outcome', async () => {
    expect(await notifyInviterOfOtherAddressClaim(notice())).toBe('sent');

    expect(m.claim).toHaveBeenCalledWith({
      eventKey: 'team.member.joined_with_other_address',
      tenantId: TENANT,
      accountId: ACCOUNT,
      dedupeKey: `invite-claim:${INVITE}`,
      recipients: ['owner@example.com'],
    });
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
    expect(m.sendEmail.mock.calls[0]![0].to).toEqual([{ email: 'Owner@Example.com' }]);
    expect(m.sendEmail.mock.calls[0]![0].textBody).toContain('priya.personal@gmail.test');
    expect(m.recordOutcome).toHaveBeenCalledWith('d0', 'sent', null);
  });

  it('an organisation-wide sender may be told about any account\'s seat', async () => {
    m.seats.mockResolvedValue([seat('tenant_admin', null)]);
    expect(await notifyInviterOfOtherAddressClaim(notice())).toBe('sent');
  });

  it.each([
    ['no sender on the invitation', () => notice({ invitedBy: null })],
    ['the sender has no seat left', () => { m.seats.mockResolvedValue([]); return notice(); }],
    ['the sender can no longer invite', () => { m.seats.mockResolvedValue([seat('operator')]); return notice(); }],
    ['the sender\'s seat is in another account', () => { m.seats.mockResolvedValue([seat('account_admin', OTHER_ACCOUNT)]); return notice(); }],
    ['an account seat, for an organisation-wide claim', () => notice({ accountId: null })],
    ['the sender turned it off', () => { m.prefs.mockResolvedValue([{ user_id: INVITER, enabled: false }]); return notice(); }],
    ['the sender is deactivated', () => { m.findUser.mockResolvedValue({ id: INVITER, email: 'o@e.example', status: 'inactive' }); return notice(); }],
    ['no mail transport', () => { m.config.mailjet = undefined; return notice(); }],
    ['already sent for this invitation', () => { m.claim.mockResolvedValueOnce([]); return notice(); }],
  ])('skips: %s', async (_name, setup) => {
    expect(await notifyInviterOfOtherAddressClaim(setup())).toBe('skipped');
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it('fails closed on a ledger error: no send rather than a duplicate', async () => {
    m.claim.mockRejectedValueOnce(new Error('db down'));
    expect(await notifyInviterOfOtherAddressClaim(notice())).toBe('failed');
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it('sends when the preference read fails (a security notice missed is worse)', async () => {
    m.prefs.mockRejectedValueOnce(new Error('db down'));
    expect(await notifyInviterOfOtherAddressClaim(notice())).toBe('sent');
  });

  it('never throws, and records a failed send', async () => {
    m.sendEmail.mockResolvedValueOnce(false);
    expect(await notifyInviterOfOtherAddressClaim(notice())).toBe('failed');
    expect(m.recordOutcome).toHaveBeenCalledWith('d0', 'failed', 'transport reported failure');

    m.seats.mockRejectedValueOnce(new Error('db down'));
    expect(await notifyInviterOfOtherAddressClaim(notice())).toBe('failed');
  });
});
