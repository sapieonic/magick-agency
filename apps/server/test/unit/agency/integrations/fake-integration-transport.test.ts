import { describe, expect, it } from 'vitest';
import { FakeIntegrationTransport, fakeTransportError } from '../../../../src/agency/integrations/fake-integration-transport.js';
import { IntegrationTransportError } from '../../../../src/agency/integrations/integration-transport.js';

/**
 * The fake MagickVoice transport (docs/integrations.md §3, MV15): what tests and the e2e stack
 * script. Identities per key or a default, failures per key or for the next call, every call
 * recorded by key prefix only, `send` answering one external id per idempotency key.
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const OTHER = `mvk_live_${'cd'.repeat(20)}`;
const SEND = { idempotencyKey: 'run_1', action: { kind: 'run_automation' as const, automationId: 'a_1', eventName: 'call.ended', variables: {} } };

describe('FakeIntegrationTransport', () => {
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
    expect(first).toEqual({ externalId: 'fake_1', status: 'accepted' });
    expect(await fake.send(KEY, SEND)).toEqual(first);
    expect((await fake.send(KEY, { ...SEND, idempotencyKey: 'run_2' })).externalId).toBe('fake_2');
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
