/**
 * ─── TALKING STYLE — THE MEASURED FACETS ────────────────────────────────────
 *
 * A LEAF module: one pure function over a stored transcript, importing only contract types and
 * constants. No I/O. docs/talking-style.md §4.1, TS23: the timing facets are computed by us, not
 * the model, from the transcript the analysis already stores, so they can be recomputed from any
 * transcript still kept. Versioned by `STYLE_MEASURE_VERSION`: a change of what this returns for
 * a transcript is a new version.
 *
 * ── What it reads ───────────────────────────────────────────────────────────
 * `DialerTranscriptEntry[]`: `role` (`agent`, `customer`, `unknown`), `content`, and optional
 * `start_seconds` / `end_seconds`, the transcriber's estimates (good to about a second, possibly
 * non-monotonic across transcription windows). So:
 *
 * - A **spoken turn** is an `agent` or `customer` turn with non-blank content. `unknown` turns are
 *   ignored everywhere: they neither count as talk nor break a stretch.
 * - A turn is **timed** when both ends are finite, the start is not negative and the end is not
 *   before the start. Anything else is untimed (never a negative duration).
 * - **`timing_ok`**: at least `STYLE_TIMING_OK_SHARE` (80%) of spoken turns are timed. Without it
 *   every timing figure is null and the talk share falls back to words.
 * - **No speakers** (`speakers_ok: false`, stored `no_speakers`): the transcript is marked
 *   `diarization_failed`, or the agent or the customer has no spoken turn. Nothing else is measured.
 *
 * ── The figures ─────────────────────────────────────────────────────────────
 * - Talk seconds: the sum of each side's timed turns' durations.
 * - Talk share: agent seconds over both sides' seconds when `timing_ok` (and some talk was timed),
 *   else agent words over both sides' words (the fallback, §4.2).
 * - Longest stretch: the longest run of agent turns with no customer turn between, from the run's
 *   earliest timed start to its latest timed end; `longest_stretch_at` its start. The earliest of
 *   equal runs.
 * - Long pauses: gaps of MORE than `STYLE_LONG_PAUSE_SECONDS` (5 s; exactly 5 s is not long) from
 *   one spoken turn's end to the next spoken turn's start, both timed.
 * - Pace: the agent's words in timed turns per minute of their timed talk.
 * - Words: whitespace-separated tokens of the content.
 */
import {
  STYLE_LONG_PAUSE_SECONDS,
  STYLE_TIMING_OK_SHARE,
  type AgencyCallStyleMeasured,
} from '@magick-agency/contracts/api/agency/coaching';
import type { DialerTranscriptEntry } from '@magick-agency/contracts/api/agency/webrtc-call';

/** What {@link measureTalk} answers: the stored measured figures, and whether both speakers were found. */
export interface StyleTalkMeasure extends AgencyCallStyleMeasured {
  /** False: the call is stored `no_speakers` and every other figure is empty. */
  speakers_ok: boolean;
}

/** The transcript's flags `measureTalk` reads (`transcript_meta`). */
export interface MeasureTalkOptions {
  /** `transcript_meta.diarization_failed`: every turn is `unknown`. */
  diarization_failed?: boolean;
}

interface Spoken {
  role: 'agent' | 'customer';
  words: number;
  start: number | null;
  end: number | null;
}

function wordCount(content: string): number {
  const trimmed = content.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
}

function timedEnds(entry: DialerTranscriptEntry): { start: number; end: number } | null {
  const { start_seconds: start, end_seconds: end } = entry;
  if (typeof start !== 'number' || typeof end !== 'number') return null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
  return { start, end };
}

const EMPTY: StyleTalkMeasure = Object.freeze({
  speakers_ok: false,
  timing_ok: false,
  agent_talk_seconds: null,
  customer_talk_seconds: null,
  talk_share: null,
  agent_words: 0,
  customer_words: 0,
  longest_stretch_seconds: null,
  longest_stretch_at: null,
  long_pauses: null,
  pace_wpm: null,
});

/** The measured facets of one transcript (§4.1, TS23). Pure and total: a malformed turn is untimed, never an error. */
export function measureTalk(transcript: readonly DialerTranscriptEntry[], options: MeasureTalkOptions = {}): StyleTalkMeasure {
  const spoken: Spoken[] = [];
  for (const entry of transcript) {
    if (entry.role !== 'agent' && entry.role !== 'customer') continue;
    const words = wordCount(typeof entry.content === 'string' ? entry.content : '');
    if (words === 0) continue;
    const ends = timedEnds(entry);
    spoken.push({ role: entry.role, words, start: ends?.start ?? null, end: ends?.end ?? null });
  }

  const agent = spoken.filter((t) => t.role === 'agent');
  const customer = spoken.filter((t) => t.role === 'customer');
  if (options.diarization_failed === true || agent.length === 0 || customer.length === 0) return { ...EMPTY };

  const agentWords = agent.reduce((n, t) => n + t.words, 0);
  const customerWords = customer.reduce((n, t) => n + t.words, 0);
  const timed = spoken.filter((t) => t.start !== null);
  const timingOk = timed.length >= STYLE_TIMING_OK_SHARE * spoken.length;

  const wordShare = agentWords / (agentWords + customerWords);
  if (!timingOk) {
    return { ...EMPTY, speakers_ok: true, agent_words: agentWords, customer_words: customerWords, talk_share: wordShare };
  }

  const seconds = (turns: Spoken[]) => turns.reduce((n, t) => n + (t.start === null ? 0 : (t.end as number) - t.start), 0);
  const agentSeconds = seconds(agent);
  const customerSeconds = seconds(customer);
  const talkShare = agentSeconds + customerSeconds > 0 ? agentSeconds / (agentSeconds + customerSeconds) : wordShare;

  // The longest run of agent turns with no customer turn between (unknown turns were dropped above).
  let longest: { seconds: number; at: number } | null = null;
  let runStart: number | null = null;
  let runEnd: number | null = null;
  const closeRun = () => {
    if (runStart !== null && runEnd !== null) {
      const length = runEnd - runStart;
      if (longest === null || length > longest.seconds) longest = { seconds: length, at: runStart };
    }
    runStart = null;
    runEnd = null;
  };
  for (const turn of spoken) {
    if (turn.role === 'customer') {
      closeRun();
      continue;
    }
    if (turn.start === null) continue;
    runStart = runStart === null ? turn.start : Math.min(runStart, turn.start);
    runEnd = runEnd === null ? (turn.end as number) : Math.max(runEnd, turn.end as number);
  }
  closeRun();

  // Gaps between consecutive spoken turns, both timed.
  let longPauses = 0;
  for (let i = 1; i < spoken.length; i++) {
    const prev = spoken[i - 1] as Spoken;
    const next = spoken[i] as Spoken;
    if (prev.end === null || next.start === null) continue;
    if (next.start - prev.end > STYLE_LONG_PAUSE_SECONDS) longPauses++;
  }

  const timedAgentWords = agent.reduce((n, t) => n + (t.start === null ? 0 : t.words), 0);
  const found = longest as { seconds: number; at: number } | null;
  return {
    speakers_ok: true,
    timing_ok: true,
    agent_talk_seconds: agentSeconds,
    customer_talk_seconds: customerSeconds,
    talk_share: talkShare,
    agent_words: agentWords,
    customer_words: customerWords,
    longest_stretch_seconds: found?.seconds ?? null,
    longest_stretch_at: found?.at ?? null,
    long_pauses: longPauses,
    pace_wpm: agentSeconds > 0 ? timedAgentWords / (agentSeconds / 60) : null,
  };
}
