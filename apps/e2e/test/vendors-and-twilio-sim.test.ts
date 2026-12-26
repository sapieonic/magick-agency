/**
 * The simulator's scriptable AI, its vendor faults (`src/sim/vendors.ts`) and its Twilio
 * (`src/sim/twilio.ts`) as the server and the specs meet them.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Simulator } from '../src/sim/index.js';
import { valueFor } from '../src/sim/vendors.js';

let sim: Simulator;
beforeAll(async () => {
  sim = new Simulator({ port: 0, projectId: 'demo-x', voicelink: { username: 'u', password: 'p' }, serverOrigin: 'http://127.0.0.1:9', seed: 7 });
  await sim.start();
});
afterAll(() => sim.stop());

const post = (path: string, body: unknown) => fetch(`${sim.origin}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const analyse = async (schema: unknown) => {
  const r = await post('/openai/v1/chat/completions', { messages: [{ role: 'system', content: `Answer as JSON.\n${JSON.stringify(schema)}` }, { role: 'user', content: 'the call' }] });
  return { status: r.status, json: await r.json() as { choices?: Array<{ message: { content: string } }> } };
};

describe('valueFor', () => {
  it('answers the plainest value a schema allows', () => {
    expect(valueFor({ type: 'object', properties: {
      mood: { type: 'string', enum: ['calm', 'cross'] }, asked: { type: 'boolean' }, turn_index: { type: 'integer' }, score: { type: ['number', 'null'] }, tags: { type: 'array' },
    } })).toEqual({ mood: 'calm', asked: true, turn_index: 0, score: 1, tags: [] });
  });
});

describe('the analysis endpoint', () => {
  it('fills the schema it was sent, and says what a spec scripted', async () => {
    await post('/_sim/ai/answer', { common: { summary: 'Scripted.' }, custom: { mood: 'cross' } });
    const { json } = await analyse({ type: 'object', properties: { custom: { type: 'object', properties: { mood: { type: 'string', enum: ['calm', 'cross'] }, paid: { type: 'boolean' } } } } });
    expect(JSON.parse(json.choices![0]!.message.content)).toMatchObject({ common: { summary: 'Scripted.' }, custom: { mood: 'cross', paid: true } });
    const asked = await (await fetch(`${sim.origin}/_sim/ai/requests`)).json() as { requests: Array<{ vendor: string; prompt: string }> };
    expect(asked.requests.at(-1)).toMatchObject({ vendor: 'openai', prompt: expect.stringContaining('the call') });
  });
});

describe('vendor faults', () => {
  afterEach(() => fetch(`${sim.origin}/_sim/faults`, { method: 'DELETE' }));

  it('refuses the next requests asked for, counts them, then answers again', async () => {
    await post('/_sim/faults', { vendor: 'openai', status: 503, times: 2 });
    expect([(await analyse({})).status, (await analyse({})).status, (await analyse({})).status]).toEqual([503, 503, 200]);
    expect(await (await fetch(`${sim.origin}/_sim/faults`)).json()).toMatchObject({ hits: { openai: 2 } });
  });

  it('refuses a vendor it does not know', async () => {
    expect((await post('/_sim/faults', { vendor: 'nobody', status: 500, times: 1 })).status).toBe(400);
  });
});

describe('the simulated Twilio', () => {
  it('answers an account under its own token alone, and lists its numbers', async () => {
    const account = sim.twilio.createAccount({ numbers: 2 });
    const get = (token: string) => fetch(`${sim.origin}/twilio/2010-04-01/Accounts/${account.accountSid}/IncomingPhoneNumbers.json`, {
      headers: { authorization: `Basic ${Buffer.from(`${account.accountSid}:${token}`).toString('base64')}` },
    });
    expect((await get('wrong')).status).toBe(401);
    const listed = await (await get(account.authToken)).json() as { incoming_phone_numbers: Array<{ phone_number: string }> };
    expect(listed.incoming_phone_numbers.map((n) => n.phone_number).sort()).toEqual([...account.numbers].sort());
    expect(sim.twilio.owns(account.numbers[0]!)).toBe(true);
    expect(sim.twilio.owns('+910000000000')).toBe(false);
  });
});
