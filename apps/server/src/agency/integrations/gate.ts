/**
 * The `agency_automations_enabled` flag for one tenant and account (docs/integrations.md MV19,
 * MV39, MV47): the one read both the worker (before each send, `defaultAutomationWorkerDeps`) and
 * the outcome-save hook (`outcome-hook.ts`, before the enqueue) make. The flag has an account scope.
 * Throws when the flag service does; each caller decides what that means.
 */
import { FLAGS, getFeatureFlagService } from '../../feature-flags/index.js';

export function automationsEnabled(tenantId: string, accountId: string): Promise<boolean> {
  return getFeatureFlagService().isEnabled(FLAGS.agency_automations_enabled, { tenantId, accountId });
}
