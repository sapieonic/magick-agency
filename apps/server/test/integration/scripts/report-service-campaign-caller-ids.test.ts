import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, truncateAll } from '../setup/test-utils.js';
import { formatReport, parseArgs, reportServiceCampaignCallerIds } from '../../../scripts/report-service-campaign-caller-ids.js';

/**
 * The one-off, read-only report before the service caller-ID check is switched on
 * (docs/decisions.md AN2, docs/operations.md): every unfinished service-account campaign
 * holding a caller ID the check would refuse, why, and what would remain. Real Postgres.
 */

let tenant: string;
let north: string;
let west: string;

async function q<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await getPool().query<T>(sql, params)).rows;
}

async function number(phone: string, provider: string, tagTo?: string): Promise<void> {
  const [pn] = await q<{ id: string }>(`INSERT INTO phone_numbers (phone_number, provider_id) VALUES ($1, $2) RETURNING id`, [phone, provider]);
  const [tpa] = await q<{ id: string }>(`INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2) RETURNING id`, [tenant, pn!.id]);
  if (tagTo) await q(`INSERT INTO phone_account_tags (assignment_id, account_id) VALUES ($1, $2)`, [tpa!.id, tagTo]);
}

async function campaign(
  account: string, name: string, status: string, callerIds: string[], credential: string | null = null, provider = 'voicelink',
): Promise<string> {
  const [c] = await q<{ id: string }>(
    `INSERT INTO agency_campaigns (tenant_id, account_id, name, status, caller_ids, telephony_credential_id, telephony_provider)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [tenant, account, name, status, callerIds, credential, provider]);
  return c!.id;
}

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 2 }); });
beforeEach(async () => {
  await truncateAll();
  tenant = randomUUID();
  north = randomUUID();
  west = randomUUID();
  await q(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Sharma Finance', $2)`, [tenant, `t-${tenant.slice(0, 8)}`]);
  await q(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $3, 'Collections North', 'north'), ($2, $3, 'Sales West', 'west')`, [north, west, tenant]);
  const [provider] = await q<{ id: string }>(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active') RETURNING id`);
  await number('+915550010021', provider!.id);
  await number('+915550010023', provider!.id, west);
});
afterAll(async () => {
  await closePool();
  await closeTestPool();
});

describe('scripts/report-service-campaign-caller-ids (integration)', () => {
  it('lists each campaign with a caller ID the check would refuse, why, and what remains', async () => {
    const mixed = await campaign(north, 'EMI reminders', 'running', ['+915550010021', '+915550019999']);
    const empty = await campaign(north, 'Renewals', 'paused', ['+915550010023']);
    await campaign(north, 'Clean', 'running', ['+915550010021']);
    await campaign(north, 'Finished', 'completed', ['+915550019999']);
    await campaign(west, 'West', 'draft', ['+915550010023']);

    const before = await q(`SELECT id, caller_ids FROM agency_campaigns ORDER BY id`);
    const summary = await reportServiceCampaignCallerIds();

    expect(summary.left_empty).toBe(1);
    expect(summary.campaigns.map((c) => [c.campaign_id, c.refused, c.remaining])).toEqual([
      [mixed, [{ phone_number: '+915550019999', reason: 'not_in_inventory' }], 1],
      [empty, [{ phone_number: '+915550010023', reason: 'other_accounts' }], 0],
    ]);
    // Read-only.
    expect(await q(`SELECT id, caller_ids FROM agency_campaigns ORDER BY id`)).toEqual(before);

    const text = formatReport(summary).join('\n');
    expect(text).toContain(`Sharma Finance (${tenant}) / Collections North (${north})`);
    expect(text).toContain("+915550019999: not one of the organisation's numbers");
    expect(text).toContain('+915550010023: dedicated to other accounts');
    expect(text).toContain('0 of 1 caller IDs would remain — it would stop dialling');
    expect(text).toContain('Summary: 2 campaigns hold a caller ID the check would refuse; 1 would be left with none.');
  });

  it('leaves out campaigns on an organisation\'s own carrier account', async () => {
    const [cred] = await q<{ id: string }>(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own', 'acct-1') RETURNING id`, [tenant]);
    await campaign(north, 'Own line', 'running', ['+915550019999'], cred!.id);

    const summary = await reportServiceCampaignCallerIds();

    expect(summary.campaigns).toEqual([]);
    expect(formatReport(summary)).toEqual([
      'No unfinished service-account campaign holds a caller ID the check would refuse. It is safe to switch it on.',
    ]);
  });

  it('judges and counts the caller IDs as the dial reads them: trimmed, blanks dropped, once each', async () => {
    // ' +915550019999 ' twice and a blank: one number the dial would use, and it is refused.
    const messy = await campaign(north, 'Messy', 'running', [' +915550019999 ', '+915550019999', '  ', '+915550010021']);
    // Only blanks: nothing the dial would use, so nothing to report.
    await campaign(north, 'Blank', 'running', ['  ']);

    const summary = await reportServiceCampaignCallerIds();

    expect(summary.campaigns.map((c) => [c.campaign_id, c.caller_ids, c.refused, c.remaining])).toEqual([
      [messy, ['+915550019999', '+915550010021'], [{ phone_number: '+915550019999', reason: 'not_in_inventory' }], 1],
    ]);
    expect(summary.left_empty).toBe(0);
  });

  it('reports a formatting variant of a number dedicated to another account as dedicated (AN15)', async () => {
    const variant = await campaign(north, 'Variant', 'running', ['91 5550 010023', '+915550010021']);

    const summary = await reportServiceCampaignCallerIds();

    expect(summary.campaigns.map((c) => [c.campaign_id, c.refused])).toEqual([
      [variant, [{ phone_number: '91 5550 010023', reason: 'other_accounts' }]],
    ]);
  });

  it('reports a number of the organisation on another carrier’s service account as not its number there (AN2)', async () => {
    const onTwilio = await campaign(north, 'On Twilio', 'running', ['+915550010021', '+915550010023'], null, 'twilio');

    const summary = await reportServiceCampaignCallerIds();

    expect(summary.campaigns.map((c) => [c.campaign_id, c.telephony_provider, c.refused, c.remaining])).toEqual([
      [onTwilio, 'twilio', [
        { phone_number: '+915550010021', reason: 'not_in_inventory' },
        { phone_number: '+915550010023', reason: 'other_accounts' },
      ], 0],
    ]);
  });

  it('runs its reads in one read-only transaction', async () => {
    await campaign(north, 'EMI reminders', 'running', ['+915550019999']);
    const pool = getPool();
    const seen: string[] = [];
    const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
    const spy = vi.spyOn(pool, 'connect').mockImplementation((async () => {
      const client = await connect();
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        if (typeof args[0] === 'string') seen.push(args[0].trim().split(/\s+/).slice(0, 2).join(' '));
        return query(...args);
      };
      return client;
    }) as never);
    try {
      expect((await reportServiceCampaignCallerIds()).campaigns).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    expect(seen[0]).toBe('BEGIN READ');
    expect(seen.at(-1)).toBe('COMMIT');
    expect(seen.length).toBeGreaterThanOrEqual(3);
  });

  it('parses its two flags and nothing else', () => {
    expect(parseArgs(['--json'])).toEqual({ json: true, help: false, unknown: [] });
    expect(parseArgs(['-h', '--apply'])).toEqual({ json: false, help: true, unknown: ['--apply'] });
  });
});
