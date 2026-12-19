import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-tenant usage (SEC130): the five `tenant_usage_*` counters across `metrics/voice.ts`,
 * `metrics/analysis.ts` and `metrics/platform.ts`, each labelled by tenant (and the token kind),
 * and the trackers that write them: a zero, negative or non-number amount writes nothing (an
 * unanswered call, a provider that reported no tokens), anything else is added as given.
 * `@opentelemetry/api` is mocked so the meter records what is created and written.
 */

const otel = vi.hoisted(() => ({
  captured: [] as Array<{ name: string; kind: string }>,
  writes: [] as Array<{ name: string; value: number; attrs?: Record<string, unknown> }>,
}));

vi.mock('@opentelemetry/api', () => {
  const record = (kind: string) => (name: string) => {
    otel.captured.push({ name, kind });
    const write = (value: number, attrs?: Record<string, unknown>) => { otel.writes.push({ name, value, attrs }); };
    return { add: write, record: write, addCallback: () => {} };
  };
  return {
    metrics: {
      getMeter: () => ({
        createCounter: record('Counter'),
        createHistogram: record('Histogram'),
        createObservableGauge: record('ObservableGauge'),
        createUpDownCounter: record('UpDownCounter'),
        createGauge: record('Gauge'),
        createObservableCounter: record('ObservableCounter'),
        createObservableUpDownCounter: record('ObservableUpDownCounter'),
      }),
    },
  };
});

const { trackTenantDialPlaced, trackTenantTalkSeconds } = await import('../src/metrics/voice.js');
const { trackTenantAiTokens, trackTenantTranscriptionSeconds, TENANT_AI_TOKEN_KINDS } = await import('../src/metrics/analysis.js');
const { trackTenantEmailsSent } = await import('../src/metrics/platform.js');

beforeEach(() => { otel.writes.length = 0; });

describe('tenant usage counters (SEC130)', () => {
  it('are created once each, as counters', () => {
    const usage = otel.captured.filter((c) => c.name.startsWith('tenant_usage_'));
    expect(usage.map((c) => c.name).sort()).toEqual([
      'tenant_usage_ai_tokens_total',
      'tenant_usage_dials_total',
      'tenant_usage_emails_total',
      'tenant_usage_talk_seconds_total',
      'tenant_usage_transcription_seconds_total',
    ]);
    expect(new Set(usage.map((c) => c.kind))).toEqual(new Set(['Counter']));
    expect(TENANT_AI_TOKEN_KINDS).toEqual(['prompt', 'completion']);
  });

  it('write each amount on the tenant, and nothing for none', () => {
    trackTenantDialPlaced('t1');
    for (const n of [0, -3, Number.NaN]) {
      trackTenantTalkSeconds('t1', n);
      trackTenantAiTokens('t1', 'prompt', n);
      trackTenantTranscriptionSeconds('t1', n);
      trackTenantEmailsSent('t1', n);
    }
    trackTenantTalkSeconds('t1', 42);
    trackTenantAiTokens('t1', 'completion', 512);
    trackTenantTranscriptionSeconds('t1', 95.5);
    trackTenantEmailsSent('t1', 3);
    expect(otel.writes).toEqual([
      { name: 'tenant_usage_dials_total', value: 1, attrs: { tenant_id: 't1' } },
      { name: 'tenant_usage_talk_seconds_total', value: 42, attrs: { tenant_id: 't1' } },
      { name: 'tenant_usage_ai_tokens_total', value: 512, attrs: { tenant_id: 't1', kind: 'completion' } },
      { name: 'tenant_usage_transcription_seconds_total', value: 95.5, attrs: { tenant_id: 't1' } },
      { name: 'tenant_usage_emails_total', value: 3, attrs: { tenant_id: 't1' } },
    ]);
  });
});
