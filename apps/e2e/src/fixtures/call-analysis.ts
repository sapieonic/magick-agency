/** An account whose recorded calls are read: the super-admin's two switches and a summary profile. */
import type { ConsoleApi } from './console-api.js';
import { SuperAdminApi, type World } from './world.js';

/** Turn recording and analysis on, and return the campaign fields that use them. */
export async function analysisOn(world: World, api: ConsoleApi): Promise<{ record_calls: true; analysis_profile_id: string }> {
  await new SuperAdminApi().req('PUT', `/tenants/${world.tenantId}/accounts/${world.accountId}/settings`, { allow_recording: true, analyze_calls: true });
  const { id } = await api.req<{ id: string }>('POST', '/proxy/call-analysis-profiles', {
    name: 'Collections', custom_dimensions: [{ key: 'already_paid', description: 'They say they have paid', type: 'boolean' }],
  });
  return { record_calls: true, analysis_profile_id: id };
}
