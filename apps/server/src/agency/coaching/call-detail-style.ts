/**
 * `style` on the attempt and soft-phone call detail reads (docs/talking-style.md §8.6,
 * `AgencyAttemptCallDetail.style`, `AgencyManualCallDetail.style`): the call's talking style for an
 * `agency.supervise` caller (the routes call this only for one, with the media leg, and only when the
 * call's account has `analyze_calls` on, the rule the transcript is shown by) when the tenant has
 * `agency_talking_style_enabled`. Null when the call has no reading; `undefined` (the field
 * absent) when the flag is off, its store cannot be read, or the read failed: the page then shows no
 * panel, and the call page itself is never refused for it. Inbound calls never have a reading (D7) and
 * their read never asks.
 */
import type { AgencyCallStyle } from '@magick-agency/contracts/api/agency/coaching';
import { createChildLogger } from '@magick-agency/observability';
import { agencyCallStyleRepository } from '../../db/repositories/agency.repository.js';
import { FLAGS, getFeatureFlagService } from '../../feature-flags/index.js';
import { callStyleToWire } from './call-style.js';

const log = createChildLogger({ component: 'call-detail-style' });

/** What it reads. Tests replace any of it. */
export interface CallDetailStyleDeps {
  styleEnabled(tenantId: string): Promise<boolean>;
  read(scope: { tenantId: string; accountId: string }, callId: string, userId: string | null): Promise<AgencyCallStyle | null>;
}

const defaults: CallDetailStyleDeps = {
  async styleEnabled(tenantId) {
    return (await getFeatureFlagService().strictSnapshot({ tenantId })).isEnabled(FLAGS.agency_talking_style_enabled);
  },
  async read(scope, callId, userId) {
    const row = await agencyCallStyleRepository.findForCall(scope, callId);
    if (row === null) return null;
    const mine = userId ? await agencyCallStyleRepository.myFeedback({ tenantId: scope.tenantId }, callId, userId) : [];
    return callStyleToWire(row, mine);
  },
};

/** The call's style block, or `undefined` to leave the field out (module note). Never throws. */
export async function callDetailStyle(
  scope: { tenantId: string; accountId: string },
  callId: string,
  userId: string | null,
  deps: CallDetailStyleDeps = defaults,
): Promise<AgencyCallStyle | null | undefined> {
  try {
    if (!(await deps.styleEnabled(scope.tenantId))) return undefined;
    return await deps.read(scope, callId, userId);
  } catch (err) {
    log.warn({ err, tenantId: scope.tenantId, callId }, 'call detail: the talking style read failed; the panel is left out');
    return undefined;
  }
}
