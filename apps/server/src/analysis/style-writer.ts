/**
 * Writes a call's talking style reading inside the analysis's completion transaction
 * (docs/talking-style.md §10.3, TS18, TS22): `readCallStyle` (validation, `measureTalk`, the mood
 * shift) and then the repository's `recordReading` on the transaction's client.
 *
 * **A failed style part never fails the analysis job.** The write runs under a savepoint: a reading
 * that cannot be built or stored is rolled back to it and the row is written `failed` instead (under
 * a savepoint of its own; if even that cannot be written, it is rolled back too and the row stays
 * `queued`). The analysis the supervisor already relies on commits either way. Metrics are counted
 * only once the completion committed (`count`), so a fenced-out run counts nothing.
 */
import type { PoolClient } from 'pg';
import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';
import type { DialerTranscriptEntry } from '@magick-agency/contracts/api/agency/webrtc-call';
import { createChildLogger } from '@magick-agency/observability';
import {
  agencyStyleCallsTotal,
  agencyStyleMomentsDroppedTotal,
  agencyStyleMomentsStoredTotal,
  agencyStyleTokensTotal,
} from '@magick-agency/observability/metrics/analysis';
import { agencyCallStyleRepository, type CallStyleReading, type CallStyleTokens } from '../db/repositories/agency.repository.js';
import { readCallStyle, STYLE_DROP_REASONS, type StyleDropReason, type StyleTurnSentiment } from './style-reading.js';

const log = createChildLogger({ component: 'talking-style-writer' });

export interface StyleWriterInput {
  callId: string;
  /**
   * The checklist version the model was asked with: the job's `style_rubric_version`, fixed at
   * enqueue. The reading is validated by that version's rules and stored under it, whatever this
   * build's `STYLE_RUBRIC_VERSION` is (TS34).
   */
  rubricVersion: number;
  /** The model's `style` object, unvalidated. */
  raw: unknown;
  entries: readonly DialerTranscriptEntry[];
  /** Where the transcript the model was shown starts (`transcriptWindowStart`). */
  windowStart: number;
  detectedLanguage: string | null;
  diarizationFailed: boolean;
  analysis: CallAnalysisResult;
  maxMoments: number;
}

/** What the runner hands the completion (`alongside`), and counts once it committed. */
export interface StyleWriter {
  write(client: PoolClient): Promise<void>;
  count(completed: boolean): void;
}

const FAILED: CallStyleReading = Object.freeze({
  status: 'failed', detected_language: null, measured: null, checklist: null, mood_shift: null, moments: [],
}) as CallStyleReading;

/** The writer for one call (module note). */
export function styleReadingWriter(input: StyleWriterInput): StyleWriter {
  const tokens: CallStyleTokens = {
    prompt_tokens: input.analysis._meta?.prompt_tokens ?? null,
    completion_tokens: input.analysis._meta?.completion_tokens ?? null,
  };
  let written: CallStyleReading | null = null;
  let dropped: Partial<Record<StyleDropReason, number>> = {};

  const attempt = async (client: PoolClient, reading: CallStyleReading): Promise<boolean> => {
    await client.query('SAVEPOINT talking_style');
    try {
      const moved = await agencyCallStyleRepository.recordReading(client, input.callId, reading, tokens, input.rubricVersion);
      await client.query('RELEASE SAVEPOINT talking_style');
      if (moved) written = reading;
      return true;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT talking_style');
      log.warn({ err, callId: input.callId, status: reading.status }, 'Talking style reading could not be stored');
      return false;
    }
  };

  return {
    async write(client) {
      let reading: CallStyleReading;
      try {
        const out = readCallStyle({
          raw: input.raw,
          rubricVersion: input.rubricVersion,
          entries: input.entries,
          windowStart: input.windowStart,
          diarizationFailed: input.diarizationFailed,
          detectedLanguage: input.detectedLanguage,
          turnSentiments: turnSentimentsOf(input.analysis),
          maxMoments: input.maxMoments,
        });
        reading = out.reading;
        dropped = out.dropped;
      } catch (err) {
        log.warn({ err, callId: input.callId }, 'Talking style reading could not be built; stored as failed');
        reading = { ...FAILED };
      }
      if (await attempt(client, reading)) return;
      if (reading.status !== 'failed') await attempt(client, { ...FAILED, detected_language: reading.detected_language });
    },
    count(completed) {
      if (!completed || written === null) return;
      const reading: CallStyleReading = written;
      agencyStyleCallsTotal.inc({ status: reading.status });
      if (tokens.prompt_tokens !== null) agencyStyleTokensTotal.inc({ kind: 'prompt' }, tokens.prompt_tokens);
      if (tokens.completion_tokens !== null) agencyStyleTokensTotal.inc({ kind: 'completion' }, tokens.completion_tokens);
      for (const reason of STYLE_DROP_REASONS) {
        const n = dropped[reason] ?? 0;
        if (n > 0) agencyStyleMomentsDroppedTotal.inc({ reason }, n);
      }
      if (reading.moments.length > 0) agencyStyleMomentsStoredTotal.inc(reading.moments.length);
    },
  };
}

/**
 * A `queued` style row (a taken place under the daily cap) whose reading will never come, deleted
 * so it does not spend the cap: the enqueue's job does not carry it, or the runner skipped the
 * analysis. Best effort: a failure is logged as `failure` and never thrown; the row then stays
 * `queued`, which coverage counts `unreadable`.
 */
export async function giveStylePlaceBack(callId: string, failure: string): Promise<void> {
  await agencyCallStyleRepository.release(callId).catch((err: unknown) => log.warn({ err, callId }, failure));
}

/** The analysis's per-turn sentiments, as the reading takes them (anything malformed is skipped there). */
function turnSentimentsOf(analysis: CallAnalysisResult): StyleTurnSentiment[] {
  const turns = (analysis.common as { turn_sentiments?: unknown } | undefined)?.turn_sentiments;
  return Array.isArray(turns) ? (turns as StyleTurnSentiment[]) : [];
}
