/**
 * measureRecordingLength: how much audio a recording file HOLDS, read from its frames or
 * header with no decoder (so these run without mpg123 / sndfile-programs). The dialer
 * analysis runner decides truncation by it (docs/decisions.md TR2), so the property that
 * matters is the opposite of the decoder's estimates in `decode.ts`: a file cut short
 * must read short, and anything it cannot read must be null (the runner then falls back),
 * never a made-up length.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { measureRecordingLength } from '../../../src/audio/audio-length.js';
import { MP3_FRAME_BYTES, MP3_FRAME_SECONDS, mp3Recording, wavRecording } from '../../helpers/recording-audio.js';

const FIXTURES = path.join(process.cwd(), 'test/fixtures/audio');
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name));
const half = (buf: Buffer): Buffer => buf.subarray(0, Math.floor(buf.length / 2));

describe('measureRecordingLength: MP3, by walking its frames', () => {
  it("reads the staging report's recording: 78,336 bytes of 32 kbps 8 kHz MP3 hold 19.58 s", () => {
    const file = mp3Recording(19.58);
    expect(file.length).toBe(78_336);
    expect(measureRecordingLength(file, 'audio/mpeg')).toEqual({ seconds: expect.closeTo(19.584, 3), format: 'mp3' });
  });

  it('a file cut short mid-frame reads only its whole frames', () => {
    const file = mp3Recording(100);
    const cut = file.subarray(0, 40 * (MP3_FRAME_BYTES / MP3_FRAME_SECONDS) + 100);
    expect(measureRecordingLength(cut, 'audio/mpeg')!.seconds).toBeCloseTo(Math.floor(40 / MP3_FRAME_SECONDS) * MP3_FRAME_SECONDS, 6);
  });

  it('a cut-short file reads short even though its Xing header still declares the whole call', () => {
    const declaredFrames = Math.round(100 / MP3_FRAME_SECONDS);
    const whole = mp3Recording(100, { xingFrames: declaredFrames });
    // The Xing frame holds no audio and is not counted.
    expect(measureRecordingLength(whole, 'audio/mpeg')!.seconds).toBeCloseTo(declaredFrames * MP3_FRAME_SECONDS, 6);
    expect(measureRecordingLength(half(whole), 'audio/mpeg')!.seconds).toBeLessThan(51);
  });

  it('reads past a leading ID3v2 tag and stops at a trailing ID3v1 tag', () => {
    expect(measureRecordingLength(mp3Recording(30, { id3: true }), 'audio/mpeg')!.seconds).toBeCloseTo(30, 1);
  });

  it('sniffs the bytes, not the label: an MP3 served as audio/wav is still read', () => {
    expect(measureRecordingLength(mp3Recording(12), 'audio/wav')).toEqual({ seconds: expect.closeTo(12, 1), format: 'mp3' });
  });

  it('real encoder output (LAME, with Xing): the whole file and half of it', () => {
    const full = fixture('mono-440-44100.mp3');
    const whole = measureRecordingLength(full, 'audio/mpeg')!.seconds;
    // 21 frames of 1,152 samples at 44.1 kHz, the count its Xing header declares.
    expect(whole).toBeCloseTo((21 * 1152) / 44100, 6);
    expect(measureRecordingLength(half(full), 'audio/mpeg')!.seconds).toBeLessThan(whole * 0.6);
  });

  it('a corrupt stretch it cannot walk past gives no length (null), never a short one', () => {
    const file = mp3Recording(60);
    // 4 KB of garbage in the middle: the frames after it are there, the walk cannot reach them.
    const corrupt = Buffer.concat([file.subarray(0, 100 * MP3_FRAME_BYTES), Buffer.alloc(4096, 0x55), file.subarray(100 * MP3_FRAME_BYTES)]);
    expect(measureRecordingLength(corrupt, 'audio/mpeg')).toBeNull();
  });

  it('bytes labelled audio/mpeg with no frames give null', () => {
    expect(measureRecordingLength(Buffer.from('not an mp3 at all'), 'audio/mpeg')).toBeNull();
    expect(measureRecordingLength(Buffer.alloc(0), 'audio/mpeg')).toBeNull();
  });

  it('does not scan unboundedly over a large garbage buffer', () => {
    const start = Date.now();
    expect(measureRecordingLength(Buffer.alloc(10 * 1024 * 1024, 0x7f), 'audio/mpeg')).toBeNull();
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('measureRecordingLength: WAV, by the data bytes present', () => {
  it('reads a whole 8 kHz PCM recording', () => {
    expect(measureRecordingLength(wavRecording(100), 'audio/wav')).toEqual({ seconds: 100, format: 'wav' });
  });

  it('a file cut short reads what arrived, not what its header declares', () => {
    expect(measureRecordingLength(wavRecording(40, { declaredSeconds: 100 }), 'audio/wav')!.seconds).toBeCloseTo(40, 6);
    const real = fixture('stereo-440-880-22050.wav');
    expect(measureRecordingLength(real, 'audio/wav')!.seconds).toBeCloseTo(0.5, 6);
    expect(measureRecordingLength(half(real), 'audio/wav')!.seconds).toBeLessThan(0.26);
  });

  it('a recorder still writing (data size 0 or 0xFFFFFFFF declared) reads the bytes present', () => {
    expect(measureRecordingLength(wavRecording(30, { declaredDataBytes: 0 }), 'audio/wav')!.seconds).toBeCloseTo(30, 6);
    expect(measureRecordingLength(wavRecording(30, { declaredDataBytes: 0xffffffff }), 'audio/wav')!.seconds).toBeCloseTo(30, 6);
  });

  it('sniffs the bytes, not the label: a WAV served as audio/mpeg is read as WAV', () => {
    expect(measureRecordingLength(wavRecording(20, { sampleRate: 16000, channels: 2 }), 'audio/mpeg')).toEqual({ seconds: 20, format: 'wav' });
  });
});

describe('measureRecordingLength: formats it does not read give null (the runner falls back)', () => {
  it('OGG and M4A, whatever they are labelled', () => {
    for (const [name, mime] of [['mono-440-16000.ogg', 'audio/ogg'], ['stereo-440-880-44100.ogg', 'audio/mpeg'], ['mono-440-44100.m4a', 'audio/mp4'], ['mono-440-44100.m4a', 'audio/mpeg']] as const) {
      expect(measureRecordingLength(fixture(name), mime), `${name} as ${mime}`).toBeNull();
    }
  });

  it('unrecognised bytes under another label', () => {
    expect(measureRecordingLength(Buffer.from('audio'), 'audio/wav')).toBeNull();
    expect(measureRecordingLength(Buffer.from('fLaC and the rest'), 'audio/flac')).toBeNull();
  });
});
