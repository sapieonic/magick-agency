import { describe, expect, it } from 'vitest';
import {
  MAX_EVENT_BODY_BYTES,
  WEBHOOK_TOLERANCE_SEC,
  parseIntegrationEvent,
  verifyWebhook,
} from '../../../../src/agency/integrations/magickvoice-fetch-transport.js';
import { FakeIntegrationTransport, signedDelivery } from '../../../../src/agency/integrations/fake-integration-transport.js';
import { IntegrationWebhookSignatureError } from '../../../../src/agency/integrations/integration-transport.js';

/**
 * `verifyWebhook`, the adapter's mirror of the SDK's `webhooks.verify(rawBody, headers, secret,
 * { toleranceSec: 300 })` (docs/integrations.md MV107): the test vectors (good, expired, future,
 * tampered body, wrong secret, missing headers, malformed headers, two v1 entries one good), the
 * closed reasons, and the envelope's shape check. Deliveries are signed by the fake's
 * `signedDelivery`, written apart from the verifier, and one vector is pinned by its bytes.
 */

const SECRET = 'whsec_test_0123456789abcdef0123';
const NOW_S = 1_764_496_800;
const NOW_MS = NOW_S * 1000;

const EVENT = {
  id: 'evt_01J', type: 'message.delivered', version: 1, occurred_at: '2026-11-30T10:00:00.000Z',
  account_id: 'acc_1', idempotency_key: 'run_8f2c', data: { message_id: 'msg_1', to: '+919800000001' },
};

function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof IntegrationWebhookSignatureError) return err.reason;
    throw err;
  }
  return 'verified';
}

describe('verifyWebhook: the vectors (MV107)', () => {
  it('a good delivery verifies and answers the typed event (the message id from data.message_id, the number dropped)', () => {
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    const event = verifyWebhook(d.rawBody, d.headers, SECRET, { nowMs: NOW_MS });
    expect(event).toEqual({
      id: 'evt_01J', kind: 'message', type: 'message.delivered', version: 1, occurred_at: '2026-11-30T10:00:00.000Z',
      account_id: 'acc_1', idempotency_key: 'run_8f2c', data: { message_id: 'msg_1', failure: null },
    });
    expect(JSON.stringify(event)).not.toContain('+9198');
  });

  it('a pinned vector: HMAC-SHA256 over "<ts>.<rawBody>", hex, as MagickVoice signs', () => {
    const raw = '{"id":"evt_1"}';
    const sig = '4844889c647d4c2209975b92e426874963ac0478d7750c37aacfb3b0f2050499';
    const headers = { 'x-magick-timestamp': String(NOW_S), 'x-magick-signature': `t=${NOW_S},v1=${sig}` };
    // Signed right, but not an event: the signature passed, the shape did not.
    expect(reasonOf(() => verifyWebhook(raw, headers, SECRET, { nowMs: NOW_MS }))).toBe('invalid_payload');
    const flipped = `${sig.slice(0, -1)}${sig.endsWith('9') ? '8' : '9'}`;
    expect(reasonOf(() => verifyWebhook(raw, { ...headers, 'x-magick-signature': `t=${NOW_S},v1=${flipped}` }, SECRET, { nowMs: NOW_MS }))).toBe('mismatch');
  });

  it('the tolerance is 300 s both ways: at the edge verifies, one second past is expired, old or ahead', () => {
    expect(WEBHOOK_TOLERANCE_SEC).toBe(300);
    for (const offset of [-300, 300]) {
      const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S + offset });
      expect(reasonOf(() => verifyWebhook(d.rawBody, d.headers, SECRET, { nowMs: NOW_MS })), String(offset)).toBe('verified');
    }
    for (const offset of [-301, 301, -86_400, 86_400]) {
      const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S + offset });
      expect(reasonOf(() => verifyWebhook(d.rawBody, d.headers, SECRET, { nowMs: NOW_MS })), String(offset)).toBe('expired');
    }
    // A tolerance asked for is used.
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S - 60 });
    expect(reasonOf(() => verifyWebhook(d.rawBody, d.headers, SECRET, { nowMs: NOW_MS, toleranceSec: 30 }))).toBe('expired');
  });

  it('a tampered body, or a wrong secret, is a mismatch', () => {
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    expect(reasonOf(() => verifyWebhook(d.rawBody.replace('msg_1', 'msg_2'), d.headers, SECRET, { nowMs: NOW_MS }))).toBe('mismatch');
    expect(reasonOf(() => verifyWebhook(`${d.rawBody} `, d.headers, SECRET, { nowMs: NOW_MS }))).toBe('mismatch');
    expect(reasonOf(() => verifyWebhook(d.rawBody, d.headers, `${SECRET}x`, { nowMs: NOW_MS }))).toBe('mismatch');
  });

  it('the timestamp is part of what is signed: another timestamp under the same signature is a mismatch', () => {
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    const v1 = d.headers['x-magick-signature']!.split(',')[1]!;
    const ts = String(NOW_S + 1);
    expect(reasonOf(() => verifyWebhook(d.rawBody, { 'x-magick-timestamp': ts, 'x-magick-signature': `t=${ts},${v1}` }, SECRET, { nowMs: NOW_MS })))
      .toBe('mismatch');
  });

  it('missing headers: either header absent, empty or sent twice', () => {
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    const { 'x-magick-timestamp': ts, 'x-magick-signature': sig } = d.headers;
    for (const headers of [
      { 'x-magick-signature': sig! },
      { 'x-magick-timestamp': ts! },
      {},
      { 'x-magick-timestamp': '', 'x-magick-signature': sig! },
      { 'x-magick-timestamp': [ts!, ts!], 'x-magick-signature': sig! },
    ]) {
      expect(reasonOf(() => verifyWebhook(d.rawBody, headers, SECRET, { nowMs: NOW_MS })), JSON.stringify(headers)).toBe('missing_headers');
    }
  });

  it('malformed: no t, no v1, a v1 that is not 64 hex, a part with no "=", a t unlike the timestamp header, a second t', () => {
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    const ts = d.headers['x-magick-timestamp']!;
    const v1 = d.headers['x-magick-signature']!.split(',')[1]!;
    for (const sig of [
      v1, `t=${ts}`, `t=${ts},v1=abc`, `t=${ts},v1=${'G'.repeat(64)}`, `t=${ts},${v1},junk`, `t=${NOW_S - 1},${v1}`,
      `t=${ts},t=${ts},${v1}`, `t=x${ts},${v1}`, `t=${ts},${Array.from({ length: 9 }, () => v1).join(',')}`,
    ]) {
      expect(reasonOf(() => verifyWebhook(d.rawBody, { 'x-magick-timestamp': ts, 'x-magick-signature': sig }, SECRET, { nowMs: NOW_MS })), sig)
        .toBe('malformed');
    }
    expect(reasonOf(() => verifyWebhook(d.rawBody, { 'x-magick-timestamp': 'soon', 'x-magick-signature': d.headers['x-magick-signature']! }, SECRET, { nowMs: NOW_MS })))
      .toBe('malformed');
  });

  it('two v1 entries, one good (a secret being rotated signs with both): verifies, in either order', () => {
    const good = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    const other = signedDelivery(EVENT, 'whsec_another_secret_000000000000', { timestampSec: NOW_S });
    const g = good.headers['x-magick-signature']!.split(',')[1]!;
    const o = other.headers['x-magick-signature']!.split(',')[1]!;
    for (const sig of [`t=${NOW_S},${o},${g}`, `t=${NOW_S},${g},${o}`]) {
      expect(reasonOf(() => verifyWebhook(good.rawBody, { 'x-magick-timestamp': String(NOW_S), 'x-magick-signature': sig }, SECRET, { nowMs: NOW_MS })))
        .toBe('verified');
    }
    // Neither good: a mismatch.
    expect(reasonOf(() => verifyWebhook(good.rawBody, { 'x-magick-timestamp': String(NOW_S), 'x-magick-signature': `t=${NOW_S},${o},${o}` }, SECRET, { nowMs: NOW_MS })))
      .toBe('mismatch');
    // signedDelivery with two secrets writes both entries.
    const both = signedDelivery(EVENT, [SECRET, 'whsec_another_secret_000000000000'], { timestampSec: NOW_S });
    expect(both.headers['x-magick-signature']!.split(',')).toHaveLength(3);
    expect(reasonOf(() => verifyWebhook(both.rawBody, both.headers, SECRET, { nowMs: NOW_MS }))).toBe('verified');
  });

  it('other signature schemes are ignored; a header object of any case and a Headers both read', () => {
    const d = signedDelivery(EVENT, SECRET, { timestampSec: NOW_S });
    const sig = `${d.headers['x-magick-signature']},v0=deadbeef`;
    expect(reasonOf(() => verifyWebhook(d.rawBody, { 'X-Magick-Timestamp': String(NOW_S), 'X-Magick-Signature': sig }, SECRET, { nowMs: NOW_MS })))
      .toBe('verified');
    expect(reasonOf(() => verifyWebhook(Buffer.from(d.rawBody), new Headers(d.headers), SECRET, { nowMs: NOW_MS }))).toBe('verified');
  });

  it('a signed body that is not an event is invalid_payload; one over the cap too; an error never carries the body or the secret', () => {
    for (const body of ['not json', '[]', JSON.stringify({ ...EVENT, id: '' }), JSON.stringify({ ...EVENT, account_id: undefined }),
      JSON.stringify({ ...EVENT, data: {} }), JSON.stringify({ ...EVENT, type: 'automation_run.finished', data: { id: 'r', automation_id: 'a', status: 'running' } }),
      JSON.stringify({ ...EVENT, padding: 'x'.repeat(MAX_EVENT_BODY_BYTES) })]) {
      const d = signedDelivery(null, SECRET, { timestampSec: NOW_S, rawBody: body });
      let thrown: unknown;
      try {
        verifyWebhook(d.rawBody, d.headers, SECRET, { nowMs: NOW_MS });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, body.slice(0, 40)).toBeInstanceOf(IntegrationWebhookSignatureError);
      expect((thrown as IntegrationWebhookSignatureError).reason).toBe('invalid_payload');
      expect((thrown as Error).message).not.toContain(SECRET);
      expect((thrown as Error).message).not.toContain('msg_1');
    }
  });
});

describe('parseIntegrationEvent: the envelope (MV107)', () => {
  it('reads data.id as the message id only when message_id is absent', () => {
    expect(parseIntegrationEvent({ ...EVENT, data: { id: 'msg_9' } })).toMatchObject({ kind: 'message', data: { message_id: 'msg_9' } });
    expect(parseIntegrationEvent({ ...EVENT, data: { id: 'msg_9', message_id: 'msg_1' } })).toMatchObject({ data: { message_id: 'msg_1' } });
  });

  it('a failed message keeps its failure code', () => {
    expect(parseIntegrationEvent({ ...EVENT, type: 'message.failed', data: { message_id: 'm', failure: { code: 'recipient_unavailable', message: 'x' } } }))
      .toMatchObject({ type: 'message.failed', data: { failure: { code: 'recipient_unavailable' } } });
  });

  it('an automation run that finished: its id, automation, status and error', () => {
    const e = parseIntegrationEvent({
      ...EVENT, type: 'automation_run.finished',
      data: { id: 'mvrun_1', automation_id: 'auto_1', status: 'failed', error: { code: 'step_failed', message: 'boom' }, finished_at: '2026-11-30T10:01:00.000Z' },
    });
    expect(e).toMatchObject({ kind: 'automation_run', data: { id: 'mvrun_1', automation_id: 'auto_1', status: 'failed', error: { code: 'step_failed' } } });
  });

  it('a type or version this build does not know is kept as other, with no data (accepted and ignored, never refused)', () => {
    expect(parseIntegrationEvent({ ...EVENT, type: 'ai_session.ended', data: { anything: true } })).toMatchObject({ kind: 'other', type: 'ai_session.ended', data: null });
    expect(parseIntegrationEvent({ ...EVENT, version: 2, data: { whatever: 1 } })).toMatchObject({ kind: 'other', version: 2, data: null });
  });

  it('an idempotency key is read up to 255 characters, MagickVoice\'s own bound; past it the envelope is not one (MV151)', () => {
    const longest = 'k'.repeat(255);
    expect(parseIntegrationEvent({ ...EVENT, idempotency_key: longest })).toMatchObject({ idempotency_key: longest });
    expect(parseIntegrationEvent({ ...EVENT, idempotency_key: 'k'.repeat(200) })).not.toBeNull();
    expect(parseIntegrationEvent({ ...EVENT, idempotency_key: 'k'.repeat(256) })).toBeNull();
  });

  it('an idempotency key left out reads as null', () => {
    const { idempotency_key: _k, ...rest } = EVENT;
    expect(parseIntegrationEvent(rest)).toMatchObject({ idempotency_key: null });
  });

  it('the fake\'s events read back through the parser (its wire form, the port\'s discriminator dropped)', () => {
    const fake = new FakeIntegrationTransport();
    const e = { kind: 'message', id: 'evt_1', type: 'message.read', version: 1, occurred_at: '2026-11-30T10:00:00.000Z', account_id: 'acc_1', idempotency_key: 'run_x', data: { message_id: 'm', failure: null } } as const;
    void fake;
    const wire = FakeIntegrationTransport.wireOf(e);
    expect(wire).not.toHaveProperty('kind');
    expect(parseIntegrationEvent(wire)).toEqual(e);
  });
});
