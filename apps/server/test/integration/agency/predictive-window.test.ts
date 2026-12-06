import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from './agency-factories.js';
import {
  windowSamples,
  type AttemptTiming,
  type WindowSamples,
} from '@magick-agency/domain/predictive/estimates';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const { agencyPredictiveWindowRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { ATTEMPTS_SQL, timingOf } = await import('../../../scripts/predictive-go-no-go.js');
type AttemptRow = import('../../../scripts/predictive-go-no-go.js').AttemptRow;

/**
 * Predictive dialling, stage 1 (docs/predictive.md §6): the one statement the estimates
 * refresher runs per interval, on real Postgres.
 *
 * - It computes exactly the domain's `windowSamples` (the reference definition) on the same rows:
 *   every edge of the dial half and the handle half is seeded, and the SQL's counts and samples
 *   must equal what the domain reads from the rows as they stand in the table.
 * - Running campaigns only: a paused or draft campaign is absent, a running one with no dial is a
 *   row of zeros.
 * - Each campaign carries its live sessions (not those that left).
 */

const AT = new Date('2026-12-06T10:00:00.000Z');
const ago = (sec: number) => new Date(AT.getTime() - sec * 1000);

async function contactOf(campaignId: string, tenantId: string) {
  return insertAgencyContact(campaignId, { tenant_id: tenantId });
}

/** An attempt with its own contact (one live attempt per contact). */
async function seed(campaign: { id: string; tenant_id: string }, over: Record<string, unknown>) {
  const contact = await contactOf(campaign.id, campaign.tenant_id);
  return insertAgencyAttempt(campaign.id, contact.id, { tenant_id: campaign.tenant_id, ...over });
}

/** A handled call: talk `talk` s from the bridge, then `wrap` s of wrap-up (null: none), freed `freedAgo` s before AT. */
async function handled(
  campaign: { id: string; tenant_id: string },
  freedAgo: number, talk: number, wrap: number | null, over: Record<string, unknown> = {},
) {
  const ended = freedAgo + (wrap ?? 0);
  const bridged = ended + talk;
  return seed(campaign, {
    state: 'ended', outcome: 'connected',
    dialed_at: ago(bridged + 6), answered_at: ago(bridged + 0.5), bridged_at: ago(bridged), ended_at: ago(ended),
    ...(wrap === null ? {} : {
      wrapup_seconds: 30, wrapup_started_at: ago(ended), wrapup_ended_at: ago(freedAgo),
      wrapup_resolution: 'disposition_submitted',
    }),
    ...over,
  });
}

/**
 * The campaign's rows as the domain reads them, through the go/no-go's own read and mapping
 * (`ATTEMPTS_SQL`, `timingOf`), so that read runs on real Postgres too. The look-back is long
 * enough to reach the pinned instant.
 */
async function timingsOf(campaignId: string): Promise<AttemptTiming[]> {
  const { rows } = await getTestPool().query<AttemptRow>(ATTEMPTS_SQL, ['36500', [campaignId]]);
  return rows.map(timingOf);
}

/** The samples compared as sorted lists to the microsecond (the SQL has no row order). */
function expectSameSamples(actual: WindowSamples, expected: WindowSamples): void {
  expect({
    resolvedDials: actual.resolvedDials, answeredDials: actual.answeredDials, unresolvedDials: actual.unresolvedDials,
  }).toEqual({
    resolvedDials: expected.resolvedDials, answeredDials: expected.answeredDials, unresolvedDials: expected.unresolvedDials,
  });
  for (const key of ['timeToAnswerSec', 'handleSec', 'wrapupSec'] as const) {
    const a = [...actual[key]].sort((x, y) => x - y);
    const e = [...expected[key]].sort((x, y) => x - y);
    expect(a.length, key).toBe(e.length);
    a.forEach((v, i) => expect(v, `${key}[${i}]`).toBeCloseTo(e[i]!, 6));
  }
  // Pairing: each handle sample's wrap-up is its own (sum, not just the two lists).
  expect(actual.handleSec.reduce((s, v) => s + v, 0)).toBeCloseTo(expected.handleSec.reduce((s, v) => s + v, 0), 6);
}

describe('AgencyPredictiveWindowRepository.windows (real Postgres)', () => {
  beforeEach(truncateAll);
  afterAll(closeTestPool);

  it('computes exactly the domain\'s windowSamples on the same rows, every edge seeded', async () => {
    const a = await insertAgencyCampaign({ status: 'running' });
    // ── The dial half ──
    await seed(a, { state: 'ended', outcome: 'abandoned', dialed_at: ago(200), answered_at: ago(193), ended_at: ago(190) });
    await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(300), ended_at: ago(270) });
    await seed(a, { state: 'ended', outcome: 'failed', dialed_at: ago(76), ended_at: ago(75.5) });
    await seed(a, { state: 'dialing', dialed_at: ago(100) }); // older than the settle, still ringing: unresolved
    await seed(a, { state: 'dialing', dialed_at: ago(30) }); // younger than the settle: out
    await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(74), ended_at: ago(60) }); // young: out
    await seed(a, { state: 'ended', outcome: 'abandoned', dialed_at: ago(20), answered_at: ago(15), ended_at: ago(10) }); // young: out
    await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(600), ended_at: ago(570) }); // on the window's edge: out
    await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(700), ended_at: ago(670) }); // older: out
    await seed(a, { state: 'queued' }); // never dialled
    // Not paced: an agent's own dial and a wrap-up redial are out of the dial half (in the handle half below).
    const first = await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(400), ended_at: ago(380), agent_manual: true });
    await seed(a, { state: 'ended', outcome: 'abandoned', dialed_at: ago(200), answered_at: ago(195), ended_at: ago(190), redial_of_attempt_id: first.id, redial_number: 1 });
    // ── The handle half ──
    await handled(a, 30, 90, null); // no wrap-up: wrap-up 0
    await handled(a, 100, 1400, 25); // dialled ~25 min ago, freed in the window
    await handled(a, 250, 60, 12, { wrapup_resolution: 'auto_return' });
    await handled(a, 60, 45, 5, { agent_manual: true }); // an agent's own call: a handle sample, not a dial
    await handled(a, 40, 60, 12, { wrapup_resolution: 'forced' }); // does not measure the work: out
    await handled(a, 40, 60, 12, { wrapup_ended_at: null, wrapup_resolution: null }); // still in wrap-up: out
    await handled(a, 40, 60, null, { outcome: 'orphaned' }); // out
    await handled(a, 40, 3700, 0); // dialled past the lookback: out
    await handled(a, 700, 60, 10); // freed before the window: out
    await handled(a, -5, 60, 10); // freed after AT (a pinned instant): out

    const rows = await agencyPredictiveWindowRepository.windows({ at: AT });
    expect(rows).toHaveLength(1);
    const expected = windowSamples(await timingsOf(a.id), AT.getTime());
    // The seeding reaches every branch: none of these is vacuous.
    // Resolved: the abandoned, rang-out and failed dials, and the five handled calls dialled 75–600 s ago.
    expect(expected).toMatchObject({ resolvedDials: 8, answeredDials: 6, unresolvedDials: 1 });
    expect(expected.handleSec).toHaveLength(4);
    expectSameSamples(rows[0]!, expected);
    expect([...rows[0]!.handleSec].sort((x, y) => x - y)).toEqual([90, 72, 50, 1425].sort((x, y) => x - y));
    expect([...rows[0]!.wrapupSec].sort((x, y) => x - y)).toEqual([0, 5, 12, 25]);
  });

  it('with a window wider than the handle lookback, still equals windowSamples: the lookback bounds the handle half only', async () => {
    const a = await insertAgencyCampaign({ status: 'running' });
    const opts = { windowSec: 7200, handleLookbackSec: 3600 };
    // Paced dials older than the lookback and inside the window: the dial half counts them.
    await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(5000), ended_at: ago(4970) });
    await seed(a, { state: 'ended', outcome: 'abandoned', dialed_at: ago(4000), answered_at: ago(3993), ended_at: ago(3990) });
    await seed(a, { state: 'ended', outcome: 'no_answer', dialed_at: ago(7300), ended_at: ago(7270) }); // past the window: out
    // Handled calls: freed in the window, but only those dialled within the lookback are handle samples.
    await handled(a, 4000, 90, 10); // dialled ~4106 s ago: a dial, not a handle sample
    await handled(a, 2000, 90, 10); // dialled ~2106 s ago: both
    await handled(a, 100, 3700, 0); // dialled ~3806 s ago, freed in the window: a dial, not a handle sample

    const rows = await agencyPredictiveWindowRepository.windows({ at: AT, ...opts });
    expect(rows).toHaveLength(1);
    const expected = windowSamples(await timingsOf(a.id), AT.getTime(), opts);
    // Not vacuous: the dials past the lookback are counted, the handle calls dialled past it are not.
    expect(expected).toMatchObject({ resolvedDials: 5, answeredDials: 4, unresolvedDials: 0 });
    expect(expected.handleSec).toEqual([100]);
    expectSameSamples(rows[0]!, expected);
  });

  it('agrees with the domain at now() when no instant is pinned', async () => {
    const a = await insertAgencyCampaign({ status: 'running' });
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      await seed(a, {
        state: 'ended', outcome: 'abandoned',
        dialed_at: new Date(now - (120 + i * 30) * 1000), answered_at: new Date(now - (110 + i * 30) * 1000),
        ended_at: new Date(now - (100 + i * 30) * 1000),
      });
    }
    const [row] = await agencyPredictiveWindowRepository.windows();
    expectSameSamples(row!, windowSamples(await timingsOf(a.id), now));
  });

  it('reads running campaigns only, a quiet running campaign as zeros, each with its live sessions', async () => {
    const running = await insertAgencyCampaign({ status: 'running' });
    const otherTenant = randomUUID();
    const quiet = await insertAgencyCampaign({ status: 'running', tenant_id: otherTenant });
    const paused = await insertAgencyCampaign({ status: 'paused' });
    const draft = await insertAgencyCampaign({ status: 'draft' });
    const stopped = await insertAgencyCampaign({ status: 'stopped' });
    for (const c of [running, paused, draft, stopped]) {
      await seed(c, { state: 'ended', outcome: 'no_answer', dialed_at: ago(200), ended_at: ago(170) });
    }
    const s1 = await insertAgentSession(running.id);
    const s2 = await insertAgentSession(running.id, { state: 'on_call' });
    await insertAgentSession(running.id, { left_at: ago(60), state: 'offline' }); // left: not live
    const sq = await insertAgentSession(quiet.id, { tenant_id: otherTenant });
    await insertAgentSession(paused.id);

    const rows = await agencyPredictiveWindowRepository.windows({ at: AT });
    const byId = new Map(rows.map((r) => [r.campaign_id, r]));
    expect([...byId.keys()].sort()).toEqual([running.id, quiet.id].sort());
    expect(byId.get(running.id)).toMatchObject({ tenant_id: running.tenant_id, resolvedDials: 1, answeredDials: 0 });
    expect([...byId.get(running.id)!.session_ids].sort()).toEqual([s1.id, s2.id].sort());
    expect(byId.get(quiet.id)).toEqual({
      tenant_id: otherTenant, campaign_id: quiet.id,
      resolvedDials: 0, answeredDials: 0, unresolvedDials: 0,
      timeToAnswerSec: [], handleSec: [], wrapupSec: [], session_ids: [sq.id],
    });
  });

  it('reads nothing with no running campaign', async () => {
    const paused = await insertAgencyCampaign({ status: 'paused' });
    await seed(paused, { state: 'ended', outcome: 'no_answer', dialed_at: ago(200), ended_at: ago(170) });
    expect(await agencyPredictiveWindowRepository.windows({ at: AT })).toEqual([]);
  });
});
