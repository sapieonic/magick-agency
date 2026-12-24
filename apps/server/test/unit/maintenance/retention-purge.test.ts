import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/*
 * Covers the orchestration of the purge (see the module's header): there is always a retention
 * period (default 180 days, a tenant's own winning; docs/security.md SEC100) and each tenant's
 * customer rows are walked on it (`retention-tenant-rows.ts`, SEC103); a call's jobs and readings go
 * in the statement that deletes it; each step fails on its own; the transcript step is one
 * `UPDATE agency_calls` (unset = none) that nulls `conversation_log` AND `transcript_meta` and never
 * `call_analysis` (the "analysis survives" invariant); and the report. Real-Postgres coverage is
 * test/integration/maintenance/agency-retention-purge and customer-data-retention.
 */
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  deleteFile: vi.fn(),
  storageConfigured: true,
  config: {
    server: { env: 'test' },
    retention: {
      slackWebhookUrl: undefined as string | undefined,
      minDays: 30,
      agencyRetentionDays: 85,
      agencyTranscriptRetentionDays: undefined as number | undefined,
      // The config schema's default (`AGENCY_ACTION_RUN_RETENTION_DAYS`).
      agencyActionRunRetentionDays: 90,
    },
  } as Record<string, any>,
  /** Tenants with their own period (`tenant_data_retention`). */
  overrides: new Map<string, number>(),
  logMock: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: mocks.logMock,
  createChildLogger: () => mocks.logMock,
}));

vi.mock('../../../src/config/index.js', () => ({
  config: mocks.config,
}));

vi.mock('@magick-agency/db', () => ({
  getPool: () => ({ query: mocks.query }),
}));

vi.mock('../../../src/storage/s3.js', () => ({
  deleteFile: mocks.deleteFile,
  isStorageConfigured: () => mocks.storageConfigured,
  // Nothing under the roster prefix: the abandoned-uploads step (SEC103a) has nothing to read.
  listObjectPages: async function* () { /* nothing listed */ },
}));

vi.mock('@magick-agency/db/repositories/tenant-data-retention.repository', () => ({
  tenantDataRetentionRepository: { listAll: async () => mocks.overrides },
}));

// Each batch's transaction runs its statements on the same mocked query.
vi.mock('@magick-agency/db/utils/transaction', () => ({
  withTransaction: async (fn: (client: { query: typeof mocks.query }) => Promise<unknown>) => fn({ query: mocks.query }),
}));

// No-delay retry so Slack failure tests don't sleep
vi.mock('../../../src/utils/retry.js', () => ({
  withRetry: async (fn: () => Promise<unknown>) => fn(),
}));

import { actionRunRetentionDays, runRetentionPurge, isPurgeRunning } from '../../../src/maintenance/retention-purge.js';

const DAY = 24 * 60 * 60 * 1000;

/** Default query mock: every DELETE removes fewer rows than a batch, partitions listed above. */
function mockQueries(opts: {
  deleteRowCounts?: number[];
  updateRowCount?: number;
  voicemails?: Array<{ id: string; voicemail_key: string }>;
  /** The recording step's batches (RC5): rows each one picks; the last id is `rec-<n>`. Then none. */
  recordingBatches?: number[];
  /** Makes the recording step's batch statement throw. */
  recordingError?: Error;
  /** The supervisor messages step's batches (LF5): rows each one deletes. Then none. */
  messageBatches?: number[];
  /** Makes the messages step's batch statement throw. */
  messageError?: Error;
  /** The run-log step's batches (MV39): rows each one deletes. Then none. */
  runBatches?: number[];
  /** The talking style readings step's batches (TS26): rows each one deletes. Then none. */
  styleBatches?: number[];
  /** Makes the readings step's batch statement throw. */
  styleError?: Error;
  /** The coaching plans step's batches (D14): rows each one deletes. Then none. */
  planBatches?: number[];
  /** The tenants (`SELECT id FROM tenants`). Default one, `tenant-1`. */
  tenants?: string[];
  /** The accounts each account-led table has rows of. Default one, `acct-1`. */
  accounts?: string[];
  /** The calls' batches: rows each deletes (its jobs and readings too). Then a short one of 3. */
  callBatches?: Array<{ deleted: number; jobs?: number; styles?: number }>;
  /** Makes the calls' batch statement throw. */
  callError?: Error;
} = {}) {
  const styleBatches = [...(opts.styleBatches ?? [])];
  const planBatches = [...(opts.planBatches ?? [])];
  const runBatches = [...(opts.runBatches ?? [])];
  const messageBatches = [...(opts.messageBatches ?? [])];
  const deleteRowCounts = [...(opts.deleteRowCounts ?? [])];
  const recordingBatches = [...(opts.recordingBatches ?? [])];
  let recordingBatch = 0;
  let voicemails = [...(opts.voicemails ?? [])];
  const callBatches = [...(opts.callBatches ?? [{ deleted: 3, jobs: 2, styles: 1 }])];
  mocks.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
    const q = sql.trimStart();
    if (q.startsWith('SELECT count')) {
      // Only the calls' count carries their jobs.
      return { rows: [{ n: 7, deleted: 7, ...(q.includes('dialer_analysis_jobs j JOIN agency_calls') ? { jobs: 5 } : {}), files: 0 }], rowCount: 1 };
    }
    if (q.startsWith('SET LOCAL magick.retention_purge')) return { rows: [], rowCount: 0 };
    if (q.startsWith('SELECT id FROM tenants')) {
      return { rows: (opts.tenants ?? ['tenant-1']).map((id) => ({ id })), rowCount: 1 };
    }
    if (q.startsWith('WITH RECURSIVE a(account_id)')) {
      return { rows: (opts.accounts ?? ['acct-1']).map((account_id) => ({ account_id })), rowCount: 1 };
    }
    if (q.startsWith('SELECT id, status, updated_at FROM agency_campaigns')) return { rows: [], rowCount: 0 };
    if (q.startsWith('SELECT id, created_at::text AS created_at, s3_key')) return { rows: [], rowCount: 0 };
    if (q.includes('SELECT x.id FROM agency_calls x')) {
      if (opts.callError) throw opts.callError;
      const b = callBatches.shift() ?? { deleted: 0 };
      return { rows: [{ picked: b.deleted, deleted: b.deleted, jobs: b.jobs ?? 0, styles: b.styles ?? 0 }], rowCount: 1 };
    }
    if (/SELECT x\.id FROM agency_(call_attempts|manual_calls|inbound_calls) x/.test(q)
      || /SELECT id FROM (agency_dnc_outbox|dnc_entry_removals)/.test(q)) {
      return { rows: [{ picked: 0, deleted: 0 }], rowCount: 1 };
    }
    if (q.startsWith('SELECT x.id, x.voicemail_key, x.arrived_at FROM agency_inbound_calls')) {
      // The keyset walk: rows after the cursor (`$6`, `$7`), in order, over the rows as first given.
      const afterId = values[6] as string | null;
      const all = opts.voicemails ?? [];
      const from = afterId === null ? 0 : all.findIndex((v) => v.id === afterId) + 1;
      const rows = all.slice(from).filter((v) => voicemails.includes(v)).slice(0, values[4] as number)
        .map((v) => ({ ...v, arrived_at: new Date(all.indexOf(v)) }));
      return { rows, rowCount: rows.length };
    }
    if (sql.trimStart().startsWith('UPDATE agency_inbound_calls')) {
      const before = voicemails.length;
      voicemails = voicemails.filter((v) => !(v.id === values[0] && v.voicemail_key === values[1]));
      return { rows: [], rowCount: before - voicemails.length };
    }
    if (sql.trimStart().startsWith('DELETE') || sql.trimStart().startsWith('DROP')) {
      return { rows: [], rowCount: deleteRowCounts.shift() ?? 3 };
    }
    if (sql.trimStart().startsWith('UPDATE agency_calls')) {
      return { rows: [], rowCount: opts.updateRowCount ?? 0 };
    }
    if (sql.trimStart().startsWith('WITH old_styles AS MATERIALIZED')) {
      if (opts.styleError) throw opts.styleError;
      return { rows: [], rowCount: styleBatches.shift() ?? 0 };
    }
    if (sql.trimStart().startsWith('WITH old_plans AS MATERIALIZED')) {
      return { rows: [], rowCount: planBatches.shift() ?? 0 };
    }
    if (sql.trimStart().startsWith('WITH old_runs AS MATERIALIZED')) {
      return { rows: [], rowCount: runBatches.shift() ?? 0 };
    }
    if (sql.trimStart().startsWith('WITH old_messages AS MATERIALIZED')) {
      if (opts.messageError) throw opts.messageError;
      const n = messageBatches.shift() ?? 0;
      return { rows: [], rowCount: n };
    }
    if (sql.trimStart().startsWith('WITH picked AS MATERIALIZED')) {
      if (opts.recordingError) throw opts.recordingError;
      const n = recordingBatches.shift() ?? 0;
      recordingBatch += 1;
      return { rows: [{ picked: n, cleared: n, last_id: n > 0 ? `rec-${recordingBatch}` : null }], rowCount: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
}

function executedSql(): string[] {
  return mocks.query.mock.calls.map((c) => (c[0] as string).replace(/\s+/g, ' ').trim());
}

describe('runRetentionPurge (agency slice)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.config.retention.slackWebhookUrl = undefined;
    mocks.config.retention.agencyRetentionDays = 85;
    mocks.config.retention.agencyTranscriptRetentionDays = undefined;
    mocks.storageConfigured = true;
    mocks.overrides = new Map();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    // Pin Date only (timers stay real) so partition-drop expectations are
    // deterministic: cutoff = 2026-06-12 - 85d = 2026-03-19.
    vi.useFakeTimers({ now: new Date('2026-06-12T00:00:00Z'), toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('deletes a call\'s analysis jobs and readings in the statement that deletes it, and reports counts', async () => {
    // Was "deletes the analysis jobs before the calls": the jobs now go with their call, per tenant
    // (SEC103), in one statement whose CTEs delete the jobs and readings before the call rows.
    mockQueries();

    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.tables).toMatchObject({ agency_calls: 3, dialer_analysis_jobs: 2, agency_call_style: 1 });

    const batch = executedSql().find((s) => s.includes('SELECT x.id FROM agency_calls x'))!;
    expect(batch.indexOf('DELETE FROM dialer_analysis_jobs')).toBeLessThan(batch.indexOf('DELETE FROM agency_calls'));
    expect(batch.indexOf('DELETE FROM agency_call_style')).toBeLessThan(batch.indexOf('DELETE FROM agency_calls'));
    // The claim shape packages/db/CLAUDE.md prescribes.
    expect(batch).toMatch(/^WITH picked AS MATERIALIZED \( SELECT x\.id FROM agency_calls x WHERE .* LIMIT \$4 FOR UPDATE OF x SKIP LOCKED \)/);
  });

  it('deletes talking style readings on the row window BEFORE the calls, and plans past it, never gated by a flag (TS26, D14)', async () => {
    mocks.config.retention.agencyRetentionDays = 400;
    mockQueries({ styleBatches: [5000, 12], planBatches: [3] });
    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.call_styles_deleted).toBe(5012);
    expect(report.coaching_plans_deleted).toBe(3);
    const sqls = executedSql();
    const styles = sqls.findIndex((s) => s.startsWith('WITH old_styles AS MATERIALIZED'));
    const calls = sqls.findIndex((s) => s.includes('SELECT x.id FROM agency_calls x'));
    expect(styles).toBeGreaterThanOrEqual(0);
    expect(styles).toBeLessThan(calls);
    const cutoffs = mocks.query.mock.calls
      .filter((c) => /^WITH old_(styles|plans) AS MATERIALIZED/.test((c[0] as string).trimStart()))
      .map((c) => ((c[1] as unknown[])[0] as Date).getTime());
    expect(cutoffs).toHaveLength(3);
    for (const cutoff of cutoffs) expect(cutoff).toBe(Date.now() - 400 * DAY);
    // Only the readings' and plans' own steps, and the calls' batch that takes a call's reading
    // with it: never a flag read.
    expect(sqls.filter((s) => s.includes('agency_call_style') || s.includes('agency_coaching_plans'))
      .every((s) => /^WITH old_(styles|plans) AS MATERIALIZED/.test(s) || s.includes('SELECT x.id FROM agency_calls x'))).toBe(true);
  });

  it('holds each reading and plan to its own tenant\'s period: the tenants with their own, their cutoffs, the deployment\'s (SEC100)', async () => {
    // Was "with no row window, nothing is deleted": there is always a period now.
    mocks.overrides = new Map([['tenant-long', 400], ['tenant-short', 40]]);
    mockQueries({ styleBatches: [1], planBatches: [1] });
    await runRetentionPurge();
    const params = mocks.query.mock.calls
      .filter((c) => /^WITH old_(styles|plans) AS MATERIALIZED/.test((c[0] as string).trimStart()))
      .map((c) => c[1] as unknown[]);
    expect(params).toHaveLength(2);
    for (const p of params) {
      // $1 the walk's bound: the latest cutoff of any tenant (the shortest period's).
      expect((p[0] as Date).getTime()).toBe(Date.now() - 40 * DAY);
      expect(p[1]).toEqual(['tenant-long', 'tenant-short']);
      expect((p[2] as Date[]).map((d) => d.getTime())).toEqual([Date.now() - 400 * DAY, Date.now() - 40 * DAY]);
      expect((p[3] as Date).getTime()).toBe(Date.now() - 85 * DAY);
    }
  });

  it('a failed readings step is its own: reported, and the call rows and plans still go', async () => {
    mockQueries({ styleError: new Error('statement timeout'), planBatches: [2] });
    const report = await runRetentionPurge();
    expect(report.error).toBeUndefined();
    expect(report.call_styles_error).toBe('statement timeout');
    expect(report.tables['agency_calls']).toBeGreaterThan(0);
    expect(report.coaching_plans_deleted).toBe(2);
  });

  it('touches only customer-data tables: never the DNC list, a campaign, a tenant or an account', async () => {
    // Was "touches only the agency tables": the purge now covers every table that holds customer
    // data (SEC103); the DNC list and the configuration stay.
    mockQueries();
    await runRetentionPurge();

    // Writes of every kind; an upsert's `DO UPDATE` is its INSERT's. The Insights counts of the
    // attempts deleted are carried, never a customer's row (SEC107, 0120). A contact's automation
    // turn goes with the run that gave it back, or outlives it (MV163).
    const targets = executedSql().flatMap((s) => [...s.matchAll(/(?<!FOR |DO )(?:DELETE FROM|UPDATE|INSERT INTO) (\w+)/g)].map((m) => m[1]!));
    const allowed = ['dialer_analysis_jobs', 'agency_calls', 'agency_call_style', 'agency_call_attempts', 'agency_manual_calls',
      'agency_inbound_calls', 'agency_contacts', 'agency_dnc_outbox', 'dnc_entry_removals', 'agency_coaching_plans',
      'agency_action_runs', 'agency_automation_turns', 'agency_supervisor_messages', 'agency_integration_events', 'agency_ingest_jobs',
      'agency_insights_carried_agents', 'agency_insights_carried_codes', 'agency_insights_carried_facets'];
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(allowed).toContain(t);
    for (const never of ['dnc_entries', 'agency_campaigns', 'tenants', 'accounts']) expect(targets).not.toContain(never);
  });

  it('binds each tenant\'s period to its rows: its own when it has one, else the deployment\'s (SEC100)', async () => {
    mocks.config.retention.agencyRetentionDays = 400;
    mocks.overrides = new Map([['tenant-2', 60]]);
    mockQueries({ tenants: ['tenant-1', 'tenant-2'], callBatches: [{ deleted: 1 }, { deleted: 1 }] });
    await runRetentionPurge();

    const cutoffs = mocks.query.mock.calls
      .filter((c) => (c[0] as string).includes('SELECT x.id FROM agency_calls x'))
      .map((c) => [(c[1] as unknown[])[0], ((c[1] as unknown[])[2] as Date).getTime()]);
    expect(cutoffs).toEqual([['tenant-1', Date.now() - 400 * DAY], ['tenant-2', Date.now() - 60 * DAY]]);
  });

  it('reports the deployment\'s period and cutoff and each tenant\'s own period', async () => {
    // Was "with no agency window set, deletes nothing": the period is never unset now (SEC100).
    mocks.overrides = new Map([['tenant-2', 365]]);
    mockQueries();
    const report = await runRetentionPurge();

    expect(report.retention_days).toBe(85);
    expect(report.cutoff).toBe(new Date(Date.now() - 85 * DAY).toISOString());
    expect(report.tenant_periods).toEqual({ 'tenant-2': 365 });
  });

  it('a failed tenant is its own: counted and reported, the other tenants still run', async () => {
    mocks.config.retention.slackWebhookUrl = 'https://hooks.slack.com/services/T/B/x';
    let calls = 0;
    mockQueries({ tenants: ['tenant-1', 'tenant-2'], callBatches: [{ deleted: 2 }] });
    const base = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql.includes('SELECT x.id FROM agency_calls x') && ++calls === 1) throw new Error('lock timeout');
      return base(sql, values);
    });
    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.tenants_failed).toBe(1);
    expect(report.tenant_error).toBe('lock timeout');
    expect(report.tables['agency_calls']).toBe(2);
    expect(mocks.logMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1' }), expect.stringContaining('the other tenants still run'));
    const payload = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(payload.text).toContain('one step failed');
  });

  it('binds the transcript window to agency_calls, one statement, and not to the row window', async () => {
    mocks.config.retention.agencyRetentionDays = 400;
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mockQueries();
    await runRetentionPurge();

    // The transcript step's statement: the recording step (RC5) is an UPDATE of agency_calls too.
    const updates = mocks.query.mock.calls.filter((c) => (c[0] as string).includes('SET conversation_log = NULL'));
    expect(updates).toHaveLength(1);
    const cutoff = ((updates[0]![1] as unknown[])[0] as Date).getTime();
    expect(cutoff).toBe(Date.now() - 30 * DAY);
    expect(cutoff).not.toBe(Date.now() - 400 * DAY);
  });

  it('nulls the transcript AND its provenance but never the analysis', async () => {
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mockQueries();
    await runRetentionPurge();

    const update = executedSql().find((s) => s.startsWith('UPDATE agency_calls') && s.includes('conversation_log'))!;
    expect(update).toContain('SET conversation_log = NULL, transcript_meta = NULL');
    expect(update).not.toContain('call_analysis');
    expect(update).not.toContain('analysis_status');
    // Only rows that still carry a transcript, so a cleared row is a no-op.
    expect(update).toContain('conversation_log IS NOT NULL OR transcript_meta IS NOT NULL');
  });

  it('runs no transcript step when the transcript window is unset', async () => {
    mockQueries();
    const report = await runRetentionPurge();
    expect(executedSql().some((s) => s.startsWith('UPDATE') && s.includes('conversation_log'))).toBe(false);
    expect(report.agency_transcripts_nulled).toBe(0);
  });

  it('clears recording links on calls that did not ask for one, every run, whatever the windows (RC5)', async () => {
    mocks.config.retention.agencyTranscriptRetentionDays = undefined;
    mockQueries({ recordingBatches: [4] });
    const report = await runRetentionPurge();
    const update = executedSql().find((s) => s.includes('SET recording_url = NULL'))!;
    expect(update).toContain('SET recording_url = NULL, recording_duration_seconds = NULL');
    // Only links the call did not ask for, and only rows still carrying one.
    expect(update).toContain('recording_url IS NOT NULL AND NOT recording_requested');
    // The claim shape packages/db/CLAUDE.md prescribes: the batch is exactly the rows picked.
    expect(update).toMatch(/^WITH picked AS MATERIALIZED \( SELECT id FROM agency_calls WHERE .* ORDER BY id LIMIT \$1 FOR UPDATE SKIP LOCKED \)/);
    expect(update).not.toContain('WHERE id IN');
    expect(report.unrequested_recordings_cleared).toBe(4);
    expect(report.unrequested_recordings_error).toBeUndefined();
  });

  it('walks the recording step by id until a batch picks fewer than a full one, counting what each cleared', async () => {
    mockQueries({ recordingBatches: [5000, 5000, 3] });
    const report = await runRetentionPurge();
    const batches = mocks.query.mock.calls.filter((c) => (c[0] as string).includes('SET recording_url = NULL'));
    // Starts below every id, then after the last id of each batch: no batch re-reads a cleared row.
    expect(batches.map((c) => c[1])).toEqual([
      [5000, '00000000-0000-0000-0000-000000000000'], [5000, 'rec-1'], [5000, 'rec-2'],
    ]);
    expect(report.unrequested_recordings_cleared).toBe(10003);
  });

  it('a failed recording step is its own: logged and reported, the transcript and voicemail steps still run (RC5)', async () => {
    mocks.config.retention.slackWebhookUrl = 'https://hooks.slack.com/services/T/B/x';
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mocks.deleteFile.mockResolvedValue(undefined);
    mockQueries({
      updateRowCount: 2,
      voicemails: [{ id: 'c-1', voicemail_key: 'inbound-voicemail/t/a/c-1.wav' }],
      recordingError: new Error('canceling statement due to statement timeout'),
    });
    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.unrequested_recordings_error).toBe('canceling statement due to statement timeout');
    expect(report.unrequested_recordings_cleared).toBe(0);
    expect(report.agency_transcripts_nulled).toBe(2);
    expect(report.inbound_voicemails_deleted).toBe(1);
    expect(mocks.logMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining('the other retention steps still run'));
    const payload = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(payload.text).toContain('one step failed');
    expect(payload.text).toContain('recording links step FAILED');
    expect(payload.text).toContain('statement timeout');
  });

  it('deletes automation runs finished past their retention on every run, in batches until a short one, never a pending one (MV39)', async () => {
    mocks.config.retention.agencyActionRunRetentionDays = 30;
    mockQueries({ runBatches: [5000, 12] });
    const report = await runRetentionPurge();
    const runs = mocks.query.mock.calls.filter((c) => (c[0] as string).trimStart().startsWith('WITH old_runs'));
    expect(runs).toHaveLength(2);
    expect((runs[0]![0] as string).replace(/\s+/g, ' ')).toContain("WHERE x.status IN ('sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled') AND x.finished_at < $1");
    // The cutoff is the retention's days before now.
    expect((runs[0]![1] as unknown[])[0]).toEqual(new Date(new Date('2026-06-12T00:00:00Z').getTime() - 30 * DAY));
    expect(report.action_runs_deleted).toBe(5012);
    expect(report.action_runs_error).toBeUndefined();
    mocks.config.retention.agencyActionRunRetentionDays = 90;
  });

  it('keeps runs no longer than the call data: the smaller of the run log\'s window and the retention period (MV39)', async () => {
    // There is always a retention period now (SEC100): the run log's own window when shorter.
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 90, agencyRetentionDays: 180 })).toBe(90);
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 120, agencyRetentionDays: 180 })).toBe(120);
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 120, agencyRetentionDays: 45 })).toBe(45);
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 90, agencyRetentionDays: 60 })).toBe(60);
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 30, agencyRetentionDays: 60 })).toBe(30);

    mocks.config.retention.agencyRetentionDays = 45;
    mocks.config.retention.agencyActionRunRetentionDays = 90;
    mockQueries({ runBatches: [3] });
    const report = await runRetentionPurge();
    const runs = mocks.query.mock.calls.filter((c) => (c[0] as string).trimStart().startsWith('WITH old_runs'));
    expect((runs[0]![1] as unknown[])[0]).toEqual(new Date(new Date('2026-06-12T00:00:00Z').getTime() - 45 * DAY));
    expect(report.action_run_retention_days).toBe(45);
    mocks.config.retention.agencyActionRunRetentionDays = 90;
  });

  it('deletes supervisor messages past 90 days on every run, whatever the windows, in batches until a short one (LF5)', async () => {
    mocks.config.retention.agencyTranscriptRetentionDays = undefined;
    mockQueries({ messageBatches: [5000, 5000, 7] });
    const before = Date.now();
    const report = await runRetentionPurge();
    const batches = mocks.query.mock.calls.filter((c) => (c[0] as string).startsWith('WITH old_messages'));
    expect(batches).toHaveLength(3);
    const sql = (batches[0]![0] as string).replace(/\s+/g, ' ');
    // The claim shape packages/db/CLAUDE.md prescribes, on the sent time.
    expect(sql).toBe('WITH old_messages AS MATERIALIZED ( SELECT id FROM agency_supervisor_messages WHERE sent_at < $1 '
      + 'ORDER BY sent_at LIMIT $2 FOR UPDATE SKIP LOCKED ) DELETE FROM agency_supervisor_messages m USING old_messages WHERE m.id = old_messages.id');
    const cutoff = batches[0]![1]![0] as Date;
    expect(before - cutoff.getTime()).toBeGreaterThanOrEqual(90 * DAY - 1000);
    expect(before - cutoff.getTime()).toBeLessThanOrEqual(90 * DAY + 1000);
    expect(batches[0]![1]![1]).toBe(5000);
    expect(report.supervisor_messages_deleted).toBe(10007);
    expect(report.supervisor_messages_error).toBeUndefined();
  });

  it('a failed messages step is its own: logged and reported, the steps after it still run (LF5)', async () => {
    mocks.config.retention.slackWebhookUrl = 'https://hooks.slack.com/services/T/B/x';
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mockQueries({ updateRowCount: 2, messageError: new Error('canceling statement due to statement timeout') });
    const report = await runRetentionPurge();
    expect(report.error).toBeUndefined();
    expect(report.supervisor_messages_error).toBe('canceling statement due to statement timeout');
    expect(report.agency_transcripts_nulled).toBe(2);
    const payload = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(payload.text).toContain('one step failed');
    expect(payload.text).toContain('supervisor messages step FAILED');
  });

  it('counts the messages past 90 days without deleting them in a dry run', async () => {
    mockQueries();
    const report = await runRetentionPurge({ dryRun: true });
    expect(executedSql().some((s) => s.includes('DELETE FROM agency_supervisor_messages'))).toBe(false);
    expect(executedSql().some((s) => s.startsWith('SELECT count') && s.includes('agency_supervisor_messages'))).toBe(true);
    expect(report.supervisor_messages_deleted).toBe(7);
  });

  it('counts those links without clearing them in a dry run', async () => {
    mockQueries();
    const report = await runRetentionPurge({ dryRun: true });
    expect(executedSql().some((s) => s.includes('SET recording_url'))).toBe(false);
    expect(executedSql().some((s) => s.startsWith('SELECT count') && s.includes('NOT recording_requested'))).toBe(true);
    expect(report.unrequested_recordings_cleared).toBe(7);
  });

  it('reports the nulled transcripts', async () => {
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mockQueries({ updateRowCount: 11 });
    const report = await runRetentionPurge();
    expect(report.agency_transcripts_nulled).toBe(11);
  });

  it('passes a cutoff of AGENCY_RETENTION_DAYS ago', async () => {
    mockQueries();
    const before = Date.now();
    await runRetentionPurge();
    const after = Date.now();

    // The calls' batch: $1 tenant, $2 account, $3 cutoff.
    const cutoffArg = mocks.query.mock.calls.find((c) => (c[0] as string).includes('SELECT x.id FROM agency_calls x'))?.[1]?.[2] as Date;
    const expectedMs = 85 * DAY;
    expect(before - cutoffArg.getTime()).toBeGreaterThanOrEqual(expectedMs - 1000);
    expect(after - cutoffArg.getTime()).toBeLessThanOrEqual(expectedMs + 1000);
  });

  it('keeps deleting batches until a partial batch is returned', async () => {
    // agency_calls: two full batches (5000) then a partial one (120); jobs go with them.
    mockQueries({ callBatches: [{ deleted: 5000, jobs: 1 }, { deleted: 5000, jobs: 1 }, { deleted: 120, jobs: 1 }] });

    const report = await runRetentionPurge();

    expect(report.tables['dialer_analysis_jobs']).toBe(3);
    expect(report.tables['agency_calls']).toBe(10120);
    const callsBatches = executedSql().filter((s) => s.includes('SELECT x.id FROM agency_calls x'));
    expect(callsBatches).toHaveLength(3);
  });

  it('never deletes a call still ringing or in progress, nor one whose job is still transcribing', async () => {
    // Was "purges by created_at only, regardless of status": a live campaign must not lose a call
    // in progress (SEC103); a call stuck in such a status for more than a day is not live.
    mockQueries();
    await runRetentionPurge();
    const batch = executedSql().find((s) => s.includes('SELECT x.id FROM agency_calls x'))!;
    expect(batch).toContain("(x.status NOT IN ('initiating', 'ringing', 'in_progress') OR x.created_at < now() - interval '1 day')");
    expect(batch).toContain("j.status IN ('transcribing', 'analyzing')");
  });

  it('does not touch audit_logs at all (partition maintenance is separate)', async () => {
    mockQueries();
    const report = await runRetentionPurge();
    expect(report).not.toHaveProperty('audit_partitions_dropped');
    expect(report).not.toHaveProperty('audit_default_rows');
    expect(executedSql().some((s) => s.includes('audit_logs') || s.includes('pg_inherits') || s.startsWith('DROP'))).toBe(false);
  });

  it('dry run counts rows without deleting, updating or dropping anything', async () => {
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mockQueries();
    const report = await runRetentionPurge({ dryRun: true });

    expect(report.dry_run).toBe(true);
    expect(report.tables['agency_calls']).toBe(7);
    expect(report.tables['dialer_analysis_jobs']).toBe(5);
    expect(report.agency_transcripts_nulled).toBe(7);
    expect(executedSql().some((s) => s.startsWith('DELETE') || s.startsWith('DROP') || s.startsWith('UPDATE'))).toBe(false);
  });

  it('inbound voicemails on the row window: each object deleted from the bucket, THEN the row forgets it', async () => {
    mocks.deleteFile.mockResolvedValue(undefined);
    mockQueries({ voicemails: [{ id: 'c-1', voicemail_key: 'inbound-voicemail/t/a/c-1.wav' }, { id: 'c-2', voicemail_key: 'inbound-voicemail/t/a/c-2.wav' }] });
    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.inbound_voicemails_deleted).toBe(2);
    expect(mocks.deleteFile.mock.calls.map((c) => c[0])).toEqual(['inbound-voicemail/t/a/c-1.wav', 'inbound-voicemail/t/a/c-2.wav']);
    const select = mocks.query.mock.calls.find((c) => (c[0] as string).includes('SELECT x.id, x.voicemail_key'))!;
    expect(((select[1] as unknown[])[0] as Date).getTime()).toBe(Date.now() - 85 * DAY);
    const clears = executedSql().filter((s) => s.startsWith('UPDATE agency_inbound_calls'));
    expect(clears).toHaveLength(2);
    // Only the voicemail: the inbound call (its Missed row) is kept by this step; the tenant's walk,
    // which ran before it, takes only calls whose voicemail has gone (so it goes on the next run).
    for (const c of clears) expect(c).toContain('SET voicemail_key = NULL, voicemail_seconds = NULL WHERE id = $1 AND voicemail_key = $2');
    const inboundBatch = executedSql().find((s) => s.includes('SELECT x.id FROM agency_inbound_calls x'))!;
    expect(inboundBatch).toContain('x.voicemail_key IS NULL');
  });

  it('a voicemail whose object cannot be deleted stays named (the next run retries it), is counted, and the rest go on', async () => {
    mocks.config.retention.agencyTranscriptRetentionDays = 30;
    mocks.deleteFile.mockImplementation(async (key: string) => {
      if (key.endsWith('c-1.wav')) throw new Error('S3 down');
    });
    mockQueries({ voicemails: [{ id: 'c-1', voicemail_key: 'inbound-voicemail/t/a/c-1.wav' }, { id: 'c-2', voicemail_key: 'inbound-voicemail/t/a/c-2.wav' }] });
    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.inbound_voicemails_failed).toBe(1);
    expect(report.inbound_voicemails_deleted).toBe(1);
    const clears = mocks.query.mock.calls.filter((c) => (c[0] as string).trimStart().startsWith('UPDATE agency_inbound_calls'));
    expect(clears.map((c) => (c[1] as unknown[])[0])).toEqual(['c-2']);
    // The database steps ran: the voicemail step is last, so the bucket never holds them back.
    expect(executedSql().some((s) => s.startsWith('UPDATE agency_calls'))).toBe(true);
  });

  it('with no bucket configured the voicemail step is skipped, the rows keep their keys, and the run is not failed', async () => {
    mocks.storageConfigured = false;
    mockQueries({ voicemails: [{ id: 'c-1', voicemail_key: 'inbound-voicemail/t/a/c-1.wav' }] });
    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.inbound_voicemails_deleted).toBe(0);
    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(executedSql().some((s) => s.includes('voicemail_key = NULL') || s.includes('x.voicemail_key, x.arrived_at'))).toBe(false);
  });

  it('walks past more than a batch of voicemails with a keyset, a failing row not read twice', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ id: `c-${i}`, voicemail_key: `inbound-voicemail/t/a/c-${i}.wav` }));
    mocks.deleteFile.mockImplementation(async (key: string) => {
      if (key.endsWith('/c-0.wav')) throw new Error('S3 down');
    });
    mockQueries({ voicemails: many });
    const report = await runRetentionPurge();

    expect(report.inbound_voicemails_deleted).toBe(449);
    expect(report.inbound_voicemails_failed).toBe(1);
    expect(mocks.deleteFile).toHaveBeenCalledTimes(450);
  });

  it('a dry run counts the voicemails and deletes none', async () => {
    // Was "…; no window, no voicemail step": there is always a period now (SEC100).
    mockQueries({ voicemails: [{ id: 'c-1', voicemail_key: 'k' }] });
    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.inbound_voicemails_deleted).toBe(7);
    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(executedSql().some((s) => s.includes('voicemail_key = NULL'))).toBe(false);
  });

  it('posts a Slack summary when the webhook is configured', async () => {
    mocks.config.retention.slackWebhookUrl = 'https://hooks.slack.com/services/T/B/x';
    mockQueries();

    await runRetentionPurge({ requestedBy: 'test' });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (fetch as any).mock.calls[0];
    expect(url).toBe('https://hooks.slack.com/services/T/B/x');
    const payload = JSON.parse(init.body);
    expect(payload.text).toContain('Retention purge complete');
    expect(payload.text).toContain('`agency_calls`:');
    expect(payload.text).toContain('`dialer_analysis_jobs`:');
    expect(payload.text).not.toContain('audit_logs');
  });

  it('captures query errors on the report and still posts the Slack failure summary', async () => {
    mocks.config.retention.slackWebhookUrl = 'https://hooks.slack.com/services/T/B/x';
    mocks.query.mockRejectedValue(new Error('connection refused'));

    const report = await runRetentionPurge();

    expect(report.error).toBe('connection refused');
    const payload = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(payload.text).toContain('FAILED');
    expect(payload.text).toContain('connection refused');
  });

  it('rejects a second run while one is in flight and clears the flag afterwards', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.query.mockImplementation(async (sql: string) => {
      await gate;
      if (sql.includes('pg_inherits')) return { rows: [], rowCount: 0 };
      if (sql.trimStart().startsWith('SELECT count')) return { rows: [{ n: 0 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const first = runRetentionPurge();
    expect(isPurgeRunning()).toBe(true);
    await expect(runRetentionPurge()).rejects.toThrow('already running');

    release();
    await first;
    expect(isPurgeRunning()).toBe(false);
  });
});
