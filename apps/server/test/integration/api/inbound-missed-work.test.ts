import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * ─── Working the Missed inbound list, and the inbound summary, through the real app ─────────
 *
 * `/proxy/agency/inbound/missed/count`, `/missed/:id/assign` and `/inbound/summary`
 * (docs/inbound.md §7, §8.4, §11): the session (Firebase stubbed), tenant context, RBAC, the public
 * routes, `callCore`, the internal handlers (`api/routes/agency/inbound-missed-work.ts`) and the
 * repositories on real Postgres, with the audit rows they write. And the Missed row's life beyond
 * the list: closed on its own when the customer is put through (0028's triggers, seen through the
 * API), the voicemail never cached.
 *
 * What it pins:
 *  1. the count: an agent's own open rows, a supervisor's the account's, capped, whether any row
 *     exists, and served with the inbound flag off;
 *  2. reassign: supervisors only, to an active member of the account or to the account, audited
 *     once per change, refused for a handled row, an outsider or a departed member, another
 *     account's row, a malformed id; the new assignee sees it, the old one no longer does; served
 *     with the flag off;
 *  3. a departed assignee reads `assignee_departed` ("Former member");
 *  4. a call back from the row closes it (`reached`, by that agent) when the call's outcome says
 *     the customer was spoken to (0030), not at the bridge, and never on a voicemail outcome or a
 *     lapse; the contact's booked inbound callback is settled by the call's outcome, so the
 *     campaign does not call again;
 *  5. Reopen: a handled row back on the list, Mark handled's rules (an agent's own; a supervisor's
 *     the account's), idempotent, audited once with how and by whom it had been handled, served
 *     with the flag off; a reopened row closes again on the next conversation;
 *  6. the summary: the numbers from seeded calls (rates, time to answer, sticky hit rate, per agent
 *     with names; closed calls by cause, nobody free and all lines busy apart), the account's own
 *     calls only, ended calls only, supervisors only, the range validated, served with the flag off;
 *  7. a voicemail is answered `Cache-Control: private, no-store`.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'inbound-missed-work-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));
const bucket = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));
vi.mock('../../../src/storage/s3.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/storage/s3.js')>();
  const { Readable } = await import('node:stream');
  return {
    ...actual,
    isStorageConfigured: () => true,
    getFileStream: async (key: string) => {
      const file = bucket.files.get(key);
      if (!file) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      return { body: Readable.from([file]), contentLength: file.length };
    },
  };
});

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  drainAudits, headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import {
  agencyContactRepository,
  agencyInboundCallRepository,
  agencyManualCallRepository,
} from '../../../src/db/repositories/agency.repository.js';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
let accountB: string;
const credentials = new Map<string, string>();
const sup = () => floor.supervisors[0]!;
const agent = (i: number) => floor.agents[i]!;

type Method = 'GET' | 'POST';
function call(method: Method, url: string, actor: Actor, body?: unknown, opts: { f?: TenantFloor; account?: string } = {}) {
  const f = opts.f ?? floor;
  return loaded.app.inject({
    method,
    url: `/proxy/agency/inbound${url}`,
    headers: headersFor(actor, f, {
      ...(opts.account ? { 'x-account-id': opts.account } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }),
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function setFlag(tenant: string, on: boolean): Promise<void> {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_inbound_enabled' AND tenant_id = $1`, [tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
           VALUES ('agency_inbound_enabled', 'tenant', $1, NULL, $2::jsonb)`, [tenant, on ? 'true' : 'false']);
  await getFeatureFlagService().invalidate({ tenantId: tenant });
}

/** Run `fn` with the inbound flag off for the floor's tenant, then on again. */
async function withFlagOff(fn: () => Promise<void>): Promise<void> {
  await setFlag(floor.tenant, false);
  try {
    await fn();
  } finally {
    await setFlag(floor.tenant, true);
  }
}

/** An ended call that reached nobody: an open Missed row. */
async function missed(o: {
  tenant?: string; account?: string; assignee?: string | null; at?: Date; from?: string | null;
  contact?: { contactId: string; campaignId: string }; voicemail?: string;
} = {}): Promise<string> {
  const tenant = o.tenant ?? floor.tenant;
  const row = (await agencyInboundCallRepository.insertArrival({
    tenantId: tenant, accountId: o.account ?? floor.account, routeId: null, phoneNumberId: null,
    provider: 'plivo', telephonyCredentialId: credentials.get(tenant)!, providerCallId: `CA-${randomUUID()}`,
    fromE164: o.from === undefined ? '+447700900123' : o.from, toE164: '+14155550100',
    identification: { match: o.contact ?? null, callerDnc: false, sticky: null },
    answered: true, recordingRequested: false, analysisProfileId: null,
  })).call!;
  await q('UPDATE agency_inbound_calls SET arrived_at = $2 WHERE id = $1', [row.id, o.at ?? new Date(Date.now() - 3_600_000)]);
  await agencyInboundCallRepository.end(row.id, {
    outcome: o.voicemail ? 'voicemail' : 'closed', talkSeconds: null, followUp: { reason: 'closed', assigneeUserId: o.assignee ?? null },
    callbackDueAt: null, voicemailKey: o.voicemail ?? null, voicemailSeconds: o.voicemail ? 3 : null,
  });
  return row.id;
}

async function audits(action: string, resourceId: string) {
  await drainAudits();
  const { rows } = await q(
    `SELECT user_id, account_id, details FROM platform_audit_log WHERE action = $1 AND resource_id = $2`, [action, resourceId]);
  return rows as Array<{ user_id: string; account_id: string; details: Record<string, unknown> }>;
}

const idsOf = (res: { json: () => { rows: Array<{ id: string }> } }) => res.json().rows.map((r) => r.id);

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({
    tenants: 2, agentsPerTenant: 3, supervisorsPerTenant: 1, campaignsPerTenant: 1, campaignStatus: 'running',
  })) as [TenantFloor, TenantFloor];
  accountB = randomUUID();
  await q(`INSERT INTO accounts (id, tenant_id, name, slug, settings, status) VALUES ($1, $2, 'South', $3, '{}'::jsonb, 'active')`,
    [accountB, floor.tenant, `south-${accountB.slice(0, 8)}`]);
  await q(`INSERT INTO telephony_providers (name, display_name) VALUES ('voicelink', 'VoiceLink'), ('plivo', 'Plivo') ON CONFLICT DO NOTHING`);
  for (const f of [floor, other]) {
    const { rows } = await q(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'plivo', 'Main', $2) RETURNING id`,
      [f.tenant, `MA${randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`]);
    credentials.set(f.tenant, rows[0]!.id as string);
    await setFlag(f.tenant, true);
  }
});

afterAll(async () => {
  // 0024's Down refuses while inbound calls exist: leave none for the down → up suites.
  await truncateAll();
  await stopLoadApp(loaded);
});

describe('GET /inbound/missed/count: the nav badge', () => {
  it('counts an agent`s own open rows and a supervisor`s account, says whether any row exists, and is served with the flag off', async () => {
    await q('DELETE FROM agency_inbound_calls');
    const empty = await call('GET', '/missed/count', agent(0));
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toEqual({ open: 0, open_capped: false, has_rows: false });

    const mine = await missed({ assignee: agent(0).id });
    await missed({ assignee: agent(0).id });
    await missed({ assignee: agent(1).id });
    await missed({ assignee: null });
    await missed({ account: accountB, assignee: agent(0).id });
    await missed({ tenant: other.tenant, account: other.account, assignee: null });

    expect((await call('GET', '/missed/count', agent(0))).json()).toEqual({ open: 2, open_capped: false, has_rows: true });
    expect((await call('GET', '/missed/count', agent(2))).json()).toEqual({ open: 0, open_capped: false, has_rows: false });
    expect((await call('GET', '/missed/count', sup())).json()).toEqual({ open: 4, open_capped: false, has_rows: true });

    // Handled rows are not counted, but they are rows to read.
    await call('POST', `/missed/${mine}/handled`, agent(0));
    expect((await call('GET', '/missed/count', agent(0))).json()).toEqual({ open: 1, open_capped: false, has_rows: true });
    // A person's Mark handled says so on the row (0028), beside a row closed because the customer was reached.
    expect((await q('SELECT handled_reason FROM agency_inbound_calls WHERE id = $1', [mine])).rows[0]).toEqual({ handled_reason: 'marked' });

    await withFlagOff(async () => {
      const off = await call('GET', '/missed/count', agent(0));
      expect(off.statusCode, off.body).toBe(200);
      expect(off.json()).toMatchObject({ open: 1, has_rows: true });
    });
  });

  it('stops counting at the cap and says there are more', async () => {
    await q('DELETE FROM agency_inbound_calls');
    const { rows } = await q(
      `INSERT INTO agency_inbound_calls (tenant_id, account_id, provider_call_id, to_e164, from_e164, state, outcome, ended_at,
                                         follow_up_status, follow_up_reason)
       SELECT $1::uuid, $2::uuid, 'CA-cap-' || g || '-' || $3::text, '+14155550100', '+447700900123', 'ended', 'closed', now(), 'open', 'closed'
         FROM generate_series(1, 101) g RETURNING id`, [floor.tenant, floor.account, randomUUID()]);
    expect(rows).toHaveLength(101);
    expect((await call('GET', '/missed/count', sup())).json()).toEqual({ open: 100, open_capped: true, has_rows: true });
    await q('DELETE FROM agency_inbound_calls WHERE id = $1', [rows[0]!.id]);
    expect((await call('GET', '/missed/count', sup())).json()).toEqual({ open: 100, open_capped: false, has_rows: true });
    await q('DELETE FROM agency_inbound_calls');
  });
});

describe('GET /inbound/missed/count?assignee&since (IQ57, IQ50)', () => {
  it('takes the list`s assignee: a supervisor`s `me` is only theirs, `unassigned` anyone`s Team view; an agent`s other values are their own', async () => {
    await q('DELETE FROM agency_inbound_calls');
    await missed({ assignee: agent(0).id });
    await missed({ assignee: agent(0).id });
    await missed({ assignee: sup().id });
    await missed({ assignee: null });
    await missed({ assignee: null });
    await missed({ assignee: null });
    await missed({ account: accountB, assignee: null });
    const count = async (actor: Actor, query: string) => {
      const res = await call('GET', `/missed/count${query}`, actor);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().open as number;
    };
    // A supervisor: the account's (today's default), their own, the unassigned, one person's.
    expect(await count(sup(), '')).toBe(6);
    expect(await count(sup(), '?assignee=me')).toBe(1);
    expect(await count(sup(), '?assignee=unassigned')).toBe(3);
    expect(await count(sup(), `?assignee=${agent(0).id}`)).toBe(2);
    // An agent: their own whatever they ask, except the Team view.
    expect(await count(agent(0), '')).toBe(2);
    expect(await count(agent(0), '?assignee=me')).toBe(2);
    expect(await count(agent(0), `?assignee=${sup().id}`)).toBe(2);
    expect(await count(agent(0), '?assignee=unassigned')).toBe(3);
    expect(await count(agent(2), '?assignee=unassigned')).toBe(3);
    // A malformed value is the surface's ordinary 400, before anything is read.
    for (const bad of ['?assignee=team', '?since=yesterday']) {
      expect((await call('GET', `/missed/count${bad}`, agent(0))).statusCode, bad).toBe(400);
    }
  });

  it('`since`: only the rows whose call arrived at or after it (the customers who rang while the agent was away)', async () => {
    await q('DELETE FROM agency_inbound_calls');
    const pause = new Date(Date.now() - 10 * 60_000);
    await missed({ assignee: agent(0).id, at: new Date(pause.getTime() - 60_000) });
    await missed({ assignee: agent(0).id, at: pause });
    await missed({ assignee: agent(0).id, at: new Date(pause.getTime() + 60_000) });
    await missed({ assignee: agent(1).id, at: new Date(pause.getTime() + 60_000) });
    const since = encodeURIComponent(pause.toISOString());
    expect((await call('GET', `/missed/count?since=${since}`, agent(0))).json()).toEqual({ open: 2, open_capped: false, has_rows: true });
    expect((await call('GET', '/missed/count', agent(0))).json()).toMatchObject({ open: 3 });
    expect((await call('GET', `/missed/count?since=${encodeURIComponent(new Date().toISOString())}`, agent(0))).json())
      .toEqual({ open: 0, open_capped: false, has_rows: false });
    expect((await call('GET', `/missed/count?assignee=me&since=${since}`, sup())).json()).toMatchObject({ open: 0 });
  });
});

describe('IQ49: the Team view (`assignee=unassigned`) and POST /inbound/missed/:id/claim', () => {
  it('an agent reads the account`s unassigned rows (with their voicemails), claims one: theirs, off the Team view, audited once', async () => {
    await q('DELETE FROM agency_inbound_calls');
    const team = await missed({ assignee: null, voicemail: `vm/${randomUUID()}.wav` });
    const second = await missed({ assignee: null });
    const someoneElses = await missed({ assignee: agent(1).id });
    await missed({ account: accountB, assignee: null });
    bucket.files.set((await q('SELECT voicemail_key FROM agency_inbound_calls WHERE id = $1', [team])).rows[0]!.voicemail_key, Buffer.from('RIFF'));

    const view = await call('GET', '/missed?assignee=unassigned', agent(0));
    expect(view.statusCode, view.body).toBe(200);
    expect(idsOf(view).sort()).toEqual([team, second].sort());
    // Without the Team view an agent still reads only their own.
    expect(idsOf(await call('GET', '/missed', agent(0)))).toEqual([]);
    // The Team view's voicemail plays for the agent who may claim it; another agent's row does not.
    expect((await call('GET', `/missed/${team}/voicemail`, agent(0))).statusCode).toBe(200);
    expect((await call('GET', `/missed/${someoneElses}/voicemail`, agent(0))).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });

    const claimed = await call('POST', `/missed/${team}/claim`, agent(0));
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json().call).toMatchObject({ id: team, assignee_user_id: agent(0).id, assignee_name: 'agent 0.0', status: 'open' });
    expect(idsOf(await call('GET', '/missed', agent(0)))).toEqual([team]);
    expect(idsOf(await call('GET', '/missed?assignee=unassigned', agent(2)))).toEqual([second]);
    // Again: answered as it is, not audited twice.
    const again = await call('POST', `/missed/${team}/claim`, agent(0));
    expect(again.statusCode).toBe(200);
    expect(again.json().call).toMatchObject({ assignee_user_id: agent(0).id });
    expect(await audits('agency_inbound_call.claimed', team)).toEqual([
      expect.objectContaining({ user_id: agent(0).id, account_id: floor.account, details: { from: null, to: agent(0).id } }),
    ]);
    // Now it is theirs, the ordinary rules apply: they can mark it handled.
    expect((await call('POST', `/missed/${team}/handled`, agent(0))).statusCode).toBe(200);
  });

  it('only while unassigned: another`s row (claimed first or given) is inbound_missed_call_claimed; a handled one inbound_missed_call_handled; nothing changes', async () => {
    const taken = await missed({ assignee: null });
    expect((await call('POST', `/missed/${taken}/claim`, agent(1))).statusCode).toBe(200);
    const late = await call('POST', `/missed/${taken}/claim`, agent(0));
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'inbound_missed_call_claimed', message: 'Someone else has already taken this missed call.' });
    const given = await missed({ assignee: agent(2).id });
    expect((await call('POST', `/missed/${given}/claim`, agent(0))).json()).toMatchObject({ code: 'inbound_missed_call_claimed' });
    // A supervisor claims by the same rule (their reassign is the way to move another's row).
    expect((await call('POST', `/missed/${given}/claim`, sup())).json()).toMatchObject({ code: 'inbound_missed_call_claimed' });
    const done = await missed({ assignee: null });
    await call('POST', `/missed/${done}/handled`, sup());
    const handled = await call('POST', `/missed/${done}/claim`, agent(0));
    expect(handled.statusCode).toBe(409);
    expect(handled.json()).toMatchObject({ code: 'inbound_missed_call_handled' });
    const rows = await q('SELECT id, follow_up_assignee_user_id AS a FROM agency_inbound_calls WHERE id = ANY($1::uuid[])', [[taken, given, done]]);
    expect(Object.fromEntries(rows.rows.map((r) => [r.id, r.a]))).toEqual({ [taken]: agent(1).id, [given]: agent(2).id, [done]: null });
    expect(await audits('agency_inbound_call.claimed', given)).toEqual([]);
  });

  it('two agents claiming at once: exactly one wins, the other is told who has it', async () => {
    for (let round = 0; round < 5; round++) {
      const id = await missed({ assignee: null });
      const [a, b] = await Promise.all([call('POST', `/missed/${id}/claim`, agent(0)), call('POST', `/missed/${id}/claim`, agent(1))]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
      const winner = a.statusCode === 200 ? agent(0).id : agent(1).id;
      expect((await agencyInboundCallRepository.findMissed(floor.tenant, floor.account, id))!.follow_up_assignee_user_id).toBe(winner);
    }
  });

  it('another account`s or tenant`s row, a malformed id: not found; served with the flag off', async () => {
    const inB = await missed({ account: accountB, assignee: null });
    expect((await call('POST', `/missed/${inB}/claim`, agent(0))).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    const theirs = await missed({ tenant: other.tenant, account: other.account, assignee: null });
    expect((await call('POST', `/missed/${theirs}/claim`, agent(0))).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    expect((await call('POST', '/missed/not-a-uuid/claim', agent(0))).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    const id = await missed({ assignee: null });
    await withFlagOff(async () => {
      const res = await call('POST', `/missed/${id}/claim`, agent(0));
      expect(res.statusCode, res.body).toBe(200);
    });
  });
});

describe('IQ54: match_name on a Missed row', () => {
  it('the matched contact`s name on the list and on every single-row answer; null unmatched, withheld or nameless', async () => {
    await q('DELETE FROM agency_inbound_calls');
    const campaignId = floor.campaigns[0]!;
    const contact = async (context: Record<string, unknown>) => (await q(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, context) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`,
      [campaignId, floor.tenant, floor.account, '+447700900123', JSON.stringify(context)])).rows[0]!.id as string;
    const named = await missed({ assignee: agent(0).id, contact: { contactId: await contact({ full_name: ' Asha Rao ', city: 'Pune' }), campaignId } });
    const nameless = await missed({ assignee: agent(0).id, contact: { contactId: await contact({ city: 'Pune' }), campaignId } });
    const unmatched = await missed({ assignee: agent(0).id });
    const withheld = await missed({ assignee: null, from: null });
    const list = (await call('GET', '/missed', agent(0))).json().rows as Array<{ id: string; match_name: string | null }>;
    expect(Object.fromEntries(list.map((r) => [r.id, r.match_name]))).toEqual({ [named]: 'Asha Rao', [nameless]: null, [unmatched]: null });
    expect((await call('GET', '/missed?assignee=unassigned', agent(0))).json().rows).toEqual([expect.objectContaining({ id: withheld, match_name: null })]);
    expect((await call('POST', `/missed/${named}/handled`, agent(0))).json().call).toMatchObject({ match_name: 'Asha Rao' });
    expect((await call('POST', `/missed/${named}/reopen`, agent(0))).json().call).toMatchObject({ match_name: 'Asha Rao' });
    expect((await call('POST', `/missed/${named}/assign`, sup(), { assignee_user_id: null })).json().call).toMatchObject({ match_name: 'Asha Rao' });
    expect((await call('POST', `/missed/${named}/claim`, agent(1))).json().call).toMatchObject({ match_name: 'Asha Rao' });
  });
});

describe('POST /inbound/missed/:id/assign: a supervisor`s reassign', () => {
  it('moves an open row to a member or to the account, audits each change once, and the new assignee sees it', async () => {
    const id = await missed({ assignee: agent(0).id });
    expect(idsOf(await call('GET', '/missed', agent(0)))).toContain(id);

    const res = await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: agent(1).id });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().call).toMatchObject({ id, assignee_user_id: agent(1).id, assignee_name: 'agent 0.1', assignee_departed: false, status: 'open' });
    expect(idsOf(await call('GET', '/missed', agent(0)))).not.toContain(id);
    expect(idsOf(await call('GET', '/missed', agent(1)))).toContain(id);

    // The same again: answered as it is, not audited twice.
    expect((await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: agent(1).id })).statusCode).toBe(200);
    let rows = await audits('agency_inbound_call.reassigned', id);
    expect(rows).toEqual([expect.objectContaining({ user_id: sup().id, account_id: floor.account, details: { from: agent(0).id, to: agent(1).id } })]);

    // To the account (no one in particular): a supervisor's to work.
    const toAccount = await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: null });
    expect(toAccount.json().call).toMatchObject({ assignee_user_id: null, assignee_name: null, assignee_departed: false });
    rows = await audits('agency_inbound_call.reassigned', id);
    expect(rows.map((r) => r.details)).toEqual(expect.arrayContaining([{ from: agent(1).id, to: null }]));
    expect(rows).toHaveLength(2);
  });

  it('is a supervisor`s: an agent is refused, even for their own row', async () => {
    const id = await missed({ assignee: agent(0).id });
    const res = await call('POST', `/missed/${id}/assign`, agent(0), { assignee_user_id: agent(1).id });
    expect(res.statusCode).toBe(403);
    expect((await agencyInboundCallRepository.findMissed(floor.tenant, floor.account, id))!.follow_up_assignee_user_id).toBe(agent(0).id);
  });

  it('refuses an outsider, a departed member, a handled row, another account`s row, a malformed id or body', async () => {
    const id = await missed({ assignee: null });
    const invalid = async (assignee: string) => {
      const res = await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: assignee });
      expect(res.statusCode, assignee).toBe(400);
      expect(res.json()).toMatchObject({ code: 'inbound_assignee_invalid' });
    };
    await invalid(randomUUID());
    await invalid(other.agents[0]!.id);

    const handled = await missed({ assignee: null });
    await call('POST', `/missed/${handled}/handled`, sup());
    const refused = await call('POST', `/missed/${handled}/assign`, sup(), { assignee_user_id: agent(0).id });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'inbound_missed_call_handled' });

    const inB = await missed({ account: accountB });
    expect((await call('POST', `/missed/${inB}/assign`, sup(), { assignee_user_id: agent(0).id })).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    expect((await call('POST', '/missed/not-a-uuid/assign', sup(), { assignee_user_id: agent(0).id })).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    expect((await call('POST', `/missed/${id}/assign`, sup(), { assignee: agent(0).id })).statusCode).toBe(400);
    expect((await agencyInboundCallRepository.findMissed(floor.tenant, floor.account, id))!.follow_up_assignee_user_id).toBeNull();
  });

  it('is served with the inbound flag off: the follow-up of calls that came in goes on', async () => {
    const id = await missed({ assignee: null });
    await withFlagOff(async () => {
      const res = await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: agent(2).id });
      expect(res.statusCode, res.body).toBe(200);
    });
  });
});

describe('a departed assignee', () => {
  it('reads as departed on the list and cannot be given more rows', async () => {
    const departed = agent(2);
    const id = await missed({ assignee: departed.id });
    await q(`UPDATE memberships SET status = 'revoked' WHERE user_id = $1`, [departed.id]);
    try {
      const rows = (await call('GET', '/missed', sup())).json().rows as Array<Record<string, unknown>>;
      expect(rows.find((r) => r['id'] === id)).toMatchObject({ assignee_user_id: departed.id, assignee_departed: true });
      const res = await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: departed.id });
      expect(res.json()).toMatchObject({ code: 'inbound_assignee_invalid' });
      // Reassigned to someone who is here, it is theirs.
      const moved = await call('POST', `/missed/${id}/assign`, sup(), { assignee_user_id: agent(0).id });
      expect(moved.json().call).toMatchObject({ assignee_user_id: agent(0).id, assignee_departed: false });
    } finally {
      await q(`UPDATE memberships SET status = 'active' WHERE user_id = $1`, [departed.id]);
    }
  });
});

describe('a call back from a Missed row that connects', () => {
  it('closes the row as reached by that agent on the call`s outcome, not the bridge, and the outcome settles the contact`s inbound callback', async () => {
    const phone = '+447700900777';
    const campaign = floor.campaigns[0]!;
    const contact = (await q(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, state) VALUES ($1, $2, $3, $4, 'pending') RETURNING id`,
      [campaign, floor.tenant, floor.account, phone])).rows[0]!.id as string;
    const id = await missed({ from: phone, assignee: agent(0).id, contact: { contactId: contact, campaignId: campaign } });
    const due = new Date(Date.now() + 3_600_000);
    expect(await agencyContactRepository.bookInboundCallback({ tenantId: floor.tenant, contactId: contact, dueAt: due })).not.toBeNull();
    const other = await missed({ from: '+447700900778', assignee: agent(0).id });

    // Call back: the soft phone logs to the matched campaign, so the call claims the contact (SP6).
    const claim = await agencyContactRepository.claimForManual(campaign, contact);
    expect(claim.outcome).toBe('claimed');
    const session = (await q(
      `INSERT INTO agency_agent_sessions (kind, campaign_id, tenant_id, account_id, agent_user_id, state, break_reason)
       VALUES ('softphone', NULL, $1, $2, $3, 'break', 'soft_phone') RETURNING id`, [floor.tenant, floor.account, agent(0).id])).rows[0]!.id as string;
    const created = await agencyManualCallRepository.create({
      tenantId: floor.tenant, accountId: floor.account, sessionId: session, agentUserId: agent(0).id, campaignId: campaign,
      contact: { contactId: contact, claimed: true, priorState: 'pending' },
      destinationE164: phone, callerId: '+14155550100', fields: {}, recordingRequested: false, analysisProfileId: null,
      dncOverride: null, hoursOverrideNote: null, callbackOfInboundCallId: null,
    });
    expect(created.ok).toBe(true);
    const manual = (created as { ok: true; call: { id: string } }).call;
    await agencyManualCallRepository.advanceState(manual.id, 'dialing');
    // Ringing: not reached yet.
    expect(idsOf(await call('GET', '/missed', agent(0)))).toContain(id);
    await agencyManualCallRepository.advanceState(manual.id, 'bridged');
    // Put through, but nobody has said who answered: still to follow up (a machine answers too).
    expect(idsOf(await call('GET', '/missed', agent(0)))).toContain(id);
    await agencyManualCallRepository.end(manual.id, { outcome: 'connected', endReason: 'remote_hangup', talkSeconds: 40 });
    expect(idsOf(await call('GET', '/missed', agent(0)))).toContain(id);
    // The agent's outcome says they spoke to the customer: the row closes in the outcome's write.
    const saved = await agencyManualCallRepository.recordDisposition({
      id: manual.id, code: 'interested', source: 'campaign', notes: null, callbackAt: null, actorUserId: agent(0).id, onBehalf: false,
    });
    expect(saved.ok).toBe(true);

    expect(idsOf(await call('GET', '/missed', agent(0)))).not.toContain(id);
    expect(idsOf(await call('GET', '/missed', agent(0)))).toContain(other);
    const handled = (await call('GET', '/missed?status=handled', agent(0))).json().rows as Array<Record<string, unknown>>;
    expect(handled.find((r) => r['id'] === id)).toMatchObject({
      status: 'handled', handled_reason: 'reached', handled_by_user_id: agent(0).id, handled_by_name: 'agent 0.0',
    });
    // The callback is still booked until the contact is settled, but the contact is claimed: pacing cannot dial it.
    expect((await q('SELECT state, callback_source FROM agency_contacts WHERE id = $1', [contact])).rows[0])
      .toEqual({ state: 'in_flight', callback_source: 'inbound' });

    // The agent's outcome settles the contact: the inbound callback goes with it.
    await agencyContactRepository.settleFromManual({
      manualCallId: manual.id, decision: { contactState: 'completed', nextAttemptAt: null, suppressedReason: null },
      charge: 'attempt', lastOutcome: 'connected', lastDisposition: 'interested',
    });
    expect((await q('SELECT state, callback_source, callback_due_at FROM agency_contacts WHERE id = $1', [contact])).rows[0])
      .toEqual({ state: 'completed', callback_source: null, callback_due_at: null });
  });

  it('a call back answered by voicemail, or whose outcome lapses, leaves the row to follow up', async () => {
    const phone = '+447700900779';
    const id = await missed({ from: phone, assignee: agent(1).id });
    const session = (await q(
      `INSERT INTO agency_agent_sessions (kind, campaign_id, tenant_id, account_id, agent_user_id, state, break_reason)
       VALUES ('softphone', NULL, $1, $2, $3, 'break', 'soft_phone') RETURNING id`, [floor.tenant, floor.account, agent(1).id])).rows[0]!.id as string;
    /** An untagged soft-phone call to the number, put through and ended. */
    const putThrough = async (): Promise<string> => {
      const created = await agencyManualCallRepository.create({
        tenantId: floor.tenant, accountId: floor.account, sessionId: session, agentUserId: agent(1).id, campaignId: null,
        contact: null, destinationE164: phone, callerId: '+14155550100', fields: {}, recordingRequested: false,
        analysisProfileId: null, dncOverride: null, hoursOverrideNote: null, callbackOfInboundCallId: null,
      });
      expect(created.ok).toBe(true);
      const manual = (created as { ok: true; call: { id: string } }).call.id;
      await agencyManualCallRepository.advanceState(manual, 'dialing');
      await agencyManualCallRepository.advanceState(manual, 'bridged');
      await agencyManualCallRepository.end(manual, { outcome: 'connected', endReason: 'remote_hangup', talkSeconds: 20 });
      return manual;
    };

    const machine = await putThrough();
    expect((await agencyManualCallRepository.recordDisposition({
      id: machine, code: 'voicemail', source: 'softphone', notes: null, callbackAt: null, actorUserId: agent(1).id, onBehalf: false,
    })).ok).toBe(true);
    expect(idsOf(await call('GET', '/missed', agent(1)))).toContain(id);

    const lapsed = await putThrough();
    await q(`UPDATE agency_manual_calls SET ended_at = now() - interval '2 hours' WHERE id = $1`, [lapsed]);
    expect((await agencyManualCallRepository.lapseUnsettled({ lapseMs: 60_000 })).map((c) => c.id)).toContain(lapsed);
    expect((await q('SELECT disposition_code FROM agency_manual_calls WHERE id = $1', [lapsed])).rows[0]).toEqual({ disposition_code: 'no_disposition' });
    expect(idsOf(await call('GET', '/missed', agent(1)))).toContain(id);
  });
});

describe('POST /inbound/missed/:id/reopen', () => {
  async function handledRow(assignee: string | null): Promise<string> {
    const id = await missed({ assignee });
    expect((await call('POST', `/missed/${id}/handled`, sup())).statusCode).toBe(200);
    return id;
  }

  it('an agent reopens their own handled row: back on their list, audited once with how and by whom it had been handled', async () => {
    const id = await handledRow(agent(0).id);
    const res = await call('POST', `/missed/${id}/reopen`, agent(0));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().call).toMatchObject({
      id, status: 'open', handled_reason: null, handled_by_user_id: null, handled_by_name: null, handled_at: null,
      assignee_user_id: agent(0).id, assignee_name: 'agent 0.0',
    });
    expect(idsOf(await call('GET', '/missed', agent(0)))).toContain(id);
    // Again: answered as it is, not audited twice.
    const again = await call('POST', `/missed/${id}/reopen`, agent(0));
    expect(again.statusCode).toBe(200);
    expect(again.json().call).toMatchObject({ id, status: 'open' });
    const rows = await audits('agency_inbound_call.reopened', id);
    expect(rows).toEqual([expect.objectContaining({
      user_id: agent(0).id, account_id: floor.account, details: { handled_reason: 'marked', handled_by_user_id: sup().id },
    })]);
  });

  it('an agent cannot reopen another`s row or the account`s; a supervisor reopens any of the account`s, a row closed as reached too', async () => {
    const theirs = await handledRow(agent(1).id);
    const accounts = await handledRow(null);
    for (const id of [theirs, accounts]) {
      const res = await call('POST', `/missed/${id}/reopen`, agent(0));
      expect(res.statusCode, id).toBe(404);
      expect(res.json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
      expect((await agencyInboundCallRepository.findMissed(floor.tenant, floor.account, id))!.follow_up_status).toBe('handled');
    }
    const reached = await missed({ assignee: agent(1).id });
    await q(`UPDATE agency_inbound_calls SET follow_up_status = 'handled', handled_reason = 'reached', handled_by_user_id = $2, handled_at = now() WHERE id = $1`,
      [reached, agent(2).id]);
    for (const id of [theirs, accounts, reached]) {
      const res = await call('POST', `/missed/${id}/reopen`, sup());
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().call).toMatchObject({ status: 'open', handled_reason: null });
    }
    expect((await audits('agency_inbound_call.reopened', reached))[0]!.details).toEqual({ handled_reason: 'reached', handled_by_user_id: agent(2).id });
  });

  it('refuses another account`s row and a malformed id, and is served with the flag off', async () => {
    const inB = await missed({ account: accountB });
    await q(`UPDATE agency_inbound_calls SET follow_up_status = 'handled', handled_reason = 'marked', handled_at = now() WHERE id = $1`, [inB]);
    expect((await call('POST', `/missed/${inB}/reopen`, sup())).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    expect((await agencyInboundCallRepository.findMissed(floor.tenant, accountB, inB))!.follow_up_status).toBe('handled');
    expect((await call('POST', '/missed/not-a-uuid/reopen', sup())).json()).toMatchObject({ code: 'inbound_missed_call_not_found' });
    const id = await handledRow(null);
    await withFlagOff(async () => {
      const res = await call('POST', `/missed/${id}/reopen`, sup());
      expect(res.statusCode, res.body).toBe(200);
    });
  });

  it('a reopened row closes again on the customer`s next conversation', async () => {
    const phone = '+447700900780';
    const id = await missed({ from: phone, assignee: agent(0).id });
    await q(`UPDATE agency_inbound_calls SET follow_up_status = 'handled', handled_reason = 'reached', handled_at = now() WHERE id = $1`, [id]);
    expect((await call('POST', `/missed/${id}/reopen`, agent(0))).statusCode).toBe(200);
    // The customer rings again and is put through: the reopened row closes as any open row would.
    const later = (await agencyInboundCallRepository.insertArrival({
      tenantId: floor.tenant, accountId: floor.account, routeId: null, phoneNumberId: null, provider: 'plivo',
      telephonyCredentialId: credentials.get(floor.tenant)!, providerCallId: `CA-${randomUUID()}`, fromE164: phone, toE164: '+14155550100',
      identification: { match: null, callerDnc: false, sticky: null }, answered: true, recordingRequested: false, analysisProfileId: null,
    })).call!;
    await q(`UPDATE agency_inbound_calls SET state = 'offered', session_id = $2, offered_at = now(), offer_count = 1 WHERE id = $1`, [later.id, randomUUID()]);
    await q(`UPDATE agency_inbound_calls SET state = 'connected', bridged_at = now(), answered_by_user_id = $2 WHERE id = $1`, [later.id, agent(2).id]);
    expect((await agencyInboundCallRepository.findMissed(floor.tenant, floor.account, id))).toMatchObject({
      follow_up_status: 'handled', handled_reason: 'reached', handled_by_user_id: agent(2).id,
    });
    await q('UPDATE agency_inbound_calls SET state = \'ended\', outcome = \'answered\', ended_at = now(), settled_at = now(), session_id = NULL WHERE id = $1', [later.id]);
  });
});

describe('GET /inbound/summary', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n, 10));
  const range = (from: Date, to: Date) => `/summary?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;

  /** An ended call in `account`, arrived at `at`, with `o`'s columns. */
  async function ended(at: Date, o: Record<string, unknown>, account = floor.account, tenant = floor.tenant) {
    const cols = {
      tenant_id: tenant, account_id: account, provider_call_id: `CA-${randomUUID()}`, to_e164: '+14155550100',
      from_e164: '+447700900123', state: 'ended', arrived_at: at, ended_at: new Date(at.getTime() + 300_000), ...o,
    };
    const keys = Object.keys(cols);
    await q(`INSERT INTO agency_inbound_calls (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(cols));
  }
  const answeredBy = (who: string, waitSeconds: number, talk: number, at: Date, sticky: string | null = null) => ({
    outcome: 'answered', bridged_at: new Date(at.getTime() + waitSeconds * 1000), answered_by_user_id: who, talk_seconds: talk,
    ...(sticky ? { sticky_user_id: sticky, sticky_reason: 'owner' } : {}),
  });

  beforeAll(async () => {
    await q('DELETE FROM agency_inbound_calls');
    const a0 = agent(0).id;
    const a1 = agent(1).id;
    // Five answered: waits 10, 20, 30, 40, 100 s.
    await ended(day(0), answeredBy(a0, 10, 60, day(0), a0));
    await ended(day(0), answeredBy(a0, 20, 120, day(0), a1));
    await ended(day(1), answeredBy(a1, 30, 30, day(1)));
    await ended(day(1), answeredBy(a1, 40, 90, day(1), a1));
    await ended(day(2), answeredBy(a0, 100, 0, day(2)));
    // Two abandoned (one had a sticky agent), one overflow, one busy, one queue voicemail.
    await ended(day(2), { outcome: 'abandoned_in_queue', follow_up_status: 'open', follow_up_reason: 'abandoned_in_queue', sticky_user_id: a0, sticky_reason: 'owner' });
    await ended(day(2), { outcome: 'abandoned_in_queue', follow_up_status: 'handled', follow_up_reason: 'abandoned_in_queue', handled_at: day(3), handled_reason: 'marked' });
    await ended(day(3), { outcome: 'overflow', follow_up_status: 'open', follow_up_reason: 'overflow' });
    await ended(day(3), { outcome: 'overflow_no_capacity', follow_up_status: 'open', follow_up_reason: 'overflow_no_capacity' });
    await ended(day(3), { outcome: 'voicemail', voicemail_key: 'vm/q', follow_up_status: 'open', follow_up_reason: 'overflow' });
    // After hours: closed (with a sticky agent: outside the sticky rate), a voicemail out of hours,
    // and a closed call with no cause recorded on a route (read as out of hours).
    const routeId = (await q(
      `INSERT INTO agency_inbound_routes (tenant_id, account_id, name, timezone) VALUES ($1, $2, $3, 'UTC') RETURNING id`,
      [floor.tenant, floor.account, `Summary ${randomUUID().slice(0, 6)}`])).rows[0]!.id as string;
    await ended(day(4), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', sticky_user_id: a1, sticky_reason: 'owner', closed_cause: 'hours' });
    await ended(day(4), { outcome: 'voicemail', voicemail_key: 'vm/c', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'hours' });
    await ended(day(4), { outcome: 'closed', follow_up_status: 'handled', follow_up_reason: 'closed', handled_at: day(5), handled_reason: 'marked', route_id: routeId });
    // Closed for another cause: the kill switch (two), a number with no route (one; and one with
    // no cause recorded and no route), an inactive credential (not served). None is out of hours.
    await ended(day(5), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'switched_off', route_id: routeId });
    await ended(day(5), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'switched_off', route_id: routeId });
    await ended(day(5), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'no_route' });
    await ended(day(5), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed' });
    await ended(day(5), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'credential_inactive', route_id: routeId });
    // The account on hold (docs/tenant-access.md TA9): closed, counted apart, outside the rates.
    await ended(day(5), { outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'account_on_hold', route_id: routeId });
    // Not served: failed and refused.
    await ended(day(4), { outcome: 'failed', follow_up_status: 'open', follow_up_reason: 'failed' });
    await ended(day(4), { outcome: 'rejected' });
    // Outside: before the range, another account, another tenant, and a call still live.
    await ended(day(-3), answeredBy(a0, 5, 5, day(-3)));
    await ended(day(1), answeredBy(a0, 5, 5, day(1)), accountB);
    await ended(day(1), { outcome: 'closed' }, other.account, other.tenant);
    await q(`INSERT INTO agency_inbound_calls (tenant_id, account_id, provider_call_id, to_e164, state, arrived_at, queued_at)
             VALUES ($1, $2, $3, '+14155550100', 'queued', $4, $4)`, [floor.tenant, floor.account, `CA-${randomUUID()}`, day(2)]);
  });

  it('adds up the account`s ended calls in the range', async () => {
    const res = await call('GET', range(day(0), day(7)), sup());
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      from: day(0).toISOString(),
      to: day(7).toISOString(),
      calls: 21,
      open_hours_calls: 11,
      after_hours: 3,
      switched_off: 2,
      no_route: 2,
      account_on_hold: 1,
      answered: 5,
      answer_rate_pct: 45.5,
      abandoned: 2,
      abandon_rate_pct: 18.2,
      avg_answer_seconds: 40,
      // 90th percentile, interpolated: 40 + 0.6 × (100 − 40).
      p90_answer_seconds: 76,
      voicemails: 2,
      overflow: 2,
      nobody_free: 1,
      lines_busy: 1,
      not_served: 3,
      sticky_calls: 4,
      sticky_answered: 2,
      sticky_hit_rate_pct: 50,
      missed: 15,
      missed_handled: 2,
      agents: [
        { user_id: agent(0).id, name: 'agent 0.0', answered: 3, talk_seconds: 180 },
        { user_id: agent(1).id, name: 'agent 0.1', answered: 2, talk_seconds: 120 },
      ],
    });
  });

  it('a range with nothing in it is zeros and no rates', async () => {
    const res = await call('GET', range(day(20), day(21)), sup());
    expect(res.json()).toMatchObject({
      calls: 0, answered: 0, answer_rate_pct: null, abandon_rate_pct: null, avg_answer_seconds: null, p90_answer_seconds: null,
      sticky_hit_rate_pct: null, agents: [],
    });
  });

  it('is a supervisor`s, validates the range, and is served with the flag off', async () => {
    expect((await call('GET', range(day(0), day(7)), agent(0))).statusCode).toBe(403);
    for (const bad of [range(day(7), day(0)), range(day(0), day(100)), '/summary?from=yesterday&to=today', '/summary']) {
      expect((await call('GET', bad, sup())).statusCode, bad).toBe(400);
    }
    await withFlagOff(async () => {
      const res = await call('GET', range(day(0), day(7)), sup());
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().calls).toBe(21);
    });
  });
});

describe('a Missed row`s voicemail', () => {
  it('is never cached: Cache-Control private, no-store', async () => {
    const key = `inbound-voicemail/${floor.tenant}/${floor.account}/${randomUUID()}.wav`;
    bucket.files.set(key, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(96, 1)]));
    const id = await missed({ assignee: agent(0).id, voicemail: key });
    const res = await call('GET', `/missed/${id}/voicemail`, agent(0));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
});
