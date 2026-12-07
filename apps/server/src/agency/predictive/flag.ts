/**
 * `agency_predictive_enabled` for a tenant and account (PD1, PD10): the one read every predictive
 * check makes, the create, PATCH and retry routes' conditions, the health strip's 1:1 reason and
 * the pacing engine's tick.
 */
import { getFeatureFlagService, FLAGS } from '../../feature-flags/index.js';

export async function predictiveFlagOn(scope: { tenantId: string; accountId: string }): Promise<boolean> {
  return await getFeatureFlagService().isEnabled(FLAGS.agency_predictive_enabled, scope) === true;
}
