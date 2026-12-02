/**
 * `AgencyCoachingPlanRepository`: coaching plans (`agency_coaching_plans`, 0091; the wire is
 * `AgencyCoachingPlan`, `packages/contracts/src/api/agency/coaching.ts`; docs/talking-style.md §8.7,
 * §8.8, TS28, D1, D11, D14). A small table: a few plans per agent.
 *
 *  - **One active plan per agent and campaign** (D11) is the partial unique index
 *    `uq_agency_coaching_plans_active`: two supervisors saving at once get one plan, and the other's
 *    insert answers `exists` with the plan that won (the route's `409 coaching_plan_exists`).
 *  - **Only an active plan changes** (`update` matches `status = 'active'`): a review that keeps it
 *    going or changes its focus, a completion, a cancel. Completing or cancelling sets `closed_at`
 *    (0091's CHECK ties it to the status). `updated_at` is set by every UPDATE here (no trigger).
 *  - Every statement names the tenant AND the account; a plan of another account is "not found",
 *    the same answer as none (the route's uniform 404).
 *
 * The baseline and what was shown are the SERVER's (TS28, CP4): the route builds them from its own
 * read, never from the client's body.
 */
import { getPool } from '@magick-agency/db';
import type {
  AgencyCoachingPlanAim,
  AgencyCoachingPlanEvidence,
  StylePlanStatus,
  TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';

/** One stored plan. `baseline` and `shown` are the stored objects (the route maps them to the wire). */
export interface CoachingPlanRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  agent_user_id: string;
  created_by: string;
  status: StylePlanStatus;
  focus_facets: TalkingStyleFacetKey[];
  aims: AgencyCoachingPlanAim[];
  baseline: Record<string, unknown>;
  shown: Record<string, unknown>;
  note: string | null;
  evidence: AgencyCoachingPlanEvidence[];
  /** `YYYY-MM-DD`. */
  review_on: string;
  review_note: string | null;
  reviewed_at: Date | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** A plan row of the Plans list, with its campaign's name. */
export interface CoachingPlanListRecord {
  id: string;
  campaign_id: string;
  campaign_name: string;
  agent_user_id: string;
  status: StylePlanStatus;
  focus_facets: TalkingStyleFacetKey[];
  created_at: Date;
  review_on: string;
}

export interface CoachingPlanScope {
  tenantId: string;
  accountId: string;
}

export interface CoachingPlanInsert {
  campaignId: string;
  agentUserId: string;
  createdBy: string;
  focusFacets: readonly TalkingStyleFacetKey[];
  aims: readonly AgencyCoachingPlanAim[];
  baseline: Record<string, unknown>;
  shown: Record<string, unknown>;
  note: string | null;
  evidence: readonly AgencyCoachingPlanEvidence[];
  reviewOn: string;
}

export type CoachingPlanCreateResult =
  | { ok: true; plan: CoachingPlanRecord }
  | { ok: false; reason: 'exists'; planId: string | null };

/** A change to an active plan. */
export type CoachingPlanChange =
  | { kind: 'keep_going'; reviewOn: string; reviewNote: string | null }
  | { kind: 'complete'; reviewNote: string | null }
  | { kind: 'change_focus'; focusFacets: readonly TalkingStyleFacetKey[]; aims: readonly AgencyCoachingPlanAim[]; reviewOn: string; reviewNote: string | null }
  | { kind: 'cancel'; reviewNote: string | null };

const COLUMNS = `id, tenant_id, account_id, campaign_id, agent_user_id, created_by, status, focus_facets, aims, baseline, shown,
       note, evidence, to_char(review_on, 'YYYY-MM-DD') AS review_on, review_note, reviewed_at, closed_at, created_at, updated_at`;

const isUniqueViolation = (err: unknown, constraint: string): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
  && (err as { constraint?: unknown }).constraint === constraint;

export class AgencyCoachingPlanRepository {
  /** A new active plan, or `exists` when the agent already has one on the campaign (module note). */
  async create(scope: CoachingPlanScope, input: CoachingPlanInsert): Promise<CoachingPlanCreateResult> {
    try {
      const { rows } = await getPool().query<CoachingPlanRecord>(
        `INSERT INTO agency_coaching_plans
           (tenant_id, account_id, campaign_id, agent_user_id, created_by, status, focus_facets, aims, baseline, shown,
            note, evidence, review_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'active', $6::text[], $7::jsonb, $8::jsonb, $9::jsonb,
                 $10, $11::jsonb, $12::date)
         RETURNING ${COLUMNS}`,
        [
          scope.tenantId, scope.accountId, input.campaignId, input.agentUserId, input.createdBy, [...input.focusFacets],
          JSON.stringify(input.aims), JSON.stringify(input.baseline), JSON.stringify(input.shown), input.note,
          JSON.stringify(input.evidence), input.reviewOn,
        ],
      );
      return { ok: true, plan: rows[0]! };
    } catch (err) {
      if (!isUniqueViolation(err, 'uq_agency_coaching_plans_active')) throw err;
      return { ok: false, reason: 'exists', planId: await this.activeFor(scope, input.campaignId, input.agentUserId) };
    }
  }

  /** The agent's active plan on the campaign, if any. */
  async activeFor(scope: CoachingPlanScope, campaignId: string, agentUserId: string): Promise<string | null> {
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM agency_coaching_plans
        WHERE tenant_id = $1::uuid AND campaign_id = $3::uuid AND agent_user_id = $4::uuid AND status = 'active'
          AND account_id = $2::uuid`,
      [scope.tenantId, scope.accountId, campaignId, agentUserId],
    );
    return rows[0]?.id ?? null;
  }

  /** One plan of the account, or null. */
  async find(scope: CoachingPlanScope, id: string): Promise<CoachingPlanRecord | null> {
    const { rows } = await getPool().query<CoachingPlanRecord>(
      `SELECT ${COLUMNS} FROM agency_coaching_plans WHERE id = $1::uuid AND tenant_id = $2::uuid AND account_id = $3::uuid`,
      [id, scope.tenantId, scope.accountId],
    );
    return rows[0] ?? null;
  }

  /** The account's plans, newest first, with their campaign's name; at most `limit`. */
  async list(
    scope: CoachingPlanScope,
    filters: { campaignId?: string; agentUserId?: string; status?: StylePlanStatus },
    limit = 500,
  ): Promise<CoachingPlanListRecord[]> {
    const { rows } = await getPool().query<CoachingPlanListRecord>(
      `SELECT p.id, p.campaign_id, c.name AS campaign_name, p.agent_user_id, p.status, p.focus_facets, p.created_at,
              to_char(p.review_on, 'YYYY-MM-DD') AS review_on
         FROM agency_coaching_plans p
         JOIN agency_campaigns c ON c.id = p.campaign_id AND c.tenant_id = p.tenant_id
        WHERE p.tenant_id = $1::uuid AND p.account_id = $2::uuid
          AND ($3::uuid IS NULL OR p.campaign_id = $3::uuid)
          AND ($4::uuid IS NULL OR p.agent_user_id = $4::uuid)
          AND ($5::text IS NULL OR p.status = $5::text)
        ORDER BY p.created_at DESC, p.id
        LIMIT $6`,
      [scope.tenantId, scope.accountId, filters.campaignId ?? null, filters.agentUserId ?? null, filters.status ?? null, limit],
    );
    return rows;
  }

  /** A change to an ACTIVE plan; null when there is no such active plan in the account. */
  async update(scope: CoachingPlanScope, id: string, change: CoachingPlanChange): Promise<CoachingPlanRecord | null> {
    const sets: string[] = ['updated_at = now()', 'review_note = $4'];
    const values: unknown[] = [id, scope.tenantId, scope.accountId, change.reviewNote];
    switch (change.kind) {
      case 'keep_going':
        values.push(change.reviewOn);
        sets.push(`review_on = $${values.length}::date`, 'reviewed_at = now()');
        break;
      case 'change_focus':
        values.push([...change.focusFacets], JSON.stringify(change.aims), change.reviewOn);
        sets.push(`focus_facets = $${values.length - 2}::text[]`, `aims = $${values.length - 1}::jsonb`, `review_on = $${values.length}::date`, 'reviewed_at = now()');
        break;
      case 'complete':
        sets.push(`status = 'completed'`, 'closed_at = now()', 'reviewed_at = now()');
        break;
      case 'cancel':
        sets.push(`status = 'cancelled'`, 'closed_at = now()');
        break;
    }
    const { rows } = await getPool().query<CoachingPlanRecord>(
      `UPDATE agency_coaching_plans SET ${sets.join(', ')}
        WHERE id = $1::uuid AND tenant_id = $2::uuid AND account_id = $3::uuid AND status = 'active'
        RETURNING ${COLUMNS}`,
      values,
    );
    return rows[0] ?? null;
  }
}

export const agencyCoachingPlanRepository = new AgencyCoachingPlanRepository();
