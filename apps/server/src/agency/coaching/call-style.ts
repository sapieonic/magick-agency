/**
 * A call's talking style on the wire (`AgencyCallStyle`, docs/talking-style.md §8.6): the call page's
 * Talking style panel, served by `GET /proxy/agency/coaching/calls/:callId` and embedded as `style` in
 * the attempt and soft-phone call detail reads (supervisors only, the flag on; inbound never, D7).
 *
 * The measured figures, the checklist and the moments are set only on a `scored` row. Talk share and
 * pace are recomputed from the stored counts as `measureTalk` reads them (seconds when timed, else
 * words; agent words per minute of agent talk). The opening is complete when all four of its parts
 * are, null when any is unknown. `transcript_kept` says whether the lines can still be shown (TS26).
 */
import type {
  AgencyCallStyle,
  AgencyCallStyleChecklist,
  AgencyCallStyleMeasured,
} from '@magick-agency/contracts/api/agency/coaching';
import type { CallStyleRecord, StyleFeedbackRecord } from '../../db/repositories/agency.repository.js';

function measuredOf(r: CallStyleRecord): AgencyCallStyleMeasured {
  const timed = r.timing_ok === true;
  const agentS = r.agent_talk_seconds;
  const customerS = r.customer_talk_seconds;
  const words = (r.agent_words ?? 0) + (r.customer_words ?? 0);
  const seconds = timed && agentS !== null && customerS !== null && agentS + customerS > 0 ? agentS / (agentS + customerS) : null;
  return {
    timing_ok: timed,
    agent_talk_seconds: timed ? agentS : null,
    customer_talk_seconds: timed ? customerS : null,
    talk_share: seconds ?? (words > 0 ? (r.agent_words ?? 0) / words : null),
    agent_words: r.agent_words ?? 0,
    customer_words: r.customer_words ?? 0,
    longest_stretch_seconds: timed ? r.longest_stretch_seconds : null,
    longest_stretch_at: timed ? r.longest_stretch_at : null,
    long_pauses: timed ? r.long_pauses : null,
    pace_wpm: timed && agentS !== null && agentS > 0 ? (r.agent_words ?? 0) / (agentS / 60) : null,
  };
}

function checklistOf(r: CallStyleRecord): AgencyCallStyleChecklist {
  const parts = [r.greeted, r.gave_name, r.gave_company, r.gave_reason];
  return {
    greeted: r.greeted,
    gave_name: r.gave_name,
    gave_company: r.gave_company,
    gave_reason: r.gave_reason,
    opening_complete: parts.some((p) => p === null) ? null : parts.every((p) => p === true),
    right_party: r.right_party === null ? null : r.right_party === 1,
    open_questions: r.open_questions,
    closed_questions: r.closed_questions,
    open_question_early: r.open_question_early,
    acknowledged: r.acknowledged,
    hardship: r.hardship,
    empathy_shown: r.empathy_shown,
    objections_raised: r.objections_raised,
    objections_answered: r.objections_answered,
    language_match: r.language_match,
    commitment_asked: r.commitment_asked,
    next_step_confirmed: r.next_step_confirmed,
  };
}

/** The stored row on the wire, with the caller's own "Not right?" answers. */
export function callStyleToWire(r: CallStyleRecord, mine: readonly StyleFeedbackRecord[]): AgencyCallStyle {
  const scored = r.status === 'scored';
  return {
    call_id: r.call_id,
    call_kind: r.call_kind,
    status: r.status,
    rubric_version: r.rubric_version,
    measure_version: r.measure_version,
    scored_at: new Date(r.scored_at ?? r.created_at).toISOString(),
    detected_language: r.detected_language,
    measured: scored ? measuredOf(r) : null,
    checklist: scored ? checklistOf(r) : null,
    mood_shift: scored ? r.mood_shift : null,
    moments: scored ? r.moments : [],
    transcript_kept: r.transcript_kept,
    my_feedback: mine.map((f) => ({ facet: f.facet, turn_index: f.turn_index, verdict: f.verdict, created_at: new Date(f.created_at).toISOString() })),
  };
}
