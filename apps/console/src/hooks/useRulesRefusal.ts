import { useMemo, useState } from 'react';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { refusalForRulesNow } from '../utils/integrations/automationRuleForm';

/**
 * The server's refusal as it stands for the rules now (MV92): its `automation_rules[n]…` keys name
 * rules by index, as the rules were when it came, so a rule edited or removed since loses its
 * refusal and one moved by a removal keeps it under its new index (`refusalForRulesNow`). The rules
 * are noted as each refusal arrives, while rendering, so no render pairs it with other rules.
 *
 * Held by the page, once, for every step that shows the rules (Purpose & buttons and Agents &
 * timing's campaign rules, MV145): a step mounted later, or a removal on one step, can never move a
 * stale refusal onto another rule on the other. Every other key is passed through as it is.
 */
export function useRulesRefusal(
  refusal: Readonly<Record<string, string>>,
  rules: readonly AgencyAutomationRule[],
): Record<string, string> {
  const [seen, setSeen] = useState({ refusal, rules });
  if (seen.refusal !== refusal) setSeen({ refusal, rules });
  const rulesThen = seen.refusal === refusal ? seen.rules : rules;
  return useMemo(() => refusalForRulesNow(refusal, rulesThen, rules), [refusal, rulesThen, rules]);
}
