import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';
import type { ConversationEntry } from '@magick-agency/db/models/conversation-entry.model';
import { buildAnalysisPrompt, buildJsonSchema, transcriptWindowStart } from '../../../src/analysis/prompt-builder.js';
import { readCallStyle } from '../../../src/analysis/style-reading.js';
import { STYLE_V1_CITED_ITEMS, styleRubric } from '../../../src/analysis/style-rubric.js';
import { toAnalysisEntries } from '../../../src/core/dialer-analysis-runner.js';
import { closeTag, openTag, UNTRUSTED_BLOCKS, UNTRUSTED_TRANSCRIPT_RULE } from '../../../src/analysis/untrusted-content.js';

/*
 * The talking style checklist on the analysis request (docs/talking-style.md §10.3, TS22, TS34).
 *
 * THE GUARD: a call whose job carries no `style_rubric_version` (the flag off for its tenant, or
 * outside the sample) gets the request it got before talking style existed, byte for byte. The
 * hashes below were taken from the prompt builder at c844d3c, before the checklist was added; any
 * change to the request without a checklist turns them red.
 */
const log: ConversationEntry[] = [
  { role: 'assistant', content: 'Namaste, main Rohit bol raha hoon Sahyog Finserv se.', timestamp: '' },
  { role: 'user', content: 'Haan boliye.', timestamp: '' },
  { role: 'assistant', content: 'Aapki EMI pending hai.', timestamp: '' },
  { role: 'user', content: 'Maine pichhle hafte payment kar diya tha.', timestamp: '' },
];
const cfg = { custom_dimensions: [{ key: 'paid', type: 'boolean' as const, description: 'Customer says they paid' }] };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/*
 * The prompt injection hardening (docs/security.md SEC90–SEC92) changed every analysis request on
 * purpose: the rule that the transcript is data heads the system prompt, and the transcript sits
 * between its delimiters. Taking exactly those two away gives the request as it was, so the hashes
 * keep guarding what they guarded: without a checklist, nothing else differs. (This sample's turns
 * hold no line break and no delimiter, so neutralising them changes nothing.)
 */
function withoutSecHardening(prompt: { systemPrompt: string; userPrompt: string }): { system: string; user: string } {
  const rule = `${UNTRUSTED_TRANSCRIPT_RULE}\n\n`;
  expect(prompt.systemPrompt.startsWith(rule)).toBe(true);
  const open = `${openTag(UNTRUSTED_BLOCKS.transcript)}\n`;
  const close = `\n${closeTag(UNTRUSTED_BLOCKS.transcript)}`;
  expect(prompt.userPrompt).toContain(open);
  expect(prompt.userPrompt).toContain(close);
  return { system: prompt.systemPrompt.slice(rule.length), user: prompt.userPrompt.replace(open, '').replace(close, '') };
}

const BEFORE = {
  system: '364a2fdf4f277141a6a0ac1c92ce19541876d80d68b6c6b4be1708f4b377b91f',
  user: 'f25765edaa8d5abd542bbae287e210b3cdbe4b52af0699ee416953d59d0d089a',
  schema: '9c09568dbd0d49cc489026925885eff0991551de18c86d9aadfe9152e09de181',
};

describe('without a checklist the request is what it was before talking style (the flag-off guard)', () => {
  it.each([
    ['no option', undefined],
    ['styleRubricVersion null', null],
  ] as const)('%s: the prompt and the schema hash as before', (_label, version) => {
    const prompt = version === undefined
      ? buildAnalysisPrompt(log, cfg, 200, 'Collections call')
      : buildAnalysisPrompt(log, cfg, 200, 'Collections call', { styleRubricVersion: version });
    const schema = version === undefined ? buildJsonSchema(cfg) : buildJsonSchema(cfg, { styleRubricVersion: version });
    expect(sha(withoutSecHardening(prompt).system)).toBe(BEFORE.system);
    expect(sha(withoutSecHardening(prompt).user)).toBe(BEFORE.user);
    expect(sha(JSON.stringify(schema))).toBe(BEFORE.schema);
  });

  it('a version this build has no checklist for asks for none', () => {
    expect(styleRubric(999)).toBeNull();
    expect(sha(withoutSecHardening(buildAnalysisPrompt(log, cfg, 200, 'Collections call', { styleRubricVersion: 999 })).system)).toBe(BEFORE.system);
    expect(sha(JSON.stringify(buildJsonSchema(cfg, { styleRubricVersion: 999 })))).toBe(BEFORE.schema);
  });
});

describe('with the current checklist', () => {
  const prompt = buildAnalysisPrompt(log, cfg, 200, 'Collections call', { styleRubricVersion: STYLE_RUBRIC_VERSION });
  const schema = buildJsonSchema(cfg, { styleRubricVersion: STYLE_RUBRIC_VERSION }).schema as {
    properties: Record<string, { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }>;
    required: string[];
    additionalProperties: boolean;
  };

  it('appends the checklist after everything that was there, and leaves the transcript alone', () => {
    const before = buildAnalysisPrompt(log, cfg, 200, 'Collections call');
    expect(prompt.systemPrompt.startsWith(before.systemPrompt)).toBe(true);
    expect(prompt.systemPrompt.slice(before.systemPrompt.length)).toBe(`\n\n${styleRubric(STYLE_RUBRIC_VERSION)!.prompt}`);
    expect(prompt.userPrompt).toBe(before.userPrompt);
  });

  it('states the roles in the transcript\'s own labels, so the checklist cannot be read backwards', () => {
    expect(prompt.systemPrompt).toContain('ASSISTANT is our human agent who placed the call, and USER is the customer');
  });

  it('names exactly the speaker labels the model sees on a dialler call\'s transcript (the runner\'s real mapping)', () => {
    // A human call as the runner hands it to the prompt builder: agent, customer and an unplaced turn.
    const entries = toAnalysisEntries([
      { role: 'agent', content: 'Namaste, main Rohit bol raha hoon.', start_seconds: 0, end_seconds: 2 },
      { role: 'customer', content: 'Haan boliye.', start_seconds: 2, end_seconds: 3 },
      { role: 'unknown', content: 'Kaun hai?', start_seconds: 3, end_seconds: 4 },
      { role: 'agent', content: 'Aapki EMI ke baare mein.', start_seconds: 4, end_seconds: 6 },
    ]);
    const real = buildAnalysisPrompt(entries, cfg, 200, 'Collections call', { styleRubricVersion: STYLE_RUBRIC_VERSION });
    const shown = new Set([...real.userPrompt.matchAll(/^\[\d+\] ([A-Z]+)/gm)].map((m) => m[1]!));
    expect(shown).toEqual(new Set(['ASSISTANT', 'USER']));
    const rubric = styleRubric(STYLE_RUBRIC_VERSION)!.prompt;
    // Every speaker label a transcript could carry, and the words a checklist might wrongly use for one.
    for (const label of ['ASSISTANT', 'USER', 'AGENT', 'CUSTOMER', 'CALLER', 'SYSTEM', 'UNKNOWN']) {
      expect(new RegExp(`\\b${label}\\b`).test(rubric), label).toBe(shown.has(label));
    }
  });

  it('asks for a cited turn or null on every yes or no, and for no advice or score (TS7, TS17, TS18)', () => {
    expect(prompt.systemPrompt).toContain('If you cannot point to a turn, or the item does not apply, give null for both');
    expect(prompt.systemPrompt).toContain('Do not add advice, scores or comments');
  });

  it('asks for a "no hardship" with turn_index null, and the reading takes exactly that answer (the checklist and the validator agree)', () => {
    const rubric = styleRubric(STYLE_RUBRIC_VERSION)!.prompt;
    expect(rubric).toContain('When none is mentioned, answer false with `turn_index` null');
    expect(rubric).toContain('give the ASSISTANT turn where it should have happened (except item 9, hardship)');
    const entries = [
      { role: 'agent' as const, content: 'Namaste, EMI ke baare mein.', start_seconds: 0, end_seconds: 3 },
      { role: 'customer' as const, content: 'Haan boliye.', start_seconds: 3, end_seconds: 4 },
    ];
    const { reading, dropped } = readCallStyle({
      rubricVersion: STYLE_RUBRIC_VERSION, entries, windowStart: 0, diarizationFailed: false, detectedLanguage: 'hi',
      turnSentiments: [], maxMoments: 16, raw: { hardship: { answer: false, turn_index: null } },
    });
    expect(dropped).toEqual({});
    expect(reading.checklist?.hardship).toBe(false);
  });

  it('has no conduct item (D9)', () => {
    expect(prompt.systemPrompt.toLowerCase()).not.toMatch(/abus|threat|conduct/);
    expect(Object.keys(schema.properties['style']!.properties).some((k) => /conduct|abus/.test(k))).toBe(false);
  });

  it('a third strict top-level object `style`, every item required, nothing extra', () => {
    expect(schema.required).toEqual(['common', 'custom', 'style']);
    expect(schema.additionalProperties).toBe(false);
    const style = schema.properties['style']!;
    expect(style.additionalProperties).toBe(false);
    expect(new Set(style.required)).toEqual(new Set(Object.keys(style.properties)));
    for (const item of STYLE_V1_CITED_ITEMS) {
      expect(style.properties[item], item).toEqual({
        type: 'object',
        properties: { answer: { type: ['boolean', 'null'] }, turn_index: { type: ['integer', 'null'] } },
        required: ['answer', 'turn_index'],
        additionalProperties: false,
      });
    }
    expect(style.properties['objections']).toMatchObject({ required: ['raised', 'answered', 'turn_index'], additionalProperties: false });
  });

  it('the common and custom objects are unchanged beside it', () => {
    const before = buildJsonSchema(cfg).schema as { properties: Record<string, unknown> };
    expect(schema.properties['common']).toEqual(before.properties['common']);
    expect(schema.properties['custom']).toEqual(before.properties['custom']);
  });
});

describe('transcriptWindowStart: where the transcript the model is shown starts', () => {
  const turns = (n: number): ConversationEntry[] =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? 'assistant' : 'user', content: `t${i}`, timestamp: '' }));

  it('0 when every spoken turn is shown', () => {
    expect(transcriptWindowStart(turns(10), 10)).toBe(0);
  });

  it('the maxTurns-th spoken entry from the end when earlier turns are omitted, matching the numbering the model sees', () => {
    const t = turns(12);
    const start = transcriptWindowStart(t, 5);
    expect(start).toBe(7);
    const { userPrompt } = buildAnalysisPrompt(t, { custom_dimensions: [] }, 5);
    expect(userPrompt).toContain('[0] USER: t7');
    expect(userPrompt).toContain('[4] USER: t11');
  });
});
