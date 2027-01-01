import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { DEFAULTS, insertTenant } from '../../../../../packages/db/test/integration/setup/factories.js';
import { insertRow } from '../../../../../packages/db/test/integration/fixtures.js';

/*
 * Real Postgres: the run log's purge and the turns its runs took (docs/integrations.md MV163). A
 * run is deleted some months after it finished; whether its rule already ran for the contact is not.
 * Mutation-checked: `turns_back` or `turns_kept` taken out of the statement turns its case red.
 */
const cfg = vi.hoisted(() => ({
  config: {
    server: { env: 'test' },
    retention: { minDays: 30, agencyRetentionDays: 3650, agencyTranscriptRetentionDays: undefined, agencyActionRunRetentionDays: 90 },
  },
}));
vi.mock('../../../src/config/index.js', () => cfg);
vi.mock('../../../src/storage/s3.js', () => ({
  deleteFile: async () => undefined,
  isStorageConfigured: () => false,
  listObjectPages: async function* () { /* nothing listed */ },
}));
const { runRetentionPurge } = await import('../../../src/maintenance/retention-purge.js');
const { takeTurns } = await import('../../../src/db/repositories/agency/automation-turn-sql.js');

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
beforeEach(async () => {
  await truncateAll();
  await insertTenant({ id: DEFAULTS.tenantId });
});
afterAll(async () => { await closePool(); await closeTestPool(); });

describe('the run log\'s purge and the turns (MV163)', () => {
  /** A run finished `days` ago that holds its contact's turn, taken when it was written. */
  async function held(days: number, run: Record<string, unknown>) {
    const scope = { tenant_id: DEFAULTS.tenantId, account_id: DEFAULTS.accountId };
    const campaign = await insertRow('agency_campaigns', { ...scope, name: `C ${randomUUID()}`, caller_ids: ['+14155550100'] });
    const contact = await insertRow('agency_contacts', { ...scope, campaign_id: campaign.id, phone_e164: '+919800000001', state: 'completed' });
    const at = new Date(Date.now() - days * 86_400_000);
    const row = await insertRow('agency_action_runs', {
      ...scope, campaign_id: campaign.id, rule_id: 'r1', rule: '{}', trigger: 'call.finished', call_type: 'campaign',
      action_kind: 'run_automation', attempt_id: '00000000-0000-4000-8000-00000000000a', payload: '{}', claimed_at: at, finished_at: at, ...run,
    });
    await insertRow('agency_automation_turns', {
      ...scope, contact_id: contact.id, campaign_id: campaign.id, rule_id: 'r1', run_id: row.id, used_at: new Date(at.getTime() - 3_600_000),
    });
    const ask = { runId: '00000000-0000-4000-8000-00000000000b', ruleId: 'r1', contactId: contact.id as string, campaignId: campaign.id as string, tenantId: scope.tenant_id, accountId: scope.account_id };
    return { at, takes: async (hours: number | null) => (await takeTurns(getTestPool(), [{ ...ask, hours }])).size === 0 };
  }
  const usedAt = async () => (await q('SELECT used_at FROM agency_automation_turns')).rows.map((r) => (r.used_at as Date).getTime());

  it('an accepted run is deleted and its turn kept: the rule never runs for that contact again', async () => {
    const at = new Date(Date.now() - 100 * 86_400_000);
    const w = await held(100, { status: 'delivered', sent_at: at, external_id: 'arun_1' });
    expect((await runRetentionPurge()).action_runs_deleted).toBe(1);
    // Moved on to when the run was sent, what "once in N hours" counts from.
    expect(await usedAt()).toEqual([at.getTime()]);
    expect(await w.takes(null)).toBe(false);
    expect(await w.takes(24 * 100 + 1)).toBe(false);
    expect(await w.takes(24 * 99)).toBe(true);
  });

  it.each([
    ['failed before MagickVoice accepted it', { status: 'failed', reason: 'validation_failed' }],
    ['did nothing in MagickVoice', { status: 'cancelled', reason: 'automation_conditions_not_met', sent_at: new Date(), external_id: 'arun_1' }],
    ['finished with nothing sent', { status: 'delivered', sent_at: new Date(), external_id: 'arun_1', steps: '[{"kind":"send","status":"failed","error_code":"recipient_missing"}]' }],
  ])('a run that %s takes its turn with it: the next call runs', async (_name, run) => {
    const w = await held(100, run);
    expect((await runRetentionPurge()).action_runs_deleted).toBe(1);
    expect(await usedAt()).toEqual([]);
    expect(await w.takes(null)).toBe(true);
  });

  it('a run that sent something, or said nothing of its steps, keeps its turn', async () => {
    for (const steps of ['[{"kind":"send","status":"sent","error_code":null}]', '[]', null]) {
      const w = await held(100, { status: 'delivered', sent_at: new Date(Date.now() - 100 * 86_400_000), external_id: 'arun_1', steps });
      await runRetentionPurge();
      expect(await w.takes(null), String(steps)).toBe(false);
    }
  });

  it('a run whose start was unclear keeps its turn', async () => {
    const w = await held(100, { status: 'failed', reason: 'send_unconfirmed', send_unclear: true });
    expect((await runRetentionPurge()).action_runs_deleted).toBe(1);
    expect(await w.takes(null)).toBe(false);
  });

  it('a run the purge keeps leaves its turn as it is; a dry run changes nothing', async () => {
    const w = await held(80, { status: 'delivered', sent_at: new Date(), external_id: 'arun_1' });
    const before = await usedAt();
    await runRetentionPurge();
    await runRetentionPurge({ dryRun: true });
    expect(await usedAt()).toEqual(before);
    expect(await w.takes(null)).toBe(false);
  });
});
