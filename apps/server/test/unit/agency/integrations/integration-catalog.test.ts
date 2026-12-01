import { describe, expect, it, vi } from 'vitest';
import {
  CATALOG_CACHE_MAX,
  CATALOG_CACHE_TTL_MS,
  CATALOG_MAX_PAGES,
  IntegrationCatalog,
  parameterLabel,
  refusalOf,
  sampleVariableKeys,
  toWireAutomation,
} from '../../../../src/agency/integrations/integration-catalog.js';
import {
  FakeIntegrationTransport,
  fakeAutomation,
  fakeTemplate,
  fakeTransportError,
} from '../../../../src/agency/integrations/fake-integration-transport.js';

/**
 * The rule editor's reads (docs/integrations.md MV77–MV80) over the fake: the labels, the page
 * bound, the minute's cache and its size bound, and the refusals in the link routes' codes.
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const scope = (n = 0) => ({ tenantId: `t${n}`, accountId: 'a' });

function catalog(fake: FakeIntegrationTransport, ref = { current: 'link_1:1' as string | null }) {
  return new IntegrationCatalog({
    linkRef: async () => (ref.current === null ? { kind: 'not_linked' } : { kind: 'ok', keyRef: ref.current }),
    openKey: async () => (ref.current === null ? { kind: 'not_linked' } : { kind: 'key', apiKey: KEY, keyRef: ref.current }),
    transport: () => fake,
  });
}

describe('IntegrationCatalog', () => {
  it('labels each parameter for people', () => {
    const p = { component: 'body', type: 'text', position: 2, name: null, example: null, variable: '2', button_index: null, button_sub_type: null };
    expect(parameterLabel(p)).toBe('Body {{2}}');
    expect(parameterLabel({ ...p, name: 'customer_name', position: null, variable: 'customer_name' })).toBe('Body {{customer_name}}');
    expect(parameterLabel({ ...p, component: 'button', button_index: 1, name: 'code', variable: 'button.1.code' })).toBe('Button 2 {{code}}');
    expect(parameterLabel({ ...p, component: 'header', type: 'document', variable: null })).toBe('Header document');
  });

  it('reads at most its page bound, however many pages MagickVoice has', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setTemplates(KEY, Array.from({ length: 500 }, (_, i) => fakeTemplate({ id: `t${i}`, name: `t_${i}` })));
    const res = await catalog(fake).templates(scope());
    expect(res.ok && res.value.templates).toHaveLength(CATALOG_MAX_PAGES * 20);
    expect(fake.calls).toHaveLength(CATALOG_MAX_PAGES);
    // Cut there, and it says so; a list that fits does not.
    expect(res.ok && res.value.truncated).toBe(true);
    fake.setTemplates(KEY, [fakeTemplate()]);
    const fits = await catalog(fake).templates(scope(1));
    expect(fits.ok && fits.value.truncated).toBe(false);
  });

  it('a minute\'s cache: answered from it within the minute, asked again after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const fake = new FakeIntegrationTransport();
      const c = catalog(fake);
      await c.connections(scope());
      vi.setSystemTime(CATALOG_CACHE_TTL_MS - 1);
      await c.connections(scope());
      expect(fake.calls).toHaveLength(1);
      vi.setSystemTime(CATALOG_CACHE_TTL_MS);
      await c.connections(scope());
      expect(fake.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('one read for callers asking at once (single flight), its answer frozen and shared', async () => {
    const fake = new FakeIntegrationTransport();
    const c = catalog(fake);
    const [a, b] = await Promise.all([c.connections(scope()), c.connections(scope())]);
    expect(fake.calls).toHaveLength(1);
    expect(a.ok && b.ok && a.value === b.value).toBe(true);
    expect(a.ok && Object.isFrozen(a.value) && Object.isFrozen(a.value.connections)).toBe(true);
  });

  it('the cache holds at most its bound, the oldest dropped first; a failure is never kept', async () => {
    const fake = new FakeIntegrationTransport();
    const c = catalog(fake);
    for (let i = 0; i <= CATALOG_CACHE_MAX; i++) await c.connections(scope(i));
    fake.calls.length = 0;
    await c.connections(scope(CATALOG_CACHE_MAX));
    expect(fake.calls).toHaveLength(0);
    await c.connections(scope(0));
    expect(fake.calls).toHaveLength(1);
    fake.failNext('timeout');
    expect(await c.templates(scope(9_999))).toMatchObject({ ok: false });
    expect(await c.templates(scope(9_999))).toMatchObject({ ok: true });
  });

  it('refusals in the link routes\' codes: passing 503, final 422, the server\'s words', () => {
    expect(refusalOf(fakeTransportError('service_unavailable'))).toMatchObject({ code: 'integration_unavailable', retryable: true, reason: 'service_unavailable' });
    expect(refusalOf(fakeTransportError('permission_denied'))).toMatchObject({ code: 'integration_key_refused', retryable: false });
    expect(refusalOf(new Error('boom'))).toMatchObject({ code: 'integration_unavailable', reason: 'unexpected_response' });
    expect(refusalOf(fakeTransportError('permission_denied')).message).not.toContain('fake');
  });

  it('no link, a failed link, a key that will not open: their refusals, nothing asked', async () => {
    const fake = new FakeIntegrationTransport();
    for (const [kind, code] of [['not_linked', 'integration_not_found'], ['link_failed', 'integration_key_refused'], ['key_unreadable', 'integration_store_unavailable']] as const) {
      const c = new IntegrationCatalog({
        linkRef: vi.fn(async () => (kind === 'key_unreadable' ? { kind: 'ok' as const, keyRef: 'link_1:1' } : { kind })),
        openKey: vi.fn(async () => ({ kind })), transport: () => fake,
      });
      expect(await c.connections(scope()), kind).toMatchObject({ ok: false, refusal: { code } });
    }
    expect(fake.calls).toEqual([]);
  });

  it('the cache is the link\'s: a disconnect, a reconnect or a Replace key is never answered from it (MV80)', async () => {
    const fake = new FakeIntegrationTransport();
    const ref = { current: 'link_1:1' as string | null };
    const c = catalog(fake, ref);
    await c.connections(scope());
    await c.connections(scope());
    expect(fake.calls).toHaveLength(1);
    // Disconnected: refused at once, the cached answer never served.
    ref.current = null;
    expect(await c.connections(scope())).toMatchObject({ ok: false, refusal: { code: 'integration_not_found' } });
    // Connected again (a new link, perhaps another MagickVoice account): asked afresh.
    ref.current = 'link_2:1';
    await c.connections(scope());
    expect(fake.calls).toHaveLength(2);
    // The key replaced on the same link: asked afresh too.
    ref.current = 'link_2:2';
    await c.connections(scope());
    expect(fake.calls).toHaveLength(3);
  });

  describe('automations (MV140–MV143)', () => {
    it('answers each automation as the picker needs it: only an active one selectable, with why not', () => {
      expect(toWireAutomation(fakeAutomation({ id: 'a1', name: 'Payers', status: 'active', event_names: ['call.dispositioned'] }))).toEqual({
        id: 'a1', name: 'Payers', status: 'active', selectable: true, unselectable_reason: null,
        event_names: ['call.dispositioned'], variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z',
      });
      expect(toWireAutomation(fakeAutomation({ status: 'paused' }))).toMatchObject({ selectable: false, unselectable_reason: 'paused' });
      expect(toWireAutomation(fakeAutomation({ status: 'draft' }))).toMatchObject({ selectable: false, unselectable_reason: 'draft' });
      expect(toWireAutomation(fakeAutomation({ status: 'archived' }))).toMatchObject({ selectable: false, unselectable_reason: 'not_active' });
    });

    it('offers the sample payload\'s variable names: its `variables` object, else its own scalar keys, as a rule may name them', () => {
      expect(sampleVariableKeys(null)).toEqual([]);
      expect(sampleVariableKeys({ variables: { customer_name: 'Ravi', amount: 1200, 'bad-name': 'x' }, data: { a: 1 } }))
        .toEqual(['customer_name', 'amount']);
      expect(sampleVariableKeys({ customer_name: 'Ravi', paid: true, nested: { a: 1 }, list: [1], 'bad.name': 'x' }))
        .toEqual(['customer_name', 'paid']);
      const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'v']));
      expect(sampleVariableKeys(many)).toHaveLength(20);
      expect(sampleVariableKeys({ ['x'.repeat(65)]: 'v', ok: 'v' })).toEqual(['ok']);
    });

    it('lists every page up to its bound, cut there and saying so, with the variable catalogue', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, Array.from({ length: 250 }, (_, i) => fakeAutomation({ id: `a${i}`, name: `A ${i}` })));
      const res = await catalog(fake).automations(scope());
      expect(res.ok && res.value.automations).toHaveLength(CATALOG_MAX_PAGES * 20);
      expect(res.ok && res.value.truncated).toBe(true);
      expect(fake.calls).toHaveLength(CATALOG_MAX_PAGES);
      expect(fake.calls.every((c) => c.method === 'listAutomations')).toBe(true);
      expect(res.ok && res.value.variables.some((v) => v.key === 'campaign.transition')).toBe(true);
      fake.setAutomations(KEY, [fakeAutomation()]);
      const fits = await catalog(fake).automations(scope(1));
      expect(fits.ok && fits.value).toMatchObject({ truncated: false, automations: [{ id: 'auto_fake_1' }] });
    });

    it('a page that says there is more but gives no cursor is cut there and says so', async () => {
      const fake = new FakeIntegrationTransport();
      vi.spyOn(fake, 'listAutomations').mockResolvedValue({ data: [fakeAutomation()], next_cursor: null, has_more: true, requestId: null });
      const res = await catalog(fake).automations(scope());
      expect(res.ok && res.value).toMatchObject({ truncated: true, automations: [{ id: 'auto_fake_1' }] });
    });

    it('one by id; one MagickVoice does not have is integration_automation_not_found; another failure in the link routes\' words', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeAutomation({ id: 'a1', status: 'paused' })]);
      const c = catalog(fake);
      expect(await c.automation(scope(), 'a1')).toMatchObject({ ok: true, value: { automation: { id: 'a1', selectable: false, unselectable_reason: 'paused' } } });
      expect(await c.automation(scope(), 'gone')).toMatchObject({ ok: false, refusal: { code: 'integration_automation_not_found' } });
      fake.failNext('service_unavailable');
      expect(await c.automation(scope(), 'other')).toMatchObject({ ok: false, refusal: { code: 'integration_unavailable', reason: 'service_unavailable', retryable: true } });
      fake.failNext('permission_denied');
      expect(await c.automations(scope(3))).toMatchObject({ ok: false, refusal: { code: 'integration_key_refused', retryable: false } });
    });

    it('a missing id is kept for the cache\'s minute too: MagickVoice is asked once (MV143)', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeAutomation()]);
      const c = catalog(fake);
      for (let i = 0; i < 3; i++) {
        expect(await c.automation(scope(), 'gone')).toMatchObject({ ok: false, refusal: { code: 'integration_automation_not_found' } });
      }
      expect(fake.calls.filter((call) => call.method === 'getAutomation')).toHaveLength(1);
    });

    it('an id a rule cannot name is not selectable, whatever its status (MV141)', () => {
      expect(toWireAutomation(fakeAutomation({ id: 'auto.1', status: 'active' }))).toMatchObject({ selectable: false, unselectable_reason: 'invalid_id' });
      expect(toWireAutomation(fakeAutomation({ id: 'x'.repeat(129), status: 'active' }))).toMatchObject({ selectable: false, unselectable_reason: 'invalid_id' });
      expect(toWireAutomation(fakeAutomation({ id: 'auto-1_A', status: 'active' }))).toMatchObject({ selectable: true });
    });

    it('cached per link and key version like the other reads, never served after a disconnect', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeAutomation()]);
      const ref = { current: 'link_1:1' as string | null };
      const c = catalog(fake, ref);
      await c.automations(scope());
      await c.automations(scope());
      await c.automation(scope(), 'auto_fake_1');
      await c.automation(scope(), 'auto_fake_1');
      expect(fake.calls).toHaveLength(2);
      ref.current = null;
      expect(await c.automations(scope())).toMatchObject({ ok: false, refusal: { code: 'integration_not_found' } });
      expect(fake.calls).toHaveLength(2);
    });
  });
});
