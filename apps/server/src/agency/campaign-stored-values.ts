/**
 * The values a campaign write normalises as it stores them, one definition for every writer: the
 * internal create and PATCH (`api/routes/agency-campaigns/crud.ts`), a retry's overrides, and
 * campaign templates (a template's sections are saved as a campaign stores them, and the create's
 * fill-in compares what it sends as it will be stored, so a campaign made from a template compares
 * equal to it, CT9). Pure; a caller's object is never changed.
 *
 *  - `caller_ids`: each trimmed (the shape check, `callerIdsIssue`, counts them trimmed);
 *  - `agent_script`: its texts trimmed (`normalizeAgentScript`, BE-8);
 *  - `automation_rules`: the automations' names ({@link storedAutomationRules}, MV174).
 */
import { normalizeAgentScript } from './agent-script.js';
import { plainName } from './integrations/automation-channel-words.js';

/** A caller-ID pool as a campaign stores it: each number trimmed. */
export function trimCallerIds(ids: readonly string[]): string[] {
  return ids.map((id) => id.trim());
}

interface NamedRule {
  id?: unknown;
  trigger?: { kind?: unknown } | null;
  frequency?: unknown;
  action?: { kind?: unknown; automation_id?: unknown; automation_name?: unknown; missing_values?: unknown } | null;
}
const namedRules = (rules: unknown): NamedRule[] =>
  (Array.isArray(rules) ? rules : []).filter((r): r is NamedRule => r !== null && typeof r === 'object');

/**
 * Whether a server from before 2026-12-24 refuses this rule at a save already (MV174): only then does
 * it keep a name, which such a server refuses too, so a name never makes a rule harder to roll back.
 */
const refusedBeforeNames = (rule: NamedRule): boolean =>
  rule.frequency !== undefined || rule.action?.missing_values !== undefined || rule.trigger?.kind === 'call.finished';

/**
 * `rules` with each automation's name as it is stored (MV174): one short line, on the rules that may
 * keep one ({@link refusedBeforeNames}), dropped from the others. `kept`: the rules this save replaces.
 * A rule that sends no name keeps the one stored for it while it starts the same automation (a console
 * from before the field). One that starts another automation under the name of its last one came from
 * such a console too, and has none. A name that is not text is left for the shape check.
 */
export function storedAutomationRules(rules: unknown, kept?: unknown): unknown {
  if (!Array.isArray(rules)) return rules;
  const before = new Map(namedRules(kept).map((r) => [r.id, r.action]));
  return rules.map((r: unknown) => {
    const rule = namedRules([r])[0];
    const { automation_name: sent, ...action } = rule?.action ?? {};
    if (!rule || action.kind !== 'run_automation' || (sent !== undefined && typeof sent !== 'string')) return r;
    const last = before.get(rule.id);
    const lastName = typeof last?.automation_name === 'string' ? plainName(last.automation_name) : null;
    const name = last?.automation_id === action.automation_id ? plainName(sent) ?? lastName
      : plainName(sent) === lastName ? null : plainName(sent);
    return { ...rule, action: name !== null && refusedBeforeNames(rule) ? { ...action, automation_name: name } : action };
  });
}

/**
 * `values` with the fields a campaign write normalises as it stores them (module note); a field it
 * does not carry, or one not of the shape the normaliser reads, is left as it is (the checks judge it).
 * `kept`: the settings this write replaces, or that fill it in, when there are any.
 */
export function storedSettingValues<T extends Record<string, unknown>>(values: T, kept?: Readonly<Record<string, unknown>>): T {
  const out: Record<string, unknown> = { ...values };
  const callerIds = out['caller_ids'];
  if (Array.isArray(callerIds) && callerIds.every((id) => typeof id === 'string')) out['caller_ids'] = trimCallerIds(callerIds);
  if (out['agent_script'] !== undefined) out['agent_script'] = normalizeAgentScript(out['agent_script']);
  if (out['automation_rules'] !== undefined) out['automation_rules'] = storedAutomationRules(out['automation_rules'], kept?.['automation_rules']);
  return out as T;
}
