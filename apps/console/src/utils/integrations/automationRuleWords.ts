import { automationNameOf } from './automationName';
import { AGENCY_AUTOMATION_NO_DISPOSITION_CODE, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../types/agency-campaign';
import { OUTCOME_LABELS, joinAnd } from '../agencyCampaignConfigForm';
import { AUTOMATION_TRIGGER_LABELS } from './automationRunsCopy';

/**
 * The console's words for a `run_automation` rule (MV86; MV75 amended 2026-11-30, MV117): it runs,
 * and the editor keeps it as it came (it offers no automation of its own).
 */
export const RUN_AUTOMATION_KEPT =
  'Starts the MagickVoice automation when it fires. It is not changed here, and is kept as it is.';

/**
 * A rule the editor does not edit, in plain words (MV86): when it fires and what it does, and, for
 * a `run_automation`, that it is kept as it came (MV86). It names the automation by a list read
 * on the page (`automationName`), else as the rule keeps it, and never says its id (MV181).
 */
export function automationRuleWords(
  rule: AgencyAutomationRule,
  dispositions: readonly AgencyDispositionEntry[],
  automationName?: (id: string) => string | null,
): { what: string; note: string | null } {
  const t = rule.trigger;
  let when: string;
  if (t.kind === 'call.dispositioned') {
    const names = t.codes.map((code) => {
      if (code === AGENCY_AUTOMATION_NO_DISPOSITION_CODE) return 'no outcome saved (the wrap-up ran out)';
      const entry = dispositions.find((d) => d.code === code);
      return entry ? `‘${entry.label.trim() || code}’` : `‘${code}’ (no button has it)`;
    });
    when = `After ${joinAnd(names)}`;
  } else if (t.kind === 'call.unanswered') {
    when = `When a call is not answered (${joinAnd(t.outcomes.map((o) => OUTCOME_LABELS[o] ?? o))})`;
  } else {
    when = AUTOMATION_TRIGGER_LABELS[t.kind] ?? t.kind;
  }
  const conditions = rule.conditions?.length ?? 0;
  const iff = conditions > 0 ? `, if ${conditions === 1 ? 'its condition holds' : `its ${conditions} conditions hold`}` : '';
  if (rule.action.kind === 'run_automation') {
    const name = automationNameOf(rule.action, automationName);
    return { what: `${when}${iff}: start ${name === null ? 'a MagickVoice automation' : `the MagickVoice automation ‘${name}’`}.`, note: RUN_AUTOMATION_KEPT };
  }
  return { what: `${when}${iff}: send WhatsApp ‘${rule.action.template_name}’.`, note: null };
}
