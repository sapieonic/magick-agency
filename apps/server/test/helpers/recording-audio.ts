/*
 * Recording files of a chosen length, built from headers and silent frames, for the
 * suites that measure a recording's own length (`src/audio/audio-length.ts`) without a
 * decoder. The MP3 is the carriers' shape: MPEG-2.5 Layer III, 8 kHz mono, 32 kbps CBR
 * (288-byte frames of 72 ms), so 19.58 s is the 78,336 bytes of the staging report.
 */

/** MPEG-2.5 Layer III, no CRC · 32 kbps, 8 kHz, no padding · mono. */
const MP3_FRAME_HEADER = [0xff, 0xe3, 0x48, 0xc0];
export const MP3_FRAME_BYTES = 288;
export const MP3_FRAME_SECONDS = 576 / 8000;

/** One silent frame. */
function mp3Frame(): Buffer {
  const frame = Buffer.alloc(MP3_FRAME_BYTES);
  Buffer.from(MP3_FRAME_HEADER).copy(frame, 0);
  return frame;
}

/** A first frame carrying a Xing header that declares `frames` (it holds no audio itself). */
function xingFrame(frames: number): Buffer {
  const frame = mp3Frame();
  // MPEG-2.5 mono: 9 bytes of side information after the 4-byte header.
  frame.write('Xing', 4 + 9, 'ascii');
  frame.writeUInt32BE(1, 4 + 9 + 4); // flags: frame count present
  frame.writeUInt32BE(frames, 4 + 9 + 8);
  return frame;
}

/** A 10-byte ID3v2 header and `size` bytes of tag body. */
function id3v2(size: number): Buffer {
  const tag = Buffer.alloc(10 + size);
  tag.write('ID3', 0, 'ascii');
  tag[3] = 3;
  // Syncsafe size.
  tag[6] = (size >> 21) & 0x7f;
  tag[7] = (size >> 14) & 0x7f;
  tag[8] = (size >> 7) & 0x7f;
  tag[9] = size & 0x7f;
  return tag;
}

/** A 128-byte ID3v1 tag, as some encoders append. */
function id3v1(): Buffer {
  const tag = Buffer.alloc(128);
  tag.write('TAG', 0, 'ascii');
  return tag;
}

/**
 * An MP3 holding `seconds` of audio (rounded to whole 72 ms frames). `xingFrames` adds a
 * Xing header frame declaring that many frames (a truncated file keeps its header);
 * `id3` wraps the audio in an ID3v2 tag before and an ID3v1 tag after.
 */
export function mp3Recording(seconds: number, opts: { xingFrames?: number; id3?: boolean } = {}): Buffer {
  const frames = Math.round(seconds / MP3_FRAME_SECONDS);
  const parts: Buffer[] = [];
  if (opts.id3) parts.push(id3v2(100));
  if (opts.xingFrames !== undefined) parts.push(xingFrame(opts.xingFrames));
  for (let i = 0; i < frames; i++) parts.push(mp3Frame());
  if (opts.id3) parts.push(id3v1());
  return Buffer.concat(parts);
}

/**
 * A 16-bit PCM WAV holding `seconds` of silence. `declaredSeconds` sets the `data` size
 * its header declares (a file cut short keeps its header); `declaredDataBytes` sets it
 * outright (a recorder still writing can declare 0 or 0xFFFFFFFF).
 */
export function wavRecording(
  seconds: number,
  opts: { sampleRate?: number; channels?: number; declaredSeconds?: number; declaredDataBytes?: number } = {},
): Buffer {
  const sampleRate = opts.sampleRate ?? 8000;
  const channels = opts.channels ?? 1;
  const byteRate = sampleRate * channels * 2;
  const dataBytes = Math.round(seconds * sampleRate) * channels * 2;
  const declared = opts.declaredDataBytes ?? Math.round((opts.declaredSeconds ?? seconds) * sampleRate) * channels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE((36 + declared) >>> 0, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(declared >>> 0, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}
