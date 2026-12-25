import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AGENCY_ACTION_RUN_DETAIL_MAX,
  AGENCY_ACTION_RUN_REASONS,
  AGENCY_ACTION_RUN_SERVER_REASONS,
} from '@magick-agency/contracts/api/agency/automation-runs';
import type { AgencyActionRunReason } from '@magick-agency/contracts/api/agency/automation-runs';
import type { AutomationRenderRefusal } from '@magick-agency/domain/automation-rules';
import type { ActionRunCancelReason, ActionRunDeferReason, ActionRunSkipReason } from '@magick-agency/observability/metrics/agency';
import type { MagickVoiceErrorCode as IntegrationTransportErrorCode } from '@magick-agency/contracts/api/agency/integrations';
import { parseAutomationRunsQuery, toAutomationRunRow, wireRunDetail } from '../../../../src/agency/integrations/automation-run-log.js';
import type { ActionRunLogRow } from '../../../../src/db/repositories/agency.repository.js';

/**
 * The run log's query and row (docs/integrations.md §7, MV58–MV61), pure: each filter and its
 * refusal, and the row built field by field, so nothing the read adds reaches the wire unasked.
 */

const ATTEMPT = '2b0c7a5e-41f4-4b8e-9f1e-0d6b2f3c4a51';

function row(over: Partial<ActionRunLogRow> = {}): ActionRunLogRow {
  return {
    id: 'a8f0c0de-0000-4000-8000-000000000001', rule_id: 'thanks', rule_name: 'Thank payers',
    trigger: 'call.dispositioned', call_type: 'campaign', action_kind: 'whatsapp_template',
    status: 'failed', reason: 'integration_not_linked', detail: 'this account is not connected to MagickVoice', tries: 1,
    next_attempt_at: new Date('2026-11-20T09:30:00Z'), sent_at: null, finished_at: new Date('2026-11-20T09:31:00Z'),
    created_at: new Date('2026-11-20T09:30:00Z'), external_id: null, attempt_id: ATTEMPT, transition_at: null,
    template_name: 'payment_thanks', language: 'en', connection_id: 'conn_1', automation_id: null, automation_name: null, pause_reason: null,
    contact_id: 'c0000000-0000-4000-8000-000000000001', phone_e164: '+919811122233',
    contact_context: { 'Customer Name': 'Meera Iyer' }, name_display: null,
    steps: null, waiting_until: null, automation_result: null, contact_timezone: null, campaign_timezone: 'Asia/Kolkata',
    ...over,
  };
}

describe('parseAutomationRunsQuery', () => {
  it('reads every filter', () => {
    const parsed = parseAutomationRunsQuery({
      status: 'failed,skipped,failed', rule_id: 'thank_payers-2', attempt_id: ATTEMPT.toUpperCase(),
      from: '2026-11-19', to: '2026-11-20T23:59:59Z',
    });
    expect(parsed).toEqual({
      ok: true,
      filters: {
        statuses: ['failed', 'skipped'], ruleId: 'thank_payers-2', attemptId: ATTEMPT,
        from: new Date('2026-11-19T00:00:00Z'), to: new Date('2026-11-20T23:59:59Z'),
      },
    });
  });

  it('takes the results a run is listed under beside the statuses (MV184)', () => {
    expect(parseAutomationRunsQuery({ status: 'pending,waiting,not_sent,partly_sent' }))
      .toEqual({ ok: true, filters: { statuses: ['pending', 'waiting', 'not_sent', 'partly_sent'] } });
  });

  it('nothing asked is no filter', () => {
    expect(parseAutomationRunsQuery({})).toEqual({ ok: true, filters: {} });
  });

  it.each([
    // A result its status says already is no filter of its own (MV184).
    [{ status: 'waiting,partly' }, 'status'],
    [{ rule_id: 'Thanks' }, 'rule_id'],
    [{ rule_id: 'x'.repeat(41) }, 'rule_id'],
    [{ attempt_id: 'abc' }, 'attempt_id'],
    [{ from: '2026-02-30' }, 'from'],
    [{ to: 'yesterday' }, 'to'],
    [{ from: '2026-11-21', to: '2026-11-20' }, 'from'],
  ])('refuses %j, naming %s', (query, param) => {
    const parsed = parseAutomationRunsQuery(query);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.map((i) => i.param)).toContain(param);
  });
});

describe('toAutomationRunRow', () => {
  it('a WhatsApp run: the template, the contact named by the card rule, the number as the Call log has it', () => {
    expect(toAutomationRunRow(row())).toEqual({
      id: 'a8f0c0de-0000-4000-8000-000000000001', rule_id: 'thanks', rule_name: 'Thank payers',
      trigger: 'call.dispositioned', action_kind: 'whatsapp_template', call_type: 'campaign',
      status: 'failed', reason: 'integration_not_linked', detail: 'this account is not connected to MagickVoice', tries: 1,
      next_attempt_at: '2026-11-20T09:30:00.000Z', sent_at: null, finished_at: '2026-11-20T09:31:00.000Z',
      created_at: '2026-11-20T09:30:00.000Z', external_id: null, attempt_id: ATTEMPT, transition_at: null, pause_reason: null,
      contact: { contact_id: 'c0000000-0000-4000-8000-000000000001', name: 'Meera Iyer', phone_e164: '+919811122233' },
      whatsapp: { template_name: 'payment_thanks', language: 'en', connection_id: 'conn_1' },
      automation: null,
    });
  });

  it('a run_automation run names its automation and no template', () => {
    const wire = toAutomationRunRow(row({ action_kind: 'run_automation', template_name: null, language: null, connection_id: null, automation_id: 'auto_1' }));
    expect(wire.whatsapp).toBeNull();
    expect(wire.automation).toEqual({ automation_id: 'auto_1', automation_name: null, result: null, line: null, waiting_until: null });
  });

  it('a run_automation run carries the name its rule held, as one short line (MV174)', () => {
    const named = (automation_name: string | null) =>
      toAutomationRunRow(row({ action_kind: 'run_automation', automation_id: 'auto_1', automation_name })).automation!.automation_name;
    expect(named('Send details')).toBe('Send details');
    // As a hand fix might store it: the save tidies it already.
    expect(named(`Send\n${'x'.repeat(200)}`)).toBe(`Send ${'x'.repeat(74)}…`);
    expect(named(' ')).toBeNull();
  });

  it('a started automation says what it did and the wait it is at, in the contact\'s zone, never its steps (MV169, MV170)', () => {
    const steps = [
      { index: 0, kind: 'send', channel: 'whatsapp_personal', status: 'sent', error_code: null, blank: null, connection_name: 'Sales phone', template_name: null },
      { index: 2, kind: 'send', channel: 'email', status: 'waiting', error_code: null, blank: null, connection_name: 'Acme mail', template_name: 'Policy' },
    ];
    const auto = row({
      action_kind: 'run_automation', automation_id: 'auto_1', status: 'sent', reason: null, detail: null, finished_at: null, steps,
      waiting_until: new Date('2026-12-26T09:30:00Z'),
    });
    const now = new Date('2026-12-24T09:30:00Z');
    const wire = toAutomationRunRow(auto, now);
    expect(wire.automation).toEqual({
      automation_id: 'auto_1', automation_name: null, result: null, line: 'WhatsApp sent. Waiting until 26 Dec, 3:00 PM to send the email.', waiting_until: '2026-12-26T09:30:00.000Z',
    });
    expect(JSON.stringify(wire)).not.toMatch(/Sales phone|Policy|steps/);
    expect(toAutomationRunRow({ ...auto, contact_timezone: 'Asia/Dubai' }, now).automation!.line).toContain('26 Dec, 1:30 PM');
    // The wait over: none on the wire, whatever the row last held.
    expect(toAutomationRunRow(auto, new Date('2026-12-26T09:30:00Z')).automation).toEqual({ automation_id: 'auto_1', automation_name: null, result: null, line: 'WhatsApp sent.', waiting_until: null });
  });

  it('a pause\'s run carries its reason when the contract lists it, never a code off the list (MV144)', () => {
    const paused = { trigger: 'campaign.paused' as const, attempt_id: null, transition_at: new Date('2026-11-20T12:00:00Z'), action_kind: 'run_automation' as const };
    expect(toAutomationRunRow(row({ ...paused, pause_reason: 'abandonment_ceiling' })).pause_reason).toBe('abandonment_ceiling');
    expect(toAutomationRunRow(row({ ...paused, pause_reason: 'Dear customer' })).pause_reason).toBeNull();
    expect(toAutomationRunRow(row({ ...paused, pause_reason: null })).pause_reason).toBeNull();
  });

  it('no contact without the call or its number; a contact with no name column has no name', () => {
    expect(toAutomationRunRow(row({ contact_id: null, phone_e164: null, contact_context: null })).contact).toBeNull();
    expect(toAutomationRunRow(row({ contact_context: {} })).contact).toEqual({
      contact_id: 'c0000000-0000-4000-8000-000000000001', name: null, phone_e164: '+919811122233',
    });
  });

  it('carries no field the read has that the wire does not name', () => {
    const extra = { ...row(), payload: { variables: { '1': 'secret' } }, idempotency_key: 'run_x', rule: { conditions: [] } } as ActionRunLogRow;
    const wire = toAutomationRunRow(extra) as unknown as Record<string, unknown>;
    expect(Object.keys(wire)).not.toEqual(expect.arrayContaining(['payload']));
    expect(JSON.stringify(wire)).not.toMatch(/secret|run_x|conditions|contact_context|name_display/);
  });
});

describe('the detail on the wire (MV59, MV62)', () => {
  it("only the server's own fixed lines, cut to the cap", () => {
    expect(wireRunDetail('variable_unavailable', "variable '1' has no value for this call")).toBe("variable '1' has no value for this call");
    expect(wireRunDetail('integration_not_linked', 'x'.repeat(500))).toHaveLength(AGENCY_ACTION_RUN_DETAIL_MAX);
    expect(wireRunDetail('variable_unavailable', '   ')).toBeNull();
    expect(wireRunDetail(null, 'anything')).toBeNull();
  });

  it.each(['internal_error', 'unexpected_error', 'timeout', 'validation_failed', 'connection_error', 'a_reason_this_build_does_not_know'])(
    'never for %s, whose detail is a thrown error\'s message or unknown', (reason) => {
      expect(wireRunDetail(reason, 'duplicate key value violates unique constraint "uq_x" at /srv/app.js:12')).toBeNull();
      expect(toAutomationRunRow(row({ reason, detail: 'connect ECONNREFUSED 10.0.0.5:5432' })).detail).toBeNull();
    },
  );
});

/**
 * Every reason a run can be written with is in the contract's closed list, which the console's
 * words are keyed on (MV62): the domain's skip reasons and the transport's codes by type, and the
 * worker's and the enqueue's own literals read from their source, so a new reason written there
 * without words fails here.
 */
describe('the reasons the server writes', () => {
  type Missing<T extends string> = Exclude<T, AgencyActionRunReason>;
  const _render: Missing<AutomationRenderRefusal> extends never ? true : false = true;
  const _transport: Missing<IntegrationTransportErrorCode> extends never ? true : false = true;
  const _skip: Missing<ActionRunSkipReason> extends never ? true : false = true;
  const _defer: Missing<ActionRunDeferReason> extends never ? true : false = true;
  const _cancel: Missing<ActionRunCancelReason> extends never ? true : false = true;
  void [_render, _transport, _skip, _defer, _cancel];

  const WRITERS = [
    'action-run-worker.ts',
    'action-run-backoff.ts',
    'action-run-enqueue.ts',
    'action-run-safety.ts',
    'action-run-send-safety.ts',
    'action-run-status.ts',
    'action-run-status-check.ts',
    'outcome-hook.ts',
    // Phase 3: the webhook receiver's writes (MV112, MV116).
    'integration-event-receiver.ts',
    '../../db/repositories/agency/action-run-cancel-sql.ts',
  ];
  /** The repository writes its own reasons in SQL only (MV98: the renewal's and the sweep's). */
  const SQL_WRITERS = ['../../db/repositories/agency/action-run.repository.ts', '../../db/repositories/agency/automation-turn-sql.ts'];
  const source = (file: string) =>
    readFileSync(fileURLToPath(new URL(`../../../../src/agency/integrations/${file}`, import.meta.url)), 'utf8');

  it('every reason literal in the worker, the backoff, the enqueue and the safety checks is a known reason', () => {
    const found = new Set<string>();
    for (const file of WRITERS) {
      const text = source(file);
      for (const m of text.matchAll(/reason:\s*'([a-z_]+)'/g)) found.add(m[1]!);
      for (const m of text.matchAll(/(?:markFailed|markCancelled|markSkipped|scheduleRetry)\([^)]*?'([a-z_]+)'/g)) found.add(m[1]!);
      for (const m of text.matchAll(/\?\?\s*'([a-z_]+)'/g)) found.add(m[1]!);
      for (const m of text.matchAll(/reason = '([a-z_]+)'/g)) found.add(m[1]!);
      for (const m of text.matchAll(/reason:\s*\w+\s*\?\s*'([a-z_]+)'/g)) found.add(m[1]!);
    }
    for (const file of SQL_WRITERS) {
      const text = source(file);
      for (const m of text.matchAll(/reason = (?:CASE WHEN [\w.]+ THEN )?'([a-z_]+)'/g)) found.add(m[1]!);
    }
    // Not vacuous: the worker's own reasons were read.
    expect([...found]).toEqual(expect.arrayContaining(['automation_failed', 'automation_cancelled', 'delivery_status_unchecked', 'automations_disabled', 'integration_not_linked', 'internal_error', 'unexpected_error', 'tries_exhausted', 'dnc_listed', 'pace_limited', 'campaign_stopped', 'unclear_send_after_stop']));
    const known = new Set<string>(AGENCY_ACTION_RUN_REASONS);
    expect([...found].filter((r) => !known.has(r))).toEqual([]);
  });

  it('the server reasons are each listed once, and the closed list holds them', () => {
    expect(new Set(AGENCY_ACTION_RUN_SERVER_REASONS).size).toBe(AGENCY_ACTION_RUN_SERVER_REASONS.length);
    for (const r of AGENCY_ACTION_RUN_SERVER_REASONS) expect(AGENCY_ACTION_RUN_REASONS).toContain(r);
  });
});
