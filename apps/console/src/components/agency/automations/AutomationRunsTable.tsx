import { AlertCircle, CheckCircle2, Clock, MinusCircle } from 'lucide-react';
import type { AgencyActionRunStatus, AgencyAutomationRunRow } from '../../../types/automation-runs';
import {
  AUTOMATION_RUNS_COPY,
  AUTOMATION_RUN_STATUS_LABELS,
  AUTOMATION_TRIGGER_LABELS,
  automationActionLine,
  automationRuleLabel,
  automationRunDetailLine,
  automationRunReasonLine,
  automationRunTone,
  formatRunWhen,
} from '../../../utils/integrations/automationRunsCopy';
import spine from '../SpineListLayout.module.css';
import styles from './AutomationRunsTable.module.css';

const TONE_ICON = {
  progress: Clock,
  good: CheckCircle2,
  bad: AlertCircle,
  muted: MinusCircle,
  neutral: Clock,
} as const;

/**
 * A run's status as a chip: the word says it (Waiting, Sent, Failed, ...), an icon and a tone only
 * add to it, so it is never told by colour alone.
 */
export function AutomationRunStatusChip({ status }: { status: AgencyActionRunStatus }) {
  const tone = automationRunTone(status);
  const Icon = TONE_ICON[tone];
  return (
    <span className={`${styles.chip} ${styles[tone] ?? ''}`} data-testid="automation-run-status" data-status={status}>
      <Icon size={12} aria-hidden="true" />
      {AUTOMATION_RUN_STATUS_LABELS[status] ?? status}
    </span>
  );
}

/**
 * The runs as a table (`docs/integrations.md` §7, MV-RL7): When · Status · Rule · Customer · What it
 * does · Why. A caption names it for a screen reader. `showContact` is off on a call's own page,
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
            const detail = automationRunDetailLine(run);
            return (
              <tr key={run.id} data-testid="automation-run-row">
                <td className={styles.when}>
                  <time dateTime={run.created_at}>{formatRunWhen(run.created_at)}</time>
                </td>
                <td><AutomationRunStatusChip status={run.status} /></td>
                <td>
                  <span className={styles.primary}>{automationRuleLabel(run)}</span>
                  <span className={styles.secondary}>{AUTOMATION_TRIGGER_LABELS[run.trigger] ?? run.trigger}</span>
                </td>
                {showContact && <td><RunSubject run={run} /></td>}
                <td>{automationActionLine(run)}</td>
                <td className={styles.reason}>
                  {reason ?? <span className={styles.muted}>—</span>}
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
