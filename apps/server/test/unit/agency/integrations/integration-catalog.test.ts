import { describe, expect, it, vi } from 'vitest';
import {
  CATALOG_CACHE_MAX,
  CATALOG_CACHE_TTL_MS,
  CATALOG_CHECKS_AT_ONCE,
  CATALOG_MAX_PAGES,
  CATALOG_REFRESH_EVERY_MS,
  IntegrationCatalog,
  WAIT_READS_PER_MINUTE,
  WAIT_READ_RETRY_MS,
  parameterLabel,
  refusalOf,
  sampleVariableKeys,
  toWireAutomation,
} from '../../../../src/agency/integrations/integration-catalog.js';
import {
  FakeIntegrationTransport,
  fakeAutomation,
  fakeDescribedAutomation,
  fakeTemplate,
  fakeTransportError,
} from '../../../../src/agency/integrations/fake-integration-transport.js';

/**
 * The rule editor's reads (docs/integrations.md MV77–MV80) over the fake: the labels, the page
 * bound, the minute's cache and its size bound, and the refusals in the link routes' codes.
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const scope = (n = 0) => ({ tenantId: `t${n}`, accountId: 'a' });

function catalog(fake: FakeIntegrationTransport, ref = { current: 'link_1:1' as string | null }, now?: () => number) {
  return new IntegrationCatalog({
    linkRef: async () => (ref.current === null ? { kind: 'not_linked' } : { kind: 'ok', keyRef: ref.current }),
    openKey: async () => (ref.current === null ? { kind: 'not_linked' } : { kind: 'key', apiKey: KEY, keyRef: ref.current }),
    transport: () => fake,
  }, now);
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

  it('remembers which automations have a wait step, past the minute, and never asks to find out (MV172)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const fake = new FakeIntegrationTransport();
      const described = fakeDescribedAutomation({ id: 'waits' });
      const straight = fakeDescribedAutomation({ id: 'straight', steps: described.steps!.filter((s) => s.kind !== 'wait') });
      fake.setAutomations(KEY, [described, straight, fakeAutomation({ id: 'older' })]);
      const c = catalog(fake);
      expect(c.hasWait(scope(), 'waits')).toBeNull();
      expect(fake.calls).toHaveLength(0);
      for (const id of ['waits', 'straight', 'older']) await c.automation(scope(), id);
      vi.setSystemTime(CATALOG_CACHE_TTL_MS * 600);
      expect(['waits', 'straight', 'older', 'never_read'].map((id) => c.hasWait(scope(), id))).toEqual([true, false, false, null]);
      // Another account's is its own.
      expect(c.hasWait(scope(1), 'waits')).toBeNull();
      expect(fake.calls).toHaveLength(3);
      // The last read wins: the wait taken out there, or the automation gone.
      fake.setAutomations(KEY, [{ ...straight, id: 'waits' }]);
      await c.automation(scope(), 'waits');
      expect(c.hasWait(scope(), 'waits')).toBe(false);
      fake.setAutomations(KEY, [described]);
      await c.automation(scope(), 'waits', { refresh: true });
      expect(c.hasWait(scope(), 'waits')).toBe(true);
      fake.setAutomations(KEY, []);
      vi.setSystemTime(CATALOG_CACHE_TTL_MS * 700);
      await c.automation(scope(), 'waits');
      expect(c.hasWait(scope(), 'waits')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps no more of them than its bound, the oldest let go first (MV172)', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, Array.from({ length: CATALOG_CACHE_MAX + 1 }, (_, i) => fakeDescribedAutomation({ id: `w${i}` })));
    const c = catalog(fake);
    for (let i = 0; i <= CATALOG_CACHE_MAX; i++) await c.automation(scope(), `w${i}`);
    expect([0, 1, CATALOG_CACHE_MAX].map((i) => c.hasWait(scope(), `w${i}`))).toEqual([null, true, true]);
  });

  describe('an automation nobody has read, asked about by a start (MV172)', () => {
    const world = (now?: () => number) => {
      const fake = new FakeIntegrationTransport();
      const waits = fakeDescribedAutomation({ id: 'waits' });
      fake.setAutomations(KEY, [waits, fakeDescribedAutomation({ id: 'straight', steps: waits.steps!.filter((s) => s.kind !== 'wait') }),
        ...Array.from({ length: 30 }, (_, i) => fakeDescribedAutomation({ id: `w${i}` }))]);
      return { fake, c: catalog(fake, undefined, now) };
    };

    it('one read however many starts ask at once or later, whichever way it goes', async () => {
      const { fake, c } = world();
      expect(await Promise.all(Array.from({ length: 50 }, () => c.learnWait(scope(), 'waits')))).toEqual(Array(50).fill(true));
      expect(await c.learnWait(scope(), 'straight')).toBe(false);
      for (const id of ['waits', 'straight']) await c.learnWait(scope(), id);
      expect(fake.calls).toHaveLength(2);
      expect([c.hasWait(scope(), 'waits'), c.hasWait(scope(), 'straight')]).toEqual([true, false]);
    });

    it('what it learned is not asked again the next day, a wait or none', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(0);
        const { fake, c } = world();
        for (const at of [0, 86_400_000]) {
          vi.setSystemTime(at);
          expect([await c.learnWait(scope(), 'waits'), await c.learnWait(scope(), 'straight')]).toEqual([true, false]);
        }
        expect(fake.calls).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a failed read says false, never throws, and is made again only after fifteen minutes', async () => {
      let now = 0;
      const { fake, c } = world(() => now);
      fake.failNext('service_unavailable', 'getAutomation');
      expect(await c.learnWait(scope(), 'waits')).toBe(false);
      now = WAIT_READ_RETRY_MS - 1;
      expect(await c.learnWait(scope(), 'waits')).toBe(false);
      expect(fake.calls).toHaveLength(1);
      now = WAIT_READ_RETRY_MS;
      expect(await c.learnWait(scope(), 'waits')).toBe(true);
      expect(fake.calls).toHaveLength(2);
    });

    it('at most twenty of an account in a minute; one past it is asked about by a later start', async () => {
      let now = 0;
      const { fake, c } = world(() => now);
      const asked = await Promise.all(Array.from({ length: 30 }, (_, i) => c.learnWait(scope(), `w${i}`)));
      expect(asked.filter(Boolean)).toHaveLength(WAIT_READS_PER_MINUTE);
      expect(fake.calls).toHaveLength(WAIT_READS_PER_MINUTE);
      expect(await c.learnWait(scope(1), 'waits')).toBe(true);
      now = 60_000;
      expect(await c.learnWait(scope(), 'w29')).toBe(true);
    });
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
        event_names: ['call.dispositioned'], variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z', source: null,
      });
      expect(['agency_call', 'custom', 'later_word', null].map((source) => toWireAutomation(fakeAutomation({ source })).source))
        .toEqual(['agency_call', 'custom', null, null]);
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

    it('one by id says what it does and whether it can run (MV167); the list does not', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeDescribedAutomation({ id: 'a1' })]);
      const c = catalog(fake);
      const one = await c.automation(scope(), 'a1');
      expect(one.ok && one.value.automation).toMatchObject({ id: 'a1', source: 'agency_call', summary: { state: 'ready', lines: [{}, {}, {}] } });
      expect(one.ok && Object.keys(one.value)).toEqual(['automation']);
      const list = await c.automations(scope());
      expect(list.ok && list.value.automations[0]).toMatchObject({ source: 'agency_call' });
      expect(list.ok && 'summary' in list.value.automations[0]!).toBe(false);
    });
  });

  describe('refresh (MV168)', () => {
    const asked = (fake: FakeIntegrationTransport) => fake.calls.filter((call) => call.method === 'getAutomation').length;

    it('reads past the minute\'s cache and keeps what it read; at most once per ten seconds for one automation', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeAutomation({ id: 'a1', status: 'active' }), fakeAutomation({ id: 'a2' })]);
      let at = 0;
      const c = catalog(fake, undefined, () => at);
      const status = async (refresh: boolean) => {
        const res = await c.automation(scope(), 'a1', { refresh });
        return res.ok ? res.value.automation.status : res.refusal.code;
      };
      expect(await status(false)).toBe('active');
      fake.setAutomations(KEY, [fakeAutomation({ id: 'a1', status: 'paused' }), fakeAutomation({ id: 'a2' })]);
      expect(await status(false)).toBe('active');
      expect(await status(true)).toBe('paused');
      expect(await status(false)).toBe('paused');
      expect(asked(fake)).toBe(2);

      fake.setAutomations(KEY, [fakeAutomation({ id: 'a1', status: 'active' }), fakeAutomation({ id: 'a2' })]);
      at = CATALOG_REFRESH_EVERY_MS - 1;
      expect(await status(true)).toBe('paused');
      expect(asked(fake)).toBe(2);
      // Another automation, and another account's, have a turn of their own.
      await c.automation(scope(), 'a2', { refresh: true });
      await c.automation(scope(1), 'a1', { refresh: true });
      expect(asked(fake)).toBe(4);
      at = CATALOG_REFRESH_EVERY_MS;
      expect(await status(true)).toBe('active');
      expect(asked(fake)).toBe(5);
    });

    it('a refresh that failed is answered again for its ten seconds, never asked again; presses at once are one read', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeAutomation({ id: 'a1' })]);
      let at = 0;
      const c = catalog(fake, undefined, () => at);
      fake.failNext('timeout');
      const answers = await Promise.all([1, 2, 3].map(() => c.automation(scope(), 'a1', { refresh: true })));
      expect(answers.every((a) => !a.ok && a.refusal.code === 'integration_unavailable')).toBe(true);
      expect(await c.automation(scope(), 'a1', { refresh: true })).toMatchObject({ ok: false });
      expect(asked(fake)).toBe(1);
      at = CATALOG_REFRESH_EVERY_MS;
      expect(await c.automation(scope(), 'a1', { refresh: true })).toMatchObject({ ok: true });
    });

    it('the list has its own', async () => {
      const fake = new FakeIntegrationTransport();
      const c = catalog(fake, undefined, () => 0);
      for (let i = 0; i < 3; i++) await c.automations(scope(), { refresh: true });
      expect(fake.calls).toHaveLength(1);
    });
  });

  describe('a campaign\'s rules checked (MV168)', () => {
    const rule = (id: string, automationId: string, over: Record<string, unknown> = {}) => ({
      id, enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
      action: { kind: 'run_automation', automation_id: automationId, variables: {} }, ...over,
    });

    it('each enabled rule that starts an automation, in order, from the minute\'s cache, one read each', async () => {
      const fake = new FakeIntegrationTransport();
      fake.setAutomations(KEY, [fakeDescribedAutomation({ id: 'a1', inputs: [] }), fakeDescribedAutomation({ id: 'a2', status: 'paused', inputs: [] })]);
      const c = catalog(fake);
      const rules = [
        rule('r1', 'a1'), rule('r2', 'a2'), rule('r3', 'gone'), rule('r4', 'a1'), rule('off', 'a1', { enabled: false }),
        rule('wa', 'x', { action: { kind: 'whatsapp_template', connection_id: 'c', template_name: 't', language: 'en', variables: {} } }),
      ];
      const checks = await c.checkRules(scope(), rules);
      expect(checks.map((r) => [r.rule_id, r.state, r.automation_name])).toEqual([
        ['r1', 'ready', 'After a call'], ['r2', 'paused', 'After a call'], ['r3', 'needs_attention', null], ['r4', 'ready', 'After a call'],
      ]);
      await c.checkRules(scope(), rules);
      expect(fake.calls).toHaveLength(3);
      expect(await c.checkRules(scope(), null)).toEqual([]);
    });

    it('MagickVoice not answering: not checked, and no more than one round is asked', async () => {
      const fake = new FakeIntegrationTransport();
      vi.spyOn(fake, 'getAutomation').mockRejectedValue(fakeTransportError('timeout'));
      const checks = await catalog(fake).checkRules(scope(), Array.from({ length: 20 }, (_, i) => rule(`r${i}`, `a${i}`)));
      expect(checks).toHaveLength(20);
      expect(checks.every((r) => r.state === 'not_checked')).toBe(true);
      expect(fake.getAutomation).toHaveBeenCalledTimes(CATALOG_CHECKS_AT_ONCE);
    });
  });
});
