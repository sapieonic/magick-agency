/**
 * The simulated customers, the same on every simulated carrier (VoiceLink, `./voicelink.ts`, and
 * Plivo, `./plivo.ts`). Import-free, so the fixtures (which Playwright loads) can read the table.
 *
 * A persona is picked per dialled number:
 *  1. an override a spec set (`POST /_sim/personas`), else
 *  2. the number's last two digits ({@link PERSONA_BY_SUFFIX}), so a spec that loads a CSV of
 *     numbers knows each outcome without talking to the simulator at all.
 *
 * A persona is then resolved into a {@link CallPlan} for one call: what the customer does and when.
 * Every persona but `random` resolves the same way each time. `random` draws from a generator
 * seeded by the run's seed and the number ({@link seededUnit}), so one seed and one number always
 * give the same plan, whatever order the calls are placed in. The seed is `E2E_SIM_SEED` when set
 * (to replay a run), else drawn at start; the orchestrator prints it, `GET /_sim/health` answers it,
 * and a failed test prints it.
 */

export type PersonaName =
  | 'answer'
  | 'busy'
  | 'no_answer'
  | 'failed'
  | 'answer_then_hangup'
  | 'silent'
  | 'random'
  | 'long_ring'
  | 'on_cue'
  | 'switched_off';

export const PERSONA_NAMES: readonly PersonaName[] = [
  'answer', 'busy', 'no_answer', 'failed', 'answer_then_hangup', 'silent', 'random', 'long_ring', 'on_cue',
  'switched_off',
];

export interface Persona {
  name: PersonaName;
  /** Ring time before the answer (or before the no-answer / busy verdict), ms. `random`: the longest ring. */
  ringMs?: number;
  /** `answer_then_hangup`: talk time before the customer hangs up, ms. */
  talkMs?: number;
  /** `random`: the chance the customer answers, 0–1 (default {@link RANDOM_ANSWER_PROBABILITY}). */
  answerProbability?: number;
  /** `random`: the shortest ring, ms (default {@link RANDOM_RING_MIN_MS}). */
  minRingMs?: number;
}

/** The last two digits of the dialled number pick the outcome (docs/e2e.md §2). */
export const PERSONA_BY_SUFFIX: Record<string, PersonaName> = {
  '01': 'answer',
  '02': 'busy',
  '03': 'no_answer',
  '04': 'failed',
  '05': 'answer_then_hangup',
  '06': 'silent',
  '07': 'random',
  '08': 'long_ring',
  '09': 'on_cue',
  '10': 'switched_off',
};

export const DEFAULT_RING_MS = 800;
export const DEFAULT_TALK_MS = 4000;
/** `long_ring`: rings this long, then answers (under the carriers' ring timeouts, 45 s). */
export const LONG_RING_MS = 20_000;
/** `random`: answers half the time, after a ring of 1–6 s (a no answer is given up after the same). */
export const RANDOM_ANSWER_PROBABILITY = 0.5;
export const RANDOM_RING_MIN_MS = 1_000;
export const RANDOM_RING_MAX_MS = 6_000;
/** `on_cue`: the longest it rings with no cue before it is a no answer (under the ring timeouts). */
export const ON_CUE_MAX_RING_MS = 40_000;

/** What one call's customer does. `cue`: rings until the spec answers it (`POST /_sim/calls/:number/answer`). */
export interface CallPlan {
  outcome: 'answer' | 'busy' | 'no_answer' | 'failed' | 'switched_off' | 'cue';
  ringMs: number;
  /** Once answered: hangs up after this long (null: talks until someone else ends the call). */
  talkMs: number | null;
  /** Sends sound (false: silence). */
  loud: boolean;
}

/** Strip a country code / formatting so the persona table and overrides match on the national number. */
export function normaliseNumber(n: string): string {
  const digits = n.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function personaFor(number: string, overrides: Map<string, Persona>): Persona {
  const key = normaliseNumber(number);
  const o = overrides.get(key);
  if (o) return o;
  return { name: PERSONA_BY_SUFFIX[key.slice(-2)] ?? 'answer' };
}

/** FNV-1a over the text, then a round of xorshift-multiply: a 32-bit hash that spreads well. */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A number in [0, 1) fixed by the seed, the number and what it is drawn for. */
export function seededUnit(seed: number, number: string, what: string): number {
  return hash32(`${seed}:${normaliseNumber(number)}:${what}`) / 0x1_0000_0000;
}

/** A seed for a run: `E2E_SIM_SEED` when it is a whole number, else a fresh one. */
export function runSeed(env: string | undefined): number {
  if (env !== undefined && env !== '') {
    const n = Number(env);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`E2E_SIM_SEED must be a whole number, got "${env}"`);
    return n;
  }
  return Math.floor(Math.random() * 1_000_000_000);
}

/** The plan for one call to `number` by `persona`, under the run's `seed`. */
export function planFor(persona: Persona, number: string, seed: number): CallPlan {
  const ring = persona.ringMs ?? DEFAULT_RING_MS;
  switch (persona.name) {
    case 'busy': return { outcome: 'busy', ringMs: ring, talkMs: null, loud: true };
    case 'no_answer': return { outcome: 'no_answer', ringMs: ring, talkMs: null, loud: true };
    case 'failed': return { outcome: 'failed', ringMs: ring, talkMs: null, loud: true };
    case 'switched_off': return { outcome: 'switched_off', ringMs: ring, talkMs: null, loud: true };
    case 'answer_then_hangup': return { outcome: 'answer', ringMs: ring, talkMs: persona.talkMs ?? DEFAULT_TALK_MS, loud: true };
    case 'silent': return { outcome: 'answer', ringMs: ring, talkMs: null, loud: false };
    case 'long_ring': return { outcome: 'answer', ringMs: persona.ringMs ?? LONG_RING_MS, talkMs: null, loud: true };
    case 'on_cue': return { outcome: 'cue', ringMs: persona.ringMs ?? ON_CUE_MAX_RING_MS, talkMs: null, loud: true };
    case 'random': {
      const p = Math.min(1, Math.max(0, persona.answerProbability ?? RANDOM_ANSWER_PROBABILITY));
      const min = persona.minRingMs ?? RANDOM_RING_MIN_MS;
      const max = Math.max(min, persona.ringMs ?? RANDOM_RING_MAX_MS);
      const answers = seededUnit(seed, number, 'answers') < p;
      const ringMs = Math.round(min + seededUnit(seed, number, 'ring') * (max - min));
      return { outcome: answers ? 'answer' : 'no_answer', ringMs, talkMs: persona.talkMs ?? null, loud: true };
    }
    case 'answer':
    default:
      return { outcome: 'answer', ringMs: ring, talkMs: null, loud: true };
  }
}
