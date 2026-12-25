import { StatusBadge } from '@magick-agency/web-ui/components/StatusBadge';
import type { AgencyAutomationRunRow } from '../../../types/automation-runs';
import {
  AUTOMATION_RUNS_COPY,
  automationRunShown,
  automationRunStatusLabel,
  automationRunTriggerLine,
  automationActionLine,
  automationRuleLabel,
  automationRunDetailLine,
  automationRunReasonLine,
  automationRunResultLine,
  automationRunTone,
  formatRunWhen,
  type AutomationRunTone,
} from '../../../utils/integrations/automationRunsCopy';
import spine from '../SpineListLayout.module.css';
import styles from './AutomationRunsTable.module.css';

const TONE_COLOR: Readonly<Record<AutomationRunTone, string>> = {
  warn: 'var(--warning)',
  good: 'var(--success)',
  bad: 'var(--danger)',
  muted: 'var(--text-muted)',
  neutral: 'var(--text-secondary)',
};

/** The badge's icon for a word of the page's own. */
const ICON_OF: Readonly<Record<string, string>> = {
  partly_sent: 'partially_failed',
  not_sent: 'failed',
  not_confirmed: 'partially_failed',
  waiting: 'pending',
};

/**
 * A run's status as web-ui's badge: the word says it (Waiting, Sent, Partly sent, Failed, ...), its
 * icon and its tone only add to it, so it is never told by colour alone. No hover line: the word is
 * the page's own, and the badge's generic lines are about calls.
 */
export function AutomationRunStatusChip({ run }: { run: AgencyAutomationRunRow }) {
  const shown = automationRunShown(run);
  return (
    <span data-testid="automation-run-status" data-status={shown}>
      <StatusBadge
        label={automationRunStatusLabel(shown, run.action_kind)}
        status={ICON_OF[shown] ?? shown}
        color={TONE_COLOR[automationRunTone(shown)]}
        tooltip=""
      />
    </span>
  );
}

/**
 * The runs as a table (`docs/integrations.md` §7, MV62): When · Status · Rule · Customer · What it
 * does · Result: what an automation did for this customer in the server's words (MV169), and why it
 * did not go or ended early. A caption names it for a screen reader. `showContact` is off on a call's own page,
 * which already names its customer.
 */
export function AutomationRunsTable({
  runs,
  caption,
  showContact = true,
}: {
  runs: readonly AgencyAutomationRunRow[];
  caption: string;
  showContact?: boolean;
}) {
  const c = AUTOMATION_RUNS_COPY.columns;
  return (
    <div className={spine.tableWrap}>
      <table className={spine.table} data-testid="automation-runs-table">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{c.when}</th>
            <th scope="col">{c.status}</th>
            <th scope="col">{c.rule}</th>
            {showContact && <th scope="col">{c.contact}</th>}
            <th scope="col">{c.action}</th>
            <th scope="col">{c.reason}</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const reason = automationRunReasonLine(run);
            const result = automationRunResultLine(run);
            const detail = automationRunDetailLine(run);
            return (
              <tr key={run.id} data-testid="automation-run-row">
                <td className={styles.when}>
                  <time dateTime={run.created_at}>{formatRunWhen(run.created_at)}</time>
                </td>
                <td><AutomationRunStatusChip run={run} /></td>
                <td>
                  <span className={styles.primary}>{automationRuleLabel(run)}</span>
                  <span className={styles.secondary} data-testid="automation-run-trigger">{automationRunTriggerLine(run)}</span>
                </td>
                {showContact && <td><RunSubject run={run} /></td>}
                <td>{automationActionLine(run)}</td>
                <td className={styles.reason}>
                  {result && <span className={styles.primary} data-testid="automation-run-line">{result}</span>}
                  {result && reason ? ' ' : null}
                  {reason ?? (result ? null : <span className={styles.muted}>—</span>)}
                  {detail && <span className={styles.secondary} data-testid="automation-run-detail">{detail}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Who the run was about: the customer (name and number), the campaign itself, or a call no longer kept. */
function RunSubject({ run }: { run: AgencyAutomationRunRow }) {
  if (run.contact) {
    return (
      <>
        <span className={styles.primary}>{run.contact.name ?? AUTOMATION_RUNS_COPY.noName}</span>
        <span className={`${styles.secondary} ${styles.numeric}`}>{run.contact.phone_e164}</span>
      </>
    );
  }
  return <span className={styles.muted}>{run.attempt_id ? AUTOMATION_RUNS_COPY.callGone : AUTOMATION_RUNS_COPY.campaignSubject}</span>;
}
