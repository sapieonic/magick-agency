import { describe, expect, it } from 'vitest';
import {
  FakeIntegrationTransport,
  fakeConnection,
  fakeTemplate,
  fakeTransportError,
} from '../../../../src/agency/integrations/fake-integration-transport.js';
import { IntegrationTransportError, MAGICKVOICE_API_ERROR_CODES } from '../../../../src/agency/integrations/integration-transport.js';

/**
 * The fake MagickVoice transport (docs/integrations.md §3, MV15): what tests and the e2e stack
 * script. Identities per key or a default, failures per key or for the next call (of one method),
 * every call recorded by key prefix only; connections and templates per key, filtered and paged;
 * `sendMessage` keeping MagickVoice's idempotency (a replay, or `idempotency_key_reused`) and its
 * 422 reasons where templates were scripted; messages moving forward only (MV68–MV72).
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const OTHER = `mvk_live_${'cd'.repeat(20)}`;
const SEND = {
  idempotencyKey: 'run_1', connectionId: '7b1c2d3e-0000-4000-8000-000000000001', to: '+919800000001',
  template: { name: 'payment_thanks', language: 'en', variables: { '1': 'Ravi' } },
};

/**
 * Each v1 code's status and `retryable` as `@magickvoice/sdk` marks it, copied as data, with
 * `conflict` retryable (docs/integrations.md MV16, MV38). The fake must raise each code as the
 * fetch adapter (and so the SDK) would.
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
    await fake.sendMessage(KEY, SEND);
    await fake.listTemplates(KEY, { language: 'en' });
    expect(fake.calls).toEqual([
      { method: 'me', keyPrefix: 'mvk_live_ababab' },
      { method: 'sendMessage', keyPrefix: 'mvk_live_ababab', request: SEND },
      { method: 'listTemplates', keyPrefix: 'mvk_live_ababab', query: { language: 'en' } },
    ]);
    expect(JSON.stringify(fake.calls)).not.toContain(KEY);
  });

  it('sendMessage: a queued message; the same key and request replayed, another request under it refused (MV32)', async () => {
    const fake = new FakeIntegrationTransport();
    const first = await fake.sendMessage(KEY, SEND);
    expect(first).toMatchObject({ data: { id: 'fake_1', status: 'queued', to: '+919800000001', template: { name: 'payment_thanks' } }, replayed: false });
    expect(await fake.sendMessage(KEY, SEND)).toMatchObject({ data: { id: 'fake_1' }, replayed: true });
    await expect(fake.sendMessage(KEY, { ...SEND, to: '+919800000002' })).rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409, retryable: false });
    expect((await fake.sendMessage(KEY, { ...SEND, idempotencyKey: 'run_2' })).data.id).toBe('fake_2');
  });

  it('keeps only the latest calls and idempotency keys it was told to, and never repeats a message id', async () => {
    const fake = new FakeIntegrationTransport({ maxRecordedCalls: 2, maxIdempotencyKeys: 2 });
    for (const key of ['run_1', 'run_2', 'run_3']) await fake.sendMessage(KEY, { ...SEND, idempotencyKey: key });
    expect(fake.calls.map((c) => c.request?.idempotencyKey)).toEqual(['run_2', 'run_3']);
    // run_1 is forgotten: a repeat of it is a new send; run_3 is still replayed.
    expect((await fake.sendMessage(KEY, { ...SEND, idempotencyKey: 'run_3' })).data.id).toBe('fake_3');
    expect((await fake.sendMessage(KEY, { ...SEND, idempotencyKey: 'run_1' })).data.id).toBe('fake_4');
    expect(fake.calls).toHaveLength(2);
    await expect(fake.retrieveMessage(KEY, 'fake_1')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a message moves forward only: sent, delivered, read; failed from sent; never back (MV72)', async () => {
    const fake = new FakeIntegrationTransport();
    const { data } = await fake.sendMessage(KEY, SEND);
    expect(fake.moveMessage(data.id, 'delivered')).toMatchObject({ status: 'delivered', delivered_at: expect.any(String), sent_at: expect.any(String) });
    expect(fake.moveMessage(data.id, 'sent')).toMatchObject({ status: 'delivered' });
    expect(fake.moveMessage(data.id, 'failed')).toMatchObject({ status: 'delivered', failure: null });
    expect(fake.moveMessage(data.id, 'read')).toMatchObject({ status: 'read', read_at: expect.any(String) });
    expect((await fake.retrieveMessage(KEY, data.id)).data.status).toBe('read');
    const other = (await fake.sendMessage(KEY, { ...SEND, idempotencyKey: 'run_2' })).data;
    expect(fake.moveMessage(other.id, 'failed', { code: 'recipient_unavailable', message: 'x' })).toMatchObject({ status: 'failed', failure: { code: 'recipient_unavailable' } });
    expect(fake.moveMessage(other.id, 'read')).toMatchObject({ status: 'failed' });
    // Another key of the same MagickVoice account reads it (a replaced key follows its messages); another account's does not.
    await expect(fake.retrieveMessage(OTHER, data.id)).resolves.toMatchObject({ data: { id: data.id } });
    fake.setIdentity(OTHER, { account: { id: 'acc_elsewhere', name: 'Elsewhere' } });
    await expect(fake.retrieveMessage(OTHER, data.id)).rejects.toMatchObject({ code: 'not_found' });
    fake.acceptAs('sent');
    expect((await fake.sendMessage(KEY, { ...SEND, idempotencyKey: 'run_3' })).data.status).toBe('sent');
  });

  it('connections and templates per key, filtered and paged; an unknown id is not_found', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setConnections(KEY, [fakeConnection(), fakeConnection({ id: 'c2', channel: 'whatsapp_personal' })]);
    fake.setTemplates(KEY, [fakeTemplate(), fakeTemplate({ id: 't2', name: 'reminder', language: 'hi' }), fakeTemplate({ id: 't3', name: 'draft_one', status: 'draft' })]);
    expect((await fake.listConnections(KEY, { channel: 'whatsapp' })).data.map((c) => c.id)).toEqual([fakeConnection().id]);
    expect((await fake.listTemplates(KEY, { language: 'hi' })).data.map((t) => t.id)).toEqual(['t2']);
    expect((await fake.listTemplates(KEY, { status: 'approved' })).data).toHaveLength(2);
    const p1 = await fake.listTemplates(KEY, { limit: 2 });
    expect(p1.data).toHaveLength(2);
    expect(p1.next_cursor).not.toBeNull();
    const p2 = await fake.listTemplates(KEY, { limit: 2, cursor: p1.next_cursor! });
    expect(p2).toMatchObject({ data: [{ id: 't3' }], next_cursor: null });
    expect((await fake.getTemplate(KEY, 't2')).data.name).toBe('reminder');
    await expect(fake.getConnection(KEY, 'nope')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // A key told nothing has none.
    expect((await fake.listConnections(OTHER)).data).toEqual([]);
  });

  it('a message is checked as the API checks it, in its order: each refusal (MV68, MV76)', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setConnections(KEY, [fakeConnection(), fakeConnection({ id: 'off', status: 'inactive' }), fakeConnection({ id: 'personal', channel: 'whatsapp_personal' })]);
    fake.setTemplates(KEY, [fakeTemplate(), fakeTemplate({ id: 't2', name: 'pending_one', status: 'pending' }),
      fakeTemplate({ id: 't3', name: 'with_image', parameters: [{ component: 'header', type: 'image', position: null, name: null, example: null, variable: null, button_index: null, button_sub_type: null }] })]);
    let n = 0;
    const send = (over: Record<string, unknown>, template: Record<string, unknown> = {}) =>
      fake.sendMessage(KEY, { ...SEND, idempotencyKey: `k${++n}`, ...over, template: { ...SEND.template, ...template } });
    await expect(send({ connectionId: 'missing' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(send({ connectionId: 'off' })).rejects.toMatchObject({ code: 'validation_failed', validationReason: 'connection_inactive' });
    await expect(send({ connectionId: 'personal' })).rejects.toMatchObject({ validationReason: 'template_not_supported' });
    await expect(send({}, { name: 'nope' })).rejects.toMatchObject({ validationReason: 'template_not_found' });
    await expect(send({}, { name: 'pending_one' })).rejects.toMatchObject({ validationReason: 'template_not_approved' });
    await expect(send({}, { name: 'with_image', variables: {} })).rejects.toMatchObject({ validationReason: 'components_required' });
    await expect(send({}, { variables: {} })).rejects.toMatchObject({ validationReason: 'missing_variables', variables: ['1'] });
    // Missing is judged before unknown, as MagickVoice judges it.
    await expect(send({}, { variables: { extra: 'b' } })).rejects.toMatchObject({ validationReason: 'missing_variables' });
    await expect(send({}, { variables: { '1': 'a', zz: 'b', extra: 'c' } })).rejects.toMatchObject({ validationReason: 'unknown_variables', variables: ['extra', 'zz'] });
    await expect(send({})).resolves.toMatchObject({ data: { status: 'queued' } });
    // The channel switched off comes after the connection is found and before it is judged inactive.
    fake.disableMessaging(KEY);
    await expect(send({ connectionId: 'off' })).rejects.toMatchObject({ code: 'capability_disabled', status: 403 });
    await expect(send({ connectionId: 'missing' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a stored refusal replays for its key; the same key with a changed request is idempotency_key_reused (MV76)', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setTemplates(KEY, [fakeTemplate()]);
    const refused = { ...SEND, template: { ...SEND.template, variables: {} } };
    await expect(fake.sendMessage(KEY, refused)).rejects.toMatchObject({ validationReason: 'missing_variables' });
    // The template is fixed meanwhile: the same request under the same key still gets the stored answer.
    fake.setTemplates(KEY, [fakeTemplate({ parameters: [] })]);
    await expect(fake.sendMessage(KEY, refused)).rejects.toMatchObject({ validationReason: 'missing_variables' });
    // Changing the payload under the key is refused: a key is one request, whatever it answered.
    await expect(fake.sendMessage(KEY, SEND)).rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409 });
    expect(fake.messages()).toEqual([]);
  });

  it('a 402 is not stored: the same key sends once the account is topped up (MV76)', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setTemplates(KEY, [fakeTemplate()]);
    fake.setOutOfCredits(KEY);
    await expect(fake.sendMessage(KEY, SEND)).rejects.toMatchObject({ code: 'insufficient_credits', status: 402 });
    await expect(fake.sendMessage(KEY, SEND)).rejects.toMatchObject({ code: 'insufficient_credits' });
    fake.setOutOfCredits(KEY, false);
    await expect(fake.sendMessage(KEY, SEND)).resolves.toMatchObject({ data: { id: 'fake_1' }, replayed: false });
    // The credits are judged last: a message the checks refuse is refused for that, and stored.
    fake.setOutOfCredits(KEY);
    await expect(fake.sendMessage(KEY, { ...SEND, idempotencyKey: 'run_9', template: { ...SEND.template, name: 'nope' } }))
      .rejects.toMatchObject({ validationReason: 'template_not_found' });
  });

  it('failNext of one method leaves the others alone', async () => {
    const fake = new FakeIntegrationTransport();
    fake.failNext('rate_limited', 'sendMessage');
    await expect(fake.me(KEY)).resolves.toBeDefined();
    await expect(fake.sendMessage(KEY, SEND)).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(fake.sendMessage(KEY, SEND)).resolves.toBeDefined();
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
