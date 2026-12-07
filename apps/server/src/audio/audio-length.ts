/*
 * Audio length read from a file's own headers and frames, without a decoder: no child
 * process, no config, nothing but the bytes. Two readings, for two questions:
 *
 *  - What the file SAYS it holds (`decode.ts`'s `estimateMp3DurationSeconds`,
 *    `estimateWavDurationSeconds`): the Xing frame count or the WAV `data` size, written
 *    in the header, so they survive truncation. The announcement decoder compares what
 *    decoded against them.
 *  - What the file HOLDS ({@link measureRecordingLength}): the audio actually present,
 *    which truncation shrinks. The dialer analysis runner compares it with the call's
 *    length to tell a cut-short recording from a call whose speech ended early.
 *
 * Both read the same headers through the helpers here.
 */

const MPEG_V1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG_V2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
// Indexed by the header's version field (3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5; 1 is reserved).
const MPEG_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

/** How far into a file the first MPEG frame is looked for (past any ID3v2 tag). */
const MP3_FIRST_FRAME_SCAN_BYTES = 65_536;

/** Length of a leading ID3v2 tag, so the frame scan starts at real audio. */
export function id3v2Length(buf: Buffer): number {
  if (buf.length < 10 || buf.toString('ascii', 0, 3) !== 'ID3') return 0;
  // Syncsafe integer: 7 bits per byte.
  const size =
    ((buf[6]! & 0x7f) << 21) | ((buf[7]! & 0x7f) << 14) | ((buf[8]! & 0x7f) << 7) | (buf[9]! & 0x7f);
  // Bit 4 of the flags byte marks a footer, which is a further 10 bytes.
  return 10 + size + ((buf[5]! & 0x10) !== 0 ? 10 : 0);
}

/** An MPEG audio Layer III frame header, as read from its four bytes. */
export interface Mp3FrameHeader {
  /** 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5. */
  version: number;
  sampleRate: number;
  /** Bits per second. */
  bitrate: number;
  samplesPerFrame: number;
  /** 3 = mono. */
  channelMode: number;
  /** The whole frame, header included. */
  frameBytes: number;
}

/**
 * The Layer III frame header at `i`, or null when the four bytes there are not one (no
 * sync word, another layer, a reserved version or index, free-format bitrate).
 */
export function readMp3FrameHeader(buf: Buffer, i: number): Mp3FrameHeader | null {
  if (i < 0 || i + 4 > buf.length) return null;
  if (buf[i] !== 0xff || (buf[i + 1]! & 0xe0) !== 0xe0) return null;

  const b1 = buf[i + 1]!;
  const b2 = buf[i + 2]!;
  const b3 = buf[i + 3]!;
  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  const bitrateIndex = (b2 >> 4) & 0xf;
  const rateIndex = (b2 >> 2) & 3;
  const padding = (b2 >> 1) & 1;
  const channelMode = (b3 >> 6) & 3;

  // Layer III only (layer field 1), valid version, real bitrate/sample-rate indices.
  if (layer !== 1 || version === 1 || rateIndex === 3) return null;
  if (bitrateIndex === 0 || bitrateIndex === 15) return null;

  const sampleRate = MPEG_SAMPLE_RATES[version]?.[rateIndex];
  const bitrate = (version === 3 ? MPEG_V1_L3_BITRATES : MPEG_V2_L3_BITRATES)[bitrateIndex]! * 1000;
  if (!sampleRate || !bitrate) return null;

  const samplesPerFrame = version === 3 ? 1152 : 576;
  // Layer III: bytes per frame = samples / 8 × bitrate / sample rate, plus the padding slot.
  const frameBytes = Math.floor(((samplesPerFrame / 8) * bitrate) / sampleRate) + padding;
  return { version, sampleRate, bitrate, samplesPerFrame, channelMode, frameBytes };
}

/**
 * The first Layer III frame header in the file, past any ID3v2 tag, looked for in the
 * first {@link MP3_FIRST_FRAME_SCAN_BYTES}: a valid MP3's first frame is near the front,
 * and an unbounded byte-by-byte resync over megabytes of garbage is pure waste.
 */
export function findFirstMp3Frame(buf: Buffer): { offset: number; header: Mp3FrameHeader } | null {
  const start = id3v2Length(buf);
  const scanEnd = Math.min(buf.length - 4, start + MP3_FIRST_FRAME_SCAN_BYTES);
  for (let i = Math.max(0, start); i <= scanEnd; i++) {
    const header = readMp3FrameHeader(buf, i);
    if (header) return { offset: i, header };
  }
  return null;
}

/**
 * The total frame count a Xing/Info header in the frame at `offset` declares, or null
 * when the frame has none (or it carries no count). Encoders (LAME, ffmpeg) write it in
 * the first frame, a frame with no audio of its own.
 */
export function readXingFrameCount(buf: Buffer, offset: number, header: Mp3FrameHeader): number | null {
  const tagAt = xingTagOffset(buf, offset, header);
  if (tagAt === null) return null;
  const flags = buf.readUInt32BE(tagAt + 4);
  // Bit 0 = frame count present, and it is the first optional field.
  if ((flags & 1) === 0 || tagAt + 12 > buf.length) return null;
  const frames = buf.readUInt32BE(tagAt + 8);
  return frames > 0 ? frames : null;
}

/** Where a Xing/Info tag starts in the frame at `offset`, or null when it has none. */
function xingTagOffset(buf: Buffer, offset: number, header: Mp3FrameHeader): number | null {
  // The tag sits after the frame header and the side-information block, whose size
  // depends on version and mono-vs-stereo.
  const mono = header.channelMode === 3;
  const sideInfo = header.version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
  const tagAt = offset + 4 + sideInfo;
  if (tagAt + 8 > buf.length) return null;
  const tag = buf.toString('ascii', tagAt, tagAt + 4);
  return tag === 'Xing' || tag === 'Info' ? tagAt : null;
}

/** A WAV's format and where its `data` chunk is, as its header declares them. */
export interface WavLayout {
  /** The `fmt ` chunk's format tag (1 PCM, 3 float, 6 A-law, 7 µ-law, 0xFFFE extensible, ...). */
  formatTag: number;
  channels: number;
  sampleRate: number;
  /** The `fmt ` chunk's own average bytes per second. */
  byteRate: number;
  bitsPerSample: number;
  /** Where the `data` chunk's bytes start. */
  dataOffset: number;
  /** The `data` chunk's size as declared, which a truncated file still carries in full. */
  declaredDataBytes: number;
}

/**
 * The `fmt ` and `data` chunks of a RIFF/WAVE file, or null when it is not one or the
 * `data` chunk comes before a readable `fmt `. Chunks are walked by their DECLARED size:
 * a truncated final chunk would otherwise loop.
 */
export function readWavLayout(buf: Buffer): WavLayout | null {
  if (buf.length < 12) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;

  let fmt: Omit<WavLayout, 'dataOffset' | 'declaredDataBytes'> | null = null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const declared = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'fmt ' && declared >= 16 && body + 16 <= buf.length) {
      fmt = {
        formatTag: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      return fmt ? { ...fmt, dataOffset: body, declaredDataBytes: declared } : null;
    }

    const next = body + declared + (declared % 2);
    if (next <= offset) return null;
    offset = next;
  }
  return null;
}

/** The audio a recording file holds, read from its own frames or header. */
export interface RecordingLength {
  seconds: number;
  format: 'mp3' | 'wav';
}

/**
 * Bytes left over after the last whole MPEG frame that still let the frames be read as
 * the file's length: a cut-short last frame (at most 1,441 bytes for Layer III) and an
 * ID3v1 tag (128). More than this is something that is not a run of frames (a corrupt
 * stretch, another container, a large trailing tag), and the length is not read.
 */
const MP3_MAX_UNREAD_TAIL_BYTES = 2048;

/**
 * How many seconds of audio a recording file holds, from its own frames or header, or
 * null when that cannot be read from the bytes.
 *
 * Unlike the decoder's estimates this is NOT truncation-proof on purpose: it measures
 * what is there, so a file the carrier served before it finished writing reads short.
 *
 *  - **WAV** (sniffed by its `RIFF…WAVE` magic, whatever the label): the `data` bytes
 *    present (the declared size, or what arrived when less; a still-being-written file
 *    can declare 0 or 0xFFFFFFFF) over the format's bytes per second (sample rate ×
 *    channels × bits for a sampled format, else the header's own byte rate).
 *  - **MP3** (a leading ID3v2 tag or frame, or an `audio/mpeg` label): walks the Layer III
 *    frames from the first one, adding each whole frame's samples (exact for CBR and VBR;
 *    a Xing/Info header frame holds no audio and is not counted). The walk must reach the
 *    end of the file, short of a cut-short last frame and a trailing ID3v1 tag
 *    ({@link MP3_MAX_UNREAD_TAIL_BYTES}); a file it cannot walk is not measured.
 *  - Anything else (OGG, FLAC, MP4/M4A, AMR, unrecognised bytes): null. The caller falls
 *    back to what it did without a length.
 */
export function measureRecordingLength(bytes: Buffer, mimeType: string): RecordingLength | null {
  const wav = readWavLayout(bytes);
  if (wav) {
    const seconds = wavSecondsPresent(bytes, wav);
    return seconds === null ? null : { seconds, format: 'wav' };
  }
  if (!looksLikeMp3(bytes, mimeType)) return null;
  const seconds = mp3SecondsPresent(bytes);
  return seconds === null ? null : { seconds, format: 'mp3' };
}

/** PCM, float, A-law, µ-law and extensible: the bytes per second follow from the format. */
const SAMPLED_WAV_FORMATS = new Set([1, 3, 6, 7, 0xfffe]);

function wavSecondsPresent(buf: Buffer, wav: WavLayout): number | null {
  const sampled = SAMPLED_WAV_FORMATS.has(wav.formatTag) && wav.bitsPerSample >= 8;
  const bytesPerSecond = sampled ? wav.sampleRate * wav.channels * (wav.bitsPerSample / 8) : wav.byteRate;
  if (!(bytesPerSecond > 0)) return null;
  const available = Math.max(0, buf.length - wav.dataOffset);
  const present = wav.declaredDataBytes > 0 ? Math.min(wav.declaredDataBytes, available) : available;
  return present / bytesPerSecond;
}

/** Whether the bytes are to be read as MP3: they open like one, or are labelled one and open like no other container. */
function looksLikeMp3(buf: Buffer, mimeType: string): boolean {
  if (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') return true;
  if (readMp3FrameHeader(buf, 0)) return true;
  const mime = mimeType.toLowerCase();
  if (mime !== 'audio/mpeg' && mime !== 'audio/mp3' && mime !== 'audio/mpeg3' && mime !== 'audio/x-mpeg') return false;
  return !opensAsOtherContainer(buf);
}

function opensAsOtherContainer(buf: Buffer): boolean {
  const head = buf.toString('latin1', 0, Math.min(buf.length, 12));
  return head.startsWith('OggS') || head.startsWith('fLaC') || head.startsWith('#!AMR')
    || head.startsWith('FORM') || head.startsWith('RIFF') || head.slice(4, 8) === 'ftyp';
}

function mp3SecondsPresent(buf: Buffer): number | null {
  const first = findFirstMp3Frame(buf);
  if (!first) return null;
  // Every frame of one stream has the first frame's version and sample rate; a "header"
  // with others is not a frame of this stream.
  const { version, sampleRate } = first.header;
  let offset = first.offset;
  if (xingTagOffset(buf, offset, first.header) !== null) offset += first.header.frameBytes;

  let samples = 0;
  let frames = 0;
  for (;;) {
    const h = readMp3FrameHeader(buf, offset);
    if (!h || h.version !== version || h.sampleRate !== sampleRate || offset + h.frameBytes > buf.length) break;
    samples += h.samplesPerFrame;
    frames++;
    offset += h.frameBytes;
  }
  if (frames === 0 || buf.length - offset > MP3_MAX_UNREAD_TAIL_BYTES) return null;
  return samples / sampleRate;
}
