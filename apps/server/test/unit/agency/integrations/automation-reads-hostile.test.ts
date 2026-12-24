/**
 * What Agency reads of an automation and of a run, with every field of the body gone or wrong in
 * turn (docs/integrations.md MV166, MV167, MV169): a body is read or refused as
 * `unexpected_response`, never thrown on; "ready" is said only when MagickVoice said it, "sent" only
 * of a step it reported sent; and a line never carries what the body says of the customer.
 */
import { describe, expect, it } from 'vitest';
import { automationRunOutcomeOf } from '../../../../src/agency/integrations/action-run-status.js';
import { automationRunLine, storedSteps } from '../../../../src/agency/integrations/automation-run-line.js';
import { summarizeAutomation } from '../../../../src/agency/integrations/automation-summary.js';
import { IntegrationTransportError } from '../../../../src/agency/integrations/integration-transport.js';
import { createMagickVoiceFetchTransport } from '../../../../src/agency/integrations/magickvoice-fetch-transport.js';

const KEY = `mvk_live_${'a1'.repeat(20)}`;
/** Customer data a body could carry where nothing of it belongs in a line. */
const CUSTOMER = ['+910000012345', 'anil@example.com', 'Rs 45000 due'];
const WHEN = '2026-11-01T10:00:00.000Z';

const step = (index: number, over: object = {}) => ({
  index, step_id: `s${index}`, kind: 'send', depth: 0, label: null, arm: null, conditional: false, channel: 'email',
  connection: { id: 'c1', name: 'Acme', address: 'accounts@example.com', status: 'active' },
  template: { name: 'Your dues', status: 'approved' }, wait_seconds: null, reads: ['customer_email'], ...over,
});
const automation = () => ({
  id: 'auto_1', name: 'Follow up', status: 'active', event_names: null, sample_payload: { variables: { city: CUSTOMER[2] } }, updated_at: WHEN,
  source: 'agency_call', inputs: [{ name: 'customer_email', label: 'Customer’s email', steps: [0] }],
  steps: [step(0), step(1, { kind: 'branch' }), step(2, { depth: 1, arm: { id: 'a', label: 'Will pay' }, channel: 'whatsapp_personal' }), step(3, { kind: 'wait', wait_seconds: 7200 })],
  ready: true, problems: [],
});
const ran = (index: number, status: string, over: object = {}) => ({
  index, step_id: `s${index}`, kind: 'send', channel: 'email', status, error_code: null, blank: null,
  connection_name: 'Acme', template_name: null, to: CUSTOMER[0], recipient: CUSTOMER[1], variables: { due: CUSTOMER[2] }, ...over,
});
const run = () => ({
  id: 'mvrun_1', automation_id: 'auto_1', status: 'failed', created_at: WHEN, finished_at: WHEN, waiting_until: null,
  error: { code: 'step_failed', message: `Could not send to ${CUSTOMER.join(' ')}` },
  steps: [ran(0, 'sent'), ran(1, 'failed', { error_code: 'recipient_invalid', error_message: CUSTOMER[1] }), ran(2, 'skipped')],
});

const GONE = Symbol('gone');
const WRONG: readonly unknown[] = [
  GONE, null, 0, -1, 1.5, 1e300, '', 'ready', 'sent', 'SENT', 'x'.repeat(5000), 'a\u0000b\u2028<script>', true, false, [], {}, [[]], [null],
  { status: 'sent' }, Array.from({ length: 500 }, (_, i) => i), JSON.parse('{"__proto__":{"status":"sent","ready":true}}'), '9999-12-31T23:59:59Z', '2026-99-99T00:00:00Z',
];

type Path = Array<string | number>;
function pathsOf(value: unknown, at: Path = []): Path[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.keys(value).flatMap((k) => [[...at, k], ...pathsOf((value as Record<string, unknown>)[k], [...at, k])]);
}
function put(body: unknown, path: Path, value: unknown): void {
  let at = body as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) at = at[k] as typeof at;
  const last = path.at(-1)!;
  if (value === GONE) delete at[last];
  else at[last] = structuredClone(value);
}

/** Every body with one field gone or wrong, as JSON text and as MagickVoice's words. */
function* wrongBodies(make: () => object): Generator<{ text: string; wire: Record<string, unknown>; what: string }> {
  for (const path of pathsOf(make())) {
    for (const value of WRONG) {
      const body = make();
      put(body, path, value);
      const text = JSON.stringify(body);
      yield { text, wire: JSON.parse(text), what: `${path.join('.')} = ${String(value).slice(0, 40)}` };
    }
  }
}

let answer = '';
const transport = createMagickVoiceFetchTransport({
  baseUrl: 'https://magickvoice.example.com', timeoutMs: 5000,
  fetch: async () => new Response(answer, { status: 200, headers: { 'content-type': 'application/json' } }),
});
/** The body as Agency reads it, or null when it is refused as one it cannot read. */
async function read<T>(ask: () => Promise<{ data: T }>, text: string, what: string): Promise<T | null> {
  answer = text;
  try {
    return (await ask()).data;
  } catch (err) {
    expect(err, what).toBeInstanceOf(IntegrationTransportError);
    expect((err as IntegrationTransportError).code, what).toBe('unexpected_response');
    return null;
  }
}

describe('a hostile body', () => {
  it('about an automation is "ready" only where MagickVoice said ready, and its words stay one short line each', async () => {
    let readyCount = 0;
    let readCount = 0;
    for (const { text, wire, what } of wrongBodies(automation)) {
      const data = await read(() => transport.getAutomation(KEY, 'auto_1'), text, what);
      if (data === null) continue;
      readCount += 1;
      const summary = summarizeAutomation(data);
      if (summary.state === 'ready') {
        readyCount += 1;
        expect(wire.ready, what).toBe(true);
        expect(wire.status, what).toBe('active');
        // Whatever MagickVoice said was wrong, read here or not, is never beside "ready".
        expect(wire.problems ?? [], what).toEqual([]);
      }
      for (const { text: line } of summary.lines) {
        expect(line, what).not.toMatch(/[\u0000-\u001f\u2028]|undefined|\[object/);
        expect(line.length, what).toBeLessThanOrEqual(300);
      }
      const said = JSON.stringify([summary.lines, summary.problems]);
      for (const customer of CUSTOMER) expect(said, what).not.toContain(customer);
    }
    expect(readyCount).toBeGreaterThan(500);
    expect(readCount).toBeGreaterThan(readyCount);
  }, 60_000);

  it('about a run says "sent" only of a step reported sent, and nothing of the customer', async () => {
    let sentCount = 0;
    for (const { text, wire, what } of wrongBodies(run)) {
      const data = await read(() => transport.getAutomationRun(KEY, 'mvrun_1'), text, what);
      if (data === null) continue;
      const steps = storedSteps(data.steps);
      const { detail } = automationRunOutcomeOf('failed', data.error?.code ?? null);
      const reported = Array.isArray(wire.steps) && wire.steps.some((s) => (s as { status?: unknown } | null)?.status === 'sent');
      for (const status of ['sent', 'delivered', 'failed'] as const) {
        const line = automationRunLine({
          status, reason: status === 'failed' ? 'automation_failed' : null, detail, steps,
          waitingUntil: data.waiting_until ? new Date(data.waiting_until) : null, timezone: 'Asia/Kolkata', aboutCall: true,
        }, new Date('2026-12-01T00:00:00Z'));
        const claims = line !== null && (/^(Email|WhatsApp|Message)[^.]* sent\./.test(line) || /^[1-9]\d* of \d+ sent\./.test(line));
        if (claims) {
          sentCount += 1;
          expect(reported, `${what}: ${line}`).toBe(true);
        }
        expect(String(line), what).not.toMatch(/undefined|NaN|\[object|Invalid/);
        const kept = JSON.stringify([line, detail, steps]);
        for (const customer of CUSTOMER) expect(kept, what).not.toContain(customer);
      }
    }
    expect(sentCount).toBeGreaterThan(500);
  }, 60_000);

  it('longer than its bounds reads as not described, never as ready', async () => {
    const long = { ...automation(), steps: Array.from({ length: 201 }, (_, i) => step(i)) };
    const data = await read(() => transport.getAutomation(KEY, 'auto_1'), JSON.stringify(long), 'steps');
    expect(summarizeAutomation(data!).state).toBe('not_described');
    const many = { ...automation(), ready: false, problems: Array.from({ length: 201 }, () => ({ step: 0, code: 'sender_inactive', blank: null })) };
    const kept = await read(() => transport.getAutomation(KEY, 'auto_1'), JSON.stringify(many), 'problems');
    const summary = summarizeAutomation(kept!);
    expect(summary.state).toBe('needs_attention');
    expect(summary.problems).toHaveLength(1);
  });
});
