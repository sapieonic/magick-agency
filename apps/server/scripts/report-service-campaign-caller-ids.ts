/**
 * One-off report before the service caller-ID check is switched on (docs/decisions.md AN2,
 * docs/operations.md "Service caller-ID check: report, then switch on"). Read-only: it writes
 * nothing.
 *
 * Before AN2 a campaign on the service's own carrier account took any caller ID: the write
 * checked only that each was non-empty and not pinned to a credential (CR9), and the dial
 * dialled any number not pinned. With `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK=true`, such a
 * campaign may take and dial only the organisation's active numbers that its account may use.
 * This lists every unfinished service-account campaign (draft, running, paused, stopping) that
 * holds a caller ID that check would refuse, and why:
 *
 *  - `not one of the organisation's numbers`: not assigned to the organisation, retired,
 *    pinned to a carrier account (the CR9 clean-up handles pinned ones), or on another
 *    carrier's service account than the campaign's;
 *  - `dedicated to other accounts`: refused and skipped already, whatever the switch (AN5).
 *
 * and how many of its caller IDs would remain. A campaign left with none would stop dialling
 * (start and resume refuse `campaign_caller_ids_unavailable`), so fix it first: give the number
 * to the organisation (super admin), or change the campaign's caller IDs.
 *
 *   node dist/report-service-campaign-caller-ids.js            # the report
 *   node dist/report-service-campaign-caller-ids.js --json     # one JSON document instead
 *
 * Exit codes: 0 the report ran (whatever it found), 1 it failed, 2 bad usage or config.
 */
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { tenantPhoneAssignmentRepository } from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import { LIVE_CAMPAIGN } from '@magick-agency/db/repositories/live-campaign';
import { baseConfigSchema, readBaseEnv } from '../src/config/blocks/base.js';
import { dbTlsOptions } from '../src/db-tls.js';
import { usableCallerIds } from '../src/agency/pacing/caller-id-pool.js';
import { DB_APPLICATION_NAMES } from '../src/db-session.js';
import type { Env } from '../src/config/env.js';
import type { PoolClient } from 'pg';
import { AGENCY_CAMPAIGN_COLUMN_DEFAULTS } from '@magick-agency/contracts/agency';

export interface ReportedCampaign {
  tenant_id: string;
  tenant_name: string;
  account_id: string;
  account_name: string | null;
  campaign_id: string;
  campaign_name: string;
  status: string;
  caller_ids: string[];
  /** The carrier whose service account the campaign dials on (its `telephony_provider`). */
  telephony_provider: string;
  refused: Array<{ phone_number: string; reason: 'not_in_inventory' | 'other_accounts' }>;
  /** How many caller IDs would remain dialable with the check on. */
  remaining: number;
}

export interface ReportSummary {
  campaigns: ReportedCampaign[];
  /** Campaigns that would be left with no caller ID. */
  left_empty: number;
}

/**
 * Every unfinished service-account campaign holding a caller ID the check would refuse. Its reads
 * run in one `READ ONLY` transaction: the report writes nothing, and Postgres refuses it if it
 * ever tried, and every campaign is judged against one snapshot of the inventory.
 */
export async function reportServiceCampaignCallerIds(): Promise<ReportSummary> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ');
    const summary = await reportIn(client);
    await client.query('COMMIT');
    return summary;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function reportIn(client: Pick<PoolClient, 'query'>): Promise<ReportSummary> {
  const { rows } = await client.query<Omit<ReportedCampaign, 'refused' | 'remaining'>>(
    `SELECT c.tenant_id, t.name AS tenant_name, c.account_id, a.name AS account_name,
            c.id AS campaign_id, c.name AS campaign_name, c.status, c.caller_ids,
            COALESCE(c.telephony_provider, $1) AS telephony_provider
       FROM agency_campaigns c
       JOIN tenants t ON t.id = c.tenant_id
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.telephony_credential_id IS NULL AND c.status IN ${LIVE_CAMPAIGN}
        AND cardinality(c.caller_ids) > 0
      ORDER BY t.name, a.name, c.name`,
    [AGENCY_CAMPAIGN_COLUMN_DEFAULTS.telephony_provider],
  );
  const campaigns: ReportedCampaign[] = [];
  for (const stored of rows) {
    // The caller IDs as the dial reads them (`usableCallerIds`: trimmed, blanks dropped), once
    // each, so the counts are of numbers the campaign would really dial.
    const row = { ...stored, caller_ids: [...new Set(usableCallerIds(stored))] };
    if (row.caller_ids.length === 0) continue;
    const standing = await tenantPhoneAssignmentRepository.serviceNumberStanding(
      row.tenant_id, row.account_id, row.telephony_provider, row.caller_ids, client,
    );
    const refused = row.caller_ids
      .map((n) => ({ phone_number: n, standing: standing.get(n) ?? 'not_in_inventory' }))
      .filter((n) => n.standing !== 'available')
      .map((n) => ({ phone_number: n.phone_number, reason: n.standing as 'not_in_inventory' | 'other_accounts' }));
    if (refused.length === 0) continue;
    campaigns.push({ ...row, refused, remaining: row.caller_ids.length - refused.length });
  }
  return { campaigns, left_empty: campaigns.filter((c) => c.remaining === 0).length };
}

const REASON_WORDS = {
  not_in_inventory: "not one of the organisation's numbers",
  other_accounts: 'dedicated to other accounts',
} as const;

/** The report as lines of text. */
export function formatReport(summary: ReportSummary): string[] {
  const lines: string[] = [];
  if (summary.campaigns.length === 0) {
    lines.push('No unfinished service-account campaign holds a caller ID the check would refuse. It is safe to switch it on.');
    return lines;
  }
  for (const c of summary.campaigns) {
    lines.push(`${c.tenant_name} (${c.tenant_id}) / ${c.account_name ?? 'account not found'} (${c.account_id})`);
    lines.push(`  campaign ${c.campaign_id} "${c.campaign_name}", ${c.status}`);
    for (const r of c.refused) lines.push(`    ${r.phone_number}: ${REASON_WORDS[r.reason]}`);
    lines.push(`  ${c.remaining} of ${c.caller_ids.length} caller IDs would remain${c.remaining === 0 ? ' — it would stop dialling' : ''}`);
    lines.push('');
  }
  lines.push(`Summary: ${summary.campaigns.length} campaigns hold a caller ID the check would refuse; ${summary.left_empty} would be left with none.`);
  return lines;
}

export function parseArgs(argv: string[]): { json: boolean; help: boolean; unknown: string[] } {
  const out = { json: false, help: false, unknown: [] as string[] };
  for (const arg of argv) {
    if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else out.unknown.push(arg);
  }
  return out;
}

const USAGE = 'usage: report-service-campaign-caller-ids [--json]  (DATABASE_URL required; read-only)';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.unknown.length > 0 || !process.env['DATABASE_URL']) {
    if (args.unknown.length > 0) console.error(`unknown argument: ${args.unknown.join(' ')}`);
    console.error(USAGE);
    return 2;
  }
  const base = baseConfigSchema.pick({ server: true, db: true }).safeParse(readBaseEnv(process.env as Env));
  if (!base.success) {
    for (const issue of base.error.issues) console.error(`Invalid config: ${issue.path.join('.')}: ${issue.message}`);
    return 2;
  }
  initDbPool({ url: base.data.db.url, poolMin: 0, poolMax: 2, ...dbTlsOptions(base.data), applicationName: DB_APPLICATION_NAMES.cli });
  try {
    const summary = await reportServiceCampaignCallerIds();
    if (args.json) console.log(JSON.stringify(summary, null, 2));
    else for (const line of formatReport(summary)) console.log(line);
    return 0;
  } finally {
    await closePool();
  }
}

if (process.argv[1]?.endsWith('report-service-campaign-caller-ids.ts')
  || process.argv[1]?.endsWith('report-service-campaign-caller-ids.js')) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
