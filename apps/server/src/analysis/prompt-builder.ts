import type { ConversationEntry } from '@magick-agency/db/models/conversation-entry.model';
import type { AnalyticsConfig, AnalyticsDimension } from '@magick-agency/db/models/prompt.model';
import { isSpokenEntry } from '../core/transcript-quality.js';
import type { AiJsonSchema } from '../ai/index.js';
import { styleRubric, type StyleRubric } from './style-rubric.js';
import { neutraliseUntrustedText, UNTRUSTED_BLOCKS, UNTRUSTED_TRANSCRIPT_RULE, wrapUntrusted } from './untrusted-content.js';

const COMMON_ANALYSIS_INSTRUCTIONS = `You are a post-call analysis system. Analyze the following conversation transcript and produce a structured JSON analysis.

## Common Analysis (always required)

Evaluate these dimensions for every conversation:

1. **overall_sentiment**: The overall emotional tone of the conversation.
   - label: one of "positive", "negative", "neutral", or "mixed"
   - score: a number from -1.0 (most negative) to 1.0 (most positive)

2. **turn_sentiments**: Per-turn sentiment analysis. For each conversation turn, provide:
   - turn_index: zero-based index of the turn
   - role: "assistant" or "user"
   - sentiment: { label, score } same format as overall_sentiment

3. **key_topics**: An array of 3 to 7 key topics or themes discussed in the conversation. Use short descriptive phrases.

4. **conversation_quality**: Evaluate the quality of the interaction:
   - coherence: 0-10 score for how logical and well-structured the conversation flowed
   - resolution_achieved: boolean — whether the conversation reached a meaningful conclusion or resolution
   - effectiveness_score: 0-10 score for how effectively the assistant handled the interaction

5. **summary**: A concise 2-3 sentence summary of what happened in the conversation.`;

/**
 * Drops repeated dimension keys, keeping the FIRST occurrence. The validators
 * reject duplicates at save time (`analyticsDimensionsSchema`), but rows written
 * before that check — and snapshots already taken from them — can still carry
 * one, and a duplicate key puts a duplicate entry in the strict JSON schema's
 * `required` array, which the provider rejects: every analysis for that
 * prompt/profile fails. The prompt text and the schema both read this list, so
 * the model is never told about a dimension the schema does not contain.
 */
export function uniqueDimensions(dimensions: AnalyticsDimension[]): AnalyticsDimension[] {
  const seen = new Set<string>();
  return dimensions.filter((d) => {
    if (seen.has(d.key)) return false;
    seen.add(d.key);
    return true;
  });
}

function buildCustomDimensionsPrompt(dimensions: AnalyticsDimension[]): string {
  if (dimensions.length === 0) return '';

  const lines = dimensions.map((d) => {
    let typeDesc: string;
    switch (d.type) {
      case 'boolean':
        typeDesc = 'true or false';
        break;
      case 'number':
        typeDesc = 'a number';
        break;
      case 'enum':
        typeDesc = `one of: ${d.options?.map(o => `"${o}"`).join(', ')}`;
        break;
      case 'string':
      default:
        typeDesc = 'a short text string';
        break;
    }
    return `- **${d.key}** (${typeDesc}): ${d.description}`;
  });

  return `\n\n## Custom Dimensions

Evaluate these additional dimensions specific to this use case. Return each as a key-value pair in the "custom" object:

${lines.join('\n')}`;
}

/**
 * Where the transcript the model is shown starts in `conversationLog`: 0, or, when the call has
 * more than `maxTurns` spoken entries, the `maxTurns`-th spoken entry from the end (the earlier
 * turns are omitted). The model's `turn_index` counts from here, so a reader of its answer adds
 * this to address `conversationLog` (`analysis/style-reading.ts`).
 *
 * The limit counts SPOKEN entries. A `[Silence]` marker is dropped from the transcript and is not
 * a turn, so letting markers take slots showed the model fewer than `maxTurns` real turns and
 * overstated what was omitted. A marker inside the window still holds its raw position in the
 * numbering, as before.
 */
export function transcriptWindowStart(conversationLog: readonly ConversationEntry[], maxTurns: number): number {
  const spokenTotal = conversationLog.filter(isSpokenEntry).length;
  if (spokenTotal <= maxTurns) return 0;
  let start = conversationLog.length;
  for (let kept = 0; kept < maxTurns; start--) {
    if (isSpokenEntry(conversationLog[start - 1]!)) kept++;
  }
  return start;
}

function formatTranscript(conversationLog: ConversationEntry[], maxTurns: number): string {
  let turns = conversationLog;
  let truncationNote = '';

  const start = transcriptWindowStart(conversationLog, maxTurns);
  if (start > 0) {
    const spokenTotal = conversationLog.filter(isSpokenEntry).length;
    turns = conversationLog.slice(start);
    truncationNote = `[... ${spokenTotal - maxTurns} earlier turns omitted ...]\n\n`;
  }

  // Provenance (`source`, absent on every model turn and on every row written
  // before it existed) labels a line the platform played rather than the model,
  // and drops a `[Silence]` token the caller never heard. Numbering is taken
  // BEFORE the drop so `turn_index` in the result addresses the same entries it
  // always did.
  const formatted = turns.map((entry, i) => {
    if (entry.source === 'silent_marker') return null;
    // The language tag is the transcriber's answer, so it is neutralised as the words are (SEC91).
    const langTag = entry.language ? ` [${neutraliseUntrustedText(entry.language)}]` : '';
    const sourceTag = entry.source === 'intro_clip'
      ? ' (recording)'
      : entry.source === 'nudge_fallback' ? ' (canned re-prompt)' : '';
    // A barge-in cut this line off: the text is what the model generated, and
    // the caller heard only part of it (`ConversationEntry.interrupted`).
    const cutTag = entry.interrupted ? ' (cut off)' : '';
    // SEC91: the words are what someone said, so they can neither close the transcript block nor
    // start a numbered line of their own.
    return `[${i}] ${entry.role.toUpperCase()}${sourceTag}${cutTag}${langTag}: ${neutraliseUntrustedText(entry.content)}`;
  }).filter((line): line is string => line !== null).join('\n');

  return truncationNote + formatted;
}

export interface AnalysisPrompt {
  systemPrompt: string;
  userPrompt: string;
}

/**
 * Added when the recording is sent with the transcript (`POST_CALL_ANALYSIS_INPUT=audio`).
 * The transcript stays the index: `turn_index` and the custom dimensions still refer to
 * its numbered turns, and the audio adds how things were said.
 */
const AUDIO_INSTRUCTIONS = `## Call Recording

The call's audio recording is attached, together with its transcript. Use both:
- Judge sentiment, emotion and tone from HOW things are said (voice, pace, hesitation, raised voices), not only from the words.
- Take into account what the transcript cannot show: interruptions and talking over each other, long silences or hold time, background noise, a line that drops.
- The transcript may contain recognition errors; where the audio clearly says something different, trust the audio.
- Keep \`turn_index\` pointing at the numbered turns of the transcript.

`;

/**
 * The talking style checklist of `version` (`analysis/style-rubric.ts`), or null: no version asked
 * (the flag was off for the call's tenant at enqueue, TS22), or one this build has no text for.
 */
function rubricFor(version: number | null | undefined): StyleRubric | null {
  return version === undefined || version === null ? null : styleRubric(version);
}

export function buildAnalysisPrompt(
  conversationLog: ConversationEntry[],
  analyticsConfig: AnalyticsConfig,
  maxConversationTurns: number,
  context?: string | null,
  opts?: {
    audio?: boolean;
    /**
     * The job's `style_rubric_version` (TS22): its checklist is appended to the system prompt.
     * Absent or null, the prompt is exactly what it was before talking style existed (a unit
     * test holds it byte for byte).
     */
    styleRubricVersion?: number | null;
  },
): AnalysisPrompt {
  const customSection = buildCustomDimensionsPrompt(uniqueDimensions(analyticsConfig.custom_dimensions));
  // Business context (dialer analysis profiles) is prepended so the model reads it
  // before the common/custom instructions. Absent when the profile has none.
  const contextSection = context && context.trim()
    ? `## Business Context\n\n${context.trim()}\n\n`
    : '';
  const audioSection = opts?.audio ? AUDIO_INSTRUCTIONS : '';
  const rubric = rubricFor(opts?.styleRubricVersion);
  const styleSection = rubric ? `\n\n${rubric.prompt}` : '';
  // SEC92: the rule that the transcript is data comes first, before the tenant's own context.
  const systemPrompt = `${UNTRUSTED_TRANSCRIPT_RULE}\n\n` + contextSection + audioSection + COMMON_ANALYSIS_INSTRUCTIONS
    + customSection + styleSection;

  const transcript = formatTranscript(conversationLog, maxConversationTurns);
  // Counts what the model is shown: a `[Silence]` marker is dropped from the
  // transcript (see formatTranscript), so it is not a turn either.
  const spokenTurns = conversationLog.filter(isSpokenEntry).length;
  const ask = opts?.audio
    ? 'Analyze this conversation, using the attached recording and this transcript, and return the structured JSON result.'
    : 'Analyze this conversation and return the structured JSON result.';
  // SEC90: the transcript between its delimiters, never bare.
  const userPrompt = `## Conversation Transcript (${spokenTurns} turns)\n\n${wrapUntrusted(UNTRUSTED_BLOCKS.transcript, transcript)}\n\n${ask}`;

  return { systemPrompt, userPrompt };
}

/**
 * The strict schema of the answer: `common` and `custom`, and, with a checklist version
 * (`opts.styleRubricVersion`, TS22), a third top-level object `style`. Without one it is exactly the
 * schema it was before talking style existed.
 */
export function buildJsonSchema(analyticsConfig: AnalyticsConfig, opts?: { styleRubricVersion?: number | null }): AiJsonSchema {
  const rubric = rubricFor(opts?.styleRubricVersion);
  const customProperties: Record<string, unknown> = {};
  const customRequired: string[] = [];

  for (const dim of uniqueDimensions(analyticsConfig.custom_dimensions)) {
    customRequired.push(dim.key);
    switch (dim.type) {
      case 'boolean':
        customProperties[dim.key] = { type: 'boolean' };
        break;
      case 'number':
        customProperties[dim.key] = { type: 'number' };
        break;
      case 'enum':
        customProperties[dim.key] = { type: 'string', enum: dim.options };
        break;
      case 'string':
      default:
        customProperties[dim.key] = { type: 'string' };
        break;
    }
  }

  return {
    name: 'call_analysis',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        common: {
          type: 'object',
          properties: {
            overall_sentiment: {
              type: 'object',
              properties: {
                label: { type: 'string', enum: ['positive', 'negative', 'neutral', 'mixed'] },
                score: { type: 'number' },
              },
              required: ['label', 'score'],
              additionalProperties: false,
            },
            turn_sentiments: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn_index: { type: 'number' },
                  role: { type: 'string', enum: ['assistant', 'user'] },
                  sentiment: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', enum: ['positive', 'negative', 'neutral', 'mixed'] },
                      score: { type: 'number' },
                    },
                    required: ['label', 'score'],
                    additionalProperties: false,
                  },
                },
                required: ['turn_index', 'role', 'sentiment'],
                additionalProperties: false,
              },
            },
            key_topics: { type: 'array', items: { type: 'string' } },
            conversation_quality: {
              type: 'object',
              properties: {
                coherence: { type: 'number' },
                resolution_achieved: { type: 'boolean' },
                effectiveness_score: { type: 'number' },
              },
              required: ['coherence', 'resolution_achieved', 'effectiveness_score'],
              additionalProperties: false,
            },
            summary: { type: 'string' },
          },
          required: ['overall_sentiment', 'turn_sentiments', 'key_topics', 'conversation_quality', 'summary'],
          additionalProperties: false,
        },
        custom: {
          type: 'object',
          properties: customProperties,
          required: customRequired,
          additionalProperties: false,
        },
        ...(rubric ? { style: rubric.schema } : {}),
      },
      required: rubric ? ['common', 'custom', 'style'] : ['common', 'custom'],
      additionalProperties: false,
    },
  };
}
