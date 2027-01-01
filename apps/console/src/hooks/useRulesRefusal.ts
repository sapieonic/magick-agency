import { useMemo, useState } from 'react';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { refusalForRulesNow, ruleIndexOf } from '../utils/integrations/automationRuleForm';

/**
 * The server's refusal as it stands for the rules now (MV92): its `automation_rules[n]…` keys name
 * rules by index, as the rules were when it came, so a rule edited or removed since loses its
 * refusal and one moved by a removal keeps it under its new index (`refusalForRulesNow`). The rules
 * are noted as each refusal arrives, while rendering, so no render pairs it with other rules. A
 * refusal is a new one when what it says of the rules changes, not when the object does: the page
 * makes a new object to drop another field's error (the name being typed, a fact moved), and the
 * indexes in it are still those of the rules as they were. A save clears the last answer before it
 * sends, so the same refusal given twice is two.
 *
 * Held by the page, once, for every step that shows the rules (Purpose & buttons and Agents &
 * timing's campaign rules, MV145): a step mounted later, or a removal on one step, can never move a
 * stale refusal onto another rule on the other. Every other key is passed through as it is.
 */
export function useRulesRefusal(
  refusal: Readonly<Record<string, string>>,
  rules: readonly AgencyAutomationRule[],
): Record<string, string> {
  const said = useMemo(
    () => JSON.stringify(Object.entries(refusal).filter(([path]) => ruleIndexOf(path) !== null)),
    [refusal],
  );
  const [seen, setSeen] = useState({ said, rules });
  if (seen.said !== said) setSeen({ said, rules });
  const rulesThen = seen.said === said ? seen.rules : rules;
  return useMemo(() => refusalForRulesNow(refusal, rulesThen, rules), [refusal, rulesThen, rules]);
}
