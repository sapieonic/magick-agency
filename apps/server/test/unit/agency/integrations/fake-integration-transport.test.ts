import { describe, expect, it } from 'vitest';
import { FakeIntegrationTransport, fakeTransportError } from '../../../../src/agency/integrations/fake-integration-transport.js';
import { IntegrationTransportError, MAGICKVOICE_API_ERROR_CODES } from '../../../../src/agency/integrations/integration-transport.js';

/**
 * The fake MagickVoice transport (docs/integrations.md §3, MV15): what tests and the e2e stack
 * script. Identities per key or a default, failures per key or for the next call, every call
 * recorded by key prefix only, `send` answering one external id per idempotency key.
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const OTHER = `mvk_live_${'cd'.repeat(20)}`;
const SEND = { idempotencyKey: 'run_1', action: { kind: 'run_automation' as const, automationId: 'a_1', eventName: 'call.ended', variables: {} } };

/**
 * The SDK's code table, copied as data: `@magickvoice/sdk`, `packages/node/src/errors.ts`,
 * `ERROR_CODES` (status and `retryable`), with contract §4's `conflict` retryable. The fake must
 * raise each code as the fetch adapter (and so the SDK) would.
 */
const SDK_ERROR_CODES: Record<(typeof MAGICKVOICE_API_ERROR_CODES)[number], [number, boolean]> = {
  invalid_request: [400, false], unauthenticated: [401, false], insufficient_credits: [402, false],
  permission_denied: [403, false], capability_disabled: [403, false], not_found: [404, false],
  conflict: [409, true], idempotency_key_reused: [409, false], validation_failed: [422, false],
  rate_limited: [429, true], internal_error: [500, true], service_unavailable: [503, true],
};

describe('FakeIntegrationTransport', () => {
  it.each(MAGICKVOICE_API_ERROR_CODES)('raises %s with the SDK\'s status and retryable', (code) => {
    const [status, retryable] = SDK_ERROR_CODES[code];
    expect(fakeTransportError(code)).toMatchObject({ code, status, retryable });
  });

  it('answers the dotted capability keys of MagickVoice\'s catalogue', async () => {
    const me = await new FakeIntegrationTransport().me(KEY);
    expect(Object.keys(me.capabilities)).toHaveLength(20);
    expect(me.capabilities).toMatchObject({ integrations: true, 'messaging.whatsapp': true, automations: true });
    expect(me.capabilities).not.toHaveProperty('whatsapp');
  });

  it('answers the default identity for any key, with that key\'s prefix', async () => {
    const fake = new FakeIntegrationTransport();
    const me = await fake.me(KEY);
    expect(me).toMatchObject({ integration: { id: 'int_fake_1' }, account: { name: 'Collections' }, key: { prefix: 'mvk_live_ababab' } });
  });

  it('answers the identity set for a key, and refuses unknown keys when told to', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setIdentity(KEY, { integration: { id: 'int_9', name: 'Other' } });
    fake.refuseUnknownKeys();
    expect((await fake.me(KEY)).integration).toEqual({ id: 'int_9', name: 'Other' });
    await expect(fake.me(OTHER)).rejects.toMatchObject({ code: 'unauthenticated', status: 401, retryable: false });
  });

  it('fails a key, or the next call, with errors shaped as the fetch adapter raises them', async () => {
    const fake = new FakeIntegrationTransport();
    fake.failKey(KEY, 'capability_disabled');
    await expect(fake.me(KEY)).rejects.toMatchObject({ code: 'capability_disabled', status: 403, retryable: false });
    fake.failNext('timeout');
    await expect(fake.me(OTHER)).rejects.toMatchObject({ code: 'timeout', status: null, retryable: true });
    await expect(fake.me(OTHER)).resolves.toBeDefined();
    expect(fakeTransportError('rate_limited', { retryAfterSeconds: 3 })).toBeInstanceOf(IntegrationTransportError);
    expect(fakeTransportError('unexpected_response', { status: 502 }).retryable).toBe(true);
    expect(fakeTransportError('unexpected_response', { status: 404 }).retryable).toBe(false);
  });

  it('records every call by key prefix, never the key', async () => {
    const fake = new FakeIntegrationTransport();
    await fake.me(KEY);
    await fake.send(KEY, SEND);
    expect(fake.calls).toEqual([{ method: 'me', keyPrefix: 'mvk_live_ababab' }, { method: 'send', keyPrefix: 'mvk_live_ababab', request: SEND }]);
    expect(JSON.stringify(fake.calls)).not.toContain(KEY);
  });

  it('send answers a fake external id, the same one for a repeated idempotency key', async () => {
    const fake = new FakeIntegrationTransport();
    const first = await fake.send(KEY, SEND);
    expect(first).toEqual({ externalId: 'fake_1' });
    expect(await fake.send(KEY, SEND)).toEqual(first);
    expect((await fake.send(KEY, { ...SEND, idempotencyKey: 'run_2' })).externalId).toBe('fake_2');
  });

  it('keeps only the latest calls and idempotency keys it was told to, and never repeats an external id', async () => {
    const fake = new FakeIntegrationTransport({ maxRecordedCalls: 2, maxIdempotencyKeys: 2 });
    for (const key of ['run_1', 'run_2', 'run_3']) await fake.send(KEY, { ...SEND, idempotencyKey: key });
    expect(fake.calls.map((c) => c.request?.idempotencyKey)).toEqual(['run_2', 'run_3']);
    // run_1 is forgotten: a repeat of it is a new send; run_3 is still replayed.
    expect((await fake.send(KEY, { ...SEND, idempotencyKey: 'run_3' })).externalId).toBe('fake_3');
    expect((await fake.send(KEY, { ...SEND, idempotencyKey: 'run_1' })).externalId).toBe('fake_4');
    expect(fake.calls).toHaveLength(2);
  });

  it('reset forgets everything it was told and every call', async () => {
    const fake = new FakeIntegrationTransport();
    fake.failKey(KEY, 'unauthenticated');
    fake.refuseUnknownKeys();
    await expect(fake.me(KEY)).rejects.toBeInstanceOf(IntegrationTransportError);
    fake.reset();
    expect(fake.calls).toEqual([]);
    await expect(fake.me(KEY)).resolves.toBeDefined();
  });
});
