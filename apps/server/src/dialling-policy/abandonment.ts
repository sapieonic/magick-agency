/**
 * The abandonment limits a campaign runs at under its tenant's maximum (docs/security.md SEC18).
 * A pure leaf: the pacing state and the guardrail import it without the config.
 */

/**
 * SEC18: the abandonment limits a campaign runs at under its tenant's maximum. The ceiling is the
 * lower of the campaign's and the tenant's; the predictive brake's target stays under it, and
 * when the campaign's own target is not under the clipped ceiling it is put at two thirds of it
 * (the defaults' own proportion, 2% under 3%). `clipped`: the campaign's ceiling was above the
 * tenant's maximum (logged once per campaign by the guardrail).
 */
export function effectiveAbandonmentLimits(
  campaignCeilingPct: number,
  campaignTargetPct: number,
  tenantMaxPct: number,
): { ceilingPct: number; targetPct: number; clipped: boolean } {
  const clipped = campaignCeilingPct > tenantMaxPct;
  const ceilingPct = clipped ? tenantMaxPct : campaignCeilingPct;
  const targetPct = campaignTargetPct < ceilingPct ? campaignTargetPct : (ceilingPct * 2) / 3;
  return { ceilingPct, targetPct, clipped };
}
