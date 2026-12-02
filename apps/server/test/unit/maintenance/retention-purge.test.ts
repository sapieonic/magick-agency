import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/*
 * Covers the AGENCY SLICE of the purge (see the module's header): the purge touches the
 * two agency tables and nothing else; the agency window is the only row window (unset
 * means no row purge); the transcript step is one `UPDATE agency_calls` (unset = none) that
 * nulls `conversation_log` AND `transcript_meta` and never `call_analysis` (the "analysis
 * survives" invariant); and the report. Real-Postgres coverage of that invariant is
 * test/integration/db/agency-retention-purge.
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
      agencyRetentionDays: 85 as number | undefined,
      agencyTranscriptRetentionDays: undefined as number | undefined,
      // The config schema's default (`AGENCY_ACTION_RUN_RETENTION_DAYS`).
      agencyActionRunRetentionDays: 90,
    },
  } as Record<string, any>,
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

vi.mock('../../../src/storage/s3.js', () => ({ deleteFile: mocks.deleteFile, isStorageConfigured: () => mocks.storageConfigured }));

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
} = {}) {
  const styleBatches = [...(opts.styleBatches ?? [])];
  const planBatches = [...(opts.planBatches ?? [])];
  const runBatches = [...(opts.runBatches ?? [])];
  const messageBatches = [...(opts.messageBatches ?? [])];
  const deleteRowCounts = [...(opts.deleteRowCounts ?? [])];
  const recordingBatches = [...(opts.recordingBatches ?? [])];
  let recordingBatch = 0;
  let voicemails = [...(opts.voicemails ?? [])];
  mocks.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
    if (sql.trimStart().startsWith('SELECT count')) {
      return { rows: [{ n: 7 }], rowCount: 1 };
    }
    if (sql.trimStart().startsWith('SELECT id, voicemail_key, arrived_at FROM agency_inbound_calls')) {
      // The keyset walk: rows after the cursor (`$3`, `$4`), in order, over the rows as first given.
      const afterId = values[3] as string | null;
      const all = opts.voicemails ?? [];
      const from = afterId === null ? 0 : all.findIndex((v) => v.id === afterId) + 1;
      const rows = all.slice(from).filter((v) => voicemails.includes(v)).slice(0, values[1] as number)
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
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    // Pin Date only (timers stay real) so partition-drop expectations are
    // deterministic: cutoff = 2026-06-12 - 85d = 2026-03-19.
    vi.useFakeTimers({ now: new Date('2026-06-12T00:00:00Z'), toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('deletes the analysis jobs before the calls they reference and reports counts', async () => {
    mockQueries();

    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(Object.keys(report.tables)).toEqual(['dialer_analysis_jobs', 'agency_calls']);

    const deletes = executedSql().filter((s) => s.startsWith('DELETE FROM'));
    const orderOf = (table: string) => deletes.findIndex((s) => s.startsWith(`DELETE FROM ${table} `));
    // dialer_analysis_jobs FK-references agency_calls, so it must purge first.
    expect(orderOf('dialer_analysis_jobs')).toBeLessThan(orderOf('agency_calls'));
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
    const calls = sqls.findIndex((s) => s.startsWith('DELETE FROM agency_calls '));
    expect(styles).toBeGreaterThanOrEqual(0);
    expect(styles).toBeLessThan(calls);
    const cutoffs = mocks.query.mock.calls
      .filter((c) => /^WITH old_(styles|plans) AS MATERIALIZED/.test((c[0] as string).trimStart()))
      .map((c) => ((c[1] as unknown[])[0] as Date).getTime());
    expect(cutoffs).toHaveLength(3);
    for (const cutoff of cutoffs) expect(cutoff).toBe(Date.now() - 400 * DAY);
    // Only the readings and the plans: never a flag read, never another table.
    expect(sqls.filter((s) => s.includes('agency_call_style') || s.includes('agency_coaching_plans'))
      .every((s) => /^WITH old_(styles|plans) AS MATERIALIZED/.test(s))).toBe(true);
  });

  it('with no row window, no talking style reading or plan is deleted', async () => {
    mocks.config.retention.agencyRetentionDays = undefined;
    mockQueries({ styleBatches: [9], planBatches: [9] });
    const report = await runRetentionPurge();
    expect(report.call_styles_deleted).toBe(0);
    expect(report.coaching_plans_deleted).toBe(0);
    expect(executedSql().some((s) => s.includes('agency_call_style') || s.includes('agency_coaching_plans'))).toBe(false);
  });

  it('a failed readings step is its own: reported, and the call rows and plans still go', async () => {
    mockQueries({ styleError: new Error('statement timeout'), planBatches: [2] });
    const report = await runRetentionPurge();
    expect(report.error).toBeUndefined();
    expect(report.call_styles_error).toBe('statement timeout');
    expect(report.tables['agency_calls']).toBeGreaterThan(0);
    expect(report.coaching_plans_deleted).toBe(2);
  });

  it('touches only the agency tables, the talking style readings and the plans', async () => {
    mockQueries();
    await runRetentionPurge();

    const targets = executedSql()
      .filter((s) => s.startsWith('DELETE FROM') || s.startsWith('UPDATE'))
      .map((s) => /^(?:DELETE FROM|UPDATE) (\w+)/.exec(s)![1]);
    for (const t of targets) expect(['dialer_analysis_jobs', 'agency_calls']).toContain(t);
    // No product predicate: every agency_calls row is agency's.
    expect(executedSql().some((s) => s.includes('campaign_id'))).toBe(false);
  });

  it('binds the agency window to both row targets', async () => {
    mocks.config.retention.agencyRetentionDays = 400;
    mockQueries();
    await runRetentionPurge();

    const cutoffs = mocks.query.mock.calls
      .filter((c) => /^(DELETE FROM (dialer_analysis_jobs|agency_calls)) /.test((c[0] as string).trimStart()))
      .map((c) => ((c[1] as unknown[])[0] as Date).getTime());
    expect(cutoffs).toHaveLength(2);
    for (const cutoff of cutoffs) expect(cutoff).toBe(Date.now() - 400 * DAY);
  });

  it('with no agency window set, deletes nothing', async () => {
    mocks.config.retention.agencyRetentionDays = undefined;
    mockQueries();
    const report = await runRetentionPurge();

    expect(report.retention_days).toBeNull();
    expect(report.cutoff).toBeNull();
    expect(report.tables).toEqual({});
    expect(executedSql().some((s) => s.startsWith('DELETE') || s.startsWith('DROP'))).toBe(false);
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
    mocks.config.retention.agencyRetentionDays = undefined;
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
    mocks.config.retention.agencyRetentionDays = undefined;
    mockQueries({ recordingBatches: [5000, 5000, 3] });
    const report = await runRetentionPurge();
    const batches = mocks.query.mock.calls.filter((c) => (c[0] as string).startsWith('WITH picked'));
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
    mocks.config.retention.agencyRetentionDays = undefined;
    mocks.config.retention.agencyActionRunRetentionDays = 30;
    mockQueries({ runBatches: [5000, 12] });
    const report = await runRetentionPurge();
    const runs = mocks.query.mock.calls.filter((c) => (c[0] as string).trimStart().startsWith('WITH old_runs'));
    expect(runs).toHaveLength(2);
    expect((runs[0]![0] as string).replace(/\s+/g, ' ')).toContain("WHERE status IN ('sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled') AND finished_at < $1");
    // The cutoff is the retention's days before now.
    expect((runs[0]![1] as unknown[])[0]).toEqual(new Date(new Date('2026-06-12T00:00:00Z').getTime() - 30 * DAY));
    expect(report.action_runs_deleted).toBe(5012);
    expect(report.action_runs_error).toBeUndefined();
    mocks.config.retention.agencyActionRunRetentionDays = 90;
  });

  it('keeps runs no longer than the call data: the smaller of the run log\'s window and AGENCY_RETENTION_DAYS (MV39)', async () => {
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 90 })).toBe(90);
    expect(actionRunRetentionDays({ agencyActionRunRetentionDays: 120 })).toBe(120);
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
    mocks.config.retention.agencyRetentionDays = undefined;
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

    const cutoffArg = mocks.query.mock.calls.find((c) => (c[0] as string).startsWith('DELETE'))?.[1]?.[0] as Date;
    const expectedMs = 85 * DAY;
    expect(before - cutoffArg.getTime()).toBeGreaterThanOrEqual(expectedMs - 1000);
    expect(after - cutoffArg.getTime()).toBeLessThanOrEqual(expectedMs + 1000);
  });

  it('keeps deleting batches until a partial batch is returned', async () => {
    // jobs: one partial batch. agency_calls: two full batches (5000) then a partial one (120).
    mockQueries({ deleteRowCounts: [3, 5000, 5000, 120] });

    const report = await runRetentionPurge();

    expect(report.tables['dialer_analysis_jobs']).toBe(3);
    expect(report.tables['agency_calls']).toBe(10120);
    const callsDeletes = executedSql().filter((s) => s.startsWith('DELETE FROM agency_calls'));
    expect(callsDeletes).toHaveLength(3);
  });

  it('purges by created_at only, regardless of status', async () => {
    mockQueries();
    await runRetentionPurge();
    const rowSql = executedSql().filter((q) => q.startsWith('DELETE FROM dialer') || q.startsWith('DELETE FROM agency_calls')).join('\n');
    expect(rowSql).not.toContain('status');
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
    const select = mocks.query.mock.calls.find((c) => (c[0] as string).includes('SELECT id, voicemail_key'))!;
    expect(((select[1] as unknown[])[0] as Date).getTime()).toBe(Date.now() - 85 * DAY);
    const clears = executedSql().filter((s) => s.startsWith('UPDATE agency_inbound_calls'));
    expect(clears).toHaveLength(2);
    // Only the voicemail: the inbound call (its Missed row) is kept.
    for (const c of clears) expect(c).toContain('SET voicemail_key = NULL, voicemail_seconds = NULL WHERE id = $1 AND voicemail_key = $2');
    expect(executedSql().some((s) => s.startsWith('DELETE FROM agency_inbound_calls'))).toBe(false);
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
    expect(executedSql().some((s) => s.includes('agency_inbound_calls'))).toBe(false);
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

  it('a dry run counts the voicemails and deletes none; no window, no voicemail step', async () => {
    mockQueries({ voicemails: [{ id: 'c-1', voicemail_key: 'k' }] });
    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.inbound_voicemails_deleted).toBe(7);
    expect(mocks.deleteFile).not.toHaveBeenCalled();

    mocks.config.retention.agencyRetentionDays = undefined;
    vi.clearAllMocks();
    mockQueries({ voicemails: [{ id: 'c-1', voicemail_key: 'k' }] });
    const none = await runRetentionPurge();
    expect(none.inbound_voicemails_deleted).toBe(0);
    expect(executedSql().some((s) => s.includes('agency_inbound_calls'))).toBe(false);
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
