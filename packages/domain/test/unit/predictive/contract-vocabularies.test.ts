/**
 * The predictive leaves keep no imports (each is a leaf), so their vocabularies are held equal to
 * the wire contract's here: a kind or mode added on one side and not the other fails `pnpm lint`
 * (type level) and this run (value level).
 */
import { describe, expect, it } from 'vitest';
import {
  AGENCY_DIALLING_MODES,
  AGENCY_NO_AGENT_ACTIONS,
  type AgencyDiallingMode,
  type AgencyNoAgentAction,
} from '@magick-agency/contracts/agency';
import { NO_AGENT_ACTION_KINDS, type NoAgentActionKind } from '../../../src/predictive/no-agent-action';
import type { DiallingMode } from '../../../src/predictive/pacing-strategy';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

describe('predictive vocabularies against the contract', () => {
  it('no-agent action kinds are the contract’s', () => {
    const same: Equals<NoAgentActionKind, AgencyNoAgentAction> = true;
    expect(same).toBe(true);
    expect([...NO_AGENT_ACTION_KINDS]).toEqual([...AGENCY_NO_AGENT_ACTIONS]);
  });

  it('dialling modes are the contract’s', () => {
    const same: Equals<DiallingMode, AgencyDiallingMode> = true;
    expect(same).toBe(true);
    expect([...AGENCY_DIALLING_MODES]).toEqual(['power', 'predictive']);
  });
});
