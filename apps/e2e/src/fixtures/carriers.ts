/**
 * A tenant's own Plivo or Twilio account on the simulator, and its numbers opened to callers, as an
 * operator does it in super-admin (docs/inbound.md §8.1) and a supervisor in Settings › Inbound.
 */
import type { ConsoleApi } from './console-api.js';
import { seedPlivoAccount } from './predictive.js';
import { sim } from './sim-client.js';
import { SuperAdminApi, type World } from './world.js';

export interface CarrierSeed {
  provider: 'plivo' | 'twilio';
  credentialId: string;
  /** The account's numbers, E.164, synced into the tenant's caller IDs. */
  callerIds: string[];
  /** The carrier's own id for the account (`sim.failDials`, `sim.plivoRequests`, `sim.twilioRequests`). */
  accountRef: string;
}

export async function seedCarrier(world: World, provider: CarrierSeed['provider']): Promise<CarrierSeed> {
  if (provider === 'plivo') {
    const p = await seedPlivoAccount(world);
    return { provider, credentialId: p.credentialId, callerIds: p.callerIds, accountRef: p.authId };
  }
  const account = await sim.createTwilioAccount(2);
  const api = new SuperAdminApi();
  const { credential } = await api.req<{ credential: { id: string; status: string } }>('POST', '/telephony-credentials', {
    tenant_id: world.tenantId, provider, label: `Twilio ${world.tag}`,
    fields: { account_sid: account.accountSid, auth_token: account.authToken },
  });
  if (credential.status !== 'active') throw new Error(`the Twilio credential is ${credential.status}, not active`);
  await api.req('POST', `/telephony-credentials/${credential.id}/sync-numbers`);
  return { provider, credentialId: credential.id, callerIds: account.numbers, accountRef: account.accountSid };
}

/** Open all day, every day, so a run at any hour takes callers. */
export const ALWAYS_OPEN = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, start: '00:00', end: '24:00' }));

export interface InboundSeed { routeId: string; number: string; numberId: string }

/**
 * The carrier's first number linked to inbound, on a route of the world's account that is open all
 * day (`fields` overrides any of the route's settings).
 */
export async function openInbound(api: ConsoleApi, carrier: CarrierSeed, fields: Record<string, unknown> = {}): Promise<InboundSeed> {
  const root = new SuperAdminApi();
  const number = carrier.callerIds[0]!;
  await root.req('POST', `/telephony-credentials/${carrier.credentialId}/inbound/enable`);
  const state = await root.req<{ numbers: Array<{ phone_number_id: string; phone_number: string }> }>('GET', `/telephony-credentials/${carrier.credentialId}/inbound`);
  const numberId = state.numbers.find((n) => n.phone_number === number)!.phone_number_id;
  await root.req('POST', `/phone-numbers/${numberId}/inbound/link`);
  const { route } = await api.req<{ route: { id: string } }>('POST', '/proxy/agency/inbound/routes', {
    name: 'Main line', timezone: 'Asia/Kolkata', weekly_hours: ALWAYS_OPEN, phone_number_ids: [numberId], ...fields,
  });
  return { routeId: route.id, number, numberId };
}
