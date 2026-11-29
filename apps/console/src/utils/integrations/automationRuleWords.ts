import { AGENCY_AUTOMATION_NO_DISPOSITION_CODE, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import type { AgencyDispositionEntry } from '../../types/agency-campaign';
import { OUTCOME_LABELS, joinAnd } from '../agencyCampaignConfigForm';

/** The console's words for MV75: a `run_automation` rule is kept, and nothing is sent for it yet. */
export const RUN_AUTOMATION_NOT_AVAILABLE =
  'Starting a MagickVoice automation is not available yet, so nothing is sent for this rule. It is kept as it is.';

const CAMPAIGN_TRIGGER_WORDS: Readonly<Record<string, string>> = {
  'campaign.paused': 'When the campaign is paused',
  'campaign.stopped': 'When the campaign is stopped',
  'campaign.completed': 'When the campaign is completed',
};

/**
 * A rule the editor does not edit, in plain words (MV82): when it fires and what it does, and, for
 * a `run_automation`, that it is not available yet (MV75).
 */
export function automationRuleWords(
  rule: AgencyAutomationRule,
  dispositions: readonly AgencyDispositionEntry[],
): { what: string; notAvailable: string | null } {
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
    when = CAMPAIGN_TRIGGER_WORDS[t.kind] ?? t.kind;
  }
  const conditions = rule.conditions?.length ?? 0;
  const iff = conditions > 0 ? `, if ${conditions === 1 ? 'its condition holds' : `its ${conditions} conditions hold`}` : '';
  if (rule.action.kind === 'run_automation') {
    return { what: `${when}${iff}: start the MagickVoice automation ‘${rule.action.automation_id}’.`, notAvailable: RUN_AUTOMATION_NOT_AVAILABLE };
  }
  return { what: `${when}${iff}: send WhatsApp ‘${rule.action.template_name}’.`, notAvailable: null };
}
