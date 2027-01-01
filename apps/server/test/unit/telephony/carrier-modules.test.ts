// The carrier-module registry is the bridge's only source of carrier facts (media
// protocol, hangup style, where the stream URL goes). These tests hold it equal to the
// carrier catalogue (`carrier-catalog.ts`; the adapter maps and the other per-carrier lists
// are held to the catalogue by `carrier-conformance.test.ts`) and pin each module's protocol,
// so a carrier added to one list but not the other, or a VoiceLink frame shape that drifts,
// goes red here. An adapter without a module would leave the bridge with no carrier: no audio
// relay and no media-socket token check.
import { describe, it, expect } from 'vitest';
import { carrierCancelsRinging, carrierModuleNames, findCarrierModule } from '../../../src/telephony/carrier-modules.js';
import { carrierNames } from '../../../src/telephony/carrier-catalog.js';
import { decodeMulaw, encodeAlaw, encodeMulaw } from '../../../src/utils/audio.js';

describe('carrier-module registry', () => {
  it('names exactly the carriers in the catalogue', () => {
    expect(carrierNames().length).toBeGreaterThan(0);
    expect(carrierModuleNames().sort()).toEqual(carrierNames().sort());
  });

  it('has no module for an unknown name', () => {
    expect(findCarrierModule('nope')).toBeUndefined();
  });

  it('every module is keyed by its own name and declares every fact', () => {
    for (const name of carrierModuleNames()) {
      const m = findCarrierModule(name)!;
      expect(m.name).toBe(name);
      expect(['close_media', 'rest']).toContain(m.answeredHangup);
      expect(typeof m.mediaUrlInDialRequest).toBe('boolean');
      expect(['query', 'path']).toContain(m.streamTokenIn);
      expect(typeof m.media.negotiatesOnStart).toBe('boolean');
      expect(m.media.formatLabel.length).toBeGreaterThan(0);
      expect([null, 'alaw8', 'mulaw8']).toContain(m.media.wireFormat);
      expect(typeof m.cancelsRinging).toBe('boolean');
    }
  });

  it('each module reads its own codec-free catalogue entry for whether it cancels ringing', () => {
    for (const name of carrierModuleNames()) {
      expect(findCarrierModule(name)!.cancelsRinging).toBe(carrierCancelsRinging(name));
    }
  });

  it('Twilio and GosSIP have their missing recordings fetched (TW31, GS11): VoiceLink and Plivo deliver theirs by callback alone', () => {
    expect(carrierModuleNames().filter((n) => findCarrierModule(n)!.recoversMissingRecordings === true)).toEqual(['twilio', 'gossip']);
  });

  it('carrierCancelsRinging reads the module and fails closed', () => {
    expect(carrierCancelsRinging('plivo')).toBe(true);
    expect(carrierCancelsRinging('twilio')).toBe(true);
    expect(carrierCancelsRinging('gossip')).toBe(true);
    expect(carrierCancelsRinging('voicelink')).toBe(false);
    // No leg yet, or a name no carrier answers to: unable, so the agent is warned.
    expect(carrierCancelsRinging(null)).toBe(false);
    expect(carrierCancelsRinging(undefined)).toBe(false);
    expect(carrierCancelsRinging('nope')).toBe(false);
  });
});

describe('voicelink carrier module', () => {
  const vl = findCarrierModule('voicelink')!;

  it('closes media to hang up and bakes the stream URL into the dial', () => {
    expect(vl.answeredHangup).toBe('close_media');
    expect(vl.mediaUrlInDialRequest).toBe(true);
    expect(vl.streamTokenIn).toBe('query');
    expect(vl.media.negotiatesOnStart).toBe(true);
  });

  it('accepts an A-law 8 kHz start and captures the carrier ids', () => {
    expect(vl.media.parseStart({
      event: 'start',
      start: { call_sid: 'c1', stream_sid: 's1', media_format: { encoding: 'audio/ALAW', sample_rate: '8000' } },
    })).toEqual({ ok: true, carrierCallId: 'c1', streamId: 's1' });
  });

  it('falls back to top-level ids, and to null when absent', () => {
    expect(vl.media.parseStart({
      call_sid: 'c2', start: { media_format: { encoding: 'audio/alaw', sample_rate: 8000 } },
    })).toEqual({ ok: true, carrierCallId: 'c2', streamId: null });
  });

  it.each([
    [{ start: { media_format: { encoding: 'audio/x-mulaw', sample_rate: '8000' } } }, 'audio/x-mulaw', '8000'],
    [{ start: { media_format: { encoding: 'audio/alaw', sample_rate: '16000' } } }, 'audio/alaw', '16000'],
    [{}, '', ''],
    [null, '', ''],
  ])('refuses an unsupported or missing format (%j)', (frame, encoding, rate) => {
    expect(vl.media.parseStart(frame)).toEqual({ ok: false, encoding, rate });
  });

  it('declares A-law 8 kHz as its wire format, so an alaw8 station leg relays without a codec', () => {
    // The claim `wireFormat` makes: a `start` it accepts is A-law 8 kHz, and a frame's
    // payload is the raw bytes, base64 — what `frameOutbound` carries unchanged.
    expect(vl.media.wireFormat).toBe('alaw8');
    expect(vl.media.parseStart({ start: { media_format: { encoding: 'audio/alaw', sample_rate: '8000' } } }).ok).toBe(true);
    const raw = Buffer.from([0xd5, 0x55, 0x2a]);
    expect(Buffer.from((vl.media.frameOutbound(raw.toString('base64'), null)!.media as { payload: string }).payload, 'base64'))
      .toEqual(raw);
  });

  it('frames outbound audio as a plain media frame, with no stream id', () => {
    expect(vl.media.frameOutbound('QUJD', 'stream-1')).toEqual({ event: 'media', media: { payload: 'QUJD' } });
  });

  it('encodes a clip to A-law 8 kHz at one byte per sample', () => {
    const pcm = Buffer.alloc(16000 * 2); // one second of 16 kHz silence
    const clip = vl.media.encodeClip(pcm, 16000)!;
    expect(clip.byteRate).toBe(8000);
    expect(clip.buffer.length).toBe(8000);
    expect(vl.media.encodeClip(Buffer.alloc(0), 16000)).toBeNull();
  });

  it('transcodes A-law 8 kHz to PCM16 16 kHz and back at the expected sizes', () => {
    const codec = vl.media.createCodec();
    // Two 20 ms frames so the streaming resampler has emitted steady-state output.
    const alaw = encodeAlaw(new Int16Array(160));
    codec.carrierToPcm16k(alaw);
    const pcm = codec.carrierToPcm16k(alaw);
    expect(pcm.length).toBeGreaterThan(0);
    expect(pcm.length % 2).toBe(0);
    const back = codec.pcm16kToCarrier(Buffer.alloc(640));
    expect(back.length).toBeGreaterThan(0);
    expect(back.length).toBeLessThanOrEqual(160);
  });
});

describe('plivo carrier module', () => {
  const pl = findCarrierModule('plivo')!;
  const start = (mediaFormat: unknown, extra: Record<string, unknown> = {}) => ({
    event: 'start',
    start: { callId: 'call-uuid-1', streamId: 'stream-1', accountId: 'MA1', tracks: ['inbound'], mediaFormat, ...extra },
  });

  it('hangs up over REST and takes the stream URL from the answer XML, not the dial', () => {
    expect(pl.answeredHangup).toBe('rest');
    expect(pl.mediaUrlInDialRequest).toBe(false);
    expect(pl.streamTokenIn).toBe('query');
    expect(pl.media.negotiatesOnStart).toBe(true);
    // Raw μ-law 8 kHz: no browser leg speaks it (every leg transcodes); the listen tap maps it by table.
    expect(pl.media.wireFormat).toBe('mulaw8');
    expect(pl.media.formatLabel).toBe('μ-law 8kHz');
  });

  it('accepts a μ-law 8 kHz start and captures Plivo’s call and stream ids', () => {
    expect(pl.media.parseStart(start({ encoding: 'audio/x-mulaw', sampleRate: 8000 })))
      .toEqual({ ok: true, carrierCallId: 'call-uuid-1', streamId: 'stream-1' });
    expect(pl.media.parseStart({ event: 'start', streamId: 's-top', start: { mediaFormat: { encoding: 'AUDIO/X-MULAW', sampleRate: '8000' } } }))
      .toEqual({ ok: true, carrierCallId: null, streamId: 's-top' });
  });

  it.each([
    [{ encoding: 'audio/x-l16', sampleRate: 8000 }, 'audio/x-l16', '8000'],
    [{ encoding: 'audio/x-mulaw', sampleRate: 16000 }, 'audio/x-mulaw', '16000'],
    [{ encoding: 'audio/alaw', sampleRate: 8000 }, 'audio/alaw', '8000'],
    [undefined, '', ''],
  ])('refuses any other format (%j)', (fmt, encoding, rate) => {
    expect(pl.media.parseStart(start(fmt))).toEqual({ ok: false, encoding, rate });
  });

  it('refuses a missing or VoiceLink-shaped start frame', () => {
    expect(pl.media.parseStart(null)).toEqual({ ok: false, encoding: '', rate: '' });
    expect(pl.media.parseStart({ start: { media_format: { encoding: 'audio/x-mulaw', sample_rate: '8000' } } }))
      .toEqual({ ok: false, encoding: '', rate: '' });
  });

  it('frames outbound audio as playAudio with its content type and rate', () => {
    expect(pl.media.frameOutbound('QUJD', 'stream-1')).toEqual({
      event: 'playAudio',
      media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload: 'QUJD' },
    });
  });

  it('encodes a clip to μ-law 8 kHz at one byte per sample', () => {
    const clip = pl.media.encodeClip(Buffer.alloc(16000 * 2), 16000)!;
    expect(clip.byteRate).toBe(8000);
    expect(clip.buffer.length).toBe(8000);
    expect(pl.media.encodeClip(Buffer.alloc(0), 16000)).toBeNull();
  });

  it('transcodes μ-law 8 kHz to PCM16 16 kHz and back, keeping a tone’s level', () => {
    const codec = pl.media.createCodec();
    const tone = new Int16Array(160 * 10);
    for (let i = 0; i < tone.length; i++) tone[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000));
    const mulaw = encodeMulaw(tone);
    const pcm: Buffer[] = [];
    for (let f = 0; f < 10; f++) pcm.push(codec.carrierToPcm16k(mulaw.subarray(f * 160, (f + 1) * 160)));
    const pcm16k = Buffer.concat(pcm);
    expect(pcm16k.length % 2).toBe(0);
    const back = Buffer.concat(Array.from({ length: 10 }, (_, f) => codec.pcm16kToCarrier(pcm16k.subarray(f * 640, (f + 1) * 640))));
    expect(back.length).toBeGreaterThan(1200);
    const decoded = decodeMulaw(back.subarray(400, 1200));
    const peak = decoded.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(7000);
    expect(peak).toBeLessThan(9000);
  });
});

describe('twilio carrier module', () => {
  const tw = findCarrierModule('twilio')!;
  const CALL_SID = `CA${'0123456789abcdef'.repeat(2)}`;
  const STREAM_SID = `MZ${'fedcba9876543210'.repeat(2)}`;
  const start = (mediaFormat: unknown) => ({
    event: 'start', sequenceNumber: '1', streamSid: STREAM_SID,
    start: { accountSid: 'acct', streamSid: STREAM_SID, callSid: CALL_SID, tracks: ['inbound'], mediaFormat, customParameters: {} },
  });

  it('hangs up over REST, takes the stream URL from the answer TwiML, and carries its token in the path (TW8)', () => {
    expect(tw.answeredHangup).toBe('rest');
    expect(tw.mediaUrlInDialRequest).toBe(false);
    expect(tw.streamTokenIn).toBe('path');
    expect(tw.media.negotiatesOnStart).toBe(true);
    expect(tw.media.wireFormat).toBe('mulaw8');
    expect(tw.media.formatLabel).toBe('μ-law 8kHz');
    expect(tw.cancelsRinging).toBe(true);
  });

  it('accepts a μ-law 8 kHz start (the rate a number on the wire) and captures the Call and Stream SIDs', () => {
    expect(tw.media.parseStart(start({ encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 })))
      .toEqual({ ok: true, carrierCallId: CALL_SID, streamId: STREAM_SID });
    expect(tw.media.parseStart({ event: 'start', streamSid: STREAM_SID, start: { mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: '8000' } } }))
      .toEqual({ ok: true, carrierCallId: null, streamId: STREAM_SID });
  });

  it.each([
    ['no stream id at all', undefined],
    ['an empty one', ''],
    ['one that is not a Stream SID', 's-top'],
    ['a Call SID', CALL_SID],
    ['an upper-case Stream SID', `MZ${'FEDCBA9876543210'.repeat(2)}`],
    ['a Stream SID with something after it', `${STREAM_SID}"x`],
  ])('refuses a start with %s, as it refuses a bad format', (_name, sid) => {
    const fmt = { encoding: 'audio/x-mulaw', sampleRate: 8000 };
    expect(tw.media.parseStart({ event: 'start', ...(sid !== undefined ? { streamSid: sid } : {}), start: { callSid: CALL_SID, mediaFormat: fmt, ...(sid !== undefined ? { streamSid: sid } : {}) } }))
      .toEqual({ ok: false, encoding: 'audio/x-mulaw', rate: '8000', reason: 'stream_id' });
  });

  it.each([
    [{ encoding: 'audio/x-l16', sampleRate: 8000 }, 'audio/x-l16', '8000'],
    [{ encoding: 'audio/x-mulaw', sampleRate: 16000 }, 'audio/x-mulaw', '16000'],
    [undefined, '', ''],
  ])('refuses any other format (%j)', (fmt, encoding, rate) => {
    expect(tw.media.parseStart(start(fmt))).toEqual({ ok: false, encoding, rate });
  });

  it('refuses a missing start, and the `connected` frame Twilio sends first', () => {
    expect(tw.media.parseStart(null)).toEqual({ ok: false, encoding: '', rate: '' });
    expect(tw.media.parseStart({ event: 'connected', protocol: 'Call', version: '1.0.0' })).toEqual({ ok: false, encoding: '', rate: '' });
  });

  it('frames outbound audio as a media frame naming the stream', () => {
    expect(tw.media.frameOutbound('QUJD', STREAM_SID)).toEqual({ event: 'media', streamSid: STREAM_SID, media: { payload: 'QUJD' } });
    // With no stream id nothing is sent (the relay waits for `start`, which names it).
    expect(tw.media.frameOutbound('QUJD', null)).toBeNull();
    expect(tw.media.frameOutbound('QUJD', '')).toBeNull();
  });

  it('encodes a clip to μ-law 8 kHz at one byte per sample', () => {
    const clip = tw.media.encodeClip(Buffer.alloc(16000 * 2), 16000)!;
    expect(clip.byteRate).toBe(8000);
    expect(clip.buffer.length).toBe(8000);
    expect(tw.media.encodeClip(Buffer.alloc(0), 16000)).toBeNull();
  });
});

// The lifecycle hook: the bridge's status handling reads every carrier's events through
// it (B18: no `provider === …` branch in the bridge), so each module must have one, and
// it must read what that carrier's own parser produced.
describe('carrier lifecycle readers', () => {
  it('every module reads its own lifecycle events', () => {
    for (const name of carrierModuleNames()) {
      expect(findCarrierModule(name)!.lifecycle, name).toBeDefined();
    }
  });

  it('voicelink: the real call id, the recording and VoiceLink`s classifier, the bridge`s answer folded in', async () => {
    const { parseVoicelinkWebhook } = await import('../../../src/telephony/voicelink/voicelink.webhook.js');
    const lifecycle = findCarrierModule('voicelink')!.lifecycle!;
    // A real `call.ended` carries no callStatus: unanswered by itself.
    const event = parseVoicelinkWebhook({
      event: 'call.ended',
      call: { id: 'vl-1', status: 'ended', hangupCause: '16', recordingUrl: 'https://rec.example/r.mp3' },
    } as never, 'call-1')!;
    const facts = lifecycle.readEvent(event);
    expect(facts).toMatchObject({ carrierCallId: 'vl-1', recordingUrl: 'https://rec.example/r.mp3', wasAnswered: false });
    expect(facts.classify(true)).toMatchObject({ status: 'completed', outcome: 'remote_hangup' });
    expect(facts.classify(false).status).not.toBe('completed');
  });

  it('plivo: the CallUUID, the recording and Plivo`s classifier, read back off its own event', async () => {
    const { normalizePlivoCallback, plivoCallEvent } = await import('../../../src/telephony/plivo/plivo.webhook.js');
    const lifecycle = findCarrierModule('plivo')!.lifecycle!;
    const busy = lifecycle.readEvent(plivoCallEvent(normalizePlivoCallback('status', {
      CallStatus: 'busy', CallUUID: 'uuid-1', RequestUUID: 'req-1', HangupCauseName: 'Busy Line', HangupSource: 'Callee',
    }), 'call-1')!);
    expect(busy).toMatchObject({ carrierCallId: 'uuid-1', wasAnswered: false });
    expect(busy.classify(false)).toMatchObject({ status: 'busy', outcome: 'busy' });
    // The bridge's own answer anchor wins over a terminal that does not say it was answered.
    expect(busy.classify(true)).toMatchObject({ status: 'completed', outcome: 'remote_hangup' });

    const done = lifecycle.readEvent(plivoCallEvent(normalizePlivoCallback('status', {
      CallStatus: 'completed', CallUUID: 'uuid-2', Duration: '31', AnswerTime: '2026-11-07 10:00:00',
    }), 'call-1')!);
    expect(done).toMatchObject({ carrierCallId: 'uuid-2', wasAnswered: true });
    expect(done.classify(done.wasAnswered).status).toBe('completed');
  });

  it('twilio: the CallSid and Twilio`s classifier, read back off its own event', async () => {
    const { normalizeTwilioCallback, twilioCallEvent } = await import('../../../src/telephony/twilio/twilio.webhook.js');
    const lifecycle = findCarrierModule('twilio')!.lifecycle!;
    const sid = `CA${'ab'.repeat(16)}`;
    const busy = lifecycle.readEvent(twilioCallEvent(normalizeTwilioCallback('status', {
      CallSid: sid, CallStatus: 'busy', SipResponseCode: '486',
    }), 'call-1')!);
    expect(busy).toMatchObject({ carrierCallId: sid, wasAnswered: false });
    expect(busy.classify(false)).toEqual({ status: 'busy', outcome: 'busy', rawCause: 'busy|486', sipCode: '486' });
    expect(busy.classify(true)).toMatchObject({ status: 'completed', outcome: 'remote_hangup' });
    // A `completed` with a duration was talked on; one with none and no answer seen was picked up
    // and never put through here: `failed` with its raw cause, as Plivo's (§2.5), never `no_answer`.
    const done = lifecycle.readEvent(twilioCallEvent(normalizeTwilioCallback('status', {
      CallSid: sid, CallStatus: 'completed', CallDuration: '31',
    }), 'call-1')!);
    expect(done.wasAnswered).toBe(true);
    expect(done.classify(true).status).toBe('completed');
    const dropped = lifecycle.readEvent(twilioCallEvent(normalizeTwilioCallback('status', {
      CallSid: sid, CallStatus: 'completed', CallDuration: '0',
    }), 'call-1')!);
    expect(dropped.wasAnswered).toBe(false);
    expect(dropped.classify(false)).toEqual({ status: 'failed', outcome: 'completed', rawCause: 'completed', sipCode: '' });
    expect(dropped.classify(true).status).toBe('completed');
  });
});
