import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
/*
 * What agents can see (docs/decisions.md AV) on the frames an agent's station receives, against
 * real Postgres and Redis: the `reserved` panel the dialer sends (the same dialer and harness as
 * `agency-context-ordering.test.ts`) and an inbound call's matched contact
 * (`loadInboundPanelContext` + `inboundCallToWire`, as the connector builds every inbound frame).
 * Hidden means NOT SENT: each case checks the serialised frame, not a field the client would hide.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { closeTestPool, closeTestRedis, flushTestRedis, getTestPool, getTestRedis, truncateAll } from '../setup/test-utils.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from './agency-factories.js';

vi.mock('@magick-agency/db', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('../../../src/config/index.js', () => ({ config: { redis: { keyPrefix: '' }, telephony: {} } }));

const { AgentStateMachine, AGENT_LEASE_MS } = await import('../../../src/agency/agent-state-machine.js');
const { AgencyDialer } = await import('../../../src/agency/agency-dialer.js');
const { WrapupManager } = await import('../../../src/agency/wrapup-manager.js');
const { BreakRegistry } = await import('@magick-agency/domain/break-manager');
const { agencyAttemptRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { loadInboundPanelContext, inboundCallToWire } = await import('../../../src/agency/inbound/inbound-call-wire.js');
const { owedSoftphoneCall, setAvailableGuarded } = await import('../../../src/agency/softphone/session-guard.js');

class FakeStationSocket extends EventEmitter {
  readyState = 1;
  readonly frames: { event: string; [k: string]: unknown }[] = [];
  send(raw: string): void { this.frames.push(JSON.parse(raw)); }
  close(): void { this.readyState = 3; }
}

function fakeStations(sessionId: string, socket: FakeStationSocket) {
  return {
    socketFor: (id: string) => (id === sessionId ? socket : undefined),
    isLocallyOwned: (id: string) => id === sessionId,
    send: (id: string, frame: unknown) => {
      if (id !== sessionId || socket.readyState !== 1) return false;
      socket.send(JSON.stringify(frame));
      return true;
    },
  } as never;
}

/** A bridge that never answers: the `reserved` panel is all this file reads. */
const silentBridge = {
  onLifecycle: () => () => {},
  async createBridgedCall() { return { id: randomUUID() }; },
};

const ME = randomUUID();
const OTHER = randomUUID();
const NUMBER = '+919876543210';
const CONTEXT = { name: 'Asha Rao', city: 'Pune', loan_no: 'LN-42', alt_mobile: '9811122233', remark: 'Prefers evenings' };
const DISPLAY = {
  roles: { name: 'name', place: 'city' },
  facts: [{ column: 'loan_no', label: 'Loan', key: 'loan_no' }],
  types: { alt_mobile: 'phone' },
};

async function users(): Promise<void> {
  for (const [id, name] of [[ME, 'Meera Iyer'], [OTHER, 'Ravi Kumar']] as const) {
    await getTestPool().query(
      `INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [id, `uid-${id}`, `${id}@example.test`, name],
    );
  }
}

/** A campaign with `agent_visibility`, one contact, and two earlier calls: one by ME, one by OTHER. */
async function seed(visibility: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  await users();
  const campaign = await insertAgencyCampaign({
    status: 'running', agent_visibility: JSON.stringify(visibility), context_display: JSON.stringify(DISPLAY), record_calls: true, ...extra,
  });
  const contact = await insertAgencyContact(campaign.id, { phone_e164: NUMBER, context: JSON.stringify(CONTEXT) });
  const mine = await insertAgentSession(campaign.id, { agent_user_id: ME, state: 'offline', left_at: new Date() });
  const theirs = await insertAgentSession(campaign.id, { agent_user_id: OTHER, state: 'offline', left_at: new Date() });
  const ended = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const priorMine = await insertAgencyAttempt(campaign.id, contact.id, {
    reserved_agent_id: mine.id, state: 'ended', outcome: 'connected', disposition_code: 'interested', notes: 'my note',
    dialed_at: ended(61), ended_at: ended(60), attempt_number: 1,
  });
  const priorTheirs = await insertAgencyAttempt(campaign.id, contact.id, {
    reserved_agent_id: theirs.id, state: 'ended', outcome: 'connected', disposition_code: 'voicemail', notes: 'their note',
    promise_date: '2026-12-30', promise_amount: '500.00', dialed_at: ended(31), ended_at: ended(30), attempt_number: 2,
  });
  for (let i = 0; i < 3; i++) {
    await insertAgencyAttempt(campaign.id, contact.id, {
      reserved_agent_id: theirs.id, state: 'ended', outcome: 'no_answer', dialed_at: ended(200 + i), ended_at: ended(199 + i), attempt_number: 3 + i,
    });
  }
  return { campaign, contact, priorMine, priorTheirs };
}

async function reservedFrame(visibility: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const seeded = await seed(visibility, extra);
  const { campaign, contact } = seeded;
  const redis = getTestRedis();
  const agents = new AgentStateMachine(redis, '');
  const session = await insertAgentSession(campaign.id, { agent_user_id: ME, state: 'available' });
  const socket = new FakeStationSocket();
  const stations = fakeStations(session.id, socket);
  const wrapup = new WrapupManager(stations, agents, (id: string): Promise<unknown> => dialer.releaseAgent(id));
  const dialer = new AgencyDialer(silentBridge as never, stations, agents, wrapup, new BreakRegistry());
  dialer.start();
  await agents.set(session.id, 'available', { leaseMs: AGENT_LEASE_MS.available });
  await agents.reserve(session.id, `${campaign.id}:${contact.id}`);
  const attempt = await agencyAttemptRepository.create({
    campaignId: campaign.id, contactId: contact.id, tenantId: campaign.tenant_id, accountId: campaign.account_id,
    callerId: '+919000000001', reservedAgentId: session.id,
  });
  const { rows: [c] } = await getTestPool().query('SELECT * FROM agency_campaigns WHERE id = $1', [campaign.id]);
  const { rows: [k] } = await getTestPool().query('SELECT * FROM agency_contacts WHERE id = $1', [contact.id]);
  await dialer.executeDial({
    attemptId: attempt!.id, campaignId: campaign.id, contactId: contact.id, sessionId: session.id, ownerReplica: 'r1',
    tenantId: campaign.tenant_id, accountId: campaign.account_id, callerId: '+919000000001', attemptNumber: 6,
    bridgeGraceMs: attempt!.bridge_grace_ms, campaign: c, contact: k, agentUserId: ME,
  } as never);
  dialer.stop();
  const frame = socket.frames.find((f) => f.event === 'reserved');
  expect(frame, 'no reserved frame was sent').toBeDefined();
  return { ...seeded, frame: frame!, raw: JSON.stringify(frame) };
}

beforeEach(async () => {
  await truncateAll();
  await flushTestRedis();
});
afterAll(async () => {
  await closeTestRedis();
  await closeTestPool();
});

describe('the reserved panel', () => {
  it('the defaults send what they always did: the number in full, every column, every earlier call', async () => {
    const { frame } = await reservedFrame({});
    const attempt = frame['attempt'] as Record<string, unknown>;
    expect(attempt['phone_e164']).toBe(NUMBER);
    expect(attempt['context']).toEqual(CONTEXT);
    expect(attempt['prior_attempts']).toHaveLength(5);
  });

  it('each earlier call says who took it ("by me" for this agent) and its type', async () => {
    const { frame, priorMine, priorTheirs } = await reservedFrame({});
    const priors = (frame['attempt'] as { prior_attempts: Array<Record<string, unknown>> }).prior_attempts;
    expect(priors.find((p) => p['attempt_id'] === priorTheirs.id)).toMatchObject({ agent_name: 'Ravi Kumar', by_me: false, call_type: 'dialler' });
    expect(priors.find((p) => p['attempt_id'] === priorMine.id)).toMatchObject({ agent_name: 'Meera Iyer', by_me: true });
  });

  it('a masked number is not on the wire at all', async () => {
    const { raw, frame } = await reservedFrame({}, { phone_display: 'masked' });
    expect((frame['attempt'] as Record<string, unknown>)['phone_e164']).toBe('98••• ••210');
    expect(raw).not.toContain('9876543210');
    expect(raw).not.toContain('9811122233');
  });

  it('name only: the name and nothing else of the row; card facts only: the card\'s columns', async () => {
    const named = await reservedFrame({ customer_details: 'name_only' });
    expect((named.frame['attempt'] as Record<string, unknown>)['context']).toEqual({ name: 'Asha Rao' });
    expect(named.raw).not.toContain('LN-42');
    expect(named.raw).not.toContain('Prefers evenings');
    await truncateAll();
    const card = await reservedFrame({ customer_details: 'card_facts' });
    expect((card.frame['attempt'] as Record<string, unknown>)['context']).toEqual({ name: 'Asha Rao', city: 'Pune', loan_no: 'LN-42' });
    expect(card.raw).not.toContain('Prefers evenings');
  });

  it('call history: off sends [], last 3 the newest three', async () => {
    const off = await reservedFrame({ call_history: 'off' });
    expect((off.frame['attempt'] as Record<string, unknown>)['prior_attempts']).toEqual([]);
    await truncateAll();
    const three = await reservedFrame({ call_history: 'last_3' });
    const priors = (three.frame['attempt'] as { prior_attempts: Array<Record<string, unknown>> }).prior_attempts;
    expect(priors.map((p) => p['attempt_id'])).toEqual([three.priorTheirs.id, three.priorMine.id, expect.any(String)]);
  });

  it('past outcomes off: another agent\'s outcome, notes and promise are not sent; the agent\'s own are', async () => {
    const { frame, raw, priorMine, priorTheirs } = await reservedFrame({ past_outcomes: false });
    const priors = (frame['attempt'] as { prior_attempts: Array<Record<string, unknown>> }).prior_attempts;
    expect(priors.find((p) => p['attempt_id'] === priorTheirs.id)).toMatchObject({ disposition_code: null, notes: null });
    expect(priors.find((p) => p['attempt_id'] === priorMine.id)).toMatchObject({ disposition_code: 'interested', notes: 'my note' });
    expect(raw).not.toContain('their note');
    expect(raw).not.toContain('2026-12-30');
  });
});

describe('an inbound call\'s matched contact', () => {
  async function inboundFrame(visibility: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const { campaign, contact, priorMine, priorTheirs } = await seed(visibility, extra);
    const call = {
      id: randomUUID(), tenant_id: campaign.tenant_id, account_id: campaign.account_id, route_id: null,
      matched_contact_id: contact.id, matched_campaign_id: campaign.id, campaign_id: campaign.id, campaign_source: 'contact',
    };
    const ctx = await loadInboundPanelContext(call as never);
    const row = {
      ...call, session_id: randomUUID(), state: 'offered', outcome: null, from_e164: NUMBER, to_e164: '+912000000000',
      caller_dnc: false, sticky_user_id: null, sticky_reason: null, settled_at: null, bridged_at: null, ended_at: null,
      offered_at: new Date(), queued_at: null, arrived_at: new Date(), offer_channel: 'station', ringing_at: null, accepted_at: null,
      talk_seconds: null, disposition_code: null, notes: null, callback_at: null, promise_date: null, promise_amount: null,
      dispositioned_by_user_id: null, dispositioned_on_behalf: false, recording_requested: false,
    };
    const wire = inboundCallToWire(row as never, ctx, ME);
    return { wire, raw: JSON.stringify(wire), ctx, priorMine, priorTheirs };
  }

  it('the defaults: the whole row and every earlier call, named', async () => {
    const { wire, priorMine } = await inboundFrame({});
    expect(wire.match!.context).toEqual(CONTEXT);
    expect(wire.match!.prior_attempts).toHaveLength(5);
    expect(wire.match!.prior_attempts.find((p) => p.attempt_id === priorMine.id)).toMatchObject({ by_me: true, agent_name: 'Meera Iyer' });
  });

  it('name only and masked: the name alone; call history off: [] (both keys still sent)', async () => {
    const { wire, raw, ctx } = await inboundFrame({ customer_details: 'name_only', call_history: 'off' }, { phone_display: 'masked' });
    expect(wire.match!.context).toEqual({ name: 'Asha Rao' });
    expect(wire.match!.prior_attempts).toEqual([]);
    expect(raw).not.toContain('9811122233');
    expect(raw).not.toContain('LN-42');
    // The server's own readers keep the row as read (the caller's name for the logs).
    expect(ctx.match!.context).toEqual(CONTEXT);
  });

  it('past outcomes off: judged against the agent the call is offered to', async () => {
    const { wire, priorMine, priorTheirs } = await inboundFrame({ past_outcomes: false });
    expect(wire.match!.prior_attempts.find((p) => p.attempt_id === priorTheirs.id)).toMatchObject({ notes: null, disposition_code: null });
    expect(wire.match!.prior_attempts.find((p) => p.attempt_id === priorMine.id)).toMatchObject({ notes: 'my note' });
  });
});

describe('the soft phone\'s 409 manual_call_live (the session routes\' refusal)', () => {
  it('carries the contact as the tagged campaign lets agents see it, never whole', async () => {
    const { campaign, contact } = await seed({ customer_details: 'name_only', call_history: 'off' }, { phone_display: 'masked' });
    const session = await insertAgentSession(campaign.id, { agent_user_id: ME, state: 'break', kind: 'softphone', campaign_id: null });
    const { rows: [call] } = await getTestPool().query(
      `INSERT INTO agency_manual_calls (tenant_id, account_id, session_id, agent_user_id, destination_e164, caller_id, campaign_id, contact_id, state)
       VALUES ($1, $2, $3, $4, $5, '+919000000001', $6, $7, 'ringing') RETURNING id`,
      [campaign.tenant_id, campaign.account_id, session.id, ME, NUMBER, campaign.id, contact.id],
    );
    const agents = new AgentStateMachine(getTestRedis(), '');
    const owed = await owedSoftphoneCall(agents, session.id);
    expect(owed!.id).toBe(call.id);
    expect(owed!.contact).toMatchObject({ context: { name: 'Asha Rao' }, prior_attempts: [] });
    expect(JSON.stringify(owed)).not.toContain('LN-42');
    const refused = await setAvailableGuarded(agents, session.id);
    expect(refused).toMatchObject({ ok: false, refusal: { code: 'manual_call_live' } });
    expect(JSON.stringify(refused)).not.toContain('LN-42');
  });
});
