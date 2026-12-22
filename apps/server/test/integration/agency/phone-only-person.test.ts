import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAccount, insertTenant, insertUser } from '../setup/factories.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from './agency-factories.js';

vi.mock('@magick-agency/db', async (orig) => ({ ...(await orig<object>()), getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', async (orig) => ({ ...(await orig<object>()), getPool: () => getTestPool() }));

const sendEmail = vi.hoisted(() => vi.fn(async (_params: { to: Array<{ email: string }> }) => true));
vi.mock('../../../src/notifications/mailjet.client.js', () => ({ sendEmail }));
vi.mock('../../../src/config/index.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/config/index.js')>();
  return { ...actual, config: { ...actual.config, mailjet: { apiKey: 'k' } } };
});

const {
  agencyAttemptRepository, agencyCallSettingsRepository, agencyCustomerHistoryRepository, actionRunRepository, reportSubscriptionRepository,
} = await import('../../../src/db/repositories/agency.repository.js');
const { enrichAssignedAgents, resolveAgentNames } = await import('../../../src/agency/agency-agent-identity.js');
const { fetchActivityPage } = await import('../../../src/agency/agency-activity.service.js');
const { resetAuditRetentionCache } = await import('../../../src/audit/audit-retention.js');
const { sendAgencyReportReadyEmails } = await import('../../../src/notifications/agency-report-ready.js');
const { sendAgencyCampaignCompletionEmail } = await import('../../../src/notifications/agency-campaign-completion.js');

/**
 * A person who signs in with a mobile number has no email address (docs/mobile-number-sign-in.md
 * MN2). On real Postgres, through each read that names a person with its own SQL or its own rule:
 * their name, else `Mobile ending 4821` (MN7), never the whole number (MN11), and no mail (MN15).
 * Every other list names people through `resolveAgentNames`, the first case.
 */

const NUMBER = '+919800000001';
let tenant: string;
let account: string;

interface Case { who: string; name: string | null; email: string | null; phone: string | null; label: string | null; outside: string | null }
const CASES: Case[] = [
  { who: 'a named person with a number', name: 'Ravi', email: null, phone: '+919876544821', label: 'Ravi', outside: 'Ravi' },
  { who: 'an unnamed person with a number', name: null, email: null, phone: '+919876544821', label: 'Mobile ending 4821', outside: null },
  { who: 'a person with a number and a blank name', name: ' \t\n', email: null, phone: '+919876544821', label: 'Mobile ending 4821', outside: null },
  { who: 'an unnamed person with an email address', name: null, email: 'asha@acme.example', phone: null, label: 'asha@acme.example', outside: 'asha@acme.example' },
];

async function person(c: Pick<Case, 'name' | 'email' | 'phone'>, role = 'agent'): Promise<string> {
  const { id } = await insertUser({ display_name: c.name, email: c.email, phone_e164: c.phone });
  await getTestPool().query('INSERT INTO memberships (user_id, tenant_id, account_id, role) VALUES ($1, $2, $3, $4)', [id, tenant, account, role]);
  return id as string;
}

const own = () => ({ tenant_id: tenant, account_id: account });

/** The person took a connected call of a contact of a campaign with one rule, and booked its callback. */
async function call(userId: string) {
  const campaign = await insertAgencyCampaign({ ...own(), status: 'running', automation_rules: JSON.stringify([{ id: 'r' }]) });
  const contact = await insertAgencyContact(campaign.id, { ...own(), phone_e164: NUMBER });
  const session = await insertAgentSession(campaign.id, { ...own(), agent_user_id: userId });
  const attempt = await insertAgencyAttempt(campaign.id, contact.id, {
    ...own(), reserved_agent_id: session.id, state: 'ended', outcome: 'connected', ended_at: new Date(), callback_at: new Date(),
  });
  return { campaign: campaign.id as string, contact: contact.id as string, attempt: attempt.id as string };
}

beforeEach(async () => {
  await truncateAll();
  resetAuditRetentionCache();
  sendEmail.mockClear();
  tenant = (await insertTenant()).id;
  account = (await insertAccount({ tenant_id: tenant })).id;
});
afterAll(closeTestPool);

describe.each(CASES)('$who', (c) => {
  it('is named in every list by the shared lookup', async () => {
    const id = await person(c);
    expect((await resolveAgentNames([id], tenant)).get(id)).toBe(c.label);
  });

  it('is named on a campaign\'s staffing list, apart from the email address', async () => {
    const id = await person(c);
    const assigned_at = new Date();
    const [row] = await enrichAssignedAgents([{ user_id: id, assigned_at }] as never, tenant);
    // Exactly these keys: the whole number is not on the row.
    expect(row).toEqual({ user_id: id, name: c.email ? null : c.label, email: c.email, role: 'agent', assigned_at });
  });

  it('is named in the activity log', async () => {
    const id = await person(c);
    const campaign = randomUUID();
    await getTestPool().query(
      `INSERT INTO platform_audit_log (tenant_id, account_id, user_id, actor_type, action, resource_type, resource_id, campaign_id, details)
       VALUES ($1, $2, $3, 'human', 'agency_campaign.paused', 'agency_campaign', $4, $4, '{}'::jsonb)`,
      [tenant, account, id, campaign]);
    const page = await fetchActivityPage({ tenantId: tenant, campaignId: campaign, accountId: account, limit: 5, cursor: { master: null, core: null } });
    expect(page.rows.map((r) => r.actor.display)).toEqual([c.label]);
    if (c.phone) expect(JSON.stringify(page)).not.toContain(c.phone);
  });

  it('is named on a customer\'s earlier calls and as who booked a callback', async () => {
    const id = await person(c);
    const { contact } = await call(id);
    const [prior] = await agencyAttemptRepository.findPriorForContactLineage(contact, randomUUID());
    expect(prior!.agent_name).toBe(c.label);
    expect(await agencyCustomerHistoryRepository.latestBookings({ tenantId: tenant, accountIds: [account] }, NUMBER, [contact]))
      .toEqual([{ contact_id: contact, booked_by_user_id: id, booked_by_name: c.label }]);
  });

  it('is named among the agents on no running campaign', async () => {
    const id = await person(c);
    expect(await agencyCallSettingsRepository.listMembersWithStaffing(tenant, account, ['running']))
      .toEqual([{ user_id: id, name: c.label, roles: ['agent'], on_taggable_campaign: false }]);
  });

  it('gives an automation\'s message to a customer a name or none, never the ending of their number', async () => {
    const { attempt } = await call(await person(c));
    expect((await actionRunRepository.readAttemptFacts(attempt))!.agent_name).toBe(c.outside);
  });
});

it('the agents on no running campaign come in the order of what they are called', async () => {
  for (const [name, email, phone] of [[null, null, '+919876540002'], ['zoya', null, '+919876540003'], ['Arun', 'z@acme.example', null], [null, 'bala@acme.example', null]] as const) {
    await person({ name, email, phone });
  }
  expect((await agencyCallSettingsRepository.listMembersWithStaffing(tenant, account, ['running'])).map((m) => m.name))
    .toEqual(['Arun', 'bala@acme.example', 'Mobile ending 0002', 'zoya']);
});

describe('mail (MN15)', () => {
  const phoneOnly = { name: 'Ravi', email: null, phone: '+919876544821' };
  const withEmail = { name: 'Asha', email: 'asha@acme.example', phone: null };
  const run = (over: Record<string, unknown>) => ({
    id: randomUUID(), tenant_id: tenant, account_id: account, kind: 'agent', subject_id: randomUUID(), status: 'ready', files: [], formats: ['pdf'],
    local_from: '2026-11-01', local_to: '2026-11-02', timezone: 'Asia/Kolkata', truncated: false, email_me: false, requested_by: null, subscription_id: null, ...over,
  }) as never;

  it('a report the person asked to be emailed about is counted skipped: nothing sent, nothing claimed, nothing failed', async () => {
    const id = await person(phoneOnly);
    expect(await sendAgencyReportReadyEmails(run({ requested_by: id, email_me: true }), { retentionDays: 90 })).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await getTestPool().query('SELECT 1 FROM notification_deliveries')).rowCount).toBe(0);
  });

  // MN3 keeps such a person an agent, so neither list should ever hold one: the send must not depend on it.
  it('a scheduled report and a finished campaign go to the supervisors who have an address', async () => {
    const without = await person(phoneOnly, 'account_admin');
    const supervisor = await person(withEmail, 'account_admin');
    const sub = await reportSubscriptionRepository.create({
      tenantId: tenant, accountId: account, kind: 'account', subjectId: account, cadence: 'daily', sendLocalTime: '08:00', sendWeekday: null, sendMonthday: null,
      timezone: 'Asia/Kolkata', formats: ['pdf'], recipientUserIds: [without, supervisor], enabled: false, nextRunAt: null, createdBy: supervisor,
    });
    expect(await sendAgencyReportReadyEmails(run({ kind: 'account', subject_id: account, subscription_id: sub.id }), { retentionDays: 90 }))
      .toEqual({ sent: 1, skipped: 1, failed: 0 });
    expect(await sendAgencyCampaignCompletionEmail({ tenantId: tenant, accountId: account, campaignId: randomUUID(), status: 'completed' }))
      .toEqual({ sent: true, recipients: 1 });
    expect(sendEmail.mock.calls.map(([p]) => p.to)).toEqual([[{ email: withEmail.email }], [{ email: withEmail.email }]]);
  });
});
