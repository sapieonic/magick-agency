import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { AGENCY_AUTOMATION_SUMMARY_STATE_WORDS } from '@magick-agency/contracts/api/agency/integrations';
import type { AgencyAutomationSummaryProblem, AgencyAutomationSummaryState } from '../../../types/integrations';
import { StatusChip, type StatusChipTone } from '../../campaign-setup';
import { numberedLines, shownState } from '../../../utils/integrations/automationDetails';
import type { AutomationDetail } from './useAutomationDetail';
import styles from './AutomationRules.module.css';

const STATE_TONES: Readonly<Record<AgencyAutomationSummaryState, StatusChipTone>> = {
  ready: 'success',
  needs_attention: 'warning',
  paused: 'warning',
  // Neither says it is ready: MagickVoice did not tell (MV167).
  not_described: 'muted',
  not_checked: 'muted',
};

/** A problem in the server's words: what is wrong, then what stops and what still goes. */
export function problemWords(problem: AgencyAutomationSummaryProblem): string {
  return `${problem.text} ${problem.effect}`.trim();
}

/**
 * "What it does" (`docs/integrations.md` MV167, MV179): the automation's steps and its state, in the
 * server's words, with the rule's own warnings (`warnings`: a column still to pick, what the rule no
 * longer matches) under the server's problems. Nothing here holds a save. Nothing is shown when the
 * server did not send a summary (one older than this screen).
 */
export function AutomationSummaryView({ detail, warnings, headingId, testId }: {
  detail: AutomationDetail;
  warnings: readonly string[];
  headingId: string;
  testId: string;
}) {
  const summary = detail.automation?.summary;
  if (detail.status === 'idle' || detail.missing || (detail.status === 'ready' && !summary)) return null;
  const state = summary ? shownState(summary, warnings.length) : null;
  const wrong = [...(summary?.problems ?? []).map(problemWords), ...warnings];
  return (
    <div className={styles.block} data-testid={testId}>
      <p className={styles.blockTitle} id={headingId}>What it does</p>
      {summary && summary.lines.length > 0 ? (
        <ol className={styles.steps} aria-labelledby={headingId}>
          {numberedLines(summary.lines).map((line, i) => (
            <li key={i} className={styles.step} style={{ marginInlineStart: `${Math.min(line.depth, 6) * 1.25}rem` }}>
              {line.step === null ? null : <span className={styles.stepNumber}>{line.step}.</span>}
              <span>{line.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {/* Said again when it changes: after Refresh, or once a column is picked. */}
      <div role="status" className={styles.block}>
        {detail.status === 'loading' ? <p className={styles.status}>Checking this automation…</p> : null}
        {state ? (
          <div>
            <StatusChip tone={STATE_TONES[state]} testId={`${testId}-state`}>{AGENCY_AUTOMATION_SUMMARY_STATE_WORDS[state]}</StatusChip>
          </div>
        ) : null}
        {wrong.length > 0 ? (
          <ul className={styles.problems} data-testid={`${testId}-problems`}>
            {wrong.map((words) => <li key={words}>{words}</li>)}
          </ul>
        ) : null}
      </div>
      {detail.status === 'error' ? (
        <ErrorAlert message={`Could not check this automation. ${detail.message ?? ''} You can still save.`} onRetry={detail.refresh} />
      ) : null}
    </div>
  );
}
