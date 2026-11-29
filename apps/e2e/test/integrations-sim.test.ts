/**
 * The simulator's MagickVoice v1 API (`src/sim/integrations.ts`) read by the server's own fetch
 * transport, the one the e2e stack runs with: a registered key's identity in MagickVoice's shape,
 * each scripted refusal as the code the transport raises, an unknown key 401, and every request
 * recorded by key prefix only.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMagickVoiceFetchTransport } from '../../server/src/agency/integrations/magickvoice-fetch-transport.js';
import { INTEGRATIONS_API_PREFIX, IntegrationsApiSim, SIM_CAPABILITIES, SIM_REFUSALS, type SimRefusal } from '../src/sim/integrations.js';

const sim = new IntegrationsApiSim();
let server: http.Server;
let baseUrl: string;
const key = (hex: string) => `mvk_live_${hex.repeat(40 / hex.length)}`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://sim.local').pathname;
    if (!path.startsWith(`${INTEGRATIONS_API_PREFIX}/`)) { res.writeHead(404); res.end(); return; }
    sim.handle(req.method ?? 'GET', path.slice(INTEGRATIONS_API_PREFIX.length), req.headers.authorization, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${INTEGRATIONS_API_PREFIX}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => sim.reset());

const transport = () => createMagickVoiceFetchTransport({ baseUrl, timeoutMs: 2000 });

describe('the simulated MagickVoice v1 API', () => {
  it('answers a registered key\'s identity, as the fetch transport reads it', async () => {
    const k = key('ab');
    sim.register(k, { account: { id: 'acc_x', name: 'Collections North' }, scopes: ['messaging.send'] });
    const me = await transport().me(k);
    expect(me).toMatchObject({
      integration: { name: 'Agency link' }, account: { id: 'acc_x', name: 'Collections North' },
      key: { prefix: k.slice(0, 15) }, scopes: ['messaging.send'], capabilities: SIM_CAPABILITIES,
    });
    expect(Object.keys(me.capabilities)).toHaveLength(20);
    expect(sim.requests).toEqual([{ method: 'GET', path: '/integrations/v1/me', keyPrefix: k.slice(0, 15), status: 200 }]);
    expect(JSON.stringify(sim.requests)).not.toContain(k);
  });

  it.each(Object.keys(SIM_REFUSALS) as SimRefusal[])('answers the scripted refusal %s as MagickVoice does', async (refusal) => {
    const k = key('cd');
    sim.register(k, { refusal });
    const { status, code, message } = SIM_REFUSALS[refusal];
    await expect(transport().me(k)).rejects.toMatchObject({ code, status, message, requestId: 'req_sim_1' });
  });

  it('refuses an unknown key 401, and any other path 404', async () => {
    await expect(transport().me(key('ef'))).rejects.toMatchObject({ code: 'unauthenticated', status: 401, retryable: false });
    const res = await fetch(`${baseUrl}/integrations/v1/messages`);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });

  it('refuses to register a key that is not a MagickVoice key', () => {
    expect(() => sim.register('mvk_live_short', {})).toThrow(/40 lowercase hex/);
  });
});
