import { describe, expect, it } from 'vitest';
import { parseAutomationRunsQuery, toAutomationRunRow } from '../../../../src/agency/integrations/automation-run-log.js';
import type { ActionRunLogRow } from '../../../../src/db/repositories/agency.repository.js';

/**
 * The run log's query and row (docs/integrations.md §7, MV-RL3–MV-RL6), pure: each filter and its
 * refusal, and the row built field by field, so nothing the read adds reaches the wire unasked.
 */

const ATTEMPT = '2b0c7a5e-41f4-4b8e-9f1e-0d6b2f3c4a51';

function row(over: Partial<ActionRunLogRow> = {}): ActionRunLogRow {
  return {
    id: 'a8f0c0de-0000-4000-8000-000000000001', rule_id: 'thanks', rule_name: 'Thank payers',
    trigger: 'call.dispositioned', call_type: 'campaign', action_kind: 'whatsapp_template',
    status: 'failed', reason: 'integration_not_linked', detail: 'This account is not connected to MagickVoice.', tries: 1,
    next_attempt_at: new Date('2026-11-20T09:30:00Z'), sent_at: null, finished_at: new Date('2026-11-20T09:31:00Z'),
    created_at: new Date('2026-11-20T09:30:00Z'), external_id: null, attempt_id: ATTEMPT, transition_at: null,
    template_name: 'payment_thanks', language: 'en', connection_id: 'conn_1', automation_id: null,
    contact_id: 'c0000000-0000-4000-8000-000000000001', phone_e164: '+919811122233',
    contact_context: { 'Customer Name': 'Meera Iyer' }, name_display: null,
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

  it('nothing asked is no filter', () => {
    expect(parseAutomationRunsQuery({})).toEqual({ ok: true, filters: {} });
  });

  it.each([
    [{ status: 'waiting' }, 'status'],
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
      status: 'failed', reason: 'integration_not_linked', detail: 'This account is not connected to MagickVoice.', tries: 1,
      next_attempt_at: '2026-11-20T09:30:00.000Z', sent_at: null, finished_at: '2026-11-20T09:31:00.000Z',
      created_at: '2026-11-20T09:30:00.000Z', external_id: null, attempt_id: ATTEMPT, transition_at: null,
      contact: { contact_id: 'c0000000-0000-4000-8000-000000000001', name: 'Meera Iyer', phone_e164: '+919811122233' },
      whatsapp: { template_name: 'payment_thanks', language: 'en', connection_id: 'conn_1' },
      automation: null,
    });
  });

  it('a run_automation run names its automation and no template', () => {
    const wire = toAutomationRunRow(row({ action_kind: 'run_automation', template_name: null, language: null, connection_id: null, automation_id: 'auto_1' }));
    expect(wire.whatsapp).toBeNull();
    expect(wire.automation).toEqual({ automation_id: 'auto_1' });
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
