/**
 * A predictive campaign on GosSIP (docs/gossip.md GS9), for the suites on the fake edge and on the
 * real one: its flag, its clip (a real file in this replica's clip cache), its agents on real
 * station sockets, and the brake climbed by its own rule before anybody is due to be called.
 */
import { randomBytes } from 'node:crypto';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { writeTtsFile } from '../../../src/tts/tts-file-cache.js';
import { insertAgencyContact } from '../agency/agency-factories.js';
import {
  ACCOUNT, TENANT, dials, gossipCampaign, joinAgent, mediaOf, waitFor, type EdgeMedia, type GossipDial, type GossipRig, type Station,
} from './gossip-rig.js';

/** `agency_predictive_enabled` for the account. */
export async function setPredictiveFlag(on: boolean): Promise<void> {
  await getTestPool().query(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_predictive_enabled' AND tenant_id = $1`, [TENANT]);
  await getTestPool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
     VALUES ('agency_predictive_enabled', 'account', $1, $2, $3::jsonb)`, [TENANT, ACCOUNT, on ? 'true' : 'false']);
  await getFeatureFlagService().invalidate({ tenantId: TENANT });
}

/** The announcement a customer nobody could take hears: a tone of `ms`. */
export async function apology(ms = 400): Promise<string> {
  const hash = randomBytes(20).toString('hex');
  const samples = 8 * ms;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * 440 * i) / 8000)), i * 2);
  writeTtsFile(hash, pcm, 8000, 1);
  const { rows: [file] } = await getTestPool().query<{ id: string }>(
    `INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key,
                              pcm_audio_hash, pcm_sample_rate, pcm_channels)
     VALUES ($1, $2, $3, $3, 'sorry.wav', 'audio/wav', 1, $4, $5, 8000, 1) RETURNING id`,
    [TENANT, ACCOUNT, `sorry-${hash.slice(0, 8)}`, `audio/${hash}.wav`, hash]);
  const { rows: [announcement] } = await getTestPool().query<{ id: string }>(
    `INSERT INTO announcements (tenant_id, account_id, name, type, audio_file_id, is_active)
     VALUES ($1, $2, $3, 'audio', $4, true) RETURNING id`, [TENANT, ACCOUNT, `Sorry ${hash.slice(0, 8)}`, file!.id]);
  return announcement!.id;
}

/** The nth contact's number; the first is {@link gossipCampaign}'s own. */
export const customer = (n: number): string => `+9198123458${String(n).padStart(2, '0')}`;

/** A running predictive campaign with nobody due yet ({@link release}). */
export async function predictiveCampaign(contacts: number, over: Record<string, unknown> = {}, to: (n: number) => string = customer): Promise<string> {
  await setPredictiveFlag(true);
  const { campaignId } = await gossipCampaign({
    dialling_mode: 'predictive', assignment_mode: 'pool', no_agent_action: 'static_audio', abandon_announcement_id: await apology(),
    predictive_ceiling: 2, predictive_target_abandoned_pct: 2, abandonment_ceiling_pct: 3, predictive_min_agents: 1, ...over,
  }, to(0));
  for (let i = 1; i < contacts; i++) {
    await insertAgencyContact(campaignId, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: to(i), source_row_number: i + 1 });
  }
  await getTestPool().query(`UPDATE agency_contacts SET next_attempt_at = now() + interval '1 hour' WHERE campaign_id = $1`, [campaignId]);
  return campaignId;
}

/** `n` agents join and wait. */
export async function seat(rig: Pick<GossipRig, 'origin'>, campaignId: string, n: number): Promise<Station[]> {
  const stations: Station[] = [];
  for (let i = 0; i < n; i++) stations.push(await joinAgent(rig as GossipRig, campaignId));
  return stations;
}

/** The brake up at `ratio` by its own 15 s rule: free agents seen, nobody waiting. Nobody is due meanwhile. */
export async function climbTo(campaignId: string, ratio: number): Promise<void> {
  const { pacing } = getAgencyRuntime()!;
  await waitFor(`a ratio of ${ratio}`, async () => {
    await pacing.tickOnce(campaignId);
    await pacing.runPredictiveCadence();
    return (pacing.predictive!.ratioNow(campaignId) ?? 0) >= ratio;
  }, 20_000, () => JSON.stringify(pacing.predictive!.samples()));
}

/** Everybody not called yet may be called now. */
export async function release(campaignId: string): Promise<void> {
  await getTestPool().query(`UPDATE agency_contacts SET next_attempt_at = now() WHERE campaign_id = $1 AND state = 'pending'`, [campaignId]);
}

export interface AttemptRow {
  id: string; contact_id: string; webrtc_call_id: string | null; state: string; outcome: string | null; abandon_reason: string | null;
  reserved_agent_id: string | null; answered: boolean; contact_state: string; attempt_count: number; our_fault_attempts: number; phone: string;
}

/** The campaign's attempts with their contacts, oldest first. */
export async function attemptsOf(campaignId: string): Promise<AttemptRow[]> {
  const { rows } = await getTestPool().query<AttemptRow>(
    `SELECT a.id, a.contact_id, a.webrtc_call_id, a.state, a.outcome, a.abandon_reason, a.reserved_agent_id,
            a.answered_at IS NOT NULL AS answered, c.state AS contact_state, c.attempt_count, c.our_fault_attempts, c.phone_e164 AS phone
       FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id
      WHERE a.campaign_id = $1 ORDER BY a.created_at, a.id`, [campaignId]);
  return rows;
}

/** Five tries at everything, an hour apart, so that nobody is called twice in a test. */
export const RETRY = JSON.stringify(Object.fromEntries(['busy', 'no_answer', 'failed', 'unreachable', 'orphaned', 'canceled', 'abandoned']
  .map((o) => [o, { max_attempts: 5, delay_minutes: 60 }])));

export const quiet = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
export const stateOf = async (s: Station): Promise<string | undefined> => (await getAgencyRuntime()!.agents.get(s.sessionId))?.state;
/** The agent leaves the floor for a while. */
export const away = (s: Station): Promise<unknown> => getAgencyRuntime()!.agents.set(s.sessionId, 'break');

export interface Ringing { dial: GossipDial; callId: string; edgeCallId: string }

/** The floor on the fake edge: what rings there, who picks up, and what became of each. */
export function predictiveFloor(current: () => GossipRig) {
  /** The nth call the edge took, placed here too. */
  const ringing = async (nth: number): Promise<Ringing> => {
    const { edge, bridge } = current();
    const edgeCallId = await waitFor(`call ${nth + 1} at the edge`, () => edge.callIds[nth], 15_000);
    const session = await waitFor('its answer kept', () => [...bridge.getActiveCallIds()]
      .map((id) => bridge.getSession(id)).find((s) => s?.providerCallId === edgeCallId));
    return { edgeCallId, callId: session.callId, dial: dials(edge).find((d) => d.client_ref === session.callId)! };
  };
  /** The person picks up: the edge says so and opens the audio. */
  const pickUp = async (call: Ringing): Promise<EdgeMedia> => {
    const media = mediaOf(current(), call);
    await Promise.all([current().edge.answer(call.edgeCallId), media.connect()]);
    return media;
  };
  /** `agents` seated and waiting, the brake at two calls each, and `contacts` just released to them. */
  const floor = async (agents: number, contacts: number, over: Record<string, unknown>): Promise<{ campaignId: string; stations: Station[] }> => {
    const campaignId = await predictiveCampaign(contacts, { retry_policy: RETRY, ...over });
    const stations = await seat(current(), campaignId, agents);
    await climbTo(campaignId, 2);
    await release(campaignId);
    return { campaignId, stations };
  };
  const attemptFor = async (campaignId: string, call: Ringing): Promise<AttemptRow> =>
    (await attemptsOf(campaignId)).find((a) => a.webrtc_call_id === call.callId)!;
  const settled = (campaignId: string, call: Ringing, ms = 15_000): Promise<AttemptRow> => waitFor('the attempt settled', async () => {
    const a = await attemptFor(campaignId, call);
    return a?.outcome && a.contact_state !== 'in_flight' ? a : null;
  }, ms);
  /** The calls asked for; the client may post one dial again under the same key. */
  const callsDialled = (): number => new Set(dials(current().edge).map((d) => d.client_ref)).size;
  const answered = (campaignId: string): Promise<number> => attemptsOf(campaignId).then((a) => a.filter((x) => x.answered).length);
  return { answered, attemptFor, callsDialled, floor, pickUp, ringing, settled };
}

/** How many calls the trunk takes at once. */
export async function trunkOf(lines: number): Promise<void> {
  await getTestPool().query(`UPDATE gossip_trunks SET config = jsonb_set(config, '{max_channels}', to_jsonb($1::int))`, [lines]);
}
