import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { useRulesRefusal } from '../../hooks/useRulesRefusal';

const rule = (id: string): AgencyAutomationRule => ({
  id, name: id, enabled: true, call_types: ['campaign'], trigger: { kind: 'campaign.stopped' },
  action: { kind: 'run_automation', automation_id: 'auto_1', variables: {} },
});
const [a, b, c] = [rule('a'), rule('b'), rule('c')];
const refusal = (at: number) => ({ [`automation_rules[${at}].action`]: 'refused' });

function held(errors: Record<string, string>, rules: AgencyAutomationRule[]) {
  const hook = renderHook((p: { errors: Record<string, string>; rules: AgencyAutomationRule[] }) => useRulesRefusal(p.errors, p.rules), {
    initialProps: { errors: {} as Record<string, string>, rules },
  });
  hook.rerender({ errors, rules });
  return hook;
}

describe('useRulesRefusal (MV92)', () => {
  it('keeps a refusal on its rule when the page drops another field\'s error, or only copies the object', () => {
    const { result, rerender } = held({ ...refusal(1), name: 'taken' }, [a, b, c]);
    rerender({ errors: { ...refusal(1), name: 'taken' }, rules: [b, c] });
    expect(result.current).toEqual({ ...refusal(0), name: 'taken' });
    rerender({ errors: refusal(1), rules: [b, c] });
    expect(result.current).toEqual(refusal(0));
    rerender({ errors: refusal(1), rules: [b, c] });
    expect(result.current).toEqual(refusal(0));
  });

  it('does not bring back the refusal of a rule edited since', () => {
    const edited = { ...b, name: 'b, edited' };
    const { result, rerender } = held(refusal(1), [a, b, c]);
    rerender({ errors: refusal(1), rules: [a, edited, c] });
    expect(result.current).toEqual({});
    rerender({ errors: refusal(1), rules: [a, edited, c] });
    expect(result.current).toEqual({});
  });

  it('reads the next save\'s refusal against the rules as they are then, the same words included', () => {
    const { result, rerender } = held(refusal(1), [a, b, c]);
    rerender({ errors: refusal(1), rules: [b, c] });
    // Each save clears the last answer first.
    rerender({ errors: {}, rules: [b, c] });
    rerender({ errors: refusal(1), rules: [b, c] });
    expect(result.current).toEqual(refusal(1));
  });
});
