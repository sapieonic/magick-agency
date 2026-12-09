/**
 * Whether a frame of call audio carries sound, judged the same way on both sides of a call: the
 * simulated carrier (what the agent's browser sent, or a clip the server played) and the station
 * page (what the customer sent the browser). VoiceLink's wire is A-law 8 kHz, Plivo's μ-law 8 kHz.
 */
import { decodeAlaw, decodeMulaw } from '../../../server/src/utils/audio.js';

/**
 * RMS above a low floor: the fake microphone and the simulated customer both send a tone, while
 * silence and comfort noise decode to near 0.
 */
function loud(pcm: Int16Array): boolean {
  if (pcm.length === 0) return false;
  let sum = 0;
  for (const v of pcm) sum += v * v;
  return Math.sqrt(sum / pcm.length) > 200;
}

export function hasSound(alaw: Buffer): boolean {
  return loud(decodeAlaw(alaw));
}

/** {@link hasSound} for a μ-law frame (Plivo's `playAudio`). */
export function hasSoundMulaw(mulaw: Buffer): boolean {
  return loud(decodeMulaw(mulaw));
}
