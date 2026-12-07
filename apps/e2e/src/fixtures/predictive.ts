/**
 * Seeding for predictive dialling (docs/predictive.md), through the APIs an operator and a
 * supervisor use:
 *  - `seedPlivoAccount`: a Plivo account of the tenant's own on the simulated Plivo, added as the
 *    tenant's credential and its numbers synced, as docs/operations.md "Enabling Plivo for a
 *    tenant" does it (super-admin REST: Telephony Credentials, add, then Sync numbers);
 *  - `enablePredictive`: `agency_predictive_enabled` on for the world's account (Feature Flags,
 *    with the reason the flag requires);
 *  - `uploadAbandonClip`: the clip a customer hears when no agent is free (the `static_audio`
 *    no-agent action).
 */
import pg from 'pg';
import { databaseUrl } from '../env.js';
import { recordingWav } from '../sim/vendors.js';
import type { ConsoleApi, Contact } from './console-api.js';
import { sim } from './sim-client.js';
import { SuperAdminApi, type World } from './world.js';

export interface PlivoSeed {
  /** The tenant's Plivo credential. */
  credentialId: string;
  /** The account's numbers, E.164, synced into the tenant's caller IDs. */
  callerIds: string[];
  /** The simulated account, for `sim.plivoRequests`. */
  authId: string;
}

export async function seedPlivoAccount(world: World): Promise<PlivoSeed> {
  const account = await sim.createPlivoAccount(2);
  const api = new SuperAdminApi();
  const { credential } = await api.req<{ credential: { id: string; status: string } }>('POST', '/telephony-credentials', {
    tenant_id: world.tenantId,
    provider: 'plivo',
    label: `Plivo ${world.tag}`,
    fields: { auth_id: account.authId, auth_token: account.authToken },
  });
  if (credential.status !== 'active') throw new Error(`the Plivo credential is ${credential.status}, not active`);
  const { sync } = await api.req<{ sync: { added: string[] } }>('POST', `/telephony-credentials/${credential.id}/sync-numbers`);
  const missing = account.numbers.filter((n) => !sync.added.includes(n));
  if (missing.length > 0) throw new Error(`the number sync did not add ${missing.join(', ')}: ${JSON.stringify(sync)}`);
  return { credentialId: credential.id, callerIds: account.numbers, authId: account.authId };
}

export async function enablePredictive(world: World): Promise<void> {
  await new SuperAdminApi().req('PUT', '/feature-flags/agency_predictive_enabled/overrides', {
    scope_type: 'account',
    tenant_id: world.tenantId,
    account_id: world.accountId,
    value: true,
    reason: 'E2E: predictive dialling on the simulated Plivo',
  });
}

/**
 * An abandon clip on the world's account, for `abandon_announcement_id`; its id.
 *
 * TEMPORARY FALLBACK (until the abandon-clip routes land on predictive/phase-3): the server has no
 * route that makes an announcement yet. The audio is uploaded through the account's own
 * recordings route (`POST /proxy/agency/inbound/clips`: decoded, checked and stored in the
 * simulated S3 as any upload), and only the `announcements` row naming it is written here, in SQL.
 * Replace this with the clip route (or New campaign's upload) once it exists.
 */
export async function uploadAbandonClip(api: ConsoleApi, world: World): Promise<string> {
  const form = new FormData();
  form.append('name', `Sorry ${world.tag}`);
  form.append('file', new Blob([recordingWav(4)], { type: 'audio/wav' }), 'sorry.wav');
  const { clip } = await api.req<{ clip: { id: string } }>('POST', '/proxy/agency/inbound/clips', form);

  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO announcements (tenant_id, account_id, name, type, audio_file_id)
       VALUES ($1, $2, $3, 'audio', $4) RETURNING id`,
      [world.tenantId, world.accountId, `Sorry ${world.tag}`, clip.id],
    );
    return rows[0]!.id;
  } finally {
    await client.end();
  }
}

export interface PredictiveSetup {
  campaignId: string;
  plivo: PlivoSeed;
  clipId: string;
}

/**
 * The account ready for a predictive campaign, as an operator and a supervisor make it: the
 * tenant's own Plivo account (credential, numbers), the flag on, the clip uploaded.
 */
export async function predictiveReady(api: ConsoleApi, world: World): Promise<{ plivo: PlivoSeed; clipId: string }> {
  const plivo = await seedPlivoAccount(world);
  await enablePredictive(world);
  return { plivo, clipId: await uploadAbandonClip(api, world) };
}

/**
 * A running predictive campaign on the world's own Plivo account, with `contacts` on a shared list
 * and both of the world's agents staffed, through the calls New campaign makes. `minAgents` is the
 * fewest agents for predictive dialling (PD9; 1–1000), kept small so a spec needs two agents, not
 * ten.
 */
export async function predictiveCampaign(
  api: ConsoleApi,
  world: World,
  opts: { name: string; contacts: Contact[]; minAgents: number },
): Promise<PredictiveSetup> {
  const { plivo, clipId } = await predictiveReady(api, world);
  const campaign = await api.createCampaign(world, {
    name: opts.name,
    contacts: opts.contacts,
    wrapupSeconds: 120,
    carrier: { provider: 'plivo', credentialId: plivo.credentialId, callerIds: [plivo.callerIds[0]!] },
    fields: {
      dialling_mode: 'predictive',
      assignment_mode: 'pool',
      predictive_min_agents: opts.minAgents,
      no_agent_action: 'static_audio',
      abandon_announcement_id: clipId,
    },
  });
  return { campaignId: campaign.id, plivo, clipId };
}
