/**
 * Evidence calls (docs/talking-style.md §7.4, TS19, TS21, TS26): for each pointer, two or three of the
 * agent's own calls where the habit was missed and that did not convert (at least 60 s of talk, a
 * valid moment, newest first, at most one per local day), and one contrast call that shows it and
 * converted, from the other agent or, when the other agent has none, from an agent `ahead` on the
 * facet. Each with its moment and an excerpt: the cited turn and one either side, read from the
 * transcript at request time. A call whose transcript is gone is not offered (the candidate read asks
 * for kept transcripts only).
 *
 * Pure: the read (`./read.ts`) runs the two statements (the candidates, then at most
 * `STYLE_POINTERS_MAX × (STYLE_EVIDENCE_PER_POINTER + 1)` transcripts by primary key) and these
 * functions shape the requests and the answer.
 */
import {
  STYLE_EVIDENCE_MIN_TALK_SECONDS,
  STYLE_EVIDENCE_PER_POINTER,
  TALKING_STYLE_FACETS,
  type AgencyStyleEvidenceCall,
  type AgencyStyleExcerptTurn,
  type AgencyStylePointer,
  type StyleMomentKind,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import type { DialerSpeakerRole, DialerTranscriptEntry } from '@magick-agency/contracts/api/agency/webrtc-call';
import type { StyleEvidenceRequest, StyleEvidenceRow } from '../../db/repositories/agency.repository.js';
import type { StylePointerPick } from '@magick-agency/domain/talking-style';
import { localDateOf } from '../reports/schedule.js';

/** Candidates read per own-calls request: room for the one-per-day rule to find three. */
export const EVIDENCE_CANDIDATES = 40;

const ownSlot = (i: number) => `own:${i}`;
const contrastSlot = (i: number) => `contrast:${i}`;

/** The candidate requests for the pointers (module note). */
export function evidenceRequests(
  pointers: readonly StylePointerPick[],
  picked: readonly [string, string],
  ahead: Partial<Record<TalkingStyleFacetKey, string[]>>,
): StyleEvidenceRequest[] {
  const out: StyleEvidenceRequest[] = [];
  pointers.forEach((p, i) => {
    out.push({
      slot: ownSlot(i), agentIds: [p.agent_user_id], facet: p.facet, kind: 'missed', converted: false,
      minTalkSeconds: STYLE_EVIDENCE_MIN_TALK_SECONDS, limit: EVIDENCE_CANDIDATES,
    });
    const other = picked[0] === p.agent_user_id ? picked[1] : picked[0];
    const fallback = (ahead[p.facet] ?? []).filter((id) => id !== p.agent_user_id && id !== other);
    out.push({
      slot: contrastSlot(i), agentIds: [other, ...fallback], prefer: other, facet: p.facet, kind: 'done', converted: true,
      minTalkSeconds: 0, limit: 1,
    });
  });
  return out;
}

/** An evidence call chosen, before its transcript is read. */
export interface ChosenEvidence {
  pointer: number;
  role: 'own' | 'contrast';
  row: StyleEvidenceRow;
}

/** The calls chosen from the candidates: per pointer, own newest first at most one per local day (in `timezone`), and one contrast. */
export function chooseEvidence(rows: readonly StyleEvidenceRow[], pointers: number, timezone: string): ChosenEvidence[] {
  const out: ChosenEvidence[] = [];
  for (let i = 0; i < pointers; i++) {
    const days = new Set<string>();
    const own = rows
      .filter((r) => r.slot === ownSlot(i))
      .sort((x, y) => y.call_started_at.getTime() - x.call_started_at.getTime());
    for (const row of own) {
      const day = localDateOf(row.call_started_at, timezone);
      if (days.has(day)) continue;
      days.add(day);
      out.push({ pointer: i, role: 'own', row });
      if (days.size >= STYLE_EVIDENCE_PER_POINTER) break;
    }
    const contrast = rows.find((r) => r.slot === contrastSlot(i));
    if (contrast) out.push({ pointer: i, role: 'contrast', row: contrast });
  }
  return out;
}

const isEntry = (v: unknown): v is DialerTranscriptEntry =>
  typeof v === 'object' && v !== null && typeof (v as { content?: unknown }).content === 'string' && typeof (v as { role?: unknown }).role === 'string';

/**
 * The moment of a chosen call on its facet: a model facet's stored moment of the kind; a measured one
 * (`talk_share`, `longest_stretch`) the agent's turn the longest stretch starts at, found in the
 * transcript. Null when there is none.
 */
export function momentOf(row: StyleEvidenceRow, facet: TalkingStyleFacetKey, kind: StyleMomentKind, log: readonly unknown[] | null):
  { turn_index: number; start_seconds: number | null; kind: StyleMomentKind } | null {
  if (TALKING_STYLE_FACETS[facet].source === 'model') {
    const m = row.moments.find((x) => x.facet === facet && x.kind === kind);
    return m ? { turn_index: m.turn_index, start_seconds: m.start_seconds ?? null, kind } : null;
  }
  if (log === null || row.longest_stretch_at === null) return null;
  const at = row.longest_stretch_at;
  for (let i = 0; i < log.length; i++) {
    const e = log[i];
    if (!isEntry(e) || e.role !== 'agent' || typeof e.start_seconds !== 'number') continue;
    if (Math.abs(e.start_seconds - at) < 0.001) return { turn_index: i, start_seconds: e.start_seconds, kind };
  }
  return null;
}

/** The cited turn and one either side (TS19's excerpt; the supervisor's page sees it whole). */
export function excerptOf(log: readonly unknown[] | null, turn: number): AgencyStyleExcerptTurn[] | null {
  if (log === null || turn < 0 || turn >= log.length) return null;
  const out: AgencyStyleExcerptTurn[] = [];
  for (let i = Math.max(0, turn - 1); i <= Math.min(log.length - 1, turn + 1); i++) {
    const e = log[i];
    if (!isEntry(e)) continue;
    out.push({ turn_index: i, role: e.role as DialerSpeakerRole, content: e.content, cited: i === turn });
  }
  return out;
}

/** The pointers on the wire, each with its evidence and contrast (calls without a moment or a transcript left out). */
export function pointersWithEvidence(
  pointers: readonly StylePointerPick[],
  chosen: readonly ChosenEvidence[],
  logs: ReadonlyMap<string, unknown[] | null>,
  labelOf: (code: string | null) => string | null,
): AgencyStylePointer[] {
  return pointers.map((p, i) => {
    const call = (c: ChosenEvidence): AgencyStyleEvidenceCall | null => {
      const log = logs.get(c.row.call_id) ?? null;
      const kind: StyleMomentKind = c.role === 'own' ? 'missed' : 'done';
      const moment = momentOf(c.row, p.facet, kind, log);
      if (moment === null || log === null) return null;
      return {
        call_id: c.row.call_id,
        call_kind: c.row.call_kind,
        attempt_id: c.row.call_kind === 'campaign' ? c.row.attempt_id : null,
        manual_call_id: c.row.call_kind === 'manual' ? c.row.manual_call_id : null,
        agent_user_id: c.row.agent_user_id,
        started_at: c.row.call_started_at.toISOString(),
        talk_seconds: c.row.talk_seconds,
        outcome_code: c.row.disposition_code,
        outcome_label: labelOf(c.row.disposition_code),
        converted: c.row.converted,
        moment,
        excerpt: excerptOf(log, moment.turn_index),
      };
    };
    const evidence = chosen.filter((c) => c.pointer === i && c.role === 'own').map(call).filter((c): c is AgencyStyleEvidenceCall => c !== null);
    const contrastRow = chosen.find((c) => c.pointer === i && c.role === 'contrast');
    return { ...p, evidence, contrast: contrastRow ? call(contrastRow) : null };
  });
}

/** An outcome code's label from the campaign's catalog. */
export function outcomeLabeller(codes: readonly Pick<AgencyCompareOutcomeCode, 'code' | 'label'>[]): (code: string | null) => string | null {
  const labels = new Map(codes.map((c) => [c.code, c.label]));
  return (code) => (code === null ? null : labels.get(code) ?? null);
}
