import { describe, expect, it, vi } from 'vitest';
import {
  CATALOG_CACHE_MAX,
  CATALOG_CACHE_TTL_MS,
  CATALOG_MAX_PAGES,
  IntegrationCatalog,
  parameterLabel,
  refusalOf,
} from '../../../../src/agency/integrations/integration-catalog.js';
import { FakeIntegrationTransport, fakeTemplate, fakeTransportError } from '../../../../src/agency/integrations/fake-integration-transport.js';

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
});
