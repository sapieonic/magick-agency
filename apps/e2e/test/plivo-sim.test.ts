/**
 * The simulated Plivo (`src/sim/plivo.ts`) as the server meets it: its REST API under `/plivo`
 * (where the preload sends `api.plivo.com`), one account per credential, and the callbacks it
 * posts back, checked with the server's own V3 signature verifier. The media stream is exercised
 * by the browser suite (`specs/19-predictive.spec.ts`), not here.
 */
import http from 'node:http';
import querystring from 'node:querystring';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyPlivoV3Signature } from '../../server/src/telephony/plivo/plivo-signature.js';
import { Simulator } from '../src/sim/index.js';
import type { SimPlivoAccount } from '../src/sim/plivo.js';

interface Posted { path: string; params: Record<string, string>; signed: boolean }

const PUBLIC = 'https://e2e.invalid/api/v1/webhooks/plivo';
let sim: Simulator;
let server: http.Server;
let account: SimPlivoAccount;
const posted: Posted[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const params = querystring.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, string>;
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v]));
      const signed = verifyPlivoV3Signature([account.authToken], { method: 'POST', url: `https://e2e.invalid${req.url}`, params, headers });
      posted.push({ path: req.url ?? '', params, signed });
      // An answer XML with no <Stream>: the simulated carrier ends the call. `/slow` takes its time.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Speak>Hello</Speak></Response>');
      }, req.url?.startsWith('/api/v1/webhooks/plivo/slow') ? 300 : 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sim = new Simulator({ port: 0, projectId: 'demo-x', voicelink: { username: 'u', password: 'p' }, serverOrigin: origin, seed: 7 });
  await sim.start();
  account = await sim.plivo.createAccount({ numbers: 2 });
});
afterAll(async () => {
  await sim.stop();
  await new Promise<void>((r) => server.close(() => r()));
});

const basic = (id: string, token: string) => `Basic ${Buffer.from(`${id}:${token}`).toString('base64')}`;
const rest = (method: string, path: string, body?: unknown, token = account.authToken) =>
  fetch(`${sim.origin}/plivo/v1/Account/${account.authId}/${path}`, {
    method,
    headers: { authorization: basic(account.authId, token), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

let seq = 0;
function dial(national: string) {
  seq += 1;
  const id = `call-${seq}`;
  return rest('POST', 'Call/', {
    from: account.numbers[0]!.slice(1),
    to: `91${national}`,
    answer_url: `${PUBLIC}/webrtc-answer/${id}?token=t${seq}`,
    answer_method: 'POST',
    hangup_url: `${PUBLIC}/webrtc-status/${id}?token=t${seq}`,
    hangup_method: 'POST',
    ring_url: `${PUBLIC}/webrtc-status/${id}?token=t${seq}`,
    time_limit: 3600,
    ring_timeout: 45,
  });
}

async function until<T>(probe: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('simulated Plivo REST', () => {
  it('answers the credential check and lists the account\'s numbers, and refuses a wrong token or account', async () => {
    expect((await rest('GET', '')).status).toBe(200);
    expect((await rest('GET', '', undefined, 'wrongTokenwrongToken')).status).toBe(401);
    const other = await fetch(`${sim.origin}/plivo/v1/Account/MANOSUCHACCOUNT000001/`, { headers: { authorization: basic('MANOSUCHACCOUNT000001', 'x') } });
    expect(other.status).toBe(401);
    const list = (await (await rest('GET', 'Number/?limit=20&offset=0')).json()) as { objects: Array<{ number: string }> };
    expect(list.objects.map((o) => `+${o.number}`)).toEqual(account.numbers);
  });
});

describe('simulated Plivo calls', () => {
  it('posts signed callbacks and, called off while it rings, ends `cancel` (the surplus cancel)', async () => {
    const national = '9876543209'; // 09: rings until the spec answers it
    const r = await dial(national);
    expect(r.status).toBe(201);
    const { request_uuid } = (await r.json()) as { request_uuid: string };
    const ring = await until(() => posted.find((p) => p.params['To'] === `91${national}` && p.params['CallStatus'] === 'ringing'), 'the ring callback');
    expect(ring.signed).toBe(true);
    expect(sim.calls(national)[0]).toMatchObject({ carrier: 'plivo', persona: 'on_cue', state: 'ringing' });

    expect((await rest('DELETE', `Request/${request_uuid}/`)).status).toBe(204);
    const cancel = await until(() => posted.find((p) => p.params['To'] === `91${national}` && p.params['CallStatus'] === 'cancel'), 'the cancel callback');
    expect(cancel.signed).toBe(true);
    await until(() => sim.calls(national)[0]?.state === 'ended', 'the call to end');
    expect(sim.calls(national)[0]).toMatchObject({ cancelled: true, answeredAt: null });
    expect(sim.plivo.requests(account.authId).map((q) => q.route)).toContain('cancel_request');
  });

  it('answers an `on_cue` customer when the spec says so', async () => {
    const national = '9876543309';
    await dial(national);
    await until(() => posted.find((p) => p.params['To'] === `91${national}` && p.params['CallStatus'] === 'ringing'), 'the ring callback');
    expect(sim.cues.answer(national)).toBe(true);
    const answer = await until(() => posted.find((p) => p.params['To'] === `91${national}` && p.params['CallStatus'] === 'in-progress'), 'the answer callback');
    expect(answer.signed).toBe(true);
    expect(answer.path).toMatch(/\/webrtc-answer\//);
    // The answer XML named no stream: the carrier ends the call itself.
    await until(() => posted.find((p) => p.params['To'] === `91${national}` && p.params['CallStatus'] === 'completed'), 'the hangup callback');
    expect(sim.cues.answer(national)).toBe(false);
  });

  it('ends a busy customer `busy` after the ring', async () => {
    const national = '9876543402';
    await dial(national);
    const busy = await until(() => posted.find((p) => p.params['To'] === `91${national}` && p.params['CallStatus'] === 'busy'), 'the busy callback');
    expect(busy.signed).toBe(true);
    await until(() => sim.calls(national)[0]?.state === 'ended', 'the call to end');
    expect(sim.calls(national)[0]).toMatchObject({ persona: 'busy', cancelled: false, answeredAt: null });
  });

  it('hears an inbound call’s answer however long the server takes over it', async () => {
    const number = account.numbers[1]!;
    const made = await rest('POST', 'Application/', {
      app_name: 'inbound', answer_url: `${PUBLIC}/slow-answer?token=t`, answer_method: 'POST', hangup_url: `${PUBLIC}/hangup?token=t`, hangup_method: 'POST',
      fallback_answer_url: `${PUBLIC}/fallback`, fallback_method: 'POST',
    });
    const { app_id } = (await made.json()) as { app_id: string };
    expect((await rest('POST', `Number/${number.slice(1)}/`, { app_id })).status).toBeLessThan(300);
    expect(sim.plivo.answerUrl(number)).toBe(`${PUBLIC}/slow-answer?token=t`);
    const call = sim.plivo.ringInbound({ from: '+919876543201', to: number });
    await until(() => call.state === 'ended', 'the call to end');
    expect(call).toMatchObject({ direction: 'inbound', spoken: 'Hello', problems: [] });
  });
});
