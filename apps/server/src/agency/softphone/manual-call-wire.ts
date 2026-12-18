/**
 * A soft-phone call as its wire row, with the matched contact's context and earlier calls, as
 * the one builder every surface uses (the `manual_call` frame, the call routes' answers,
 * bootstrap, the detail, and the `409 manual_call_live` refusal the session routes answer). For
 * its agent (`forAgent`, the default) the contact is shown as the tagged campaign lets its agents
 * see it (docs/decisions.md AV): `context` reduced and masked, earlier calls as many as the
 * campaign shows, named, another agent's outcome and notes only when shown; a tagged campaign
 * whose row cannot be read, or is gone, fails closed (`context: {}`, no history). A supervisor's detail
 * (`forAgent: false`) has it whole. The number dialled is not masked (AV10).
 */
import type { AgencyManualCall } from '@magick-agency/contracts/agency';
import { createChildLogger } from '@magick-agency/observability';
import {
  agencyAttemptRepository,
  agencyCampaignRepository,
  agencyContactRepository,
  agencyManualCallRepository,
} from '../../db/repositories/agency.repository.js';
import { projectPriorAttempt } from '../../db/repositories/agency/projections.js';
import type { AgencyManualCallRecord } from '../../db/models/agency.model.js';
import { resolveAgentVisibility } from '../visibility/policy.js';
import { agentPriorAttempts, agentSoftphoneContact, type PriorAttemptRow } from '../visibility/strip.js';

const log = createChildLogger({ component: 'agency-manual-call-wire' });

/** The matched contact's earlier dials, lineage-scoped as the station panel's, as read. Never throws. */
export async function manualCallPriors(contactId: string | null, manualCallId: string): Promise<PriorAttemptRow[]> {
  if (!contactId) return [];
  try {
    const contact = await agencyContactRepository.findById(contactId);
    if (!contact) return [];
    return await agencyAttemptRepository.findPriorForContactLineage(
      contact.root_contact_id ?? contact.id,
      manualCallId, // an attempt id it can never be: excludes nothing
    );
  } catch (err) {
    log.warn({ err, contactId }, 'Could not load prior attempts for a soft-phone call');
    return [];
  }
}

/** See the module header. */
export async function manualCallWire(
  call: Pick<AgencyManualCallRecord, 'id' | 'tenant_id' | 'account_id' | 'contact_id'>,
  priors?: readonly PriorAttemptRow[],
  opts: { forAgent?: boolean } = {},
): Promise<AgencyManualCall | null> {
  const wire = await agencyManualCallRepository.findWireById(
    call.id, { tenantId: call.tenant_id, accountId: call.account_id }, { withContext: true },
  );
  if (!wire || !wire.contact) return wire;
  const forAgent = opts.forAgent !== false;
  // The tagged campaign (an agent's view only) needs only the tag: read beside the earlier calls.
  const campaignRead = forAgent && wire.tag
    ? agencyCampaignRepository.findById(wire.tag.campaign_id).catch((err: unknown) => {
      // Fail closed: with no campaign row read, the contact's details are left out.
      log.warn({ err, manualCallId: call.id }, 'Could not read the soft-phone call\'s campaign for what agents can see');
      return undefined;
    })
    : null;
  // Neither throws: `manualCallPriors` reads as none, and the campaign read as `undefined`.
  const [rows, campaign] = await Promise.all([priors ?? manualCallPriors(call.contact_id, call.id), campaignRead]);
  if (!forAgent) {
    return { ...wire, contact: { ...wire.contact, prior_attempts: rows.map(projectPriorAttempt) } };
  }
  // Fail closed (AV1): a tagged campaign that was not read, or is gone, cannot be judged.
  if (campaign === undefined || (wire.tag && campaign === null)) {
    return { ...wire, contact: { ...wire.contact, context: {}, prior_attempts: [] } };
  }
  const policy = resolveAgentVisibility(campaign, { userId: wire.agent_user_id });
  const contact = agentSoftphoneContact(wire.contact, campaign?.context_display, policy);
  return {
    ...wire,
    // A soft-phone call has no staffing to judge "all calls" by here: the play hint is the
    // agent's own calls only, and the route judges again (AV6). Each earlier call is judged by
    // its own campaign's setting (AV5, AV6).
    contact: { ...contact, prior_attempts: agentPriorAttempts(rows, policy, wire.agent_user_id) },
  };
}
