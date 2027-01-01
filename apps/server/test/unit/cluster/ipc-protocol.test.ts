import { describe, expect, it } from 'vitest';
import {
  IPC_DEFAULT_DEADLINES_MS,
  IPC_EVENT_DECODERS,
  IPC_REQUEST_DECODERS,
  parseHealthBody,
  parseIpcEnvelope,
  parseRatePausedBody,
  parseReadyBody,
  parseShutdownBody,
  parseWsHandoff,
  TWILIO_SIGNATURE_HEADERS,
} from '../../../src/cluster/ipc-protocol.js';

const roundTrip = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

/** A hold as it crosses the channel (`TenantAccessWire`: the state with its dates as ISO strings). */
const TENANT_ACCESS_WIRE = {
  tenantId: 't', level: 'read_only', reason: 'payment_due', message: 'Payments are overdue.',
  agentMessage: null, internalNote: 'Finance ticket 12', since: '2026-12-01T04:30:00.000Z',
  setBy: 'sa-1', setByEmail: 'ops@example.com', updatedAt: '2026-12-02T05:00:00.000Z',
} as const;
/** The same hold as the primary broadcasts it and the decoder hands it back: the dates revived. */
const TENANT_ACCESS_STATE = {
  ...TENANT_ACCESS_WIRE, since: new Date(TENANT_ACCESS_WIRE.since), updatedAt: new Date(TENANT_ACCESS_WIRE.updatedAt),
};

describe('parseIpcEnvelope', () => {
  it('decodes each kind', () => {
    expect(parseIpcEnvelope({ v: 1, kind: 'event', type: 'analysis.wake', body: {} }))
      .toEqual({ v: 1, kind: 'event', type: 'analysis.wake', body: {} });
    expect(parseIpcEnvelope({ v: 1, kind: 'req', id: 7, type: 'health.ping', body: {}, deadlineMs: 1000, tp: '00-ab-cd-01' }))
      .toEqual({ v: 1, kind: 'req', id: 7, type: 'health.ping', body: {}, deadlineMs: 1000, tp: '00-ab-cd-01' });
    expect(parseIpcEnvelope({ v: 1, kind: 'res', id: 7, ok: true, body: { x: 1 } }))
      .toEqual({ v: 1, kind: 'res', id: 7, ok: true, body: { x: 1 } });
    expect(parseIpcEnvelope({ v: 1, kind: 'res', id: 7, ok: false, error: { code: 'timeout', message: 'm' } }))
      .toEqual({ v: 1, kind: 'res', id: 7, ok: false, error: { code: 'timeout', message: 'm' } });
  });

  it('refuses anything that is not an envelope of this version', () => {
    const bad: unknown[] = [
      null, undefined, 1, 'x', [], {},
      { v: 2, kind: 'event', type: 'analysis.wake', body: {} },
      { v: 1, kind: 'nope', type: 'analysis.wake' },
      { v: 1, kind: 'event', type: '' },
      { v: 1, kind: 'event', type: 'Has Spaces' },
      { v: 1, kind: 'event', type: 'x'.repeat(65) },
      { v: 1, kind: 'req', id: 0, type: 'health.ping', deadlineMs: 1 },
      { v: 1, kind: 'req', id: 1.5, type: 'health.ping', deadlineMs: 1 },
      { v: 1, kind: 'req', id: 1, type: 'health.ping' },
      { v: 1, kind: 'req', id: 1, type: 'health.ping', deadlineMs: -5 },
      { v: 1, kind: 'res', id: 1 },
      { v: 1, kind: 'res', id: 1, ok: false },
      { v: 1, kind: 'res', id: 1, ok: false, error: { code: 'made_up', message: 'm' } },
      { v: 1, kind: 'res', id: 1, ok: false, error: { code: 'timeout' } },
    ];
    for (const raw of bad) expect(parseIpcEnvelope(raw), JSON.stringify(raw)).toBeNull();
  });

  it('drops an oversized trace context and caps an error message rather than refusing the envelope', () => {
    const env = parseIpcEnvelope({ v: 1, kind: 'event', type: 'analysis.wake', body: {}, tp: 'x'.repeat(200) });
    expect(env && 'tp' in env).toBe(false);
    const res = parseIpcEnvelope({ v: 1, kind: 'res', id: 1, ok: false, error: { code: 'handler_error', message: 'm'.repeat(5000) } });
    expect(res && res.kind === 'res' && !res.ok && res.error.message.length).toBe(500);
  });
});

describe('body decoders', () => {
  it('ready', () => {
    expect(parseReadyBody({ role: 'analysis', slot: 0, pid: 42 })).toEqual({ role: 'analysis', slot: 0, pid: 42 });
    for (const bad of [{ role: 'pacing', slot: 0, pid: 1 }, { role: 'media', slot: -1, pid: 1 }, { role: 'media', slot: 0, pid: 0 }, null]) {
      expect(parseReadyBody(bad)).toBeNull();
    }
  });

  it('analysis.rate_paused', () => {
    expect(parseRatePausedBody({ untilMs: 1_700_000_000_000, consecutive: 2 })).toEqual({ untilMs: 1_700_000_000_000, consecutive: 2 });
    for (const bad of [{ untilMs: 0, consecutive: 1 }, { untilMs: 1, consecutive: 0 }, { untilMs: 1, consecutive: 65 }, { untilMs: '1', consecutive: 1 }]) {
      expect(parseRatePausedBody(bad)).toBeNull();
    }
  });

  it('shutdown and health', () => {
    expect(parseShutdownBody({ graceMs: 30_000 })).toEqual({ graceMs: 30_000 });
    expect(parseShutdownBody({ graceMs: 0 })).toBeNull();
    const health = { role: 'media', slot: 1, pid: 9, elu: 0.4, inFlight: 12, pausedForMs: 0, loopDelayP99Ms: 0, draining: false };
    expect(parseHealthBody(health)).toEqual(health);
    expect(parseHealthBody({ ...health, elu: 1.5 })).toBeNull();
    expect(parseHealthBody({ ...health, elu: Number.NaN })).toBeNull();
    expect(parseHealthBody({ ...health, draining: 'no' })).toBeNull();
    expect(parseHealthBody({ ...health, pausedForMs: -1 })).toBeNull();
  });

  it('pacing.invalidate is the pacing bus decoder itself', () => {
    const ev = { type: 'agent_available', sessionId: 's', campaignId: null };
    expect(IPC_EVENT_DECODERS['pacing.invalidate'](roundTrip(ev))).toEqual(ev);
    expect(IPC_EVENT_DECODERS['pacing.invalidate']({ type: 'made_up' })).toBeNull();
  });

  it('cache.invalidate names a listed cache and a key; anything else is refused', () => {
    // A media worker's force-available reaches the primary's shared stats read this way.
    const decode = IPC_EVENT_DECODERS['cache.invalidate'];
    const ev = { cache: 'agency-campaign-stats', key: 'c1' };
    expect(decode(roundTrip(ev))).toEqual(ev);
    for (const bad of [null, 'x', [ev], {}, { cache: 'agency-campaign-stats' }, { cache: 'agency-campaign-stats', key: '' },
      { cache: 'agency-campaign-stats', key: 'k'.repeat(129) }, { cache: 'made-up', key: 'c1' }, { key: 'c1' }]) {
      expect(decode(bad)).toBeNull();
    }
    // No longer a pacing event.
    expect(IPC_EVENT_DECODERS['pacing.invalidate']({ type: 'campaign_stats_stale', campaignId: 'c1' })).toBeNull();
  });

  it('call.lease: a held lease whole, a release by its key, anything else refused', () => {
    const decode = IPC_EVENT_DECODERS['call.lease'];
    expect(decode({ op: 'released', concurrencyKey: 'k' })).toEqual({ op: 'released', concurrencyKey: 'k' });
    expect(decode({ op: 'held', lease: { callId: 'c', concurrencyKey: 'k', tenantId: 't', accountId: 'a' } })).toBeNull();
    expect(decode({ op: 'dropped', concurrencyKey: 'k' })).toBeNull();
  });

  it('reaper.snapshot: each unrecorded end says whether its dial outcome is unknown; anything else refused', () => {
    const decode = IPC_REQUEST_DECODERS['reaper.snapshot'].res;
    const snap = (unrecordedEnds: unknown) => ({ activeAttemptIds: [], unrecordedEnds, manualActiveIds: [], activeCallIds: [], leases: [] });
    const ends = [{ attemptId: 'a1', dialOutcomeUnknown: true }, { attemptId: 'a2', dialOutcomeUnknown: false }];
    expect(decode(roundTrip(snap(ends)))).toEqual(snap(ends));
    expect(decode(snap(['a1']))).toBeNull();
    expect(decode(snap([{ attemptId: 'a1' }]))).toBeNull();
    expect(decode(snap([{ attemptId: '', dialOutcomeUnknown: false }]))).toBeNull();
  });

  it('carrier.plivo_callback: the URL, params and only the two signature headers cross; anything else refused', () => {
    const decode = IPC_REQUEST_DECODERS['carrier.plivo_callback'].req;
    const body = {
      kind: 'answer', callId: 'c1', token: 'tok',
      url: 'https://agency.test/api/v1/webhooks/plivo/webrtc-answer/c1?token=tok&w=1',
      params: { CallUUID: 'u1', CallStatus: 'in-progress' },
      headers: { 'x-plivo-signature-v3': 'sig', 'x-plivo-signature-v3-nonce': 'n' },
    };
    expect(decode(roundTrip(body))).toEqual(body);
    expect(decode({ ...body, token: null })).toEqual({ ...body, token: null });
    expect(decode({ ...body, headers: {} })).toEqual({ ...body, headers: {} });
    // The scheme's case is not the URL's: a base written `HTTPS://` (which the config accepts,
    // and which dials and verifies in one process) crosses as written, so its signature still
    // verifies in the worker over the same bytes.
    const upper = { ...body, url: 'HTTPS://agency.test/api/v1/webhooks/plivo/webrtc-answer/c1?token=tok&w=1' };
    expect(decode(roundTrip(upper))).toEqual(upper);
    for (const bad of [
      { ...body, url: 'wss://agency.test/x' },
      { ...body, url: 'https//agency.test/x' },
      { ...body, url: 'not a url' },
      { ...body, kind: 'hangup' },
      { ...body, callId: '' },
      { ...body, token: 7 },
      { ...body, url: 'http://agency.test/x' },
      { ...body, url: `https://agency.test/${'x'.repeat(9000)}` },
      { ...body, params: { CallUUID: 7 } },
      { ...body, params: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`k${i}`, 'v'])) },
      // Any other header is refused, not dropped: the route sends only these two.
      { ...body, headers: { ...body.headers, cookie: 'x' } },
      { ...body, headers: { 'x-plivo-signature-v3': ['a'] } },
      { ...body, headers: undefined },
    ]) expect(decode(bad)).toBeNull();

    const answer = IPC_REQUEST_DECODERS['carrier.plivo_callback'].res;
    const xml = { statusCode: 200, contentType: 'text/xml', body: '<Response><Hangup/></Response>' };
    expect(answer(roundTrip(xml))).toEqual(xml);
    expect(answer({ statusCode: 503, contentType: 'application/json', body: '{"status":false}' })).not.toBeNull();
    for (const bad of [{ ...xml, contentType: 'text/html' }, { ...xml, statusCode: 99 }, { ...xml, body: { status: true } }, { ...xml, body: 'x'.repeat(65 * 1024) }]) {
      expect(answer(bad)).toBeNull();
    }
  });

  // docs/twilio.md §2.7: Twilio's callbacks cross as Plivo's do, with only Twilio's one signature header.
  it('carrier.twilio_callback: the URL, params and only X-Twilio-Signature cross; anything else refused', () => {
    expect(TWILIO_SIGNATURE_HEADERS).toEqual(['x-twilio-signature']);
    expect(IPC_DEFAULT_DEADLINES_MS['carrier.twilio_callback']).toBe(IPC_DEFAULT_DEADLINES_MS['carrier.plivo_callback']);
    const decode = IPC_REQUEST_DECODERS['carrier.twilio_callback'].req;
    const body = {
      kind: 'status', callId: 'c1', token: 'tok',
      url: 'https://agency.test/api/v1/webhooks/twilio/webrtc-status/c1?token=tok&w=1',
      params: { CallSid: 'CA-1', CallStatus: 'completed' },
      headers: { 'x-twilio-signature': 'sig' },
    };
    expect(decode(roundTrip(body))).toEqual(body);
    expect(decode({ ...body, kind: 'answer' })).toEqual({ ...body, kind: 'answer' });
    expect(decode({ ...body, kind: 'recording', token: null, headers: {} })).toEqual({ ...body, kind: 'recording', token: null, headers: {} });
    for (const bad of [
      { ...body, kind: 'inbound-answer' },
      { ...body, callId: '' },
      { ...body, url: 'http://agency.test/x' },
      { ...body, params: { CallSid: 7 } },
      // Plivo's headers are not Twilio's: refused, not dropped.
      { ...body, headers: { 'x-plivo-signature-v3': 'sig' } },
      { ...body, headers: { ...body.headers, cookie: 'x' } },
      { ...body, headers: { 'x-twilio-signature': ['a'] } },
    ]) expect(decode(bad)).toBeNull();
    // A Twilio callback is not a Plivo one: the Plivo decoder refuses its header.
    expect(IPC_REQUEST_DECODERS['carrier.plivo_callback'].req(body)).toBeNull();

    const answer = IPC_REQUEST_DECODERS['carrier.twilio_callback'].res;
    const twiml = { statusCode: 200, contentType: 'text/xml', body: '<Response><Hangup/></Response>' };
    expect(answer(roundTrip(twiml))).toEqual(twiml);
    for (const bad of [{ ...twiml, contentType: 'text/html' }, { ...twiml, statusCode: 600 }, { ...twiml, body: 1 }]) {
      expect(answer(bad)).toBeNull();
    }
  });

  // docs/gossip.md §6: verified in the primary, so only the call, its token and the body cross.
  it('carrier.gossip_callback and gossip.request_sync: exact shapes, bounded', () => {
    const { req, res } = IPC_REQUEST_DECODERS['carrier.gossip_callback'];
    const body = { callId: 'c1', token: 'tok', body: '{"event":"hangup"}' };
    expect(req(roundTrip(body))).toEqual(body);
    expect(req({ ...body, token: null })).toEqual({ ...body, token: null });
    for (const bad of [{ ...body, callId: '' }, { ...body, token: 7 }, { callId: 'c1', body: 'x' }, { ...body, body: 1 }, { ...body, body: 'x'.repeat(64 * 1024 + 1) }]) {
      expect(req(bad)).toBeNull();
    }
    expect(res(roundTrip({ statusCode: 200, body: { status: true } }))).toEqual({ statusCode: 200, body: { status: true } });
    // Under the 5 s the edge waits.
    expect(IPC_DEFAULT_DEADLINES_MS['carrier.gossip_callback']).toBeLessThan(5_000);
    const sync = IPC_EVENT_DECODERS['gossip.request_sync'];
    expect(sync(roundTrip({ reason: 'edge restarted' }))).toEqual({ reason: 'edge restarted' });
    for (const bad of [{}, { reason: '' }, { reason: 'x'.repeat(200) }, null]) expect(sync(bad)).toBeNull();
  });

  it('dialable.invalidate carries nothing, and refuses a body that is not an object', () => {
    const decode = IPC_EVENT_DECODERS['dialable.invalidate'];
    expect(decode(roundTrip({}))).toEqual({});
    expect(decode(undefined)).toEqual({});
    for (const bad of ['x', 1, null, ['a']]) expect(decode(bad)).toBeNull();
  });

  it('every request type has both decoders and a default deadline', () => {
    for (const type of Object.keys(IPC_REQUEST_DECODERS) as Array<keyof typeof IPC_REQUEST_DECODERS>) {
      expect(typeof IPC_REQUEST_DECODERS[type].req).toBe('function');
      expect(typeof IPC_REQUEST_DECODERS[type].res).toBe('function');
      expect(IPC_DEFAULT_DEADLINES_MS[type]).toBeGreaterThan(0);
    }
  });

  it('every decoder survives the JSON round trip of what it accepts', () => {
    const samples: Record<string, unknown> = {
      'gossip.request_sync': { reason: 'edge restarted' },
      'gossip.edge_restarted': {},
      ready: { role: 'media', slot: 2, pid: 3 },
      'analysis.wake': {},
      'analysis.rate_paused': { untilMs: 5, consecutive: 1 },
      'pacing.invalidate': { type: 'account_capacity_freed', tenantId: 't', accountId: 'a' },
      'pacing.revoke': { campaignId: null, upTo: 7 },
      'cache.invalidate': { cache: 'agency-campaign-stats', key: 'c1' },
      'station.attached': { sessionId: 's', campaignId: null, tenantId: 't', accountId: 'a', caps: ['floor_assist', 'queue_pool'], replicaId: 'h:mw0:1' },
      'station.detached': { sessionId: 's' },
      'station.ended': { sessionId: 's' },
      'station.snapshot': { replicaId: 'h:mw0:1', sessions: [{ sessionId: 's', campaignId: 'c', tenantId: 't', accountId: 'a', caps: [] }] },
      'station.broadcast': { campaignId: 'c', frame: { event: 'campaign_state', campaign_id: 'c' } },
      'station.send': { sessionId: 's', frame: { event: 'queue', campaign_id: 'c', due: false, reason: 'queue_empty', next_due_at: null } },
      'concurrency.invalidate': { tenantId: 't', accountId: 'a' },
      'concurrency.invalidate_credential': { credentialId: 'cred-1' },
      'dialable.invalidate': {},
      'reaper.forget_unrecorded': { attemptIds: ['a1', 'a2'] },
      'voice.wake_self_heal': {},
      'call.lease': { op: 'held', lease: { callId: 'c', concurrencyKey: 'k', tenantId: 't', accountId: 'a', provider: 'voicelink', credentialId: 'cred-1' } },
      'listen.revoke': { tenantId: 't', userId: 'u', reason: 'superseded', listenIds: ['l1'] },
      'tenant_access.changed': { tenant_id: 't', state: TENANT_ACCESS_STATE },
    };
    for (const [type, decode] of Object.entries(IPC_EVENT_DECODERS)) {
      const sample = samples[type];
      expect(sample, `a sample for ${type}`).toBeDefined();
      expect((decode as (r: unknown) => unknown)(roundTrip(sample))).toEqual(sample);
    }
  });
});

describe('call.lease carries the carrier account the slots were admitted on (CR13)', () => {
  const decode = IPC_EVENT_DECODERS['call.lease'];
  const lease = { callId: 'c', concurrencyKey: 'k', tenantId: 't', accountId: 'a', provider: 'voicelink' };
  it('reads a lease with no credential (the service\'s own account, or an older worker) as null', () => {
    expect(decode({ op: 'held', lease })).toEqual({ op: 'held', lease: { ...lease, credentialId: null } });
    expect(decode({ op: 'held', lease: { ...lease, credentialId: null } })).toEqual({ op: 'held', lease: { ...lease, credentialId: null } });
  });
  it('refuses a credential that is not an id', () => {
    expect(decode({ op: 'held', lease: { ...lease, credentialId: 7 } })).toBeNull();
    expect(decode({ op: 'held', lease: { ...lease, credentialId: '' } })).toBeNull();
  });
  it('the credential invalidation names one credential', () => {
    expect(IPC_EVENT_DECODERS['concurrency.invalidate_credential']({ credentialId: 'cred-1' })).toEqual({ credentialId: 'cred-1' });
    expect(IPC_EVENT_DECODERS['concurrency.invalidate_credential']({})).toBeNull();
  });
});

describe('tenant_access.changed (docs/tenant-access.md TA15)', () => {
  const decode = IPC_EVENT_DECODERS['tenant_access.changed'];
  it('carries a hold, revived, or null for a restore', () => {
    expect(decode({ tenant_id: 't', state: TENANT_ACCESS_WIRE })).toEqual({ tenant_id: 't', state: TENANT_ACCESS_STATE });
    // The wire is exactly the state's JSON: the primary sends the state as it is.
    expect(roundTrip(TENANT_ACCESS_STATE)).toEqual(TENANT_ACCESS_WIRE);
    expect(decode({ tenant_id: 't', state: null })).toEqual({ tenant_id: 't', state: null });
  });
  it('refuses a missing tenant, a missing state, a state of another tenant and a bad state', () => {
    expect(decode({ state: null })).toBeNull();
    expect(decode({ tenant_id: 't' })).toBeNull();
    expect(decode({ tenant_id: 'other', state: TENANT_ACCESS_WIRE })).toBeNull();
    expect(decode({ tenant_id: 't', state: { ...TENANT_ACCESS_WIRE, level: 'active' } })).toBeNull();
    expect(decode({ tenant_id: 't', state: { ...TENANT_ACCESS_WIRE, reason: 'late' } })).toBeNull();
    expect(decode({ tenant_id: 't', state: { ...TENANT_ACCESS_WIRE, updatedAt: 'yesterday' } })).toBeNull();
    expect(decode({ tenant_id: 't', state: { ...TENANT_ACCESS_WIRE, agentMessage: 3 } })).toBeNull();
  });
});

describe('listen.revoke (docs/listening.md, LS10)', () => {
  const decode = IPC_EVENT_DECODERS['listen.revoke'];
  it('a revocation names the supervisor, no listens and how the membership changed; a supersede names exactly what it ends', () => {
    for (const change of ['added', 'revoked'] as const) {
      expect(decode({ tenantId: 't', userId: 'u', reason: 'permission_revoked', listenIds: null, change }))
        .toEqual({ tenantId: 't', userId: 'u', reason: 'permission_revoked', listenIds: null, change });
    }
    expect(decode({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: ['a', 'b'] }))
      .toEqual({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: ['a', 'b'] });
  });
  it('refuses the mixed shapes, another reason, a missing id, an oversized list and a missing or stray change', () => {
    expect(decode({ tenantId: 't', userId: 'u', reason: 'permission_revoked', listenIds: ['a'], change: 'revoked' })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: null })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'call_ended', listenIds: null, change: 'revoked' })).toBeNull();
    expect(decode({ tenantId: 't', reason: 'permission_revoked', listenIds: null, change: 'revoked' })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: Array.from({ length: 101 }, (_, i) => `l${i}`) })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: [42] })).toBeNull();
    // A revocation says how the membership changed (LS22 w); a supersede carries nothing of it.
    expect(decode({ tenantId: 't', userId: 'u', reason: 'permission_revoked', listenIds: null })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'permission_revoked', listenIds: null, change: null })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'permission_revoked', listenIds: null, change: 'grown' })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: ['a'], change: 'revoked' })).toBeNull();
    expect(decode({ tenantId: 't', userId: 'u', reason: 'superseded', listenIds: ['a'], change: null })).toBeNull();
  });
  it('a handoff may name the listener socket', () => {
    const msg = { v: 1, kind: 'handoff', route: 'listen', method: 'GET', url: '/proxy/agency/listen/s/l?token=x', httpVersion: '1.1', rawHeaders: [], head: '', requestId: 'r' };
    expect(parseWsHandoff(msg)?.route).toBe('listen');
    expect(parseWsHandoff({ ...msg, route: 'audio' })).toBeNull();
  });
});
