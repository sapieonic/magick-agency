/**
 * A call's talking style reading, from the model's `style` object and the stored transcript
 * (docs/talking-style.md §4.1, §10.3, TS18, TS23). Pure: the runner writes what this returns in the
 * analysis's completion transaction (`core/dialer-analysis-runner.ts`).
 *
 *  - **No speakers** (`measureTalk`'s `speakers_ok` false: diarisation failed, or the agent or the
 *    customer never spoke): `no_speakers`, nothing else stored.
 *  - **The style part as a whole is unusable** (no `style` object, not an object), or was asked
 *    with a checklist version this module has no rules for ({@link STYLE_READING_VERSIONS}):
 *    `failed`. The analysis itself still completes (§10.3).
 *  - **A cited line must exist (TS18).** The model numbers turns from where the transcript it was
 *    shown starts (`transcriptWindowStart`; earlier turns of a very long call are omitted), so a
 *    cited `turn_index` is moved by that start to address the stored transcript. A cited turn out of
 *    range, or not the speaker the rubric names (the AGENT's turn for every item but `hardship`,
 *    which cites the CUSTOMER), is dropped and counted; a yes or no with no turn is dropped too
 *    (`uncited`). The item then counts as not read for the call (null), and so does every facet
 *    built on it. The one exception is `hardship`'s no: "none mentioned" has no turn to cite, so it
 *    is taken uncited (and null when earlier turns were omitted). Every other item's no is
 *    something the agent did not do, cited at the ASSISTANT turn where it should have happened, the
 *    `missed` moment the page shows (an objection count of 0 needs no turn either).
 *  - **Truncated early turns.** When the start is past 0 the opening and the early part were not
 *    shown to the model: the four opening booleans, `right_party`, the question counts and
 *    `open_question_early` are null, whatever it answered (§10.3).
 *  - Counts must be whole numbers of 0 or more, and `answered` never more than `raised`; anything
 *    else nulls the objections (`inconsistent`).
 *  - `mood_shift`: the mean sentiment score of the customer's last third of turns minus their first
 *    third, from the analysis's own `turn_sentiments` (TS23's "computed from stored analysis"), on
 *    −1 to 1 so −2 to 2; null with fewer than three scored customer turns.
 *  - `moments`: one per model facet read (the opening, right party, the open question, acknowledged,
 *    empathy, objections, language, commitment, next step), `done` when the habit was shown and
 *    `missed` when not, in the facet catalog's order, at most `maxMoments`. Never text (TS26).
 */
import {
  STYLE_MOMENTS_MAX,
  type AgencyStyleMoment,
  type StyleMomentKind,
  type TalkingStyleModelFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import type { DialerTranscriptEntry } from '@magick-agency/contracts/api/agency/webrtc-call';
import { measureTalk, type StyleTalkMeasure } from '@magick-agency/domain/talking-style/measure';
import type { CallStyleReading } from '../db/repositories/agency.repository.js';

/** Why a cited item was dropped (`agency_style_moments_dropped_total{reason}`). */
export type StyleDropReason = 'out_of_range' | 'wrong_speaker' | 'uncited' | 'inconsistent';
export const STYLE_DROP_REASONS = ['out_of_range', 'wrong_speaker', 'uncited', 'inconsistent'] as const satisfies readonly StyleDropReason[];

/** One per-turn sentiment of the analysis (`common.turn_sentiments`), as the model returned it. */
export interface StyleTurnSentiment {
  turn_index: number;
  sentiment: { score: number };
}

/**
 * The checklist versions this module can validate. The rules below are version 1's (§4.2's items,
 * who each cites). A new checklist version (`style-rubric.ts`) that changes an item or who it cites
 * adds its rules here beside version 1's, keyed by version, so a job asked with version 1 is still
 * validated by version 1's rules after the build moves on (TS34). A version without rules here is
 * `failed`: its answers cannot be checked (TS18).
 */
export const STYLE_READING_VERSIONS: readonly number[] = Object.freeze([1]);

export interface StyleReadingInput {
  /** The checklist version the model was asked with (the job's `style_rubric_version`). */
  rubricVersion: number;
  /** The model's `style` object, unvalidated. */
  raw: unknown;
  /** The stored transcript the analysis was read from (`conversation_log`). */
  entries: readonly DialerTranscriptEntry[];
  /** Where the transcript the model was shown starts in `entries` (`transcriptWindowStart`). */
  windowStart: number;
  /** `transcript_meta.diarization_failed`. */
  diarizationFailed: boolean;
  /** `transcript_meta.detected_language`. */
  detectedLanguage: string | null;
  /** The analysis's `common.turn_sentiments` (window-relative turn indices, as the model numbered them). */
  turnSentiments: readonly StyleTurnSentiment[];
  /** The most moments stored (config `talkingStyle.maxMoments`, never above `STYLE_MOMENTS_MAX`). */
  maxMoments: number;
}

export interface StyleReadingResult {
  reading: CallStyleReading;
  /** Cited items dropped, by reason (TS18). */
  dropped: Partial<Record<StyleDropReason, number>>;
}

type Speaker = 'agent' | 'customer';

/**
 * Is a turn of `role` the `speaker` an item cites? The model is shown ASSISTANT for our agent and
 * USER for the customer AND for a turn the transcriber could not place (`unknown`), so an item the
 * checklist cites on a USER turn (`hardship`) may land on either; an agent item only on the agent's.
 */
function spokenBy(role: string | undefined, speaker: Speaker): boolean {
  return speaker === 'agent' ? role === 'agent' : role === 'customer' || role === 'unknown';
}

interface Cited {
  answer: boolean | null;
  /** Into `entries`, validated; null when there is no answer or it was dropped. */
  turn: number | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const MOOD_MIN_CUSTOMER_TURNS = 3;

/** The empty reading of a call that was not scored. */
function unscored(status: 'no_speakers' | 'failed', measure: StyleTalkMeasure | null, detectedLanguage: string | null): CallStyleReading {
  return {
    status,
    detected_language: detectedLanguage,
    measured: measure && measure.speakers_ok ? measure : null,
    checklist: null,
    mood_shift: null,
    moments: [],
  };
}

/** A detected language as the column takes it: 1 to 32 characters, else null. */
function languageOf(lang: string | null): string | null {
  if (typeof lang !== 'string') return null;
  const trimmed = lang.trim();
  return trimmed === '' ? null : trimmed.slice(0, 32);
}

/** The reading of one call (module note). */
export function readCallStyle(input: StyleReadingInput): StyleReadingResult {
  const detectedLanguage = languageOf(input.detectedLanguage);
  const measure = measureTalk(input.entries, { diarization_failed: input.diarizationFailed });
  if (!measure.speakers_ok) return { reading: unscored('no_speakers', null, detectedLanguage), dropped: {} };
  if (!isRecord(input.raw) || !STYLE_READING_VERSIONS.includes(input.rubricVersion)) {
    return { reading: unscored('failed', null, detectedLanguage), dropped: {} };
  }

  const raw = input.raw;
  const dropped: Partial<Record<StyleDropReason, number>> = {};
  const drop = (reason: StyleDropReason) => { dropped[reason] = (dropped[reason] ?? 0) + 1; };
  const start = Math.max(0, Math.floor(input.windowStart));
  const truncated = start > 0;

  const turnAt = (index: unknown, speaker: Speaker): number | null | 'dropped' => {
    if (index === null || index === undefined) return null;
    if (typeof index !== 'number' || !Number.isInteger(index)) { drop('out_of_range'); return 'dropped'; }
    const full = index + start;
    if (index < 0 || full >= input.entries.length) { drop('out_of_range'); return 'dropped'; }
    if (!spokenBy(input.entries[full]?.role, speaker)) { drop('wrong_speaker'); return 'dropped'; }
    return full;
  };

  const cited = (key: string, speaker: Speaker = 'agent'): Cited => {
    const item = raw[key];
    if (!isRecord(item) || typeof item['answer'] !== 'boolean') return { answer: null, turn: null };
    const turn = turnAt(item['turn_index'], speaker);
    if (turn === 'dropped') return { answer: null, turn: null };
    if (turn === null) { drop('uncited'); return { answer: null, turn: null }; }
    return { answer: item['answer'], turn };
  };

  /**
   * `hardship` is the one item whose "no" has nothing to cite: a yes cites the USER turn that
   * mentions it, a no is the absence of any such turn (the checklist asks for `turn_index` null
   * then). So a `false` is taken as it is and any turn given with it is ignored, neither checked nor
   * dropped, except when earlier turns were omitted (`truncated`): a hardship may have been
   * mentioned in a turn the model was not shown, so the no is not read (null), not dropped.
   */
  const hardshipOf = (): Cited => {
    const item = raw['hardship'];
    if (isRecord(item) && item['answer'] === false) return { answer: truncated ? null : false, turn: null };
    return cited('hardship', 'customer');
  };

  const count = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 32_767 ? v : null;

  const opening = (key: string): Cited => (truncated ? { answer: null, turn: null } : cited(key));
  const greeted = opening('greeted');
  const gaveName = opening('gave_name');
  const gaveCompany = opening('gave_company');
  const gaveReason = opening('gave_reason');
  const rightParty = opening('right_party');
  const openEarly = opening('open_question_early');
  const acknowledged = cited('acknowledged');
  const hardship = hardshipOf();
  // Empathy is read only when a hardship was (the column's CHECK, §4.2).
  const empathy: Cited = hardship.answer === true ? cited('empathy_shown') : { answer: null, turn: null };
  const language = cited('language_match');
  const commitment = cited('commitment_asked');
  const nextStep = cited('next_step_confirmed');

  // Objections: counts and the cited reply.
  let raised: number | null = null;
  let answered: number | null = null;
  let objectionTurn: number | null = null;
  const objections = raw['objections'];
  if (isRecord(objections)) {
    const r = count(objections['raised']);
    const a = count(objections['answered']);
    if (r !== null && a !== null && a <= r) {
      raised = r;
      answered = a;
      if (r > 0) {
        const turn = turnAt(objections['turn_index'], 'agent');
        if (turn === 'dropped') { raised = null; answered = null; }
        else if (turn === null) { drop('uncited'); raised = null; answered = null; }
        else objectionTurn = turn;
      }
    } else if (objections['raised'] !== null || objections['answered'] !== null) {
      drop('inconsistent');
    }
  }

  const openQuestions = truncated ? null : count(raw['open_questions']);
  const closedQuestions = truncated ? null : count(raw['closed_questions']);

  const openingParts = [greeted, gaveName, gaveCompany, gaveReason];
  const openingComplete = openingParts.every((p) => p.answer !== null) ? openingParts.every((p) => p.answer === true) : null;
  const openingTurn = openingComplete === null
    ? null
    : Math.min(...openingParts.map((p) => p.turn as number));

  const moments: AgencyStyleMoment[] = [];
  const moment = (facet: TalkingStyleModelFacetKey, answer: boolean | null, turn: number | null) => {
    if (answer === null || turn === null) return;
    const kind: StyleMomentKind = answer ? 'done' : 'missed';
    moments.push({ facet, kind, turn_index: turn, start_seconds: startSecondsOf(input.entries[turn]) });
  };
  moment('opening_complete', openingComplete, openingTurn);
  moment('right_party', rightParty.answer, rightParty.turn);
  moment('open_question_early', openEarly.answer, openEarly.turn);
  moment('acknowledged', acknowledged.answer, acknowledged.turn);
  moment('empathy_shown', empathy.answer, empathy.turn);
  if (raised !== null && raised > 0 && answered !== null) moment('objections_answered', answered === raised, objectionTurn);
  moment('language_match', language.answer, language.turn);
  moment('commitment_asked', commitment.answer, commitment.turn);
  moment('next_step_confirmed', nextStep.answer, nextStep.turn);

  const maxMoments = Math.max(0, Math.min(STYLE_MOMENTS_MAX, Math.floor(input.maxMoments)));

  return {
    reading: {
      status: 'scored',
      detected_language: detectedLanguage,
      measured: measure,
      checklist: {
        greeted: greeted.answer,
        gave_name: gaveName.answer,
        gave_company: gaveCompany.answer,
        gave_reason: gaveReason.answer,
        opening_complete: openingComplete,
        right_party: rightParty.answer,
        open_questions: openQuestions,
        closed_questions: closedQuestions,
        open_question_early: openEarly.answer,
        acknowledged: acknowledged.answer,
        hardship: hardship.answer,
        empathy_shown: empathy.answer,
        objections_raised: raised,
        objections_answered: answered,
        language_match: language.answer,
        commitment_asked: commitment.answer,
        next_step_confirmed: nextStep.answer,
      },
      mood_shift: moodShift(input.entries, input.turnSentiments, start),
      moments: moments.slice(0, maxMoments),
    },
    dropped,
  };
}

function startSecondsOf(entry: DialerTranscriptEntry | undefined): number | null {
  const s = entry?.start_seconds;
  return typeof s === 'number' && Number.isFinite(s) && s >= 0 ? s : null;
}

/**
 * The customer's mood shift (module note): the mean score of their last third of scored turns minus
 * their first third. Null under three scored customer turns.
 */
export function moodShift(entries: readonly DialerTranscriptEntry[], sentiments: readonly StyleTurnSentiment[], windowStart: number): number | null {
  const scores = new Map<number, number>();
  for (const t of sentiments) {
    if (!isRecord(t) || typeof t.turn_index !== 'number' || !Number.isInteger(t.turn_index)) continue;
    const score = isRecord(t.sentiment) ? t.sentiment.score : undefined;
    if (typeof score !== 'number' || !Number.isFinite(score)) continue;
    const full = t.turn_index + windowStart;
    if (t.turn_index < 0 || full >= entries.length || entries[full]?.role !== 'customer') continue;
    scores.set(full, Math.max(-1, Math.min(1, score)));
  }
  const ordered = [...scores.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s);
  if (ordered.length < MOOD_MIN_CUSTOMER_TURNS) return null;
  const third = Math.max(1, Math.floor(ordered.length / 3));
  const mean = (xs: number[]) => xs.reduce((n, x) => n + x, 0) / xs.length;
  return mean(ordered.slice(-third)) - mean(ordered.slice(0, third));
}
