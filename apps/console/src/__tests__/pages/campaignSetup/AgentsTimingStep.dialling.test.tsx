import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import { AgentsTimingStep, type AgentsTimingStepProps } from '../../../pages/campaigns/agency/setup/AgentsTimingStep';
import { emptyCampaignConfig, type CampaignConfigState } from '../../../utils/agencyCampaignConfigForm';
import { NO_ANALYSIS_PROFILE } from '../../../utils/agencyCampaignRecording';
import type { StaffingAgent } from '../../../hooks/useCampaignStaffing';

/**
 * How to dial on step 4 (docs/predictive.md §3, CS27–CS33): the two cards, why Predictive cannot
 * be chosen, the shared-list conflict both ways with neither setting changed until a pick, the
 * team-size fact, the Predictive settings with the message first, the lock by status, and the
 * answering-machine switch only where the carrier declares it. Driven through a stateful harness
 * that reads what the page would be handed.
 */

const NOW = new Date('2026-12-07T06:00:00Z');

function agent(id: string, name: string): StaffingAgent {
  return {
    id, name, email: null, persona: 'Agent',
    avatar: { display_name: name, email: null, avatar_url: null },
    notSignedIn: false, inTeam: true,
  };
}
const AGENTS = [agent('u-asha', 'Asha Rao'), agent('u-ravi', 'Ravi Kumar'), agent('u-sunil', 'Sunil Das')];

type Dialling = NonNullable<AgentsTimingStepProps['dialling']>;
const OPEN: Dialling = { unavailable: null, machineDetection: false, lockedLine: null, clipSet: null };

function renderStep(options: { config?: Partial<CampaignConfigState>; dialling?: Dialling | null; assignment?: boolean; readOnly?: boolean } = {}) {
  const seen = {} as { config: CampaignConfigState; changes: number };
  seen.changes = 0;
  function Harness() {
    const [config, setConfig] = useState<CampaignConfigState>({ ...emptyCampaignConfig(), ...options.config });
    const [selected, setSelected] = useState<string[]>(['u-asha', 'u-ravi']);
    seen.config = config;
    return (
      <AgentsTimingStep
        config={config}
        onChange={(next) => {
          seen.changes += 1;
          setConfig(next);
        }}
        fieldErrors={{}}
        mode="edit"
        staffing={{ agents: AGENTS, selected, onChange: setSelected, loading: false, error: null }}
        recording={{
          state: { record: false, profileId: NO_ANALYSIS_PROFILE },
          onChange: () => undefined,
          recordingEnabled: true,
          analyticsEnabled: false,
          profiles: [],
          profilesLoading: false,
          profilesError: null,
          savedProfileId: null,
        }}
        assignment={options.assignment === false ? undefined : { modeLocked: false }}
        dialling={options.dialling === null ? undefined : options.dialling ?? OPEN}
        readOnly={options.readOnly}
        anchors={{ dialling: 'dialling-mode' }}
        now={NOW}
      />
    );
  }
  render(<MemoryRouter><Harness /></MemoryRouter>);
  return seen;
}

const cards = () => screen.getByTestId('dialling-mode-cards');
const radio = (name: 'Power' | 'Predictive') => within(cards()).getByRole('radio', { name }) as HTMLInputElement;
const predictiveConfig = (extra: Partial<CampaignConfigState> = {}): Partial<CampaignConfigState> => ({
  dialling: { ...emptyCampaignConfig().dialling, mode: 'predictive' },
  ...extra,
});

afterEach(cleanup);

describe('the two cards', () => {
  it('reads Power and Predictive, one sentence each, Power chosen by default', () => {
    renderStep();
    const card = screen.getByTestId('dialling-mode');
    expect(within(card).getByRole('heading', { name: 'How to dial' })).toBeTruthy();
    expect(card.id).toBe('dialling-mode');
    expect(radio('Power').checked).toBe(true);
    expect(radio('Predictive').checked).toBe(false);
    expect(within(cards()).getByText('One call for each free agent. Every customer who answers reaches an agent.')).toBeTruthy();
    expect(within(cards()).getByText(
      'Rings more customers than free agents so agents wait less. A few customers may answer when nobody is free.',
    )).toBeTruthy();
    // Power has no settings of its own to fold open.
    expect(screen.queryByTestId('predictive-settings')).toBeNull();
  });

  it('is not shown at all with the flag off (no dialling prop)', () => {
    renderStep({ dialling: null });
    expect(screen.queryByTestId('dialling-mode')).toBeNull();
    expect(screen.queryByText('Predictive')).toBeNull();
  });

  it('chooses Predictive on a shared list and opens its settings', () => {
    const seen = renderStep();
    fireEvent.click(radio('Predictive'));
    expect(seen.config.dialling.mode).toBe('predictive');
    expect((screen.getByTestId('predictive-settings') as HTMLDetailsElement).open).toBe(true);
  });
});

describe('Predictive disabled, with its reason in one line', () => {
  it.each([
    ['carrier', 'This campaign’s carrier account cannot stop a call while it rings, which predictive needs.'],
    ['media_workers', 'Not available on this service yet: calls here are shared across several machines.'],
  ] as const)('%s', (reason, line) => {
    const seen = renderStep({ dialling: { ...OPEN, unavailable: reason } });
    expect(radio('Predictive').matches(':disabled')).toBe(true);
    expect(within(cards()).getByText(line)).toBeTruthy();
    // Read with the card.
    expect(radio('Predictive').getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.click(radio('Predictive'));
    expect(seen.config.dialling.mode).toBe('power');
  });

  it('keeps a predictive campaign predictive and says it dials 1:1 (PD10)', () => {
    renderStep({ config: predictiveConfig(), dialling: { ...OPEN, unavailable: 'media_workers' } });
    expect(radio('Predictive').checked).toBe(true);
    expect(screen.getByTestId('dialling-mode-one-to-one').textContent).toMatch(/Until that changes, this campaign dials 1:1\./);
  });
});

describe('the shared-list conflict (PD4)', () => {
  const assigned = (mode: 'strict' | 'preferred') => ({ assignment: { ...emptyCampaignConfig().assignment, mode } });

  it.each(['strict', 'preferred'] as const)('asks before Predictive on %s, and changes nothing until a pick', (mode) => {
    const seen = renderStep({ config: assigned(mode) });
    fireEvent.click(radio('Predictive'));
    const prompt = screen.getByTestId('dialling-conflict');
    expect(within(prompt).getByText('Predictive needs a shared list: any free agent may take any customer.')).toBeTruthy();
    expect(seen.changes).toBe(0);
    expect(seen.config.dialling.mode).toBe('power');
    expect(seen.config.assignment.mode).toBe(mode);
    expect(radio('Power').checked).toBe(true);
  });

  it('"Use a shared list" changes both together', () => {
    const seen = renderStep({ config: assigned('strict') });
    fireEvent.click(radio('Predictive'));
    fireEvent.click(screen.getByRole('button', { name: 'Use a shared list' }));
    expect(seen.changes).toBe(1);
    expect(seen.config.dialling.mode).toBe('predictive');
    expect(seen.config.assignment.mode).toBe('pool');
    expect(screen.queryByTestId('dialling-conflict')).toBeNull();
  });

  it('"Keep Power" changes neither', () => {
    const seen = renderStep({ config: assigned('preferred') });
    fireEvent.click(radio('Predictive'));
    fireEvent.click(screen.getByRole('button', { name: 'Keep Power' }));
    expect(seen.changes).toBe(0);
    expect(seen.config.dialling.mode).toBe('power');
    expect(seen.config.assignment.mode).toBe('preferred');
    expect(screen.queryByTestId('dialling-conflict')).toBeNull();
  });

  it('asks the other way when contacts are assigned on a predictive campaign', () => {
    const seen = renderStep({ config: predictiveConfig() });
    fireEvent.click(screen.getByText('Advanced settings (most campaigns don’t need these)'));
    const modes = screen.getByTestId('assignment-mode');
    fireEvent.click(within(modes).getByRole('radio', { name: /Own contacts only/ }));
    const prompt = screen.getByTestId('assignment-conflict');
    expect(within(prompt).getByText('Predictive needs a shared list. To assign customers to agents, switch to Power first.')).toBeTruthy();
    expect(seen.changes).toBe(0);
    expect(seen.config.assignment.mode).toBe('pool');
    expect(seen.config.dialling.mode).toBe('predictive');

    fireEvent.click(within(prompt).getByRole('button', { name: 'Keep the shared list' }));
    expect(seen.changes).toBe(0);
    expect(seen.config.assignment.mode).toBe('pool');
    expect(screen.queryByTestId('assignment-conflict')).toBeNull();
  });

  it('"Switch to Power" makes the assignment and Power together', () => {
    const seen = renderStep({ config: predictiveConfig() });
    fireEvent.click(screen.getByText('Advanced settings (most campaigns don’t need these)'));
    fireEvent.click(within(screen.getByTestId('assignment-mode')).getByRole('radio', { name: /Own contacts first/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Power' }));
    expect(seen.changes).toBe(1);
    expect(seen.config.assignment.mode).toBe('preferred');
    expect(seen.config.dialling.mode).toBe('power');
  });

  it('lets a power campaign assign contacts without asking', () => {
    const seen = renderStep();
    fireEvent.click(screen.getByText('Advanced settings (most campaigns don’t need these)'));
    fireEvent.click(within(screen.getByTestId('assignment-mode')).getByRole('radio', { name: /Own contacts only/ }));
    expect(screen.queryByTestId('assignment-conflict')).toBeNull();
    expect(seen.config.assignment.mode).toBe('strict');
  });
});

describe('the team-size fact (PD9)', () => {
  it('says so with fewer agents ticked than the fewest, the number being the setting', () => {
    const seen = renderStep({ config: predictiveConfig() });
    expect(screen.getByTestId('dialling-team-size').textContent).toBe(
      'With fewer than 10 agents this campaign will dial 1:1 until more join.',
    );
    fireEvent.change(screen.getByTestId('predictive-min-agents'), { target: { value: '3' } });
    expect(seen.config.dialling.minAgents).toBe(3);
    expect(screen.getByTestId('dialling-team-size').textContent).toBe(
      'With fewer than 3 agents this campaign will dial 1:1 until more join.',
    );
    fireEvent.change(screen.getByTestId('predictive-min-agents'), { target: { value: '2' } });
    // Two ticked, two needed: nothing to say. A fact, never a block: nothing holds the save.
    expect(screen.queryByTestId('dialling-team-size')).toBeNull();
  });

  it('is not said on Power', () => {
    renderStep();
    expect(screen.queryByTestId('dialling-team-size')).toBeNull();
  });
});

describe('the Predictive settings', () => {
  it('come in order: when no agent is free first, then the ratio, the target, the fewest agents', () => {
    renderStep({ config: predictiveConfig(), dialling: { ...OPEN, clip: () => <div data-testid="clip-slot">picker</div> } });
    const settings = screen.getByTestId('predictive-settings');
    const order = ['no-agent-action', 'predictive-ceiling', 'predictive-target', 'predictive-min-agents']
      .map((id) => within(settings).getByTestId(id));
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    const first = within(settings).getByTestId('no-agent-action');
    expect(within(first).getByRole('heading', { name: 'When no agent is free' })).toBeTruthy();
    expect(within(first).getByText('Play a recorded message, then end the call.')).toBeTruthy();
    expect(within(first).getByTestId('clip-slot')).toBeTruthy();
  });

  it('shows the pause limit beside the target and holds the target under it', () => {
    renderStep({ config: { ...predictiveConfig(), abandonmentCeilingPct: 3 } });
    expect(screen.getByTestId('predictive-pause-limit').textContent).toBe(
      'The campaign pauses above 3% (the pause limit), so keep the target below it.',
    );
    fireEvent.change(screen.getByTestId('predictive-target'), { target: { value: '3' } });
    expect(screen.getByText('Keep it below the pause limit (3%), so the brake acts before the campaign is paused.')).toBeTruthy();
  });

  it('checks the ratio and the fewest agents with the server’s bounds', () => {
    renderStep({ config: predictiveConfig() });
    fireEvent.change(screen.getByTestId('predictive-ceiling'), { target: { value: '3.5' } });
    expect(screen.getByText('Enter a number from 1.0 to 3.0.')).toBeTruthy();
    fireEvent.change(screen.getByTestId('predictive-min-agents'), { target: { value: '2.5' } });
    expect(screen.getByText('Enter a whole number from 1 to 1,000.')).toBeTruthy();
  });

  it('makes a predictive campaign without a message a finding on the message, and opens the settings for it', () => {
    renderStep({ config: predictiveConfig(), dialling: { ...OPEN, clipSet: false } });
    expect((screen.getByTestId('predictive-settings') as HTMLDetailsElement).open).toBe(true);
    expect(within(screen.getByTestId('no-agent-action')).getByText('Choose the message to play when no agent is free.')).toBeTruthy();
  });

  it('offers the answering-machine check only where the carrier declares it', () => {
    renderStep({ config: predictiveConfig() });
    expect(screen.queryByTestId('machine-detection')).toBeNull();
    cleanup();
    const seen = renderStep({ config: predictiveConfig(), dialling: { ...OPEN, machineDetection: true } });
    fireEvent.click(screen.getByTestId('machine-detection-switch'));
    expect(seen.config.dialling.machineDetection).toBe(true);
  });
});

describe('the mode by status', () => {
  it('shows the cards read-only with why, while the settings stay editable', () => {
    const seen = renderStep({
      config: predictiveConfig(),
      dialling: { ...OPEN, lockedLine: 'Pause the campaign to change how it dials.' },
    });
    // The group is disabled (a disabled fieldset disables every radio in a browser).
    expect(cards().matches('fieldset[disabled]')).toBe(true);
    expect(screen.getByTestId('dialling-mode-locked').textContent).toBe('Pause the campaign to change how it dials.');
    fireEvent.click(radio('Power'));
    expect(seen.config.dialling.mode).toBe('predictive');
    fireEvent.change(screen.getByTestId('predictive-ceiling'), { target: { value: '2.5' } });
    expect(seen.config.dialling.ceiling).toBe(2.5);
  });

  it('locks everything for a reader who cannot write campaigns', () => {
    renderStep({ config: predictiveConfig(), readOnly: true });
    expect(cards().matches('fieldset[disabled]')).toBe(true);
    expect((screen.getByTestId('predictive-ceiling') as HTMLInputElement).disabled).toBe(true);
  });
});
