/**
 * The switch audit (SP7, docs/softphone.md §4.2, §6): `agency_session.softphone_started`
 * and `agency_session.softphone_ended` in `platform_audit_log`, written through these two
 * functions and nowhere else, so every way onto and off the `soft_phone` break of a
 * CAMPAIGN session records itself in one shape.
 *
 * - **Started**: the switch route, applied at once or queued (`queued`); and the queued
 *   switch actually applying when `releaseAgent` takes it off the break queue at the end
 *   of a call or wrap-up, or when pacing hands a reserved agent back (`queued: true,
 *   applied: true`, the `system` actor: nobody pressed anything at that instant).
 *   An idempotent re-switch while already on the soft phone (or with the switch already
 *   queued) writes nothing.
 * - **Ended**, with `via`: the return route (`return`), the campaign `available` route
 *   (`available`), a break with another reason (`break`, with `break_reason`), the
 *   supervisor's force-available (`force_available`); and a queued switch WITHDRAWN
 *   before it applied (`withdrawn: true`) by the return route (`return`), by the
 *   station's ✕, `break/cancel` (`break_cancel`), or by a break with another reason
 *   queued over it (`break`, with `break_reason`: the queue holds one break).
 *
 * The caller states the actor: the route's resolved user, or `SYSTEM_AUDIT_ACTOR`.
 */
import type { PoolClient } from 'pg';
import type { AgencyAgentState } from '@magick-agency/contracts/agency';
import { platformAuditLogger, type PlatformCreateAuditLogInput } from '../../audit/platform/audit-logger.js';
import type { AuditActorFields } from '../../audit/platform/audit-actor.js';
import type { ManualDialPlan } from './manual-predial.js';

/** Which control took the session off the `soft_phone` break (or withdrew the queued switch). */
export type SoftphoneEndedVia = 'return' | 'available' | 'break' | 'force_available' | 'break_cancel';

interface SoftphoneSwitchAuditBase {
  tenantId: string;
  accountId: string | null;
  sessionId: string;
  campaignId: string;
  actor: AuditActorFields;
  /** The session's state when it happened. */
  fromState: AgencyAgentState | null;
}

export function auditSoftphoneStarted(
  input: SoftphoneSwitchAuditBase & { queued: boolean; applied?: boolean },
): void {
  platformAuditLogger.log({
    ...input.actor,
    tenant_id: input.tenantId,
    ...(input.accountId ? { account_id: input.accountId } : {}),
    action: 'agency_session.softphone_started',
    resource_type: 'agency_session',
    resource_id: input.sessionId,
    campaign_id: input.campaignId,
    details: {
      campaign_id: input.campaignId,
      from_state: input.fromState,
      queued: input.queued,
      ...(input.applied ? { applied: true } : {}),
    },
  });
}

export function auditSoftphoneEnded(
  input: SoftphoneSwitchAuditBase & { via: SoftphoneEndedVia; withdrawn: boolean; breakReason?: string },
): void {
  platformAuditLogger.log({
    ...input.actor,
    tenant_id: input.tenantId,
    ...(input.accountId ? { account_id: input.accountId } : {}),
    action: 'agency_session.softphone_ended',
    resource_type: 'agency_session',
    resource_id: input.sessionId,
    campaign_id: input.campaignId,
    details: {
      campaign_id: input.campaignId,
      from_state: input.fromState,
      withdrawn: input.withdrawn,
      via: input.via,
      ...(input.breakReason ? { break_reason: input.breakReason } : {}),
    },
  });
}

/**
 * A placed call's overrides (SP1, SP2, docs/security.md SEC104): `agency_manual_call.dnc_overridden`
 * and `agency_manual_call.hours_overridden`, written on `client`, `placeCall`'s step-3 transaction,
 * after the call's row and before its commit. The row and the call commit or roll back together:
 * a call placed through a block or outside the hours whose audit row cannot be written is not
 * placed. The actor is the agent who placed it (`agent_user_id`, as the call row records it).
 * The notes go in `details` because the override is the audited act; the number never does.
 */
export async function auditManualCallOverrides(
  client: Pick<PoolClient, 'query'>,
  input: {
    tenantId: string;
    accountId: string;
    userId: string;
    callId: string;
    campaignId: string | null;
    dncOverride: ManualDialPlan['dncOverride'];
    hoursOverrideNote: string | null;
  },
): Promise<void> {
  const campaign: { campaign_id?: string } = input.campaignId ? { campaign_id: input.campaignId } : {};
  const about = {
    actor_type: 'human' as const,
    user_id: input.userId,
    tenant_id: input.tenantId,
    account_id: input.accountId,
    resource_type: 'agency_manual_call' as const,
    resource_id: input.callId,
    ...campaign,
  };
  if (input.dncOverride) {
    await platformAuditLogger.logInTransaction(client, {
      ...about,
      action: 'agency_manual_call.dnc_overridden',
      details: {
        note: input.dncOverride.note,
        dnc_entry_id: input.dncOverride.entryId,
        // SEC1: whether a supervisor placed it, or an agent the account's setting let through.
        ...(input.dncOverride.by ? { allowed_by: input.dncOverride.by } : {}),
        ...campaign,
      },
    });
  }
  if (input.hoursOverrideNote !== null) {
    await platformAuditLogger.logInTransaction(client, {
      ...about,
      action: 'agency_manual_call.hours_overridden',
      details: { note: input.hoursOverrideNote, ...campaign },
    });
  }
}

/**
 * The DNC trail's own row for a soft-phone mark (Mark DNC, or a `suppress` outcome):
 * `dnc_entry.created` on the entry, built for `markDnc`'s `auditCreated`, so it is written in the
 * mark's transaction (SEC104) and only when the mark created the entry. No phone number in
 * `details`: the row records that a suppression happened and how far it reaches.
 */
export function softphoneDncEntryCreated(input: {
  tenantId: string;
  accountId: string;
  userId: string;
  callId: string;
  scope: 'campaign' | 'account';
  campaignId: string | null;
  onBehalf: boolean;
  dispositionCode?: string;
}): (written: { id: string }) => PlatformCreateAuditLogInput {
  const campaign: { campaign_id?: string } = input.campaignId ? { campaign_id: input.campaignId } : {};
  return (written) => ({
    actor_type: 'human',
    user_id: input.userId,
    tenant_id: input.tenantId,
    account_id: input.accountId,
    action: 'dnc_entry.created',
    resource_type: 'dnc_entry',
    resource_id: written.id,
    ...campaign,
    details: {
      manual_call_id: input.callId,
      scope: input.scope,
      ...campaign,
      ...(input.dispositionCode ? { disposition_code: input.dispositionCode } : {}),
      ...(input.onBehalf ? { on_behalf: true } : {}),
    },
  });
}
