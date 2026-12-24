/**
 * The safety checks just before a send (`docs/integrations.md` MV49–MV55): the worker's
 * `safety` injection (`defaultAutomationWorkerDeps`, `index.ts`). Reads what each run is about as
 * it stands now and judges it by the enqueue's own definition (`action-run-safety.ts`), with the
 * pace added: the DNC list as the dial reads it, the cap over the runs MagickVoice accepted, the
 * account's sends in the last minute.
 *
 * Per pass (`forPass`), the reads are made once for the batch: the runs' send facts in one query
 * (`readSendFactsMany`), one DNC read per scope (`findSuppressed` with every number of that scope),
 * and the account's recent sends once per account and kind, the pass's own sends counted on locally
 * (`noteSent`). The cap stays per run: it counts the other runs MagickVoice accepted, which a send
 * earlier in the pass changes.
 */
import { createChildLogger } from '@magick-agency/observability';
import type { AgencyAutomationActionKind } from '@magick-agency/contracts/agency';
import type { ClaimedActionRun } from '../../db/repositories/agency.repository.js';
import { actionRunRepository } from '../../db/repositories/agency.repository.js';
import { dncRepository } from '../../dnc/dnc.repository.js';
import { normalizeE164, type DncCheck, type DncCheckScope } from '../dnc-registry.js';
import {
  actionRunSafetyLimits,
  judgeActionRun,
  safetySubjectOf,
  type ActionRunSafetyLimits,
  type ActionRunSafetyVerdict,
  type ActionRunSendSafetyReads,
} from './action-run-safety.js';
import { askOnce } from './pass-kit.js';

const log = createChildLogger({ component: 'agency-action-run-send-safety' });

/** One pass's checks: the batch's reads made once, the pass's sends counted on (`noteSent`). */
export interface ActionRunPassSafety {
  beforeSend(run: ClaimedActionRun, now: Date): Promise<ActionRunSafetyVerdict>;
  /** A send of `run`'s account landed in this pass: the pace counts it. */
  noteSent?(run: ClaimedActionRun): void;
}

/** What the worker asks before each send: per run, or for a pass's whole batch at once. */
export interface ActionRunSendSafety extends ActionRunPassSafety {
  forPass?(runs: readonly ClaimedActionRun[]): Promise<ActionRunPassSafety>;
}

type Repo = Pick<typeof actionRunRepository, 'readSendFactsMany' | 'countContactCap' | 'recentSends'>;

export function createActionRunSendSafety(opts: {
  dnc?: Pick<typeof dncRepository, 'findSuppressed'>;
  repo?: Repo;
  limits?: () => ActionRunSafetyLimits;
} = {}): ActionRunSendSafety {
  // Resolved per call, so building the deps reads no repository (a test that mocks the barrel).
  const repoOf = () => opts.repo ?? actionRunRepository;
  const dncOf = () => opts.dnc ?? dncRepository;
  const limits = opts.limits ?? actionRunSafetyLimits;

  async function forPass(runs: readonly ClaimedActionRun[]): Promise<ActionRunPassSafety> {
    const repo = repoOf();
    const facts = await repo.readSendFactsMany(runs.map((run) => run.id));
    const scopeKey = (tenantId: string, scope: DncCheckScope) => `${tenantId}|${scope.accountId ?? ''}|${scope.campaignId ?? ''}`;
    // Every number of each scope in the batch, so each scope is read once with all of them.
    const phonesByScope = new Map<string, Set<string>>();
    for (const f of facts.values()) {
      const phone = normalizeE164(f.payload_to ?? f.phone_e164);
      if (!phone) continue;
      const key = scopeKey(f.tenant_id, { accountId: f.account_id, campaignId: f.campaign_id });
      phonesByScope.set(key, (phonesByScope.get(key) ?? new Set<string>()).add(phone));
    }
    const dncReads = new Map<string, Promise<Set<string> | null>>();
    const dnc = async (tenantId: string, raw: string, scope: DncCheckScope): Promise<DncCheck> => {
      const phone = normalizeE164(raw);
      if (!phone) return 'unverifiable';
      const key = scopeKey(tenantId, scope);
      const phones = phonesByScope.get(key) ?? new Set<string>();
      phones.add(phone);
      // Fails closed per scope: a read that throws is `unavailable`, never `clear`.
      const suppressed = await askOnce(dncReads, key, () => dncOf()
        .findSuppressed({ tenantId, accountId: scope.accountId, campaignId: scope.campaignId }, [...phones])
        .catch((err: unknown) => {
          log.error({ err, tenantId }, 'DNC check failed before an automation send; its runs wait');
          return null;
        }));
      if (suppressed === null) return 'unavailable';
      return suppressed.has(phone) ? 'suppressed' : 'clear';
    };
    const recent = new Map<string, Promise<{ sent: number; oldest: Date | null }>>();
    const sentHere = new Map<string, number>();
    // Per account and per kind of run: messages and automation starts keep separate paces (MV164).
    const laneOf = (tenantId: string, accountId: string, kind: AgencyAutomationActionKind) => `${tenantId}:${accountId}:${kind}`;
    const recentSends = async (tenantId: string, accountId: string, kind: AgencyAutomationActionKind) => {
      const key = laneOf(tenantId, accountId, kind);
      const read = await askOnce(recent, key, () => repo.recentSends(tenantId, accountId, kind));
      return { sent: read.sent + (sentHere.get(key) ?? 0), oldest: read.oldest };
    };
    return {
      async beforeSend(run, now) {
        const f = facts.get(run.id);
        // Gone (deleted meanwhile): nothing to judge; the worker's fenced writes find no row.
        if (!f) return { kind: 'clear' };
        const cap = f.action_kind === 'whatsapp_template' && f.payload_to !== null && f.payload_template !== null
          ? { to: f.payload_to, templateName: f.payload_template }
          : null;
        const reads: ActionRunSendSafetyReads = {
          dnc,
          capCount: (subject, windowHours) => repo.countContactCap({
            tenantId: subject.tenantId, accountId: subject.accountId, to: subject.cap.to, templateName: subject.cap.templateName,
            windowHours, stage: 'send', excludeRunId: run.id,
          }),
          recentSends,
        };
        // The database's clock, the claim's (MV52): an app clock behind it cannot keep a run deferring.
        // MV48 amended: a run whose last send is unclear passes the Stop, and only the Stop, until
        // MV98's limit has gone by since the Stop.
        const subject = {
          ...safetySubjectOf(f, cap, f.attempt_id !== null),
          sendUnclear: run.send_unclear === true,
          actionKind: run.action_kind,
          stoppedAt: f.campaign_stopped_at instanceof Date ? f.campaign_stopped_at : null,
        };
        return judgeActionRun('send', subject, reads, limits(),
          f.db_now instanceof Date ? f.db_now : now);
      },
      noteSent(run) {
        const key = laneOf(run.tenant_id, run.account_id, run.action_kind);
        sentHere.set(key, (sentHere.get(key) ?? 0) + 1);
      },
    };
  }

  return {
    forPass,
    async beforeSend(run, now) {
      return (await forPass([run])).beforeSend(run, now);
    },
  };
}
