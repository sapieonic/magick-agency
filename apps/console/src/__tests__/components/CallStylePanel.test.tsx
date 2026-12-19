import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyCallStyle } from '@magick-agency/contracts/api/agency/coaching';
import type { WebRtcCallRecord } from '../../types/webrtc-call';
import { callStyle } from '../helpers/coaching';

/**
 * The call page's Talking style panel (`docs/talking-style.md` §8.6, S3): shown only when the call
 * detail carries `style` and the flag is on; the measured figures and the checklist from the
 * server's reading; each "at 1:18" link seeks the player and shows its turn; cited turns tagged in
 * the transcript, a tag selecting its line; `?moment=` pulsing one turn; Right and Not right?
 * sending the supervisor's answer (TS24); the no-reading states.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  flags: { agency_talking_style_enabled: true } as Record<string, boolean>,
  sendStyleFeedback: vi.fn(),
  seeks: [] as number[],
}));

vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null }) }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useFeatureFlagEnabled', () => ({ useFeatureFlagEnabled: (flag: string) => mocks.flags[flag] === true }));
vi.mock('../../utils/transcript-prefs', () => ({ loadTranscriptVisible: () => false, saveTranscriptVisible: vi.fn() }));
vi.mock('../../api/coaching', async () => {
  const actual = await vi.importActual<typeof import('../../api/coaching')>('../../api/coaching');
  return { ...actual, sendStyleFeedback: mocks.sendStyleFeedback };
});
// The player: records each seek the panel asks for.
vi.mock('../../components/audio/AudioWaveform', async () => {
  const { useEffect } = await import('react');
  return {
    AudioWaveform: ({ seekTo }: { seekTo?: { seconds: number; n: number } | null }) => {
      useEffect(() => {
        if (seekTo) mocks.seeks.push(seekTo.seconds);
      }, [seekTo]);
      return <div data-testid="waveform" />;
    },
  };
});

import { CallDetailView, type CallDetailViewProps } from '../../components/calls/CallDetailView';
import { momentParam, useCallTalkingStyle } from '../../components/agency/coaching/CallStylePanel';

const TURNS = Array.from({ length: 12 }, (_, i) => ({
  role: i % 2 === 0 ? ('agent' as const) : ('customer' as const),
  content: `Turn ${i}`,
  start_seconds: i * 12,
}));

const CALL = {
  id: 'webrtc-1',
  tenant_id: 't-1',
  account_id: 'a-1',
  caller_id: '+919000000001',
  destination_phone: '+919876500001',
  provider: 'vobiz',
  provider_call_id: 'p-1',
  status: 'completed',
  outcome: 'browser_hangup',
  error_code: null,
  error_message: null,
  initiated_by: 's-1',
  metadata: null,
  recording_requested: true,
  recording_url: '/proxy/agency/campaigns/c-1/attempts/at-1/recording',
  recording_duration_seconds: 245,
  answered_at: '2026-11-24T06:12:00.000Z',
  ended_at: '2026-11-24T06:16:05.000Z',
  duration_seconds: 245,
  talk_time_seconds: 245,
  analysis_status: 'completed',
  call_analysis: { common: { summary: 'Customer said they had paid.' } },
  conversation_log: TURNS,
  created_at: '2026-11-24T06:11:50.000Z',
  updated_at: '2026-11-24T06:20:00.000Z',
} as unknown as WebRtcCallRecord;

function Page({ style, moment = null }: { style: AgencyCallStyle | null | undefined; moment?: number | null }) {
  const talkingStyle = useCallTalkingStyle({ style, outcome: 'No promise', moment, tenantId: 't-1', accountId: 'a-1' });
  const props: CallDetailViewProps = {
    call: CALL,
    subtitle: 'No promise',
    roleLabels: { agent: 'Agent', customer: 'Customer' },
    identityFacts: [],
    identityCards: [],
    analysisEnabled: true,
    analysisTitle: 'Call summary',
    analysisMessages: {},
    retryLabel: 'Try again',
    recordingEnabled: true,
    // The player plays what the fetcher returns; a carrier URL is never played as-is (SEC80).
    fetchRecording: vi.fn().mockResolvedValue({ status: 'ready', url: 'blob:rec', mimeType: 'audio/mpeg' }),
    onRetryAnalysis: undefined,
    onReload: vi.fn(),
    talkingStyle,
  };
  return <CallDetailView {...props} />;
}

function renderPage(style: AgencyCallStyle | null | undefined, moment: number | null = null) {
  return render(
    <MemoryRouter>
      <Page style={style} moment={moment} />
    </MemoryRouter>,
  );
}

const line = (facet: string) => screen.getAllByTestId('call-style-line').find((l) => l.getAttribute('data-facet') === facet)!;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.seeks.length = 0;
  mocks.flags = { agency_talking_style_enabled: true };
  mocks.useTenant.mockReturnValue({ tenantId: 't-1', accountId: 'a-1' });
  mocks.sendStyleFeedback.mockResolvedValue(undefined);
});

describe('when the panel is shown', () => {
  it('is not there without `style` on the detail (the flag off, or not a supervisor)', () => {
    renderPage(undefined);
    expect(screen.queryByTestId('call-style-panel')).toBeNull();
    expect(screen.queryAllByTestId('transcript-tag')).toHaveLength(0);
  });

  it('is not there with the flag off, whatever the detail carries', () => {
    mocks.flags = {};
    renderPage(callStyle());
    expect(screen.queryByTestId('call-style-panel')).toBeNull();
  });

  it('says a call with no reading, and why', () => {
    const { unmount } = renderPage(null);
    expect(screen.getByTestId('call-style-panel').textContent).toContain('Not analysed for talking style.');
    unmount();
    renderPage(callStyle({ status: 'too_short', measured: null, checklist: null, moments: [] }));
    expect(screen.getByTestId('call-style-none').textContent).toBe('Not analysed for talking style (the call was under 30 seconds).');
  });

  it('says the lines are gone when the transcript is no longer kept, and keeps the figures', () => {
    renderPage(callStyle({ transcript_kept: false }));
    expect(screen.getByTestId('call-style-transcript-gone').textContent).toBe('The transcript is no longer kept, so the lines cannot be shown. The figures remain.');
    expect(screen.getByTestId('call-style-measured').textContent).toContain('Pace: 171 words a minute');
  });
});

describe('the reading (§8.6)', () => {
  it('shows the read time, the talk split, the measured figures and the checklist', () => {
    renderPage(callStyle());
    expect(screen.getByTestId('call-style-read').textContent).toBe('Read on 24 Nov, 6:20 AM · checklist version 1');
    expect(screen.getByTestId('call-style-split').getAttribute('aria-label')).toBe('Agent 68% · Customer 32% of talk');
    const measured = screen.getByTestId('call-style-measured').textContent;
    expect(measured).toContain('Longest stretch without the customer: 1m 14s (at 2:05)');
    expect(measured).toContain('Long pauses: 0');
    expect(line('opening_complete').textContent).toContain('Reason for the call');
    expect(line('open_question_early').textContent).toContain('An open question in the first two minutes (0 open, 6 closed)');
    expect(line('empathy_shown').textContent).toContain('Empathy (no difficulty mentioned)');
    expect(line('objections_answered').textContent).toContain('Objections: 2 raised, 0 answered');
    expect(line('language_match').textContent).toContain('Spoke the customer’s language (Hindi)');
    expect(screen.getByTestId('call-style-result').textContent).toBe('This call: No promise.');
    expect(screen.getByTestId('call-style-panel').textContent).toContain('Customer’s mood: ended more upset than it started.');
  });

  it('marks each line done, missed or not applicable, said to a screen reader as well', () => {
    renderPage(callStyle());
    expect(line('right_party').querySelector('[data-mark]')!.getAttribute('data-mark')).toBe('yes');
    expect(line('acknowledged').querySelector('[data-mark]')!.getAttribute('data-mark')).toBe('no');
    expect(line('empathy_shown').querySelector('[data-mark]')!.getAttribute('data-mark')).toBe('na');
    expect(line('acknowledged').textContent).toContain('missed: Acknowledged before answering');
  });
});

describe('moments: the time links, the transcript tags and `?moment=`', () => {
  it('seeks the player and shows the turn from a time link', async () => {
    renderPage(callStyle());
    const links = within(line('objections_answered')).getAllByTestId('call-style-time');
    expect(links.map((l) => l.textContent)).toEqual(['at 1:18', 'at 2:44']);
    fireEvent.click(links[0]!);
    await waitFor(() => expect(mocks.seeks).toContain(78));
    // The transcript (hidden by the reader's choice) is shown and its turn pulsed.
    const turn = screen.getAllByTestId('transcript-turn').find((t) => t.getAttribute('data-turn') === '7')!;
    expect(turn.className).toMatch(/messagePulse/);
    expect(line('objections_answered').getAttribute('data-selected')).toBe('true');
  });

  it('tags cited turns Done or Missed, with a coloured edge, and a tag selects its line', async () => {
    renderPage(callStyle(), 3);
    const turns = screen.getAllByTestId('transcript-turn');
    const turn7 = turns.find((t) => t.getAttribute('data-turn') === '7')!;
    expect(turn7.getAttribute('data-mark')).toBe('missed');
    expect(turns.find((t) => t.getAttribute('data-turn') === '1')!.getAttribute('data-mark')).toBe('done');
    const tag = within(turn7).getByTestId('transcript-tag');
    expect(tag.textContent).toBe('Missed · Objection not answered');
    fireEvent.click(tag);
    expect(line('objections_answered').getAttribute('data-selected')).toBe('true');
  });

  it('scrolls to `?moment=` and pulses that turn once', async () => {
    vi.useFakeTimers();
    try {
      renderPage(callStyle(), 5);
      const turn = () => screen.getAllByTestId('transcript-turn').find((t) => t.getAttribute('data-turn') === '5')!;
      expect(turn().className).toMatch(/messagePulse/);
      vi.advanceTimersByTime(2000);
      await vi.runAllTimersAsync();
      expect(turn().className).not.toMatch(/messagePulse/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seeks the player from a turn’s own time', async () => {
    renderPage(callStyle(), 0);
    const turn = screen.getAllByTestId('transcript-turn').find((t) => t.getAttribute('data-turn') === '4')!;
    fireEvent.click(within(turn).getByRole('button', { name: 'Play from 0:48' }));
    await waitFor(() => expect(mocks.seeks).toContain(48));
  });

  it('reads `?moment=` as a whole turn index only', () => {
    expect(momentParam('?moment=7')).toBe(7);
    expect(momentParam('?moment=-1')).toBeNull();
    expect(momentParam('?moment=abc')).toBeNull();
    expect(momentParam('')).toBeNull();
  });
});

describe('Right and Not right? (TS24)', () => {
  it('sends looks_right for Right, on the line’s cited turn', async () => {
    renderPage(callStyle());
    fireEvent.click(within(line('right_party')).getByTestId('style-feedback-right'));
    await waitFor(() => expect(mocks.sendStyleFeedback).toHaveBeenCalledWith('webrtc-1', { facet: 'right_party', turn_index: 1, verdict: 'looks_right' }, 't-1', 'a-1'));
    expect(await within(line('right_party')).findByText('You said this is right')).toBeTruthy();
  });

  it('asks what is wrong, and sends the choice', async () => {
    renderPage(callStyle());
    fireEvent.click(within(line('acknowledged')).getByTestId('style-feedback-not-right'));
    const pop = within(line('acknowledged')).getByTestId('style-feedback-popover');
    expect(within(pop).getAllByRole('radio').map((r) => r.parentElement!.textContent!.trim())).toEqual(['This did happen', 'This did not happen', 'Wrong line']);
    const send = within(pop).getByTestId('style-feedback-send') as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(within(pop).getByLabelText('Wrong line'));
    fireEvent.click(send);
    await waitFor(() => expect(mocks.sendStyleFeedback).toHaveBeenCalledWith('webrtc-1', { facet: 'acknowledged', turn_index: 5, verdict: 'wrong_line' }, 't-1', 'a-1'));
    await waitFor(() => expect(within(line('acknowledged')).queryByTestId('style-feedback-popover')).toBeNull());
  });

  it('closes the popover on Escape, sending nothing', () => {
    renderPage(callStyle());
    fireEvent.click(within(line('acknowledged')).getByTestId('style-feedback-not-right'));
    fireEvent.keyDown(within(line('acknowledged')).getByTestId('style-feedback-popover'), { key: 'Escape' });
    expect(within(line('acknowledged')).queryByTestId('style-feedback-popover')).toBeNull();
    expect(mocks.sendStyleFeedback).not.toHaveBeenCalled();
  });

  it('shows the supervisor’s earlier answer', () => {
    renderPage(callStyle({ my_feedback: [{ facet: 'acknowledged', turn_index: 5, verdict: 'did_happen', created_at: '2026-11-25T05:00:00.000Z' }] }));
    expect(line('acknowledged').textContent).toContain('You said this did happen');
  });

  it('offers no answer on a line with no cited turn', () => {
    renderPage(callStyle());
    expect(within(line('commitment_asked')).queryByTestId('style-feedback')).toBeNull();
  });
});
