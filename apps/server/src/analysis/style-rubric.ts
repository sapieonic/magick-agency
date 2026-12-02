/**
 * The talking style checklist the model reads a call against (docs/talking-style.md §4.2, §10.3,
 * TS17, TS18, TS22, TS34): the prompt section and the `style` object of the strict JSON schema,
 * keyed by `STYLE_RUBRIC_VERSION`. A change of wording or of the schema is a NEW version beside
 * this one, never an edit of it: a read never mixes calls of two versions (TS34), so a version's
 * text must stay what its calls were read with.
 *
 * The model only reads: it marks events and cites the numbered turn each was read from. It writes
 * no advice and no score (TS7, TS17, CP12). Every yes or no names a turn, or is answered null
 * (TS18); the server checks each cited turn against the transcript before anything is stored
 * (`analysis/style-reading.ts`). No conduct item (D9).
 *
 * **Roles.** The transcript the model reads labels its turns `[n] ASSISTANT:` and `[n] USER:` (the
 * runner's `toAnalysisEntries` maps our agent to `assistant` and the customer, or a speaker the
 * transcriber could not place, to `user`, the roles the analysis's `turn_sentiments` speak), so the
 * checklist speaks of ASSISTANT and USER too, and says who each is: ASSISTANT is our human agent who
 * placed the call, USER the customer (now and then an unidentified speaker). A unit test builds the
 * real prompt from dialler entries and holds every speaker label the checklist names to the
 * formatted transcript (`test/unit/analysis/style-rubric.test.ts`).
 */
import { STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';

/** One checklist version: the prompt section and the `style` property of the strict schema. */
export interface StyleRubric {
  version: number;
  prompt: string;
  schema: Record<string, unknown>;
}

/** A yes/no item: the answer and the turn it was read from, both null when it cannot be pointed to. */
const CITED_ANSWER = Object.freeze({
  type: 'object',
  properties: {
    answer: { type: ['boolean', 'null'] },
    turn_index: { type: ['integer', 'null'] },
  },
  required: ['answer', 'turn_index'],
  additionalProperties: false,
});

const COUNT = Object.freeze({ type: ['integer', 'null'] });

/** The yes/no items of version 1, in the order the prompt lists them. */
export const STYLE_V1_CITED_ITEMS = [
  'greeted',
  'gave_name',
  'gave_company',
  'gave_reason',
  'right_party',
  'open_question_early',
  'acknowledged',
  'hardship',
  'empathy_shown',
  'language_match',
  'commitment_asked',
  'next_step_confirmed',
] as const;
export type StyleV1CitedItem = (typeof STYLE_V1_CITED_ITEMS)[number];

const V1_PROMPT = `## Talking style checklist

This is a call between one of our agents and a customer. In the transcript, ASSISTANT is our human agent who placed the call, and USER is the customer (a USER turn may occasionally be an unidentified speaker). Read what the ASSISTANT did. Answer only from the numbered turns of the transcript; never guess.

For every yes or no item give \`answer\` (true or false) and \`turn_index\`, the number in square brackets of the ASSISTANT turn you read it from. For a "no", give the ASSISTANT turn where it should have happened (except item 9, hardship). If you cannot point to a turn, or the item does not apply, give null for both. "The opening" is the first 30 seconds from the ASSISTANT's first turn (without timings, the ASSISTANT's first 3 turns); "early" is the first two minutes (without timings, the ASSISTANT's first 10 turns).

1. **greeted**: in the opening the ASSISTANT greets the USER.
2. **gave_name**: in the opening the ASSISTANT says their own name.
3. **gave_company**: in the opening the ASSISTANT names the company they call from.
4. **gave_reason**: in the opening the ASSISTANT says why they are calling.
5. **right_party**: before mentioning any account detail, the ASSISTANT confirms they are speaking to the right person. Null when it does not apply (the USER confirmed it unprompted, or no account detail came up).
6. **open_questions**, **closed_questions**: how many questions the ASSISTANT asked early that cannot be answered yes or no, and how many that can. Numbers, not turns.
7. **open_question_early**: early, the ASSISTANT asks at least one question that cannot be answered yes or no. Cite the first such question.
8. **acknowledged**: after the USER's longest turn, the ASSISTANT's next turn refers to what the USER said before moving on. Cite that next ASSISTANT turn.
9. **hardship**: the USER mentions a hardship (job loss, illness, a death in the family, a delayed salary). For this item only, a "yes" cites the USER turn where it is mentioned. When none is mentioned, answer false with \`turn_index\` null: there is no turn to cite.
10. **empathy_shown**: only when there is a hardship: the ASSISTANT acknowledges it in words before returning to the ask. Cite the ASSISTANT's reply. Null when there is no hardship.
11. **objections**: \`raised\`, how many times the USER objected ("I already paid", "call later", "I cannot pay this month"); \`answered\`, how many of those the ASSISTANT's reply dealt with rather than repeating the ask; \`turn_index\`, the ASSISTANT reply to the first objection left unanswered, or to the first objection when all were answered. All null when there was no objection.
12. **language_match**: after the USER's second turn, the ASSISTANT replies in the language the USER is using.
13. **commitment_asked**: the ASSISTANT asks for a specific commitment: a date and, on a collections call, an amount; on other calls, a specific next step.
14. **next_step_confirmed**: before the call ends, the ASSISTANT says back what was agreed or what happens next.

Return these in the "style" object. Do not add advice, scores or comments.`;

const V1_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    greeted: CITED_ANSWER,
    gave_name: CITED_ANSWER,
    gave_company: CITED_ANSWER,
    gave_reason: CITED_ANSWER,
    right_party: CITED_ANSWER,
    open_questions: COUNT,
    closed_questions: COUNT,
    open_question_early: CITED_ANSWER,
    acknowledged: CITED_ANSWER,
    hardship: CITED_ANSWER,
    empathy_shown: CITED_ANSWER,
    objections: {
      type: 'object',
      properties: { raised: COUNT, answered: COUNT, turn_index: COUNT },
      required: ['raised', 'answered', 'turn_index'],
      additionalProperties: false,
    },
    language_match: CITED_ANSWER,
    commitment_asked: CITED_ANSWER,
    next_step_confirmed: CITED_ANSWER,
  },
  required: [
    'greeted', 'gave_name', 'gave_company', 'gave_reason', 'right_party', 'open_questions', 'closed_questions',
    'open_question_early', 'acknowledged', 'hardship', 'empathy_shown', 'objections', 'language_match',
    'commitment_asked', 'next_step_confirmed',
  ],
  additionalProperties: false,
});

const RUBRICS: ReadonlyMap<number, StyleRubric> = new Map([
  [1, Object.freeze({ version: 1, prompt: V1_PROMPT, schema: V1_SCHEMA })],
]);

/** The checklist of `version`, or null for a version this build does not have (the job then runs without one). */
export function styleRubric(version: number): StyleRubric | null {
  return RUBRICS.get(version) ?? null;
}

/** The current version always has a rubric: a guard at load, so a version bump without its text fails at once. */
if (styleRubric(STYLE_RUBRIC_VERSION) === null) {
  throw new Error(`style-rubric: no checklist for STYLE_RUBRIC_VERSION ${STYLE_RUBRIC_VERSION}`);
}
