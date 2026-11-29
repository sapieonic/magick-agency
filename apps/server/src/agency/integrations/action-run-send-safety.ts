/**
 * The safety checks just before a send (`docs/integrations.md` MV49–MV55): the worker's
 * `safety` injection (`defaultAutomationWorkerDeps`, `index.ts`). Reads what the run is about as it
 * stands now (`readSendFacts`: the campaign's status, catalogue and calling window, the call's
 * contact and outcome) and judges it by the enqueue's own definition (`action-run-safety.ts`), with
 * the pace added: the DNC list as the dial reads it, the cap over the runs MagickVoice accepted, the
 * account's sends in the last minute.
 */
import type { ClaimedActionRun } from '../../db/repositories/agency.repository.js';
import { actionRunRepository } from '../../db/repositories/agency.repository.js';
import { DncRegistry } from '../dnc-registry.js';
import {
  actionRunSafetyLimits,
  contactWindow,
  judgeActionRun,
  type ActionRunSafetyLimits,
  type ActionRunSafetyReads,
  type ActionRunSafetyVerdict,
} from './action-run-safety.js';

/** What the worker asks before each send. */
export interface ActionRunSendSafety {
  beforeSend(run: ClaimedActionRun, now: Date): Promise<ActionRunSafetyVerdict>;
}

export function createActionRunSendSafety(opts: {
  registry?: Pick<DncRegistry, 'check'>;
  repo?: Pick<typeof actionRunRepository, 'readSendFacts' | 'countContactCap' | 'recentSends'>;
  limits?: () => ActionRunSafetyLimits;
} = {}): ActionRunSendSafety {
  const registry = opts.registry ?? new DncRegistry();
  // Resolved per call, so building the deps reads no repository (a test that mocks the barrel).
  const repoOf = () => opts.repo ?? actionRunRepository;
  const limits = opts.limits ?? actionRunSafetyLimits;
  return {
    async beforeSend(run, now) {
      const repo = repoOf();
      const facts = await repo.readSendFacts(run.id);
      // Gone (deleted meanwhile): nothing to judge; the worker's fenced writes find no row.
      if (!facts) return { kind: 'clear' };
      const reads: ActionRunSafetyReads = {
        dnc: (tenantId, phone, scope) => registry.check(tenantId, phone, scope),
        capCount: (subject, windowHours) => repo.countContactCap({
          tenantId: subject.tenantId, accountId: subject.accountId, to: subject.cap.to, templateName: subject.cap.templateName,
          windowHours, stage: 'send', excludeRunId: run.id,
        }),
        recentSends: (tenantId, accountId) => repo.recentSends(tenantId, accountId),
      };
      const isCall = facts.attempt_id !== null;
      const cap = facts.action_kind === 'whatsapp_template' && facts.payload_to !== null && facts.payload_template !== null
        ? { to: facts.payload_to, templateName: facts.payload_template }
        : null;
      return judgeActionRun('send', {
        tenantId: facts.tenant_id,
        accountId: facts.account_id,
        campaignId: facts.campaign_id,
        isCall,
        campaignStatus: facts.campaign_status,
        catalog: facts.disposition_catalog,
        outcomeCode: facts.disposition_code ?? facts.auto_disposition_code,
        // The number the message goes to; a call's contact that is gone has none to check.
        phone: facts.contact_id === null ? null : (cap?.to ?? facts.phone_e164),
        cap,
        window: facts.contact_id === null ? null : contactWindow(facts, facts.contact_timezone),
      // The database's clock, the claim's (MV52): an app clock behind it cannot keep a run deferring.
      }, reads, limits(), facts.db_now instanceof Date ? facts.db_now : now);
    },
  };
}
