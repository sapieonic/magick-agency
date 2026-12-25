import { AGENCY_AUTOMATION_LIMITS, type AgencyAutomationRule, type AgencyAutomationRunAction } from '@magick-agency/contracts/agency';

/**
 * The name of the MagickVoice automation a rule starts (`docs/integrations.md` MV181). A save sends
 * it beside the id; the server decides what the rule keeps, and each run says the rule's. An id
 * says nothing to a person, so none is ever shown.
 */
export type AutomationNameOf = (id: string) => string | null;

/** `name` as a save sends it: trimmed, cut to the limit (never within one character); undefined when empty. */
export function sentAutomationName(name: string | null | undefined): string | undefined {
  const cut = name?.trim().slice(0, AGENCY_AUTOMATION_LIMITS.automation_name_chars).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return cut || undefined;
}

/** What to call the automation of `action`: by the list read on the page, else the name the rule keeps; null for neither. */
export function automationNameOf(action: AgencyAutomationRunAction, listed?: AutomationNameOf): string | null {
  if (!action.automation_id) return null;
  return listed?.(action.automation_id)?.trim() || action.automation_name?.trim() || null;
}

/** `action` starting automation `id`, named `name` when it has one: the last automation's name never stays with another's id. */
export function withAutomationId(action: AgencyAutomationRunAction, id: string, name?: string): AgencyAutomationRunAction {
  const { automation_name: _before, ...rest } = action;
  void _before;
  const sent = sentAutomationName(name);
  return { ...rest, automation_id: id, ...(sent === undefined ? {} : { automation_name: sent }) };
}

/** The rules as a save sends them: each automation named by the list read on the page; one it does not name, as the rule kept it. */
export function withAutomationNames(rules: readonly AgencyAutomationRule[], listed: AutomationNameOf): AgencyAutomationRule[] {
  return rules.map((rule) => {
    if (rule.action.kind !== 'run_automation' || !rule.action.automation_id) return rule;
    const name = sentAutomationName(listed(rule.action.automation_id));
    return name === undefined ? rule : { ...rule, action: { ...rule.action, automation_name: name } };
  });
}

/** The rules without their automations' names, to compare: a name alone is not a change a person made. */
export function withoutAutomationNames(rules: readonly AgencyAutomationRule[]): AgencyAutomationRule[] {
  return rules.map((rule) => {
    if (rule.action.kind !== 'run_automation') return rule;
    const { automation_name: _name, ...action } = rule.action;
    void _name;
    return { ...rule, action };
  });
}
