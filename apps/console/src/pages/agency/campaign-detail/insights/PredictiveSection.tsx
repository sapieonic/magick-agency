import type { AgencyCampaignStats } from '../../../../types/agency-campaign';
import { AbandonmentMeter } from '../../../../components/agency/AbandonmentMeter';
import { insightsScaleMaxPct } from '../../../../utils/agency/abandonmentCeiling';
import { predictivePanelFigures } from '../../../../utils/agency/predictive';
import { StatGrid } from '../../../../components/common/StatGrid';
import { pct } from '../../../../utils/format/number';
import { Kpi, Panel } from './InsightsParts';
import styles from './Insights.module.css';

/**
 * The Health tab's "Predictive dialling" panel (docs/insights.md "Predictive dialling"): a
 * predictive campaign's engine now and today, from the campaign's own stats poll (the `predictive`
 * block, every 10 s), never the tab's range. Nothing for a power campaign, and nothing until the
 * stats have loaded.
 *
 * Today's abandoned rate is drawn against the brake's TARGET, on Health's meter in its `target`
 * tone (a neutral marker, no red past it: over the target is not about to pause; the rate's fill
 * turns amber over the target, when the brake holds the campaign at 1:1); the pause limit
 * is a line of words, named as Health's own meter names it, because it is judged over the rolling
 * 24 hours, a different window, and one meter with both lines would compare unlike numbers silently.
 */
export function PredictiveSection({
  stats,
  campaignStatus,
}: {
  stats: Pick<AgencyCampaignStats, 'predictive' | 'abandonment_ceiling_pct' | 'abandonment_rate_24h_pct'> | null;
  campaignStatus: string;
}) {
  const predictive = stats?.predictive;
  if (!stats || !predictive) return null;
  const figures = predictivePanelFigures(
    predictive,
    { ceilingPct: stats.abandonment_ceiling_pct, rate24hPct: stats.abandonment_rate_24h_pct },
    campaignStatus,
  );
  const { abandoned } = figures;
  return (
    <Panel
      id="predictive"
      title="Predictive dialling"
      sub={figures.dayNote ? `Now, and ${figures.dayNote}` : 'Now'}
    >
      <StatGrid>
        <Kpi
          label="Calls per free agent"
          hint="How many customers the dialler rings for each free agent. It rises while agents wait and falls when customers answer with nobody free."
          value={figures.ratio.value}
          withheld={figures.ratio.withheld}
          sub={figures.hold ? (
            <>
              <span className={styles.kpiLine}>{figures.ratio.sub}</span>
              {/* The brake's own hold (PD8): why the ratio is held back now. */}
              <span className={styles.kpiLine} data-testid="predictive-hold">{figures.hold}</span>
            </>
          ) : figures.ratio.sub}
          testId="kpi-predictive-ratio"
        />
        <Kpi
          label={`Abandoned today vs ${pct(abandoned.targetPct, 2)} target`}
          value={abandoned.value}
          withheld={abandoned.withheld}
          sub={(
            <>
              {abandoned.ratePct !== undefined ? (
                <AbandonmentMeter
                  ceilingPct={abandoned.targetPct}
                  ratePct={abandoned.ratePct}
                  scaleMaxPct={insightsScaleMaxPct(abandoned.targetPct, abandoned.ratePct)}
                  // A goal, not where it pauses: a neutral marker, no red past it; amber when today's
                  // rate is over it (the brake holds), never the pause limit's red.
                  tone="target"
                />
              ) : null}
              <span className={styles.kpiLine}>{abandoned.sub}</span>
              <span className={styles.kpiLine} data-testid="predictive-pause-limit">{figures.pauseLimit}</span>
            </>
          )}
          testId="kpi-predictive-abandoned"
        />
        <Kpi label="No agent free" value={figures.noAgent.value} withheld={figures.noAgent.withheld} sub={figures.noAgent.sub} testId="kpi-predictive-no-agent" />
        <Kpi label="Rings cancelled" value={figures.ringsCancelled.value} withheld={figures.ringsCancelled.withheld} sub={figures.ringsCancelled.sub} testId="kpi-predictive-rings-cancelled" />
        <Kpi label="Calls rung for the team" value={figures.pooledDials.value} withheld={figures.pooledDials.withheld} sub={figures.pooledDials.sub} testId="kpi-predictive-pooled" />
        <Kpi label="Answer to agent" value={figures.wait.value} withheld={figures.wait.withheld} sub={figures.wait.sub} testId="kpi-predictive-wait" />
      </StatGrid>
    </Panel>
  );
}
