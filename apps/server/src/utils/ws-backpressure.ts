// Send-side back-pressure for the server's WebSockets: what to do when a peer stops reading.
// Used by every path that writes to an agent's station socket (the station registry's `send`
// and `broadcast`, and the bridge's relay and status frames on the borrowed browser leg) and
// by the bridge's media relay to the carrier.
//
// `ws.send` never blocks and never refuses: a frame the kernel will not take is queued in
// process memory (`ws.bufferedAmount`), without limit. A console that stops draining its
// socket (a frozen tab, a laptop lid half shut, a path that has silently died) mid-call is
// written to at the media rate for as long as the call lasts, and the heartbeat sweep does not
// close a web console mid-call. So, measured on `bufferedAmount` before each write:
//
//  - **Media past a soft limit is dropped.** Audio is real time: a frame that would sit behind
//    seconds of backlog is heard late or never, so the backlog is capped at about 3 s of the
//    leg's own audio and the excess is thrown away (and counted). The limit is per format,
//    because a second of `pcm16` JSON is about five times a second of `alaw8` binary.
//  - **Control frames are never dropped.** `reserved`, `agent_state`, `wrapup`, `status`,
//    `ended` and the rest are sent whatever the backlog, so a console that resumes reading
//    receives every one, in order.
//  - **Past a hard cap the station socket is closed.** Media cannot reach it (it is dropped
//    at the soft limit), so only control frames a console has not read for a long time can:
//    the console is not reading. It is closed with 4408 (`AGENCY_STATION_CLOSE
//    .HEARTBEAT_TIMEOUT`, reason `station_send_backlog`): "the server stopped hearing from
//    this station; re-mint and retry", which both clients already do for 4408 and for any
//    code they do not know. The reconnect's `ready` frame carries the full state, so nothing
//    a control frame said is lost; a live call gets the bridge's usual station-close grace.
//    The close frame queues behind the backlog a stalled peer is not reading, so the socket
//    is terminated if it has not closed {@link BACKLOG_CLOSE_TERMINATE_MS} later (`ws` would
//    otherwise hold it, and its buffer, for its own 30 s close timeout).
//
// The carrier's socket has a soft limit and no hard cap: closing VoiceLink's media stream is
// its hang-up (GosSIP opens it again, with a gap), so a slow carrier loses stale audio, never the call.
//
// A supervisor's listener socket (docs/listening.md, LS8) has both, {@link LISTENER_LIMITS}: past
// the soft limit a frame is dropped for that listener and counted; past the hard cap, or after
// {@link LISTENER_SOFT_LIMIT_MAX_MS} of nothing but drops, the listener is ended `send_backlog`
// (4408). Only the listener's own `bufferedAmount` is read: nothing about a listener reaches the
// call's two sockets (`core/bridge/listen-tap.ts`).
import type WebSocket from 'ws';
import { AGENCY_STATION_CLOSE } from '@magick-agency/contracts/agency';

/** `ws`'s `readyState` for an open socket. */
const OPEN = 1;
/** `ws`'s `readyState` for a closed socket. */
const CLOSED = 3;

export interface BackpressureLimits {
  /** Above this many buffered bytes a media frame is dropped. */
  readonly mediaSoftLimitBytes: number;
  /** Above this many buffered bytes the socket is over its cap (station: closed). Null: no cap. */
  readonly hardCapBytes: number | null;
  /**
   * Past the soft limit this long with every media frame dropped, the socket is over its cap too
   * (a {@link MediaDropRun} per socket measures it). Absent: no time bound (station, carrier).
   */
  readonly softLimitMaxMs?: number;
}

/**
 * Hard cap for an agent's station socket: 1 MiB. A station's control frames are hundreds of
 * bytes and a console that reads is never more than a handful behind; media stops at its soft
 * limit (at most 128 KiB). Reaching 1 MiB takes thousands of unread control frames on top of
 * that. Bounds a stalled console at about 1 MiB of server memory, where it was unbounded.
 */
export const STATION_SEND_HARD_CAP_BYTES = 1024 * 1024;

/**
 * `pcm16` station socket: 128 KiB, about 3 s of audio. A 20 ms frame is 856 base64
 * characters plus the 40-character envelope and the frame header, ~900 bytes, 50 a second:
 * ~45 KB/s.
 */
export const STATION_PCM16_LIMITS: BackpressureLimits = {
  mediaSoftLimitBytes: 128 * 1024,
  hardCapBytes: STATION_SEND_HARD_CAP_BYTES,
};

/**
 * `alaw8` station socket: 24 KiB, about 3 s of audio. One 20 ms binary message is 160 bytes
 * plus a 2-byte header, 50 a second: ~8.1 KB/s.
 */
export const STATION_ALAW8_LIMITS: BackpressureLimits = {
  mediaSoftLimitBytes: 24 * 1024,
  hardCapBytes: STATION_SEND_HARD_CAP_BYTES,
};

/**
 * The carrier's media stream (VoiceLink, A-law 8 kHz as Twilio-shaped JSON): 40 KiB, about
 * 3 s. A 20 ms frame is 216 base64 characters plus ~40 of envelope and the header, ~260 bytes,
 * 50 a second: ~13 KB/s. No hard cap: closing the stream hangs up the call, or on
 * GosSIP, which opens it again, only interrupts it.
 */
export const CARRIER_MEDIA_LIMITS: BackpressureLimits = {
  mediaSoftLimitBytes: 40 * 1024,
  hardCapBytes: null,
};

/**
 * A supervisor's listener socket (`core/bridge/listen-tap.ts`): soft 48 KiB, about 3 s of audio;
 * hard cap 256 KiB, about 16 s. One message is a tag byte and a 20 ms A-law frame, 161 bytes plus
 * a 2-byte header, 50 a second per leg and two legs: ~16.3 KB/s. Media past the soft limit is
 * dropped and counted (`websocket_send_backpressure_total{socket="listener", action="media_dropped"}`);
 * past the hard cap the listener is ended `send_backlog` and closed 4408. As on the station, media
 * alone stops at the soft limit, so the cap is reached only by what else is queued on the socket
 * (its control frames): a listener that stops reading but keeps pinging would never reach it, so
 * {@link LISTENER_SOFT_LIMIT_MAX_MS} ends one that has been past the soft limit that long.
 */

/**
 * A listener whose every frame has been dropped at the soft limit for this long (no frame sent in
 * between) is ended `send_backlog`, as one past the hard cap is: 10 s, after the ~3 s the soft
 * limit already holds. It is not reading (its pings, the other way, may still arrive), and what it
 * would hear on resuming is gaps. Measured on `bufferedAmount` as `ws` sees it: what the kernel
 * absorbs first (a few tens of KiB on a real path; about 4 MB on loopback, docs/listening.md §10
 * "Load check") comes before the clock starts. A reader that drains even a little sends a frame
 * and starts the clock again: it hears what it can, and the idle bound does not apply to it.
 */
export const LISTENER_SOFT_LIMIT_MAX_MS = 10_000;

export const LISTENER_LIMITS: BackpressureLimits = {
  mediaSoftLimitBytes: 48 * 1024,
  hardCapBytes: 256 * 1024,
  softLimitMaxMs: LISTENER_SOFT_LIMIT_MAX_MS,
};

/**
 * One socket's current run of media frames dropped at the soft limit, for limits with a
 * `softLimitMaxMs`: the run starts at its first drop and ends at the next frame sent. Held by
 * whoever owns the socket (the listener's sink), one per socket. The clock is read only on a drop.
 */
export class MediaDropRun {
  private since: number | null = null;
  private readonly maxMs: number;

  constructor(limits: Pick<BackpressureLimits, 'softLimitMaxMs'>) {
    this.maxMs = limits.softLimitMaxMs ?? Number.POSITIVE_INFINITY;
  }

  /** A frame was dropped: true once every frame for `softLimitMaxMs` has been (the run then starts over). */
  dropped(): boolean {
    const now = Date.now();
    if (this.since === null) {
      this.since = now;
      return false;
    }
    if (now - this.since < this.maxMs) return false;
    this.since = null;
    return true;
  }

  /** A frame was sent: the run is over. */
  sent(): void {
    if (this.since !== null) this.since = null;
  }
}

/** How long a station closed for its backlog may take to close before it is terminated. */
export const BACKLOG_CLOSE_TERMINATE_MS = 5_000;

/** The close reason sent with 4408 when a station is closed for its send backlog. */
export const STATION_SEND_BACKLOG_REASON = 'station_send_backlog';

/**
 * What to do with the next frame for `ws`, from its current backlog. Decided before the
 * frame is serialised, so a dropped frame costs no `JSON.stringify`.
 *
 *  - `not_open`: the socket is closing or closed; send nothing.
 *  - `over_cap`: the backlog is past `hardCapBytes`; send nothing (a station is then closed
 *    with {@link closeForSendBacklog}).
 *  - `drop`: a media frame past `mediaSoftLimitBytes`; send nothing, count it.
 *  - `send`: write it.
 */
export type SendVerdict = 'send' | 'drop' | 'over_cap' | 'not_open';

export function sendVerdict(
  ws: Pick<WebSocket, 'readyState' | 'bufferedAmount'>,
  frame: { media: boolean },
  limits: BackpressureLimits,
): SendVerdict {
  if (ws.readyState !== OPEN) return 'not_open';
  // `?? 0`: a test double without the field is a socket with nothing queued.
  const buffered = ws.bufferedAmount ?? 0;
  if (limits.hardCapBytes !== null && buffered > limits.hardCapBytes) return 'over_cap';
  if (frame.media && buffered > limits.mediaSoftLimitBytes) return 'drop';
  return 'send';
}

/**
 * Close a station socket whose peer has stopped reading: 4408 with
 * {@link STATION_SEND_BACKLOG_REASON}, then `terminate` if it has not closed within
 * {@link BACKLOG_CLOSE_TERMINATE_MS}. Returns false when the socket was not open (another
 * path is already closing it), so a caller counts each close once. Never throws.
 */
export function closeForSendBacklog(ws: WebSocket): boolean {
  return closeThenTerminate(ws, AGENCY_STATION_CLOSE.HEARTBEAT_TIMEOUT, STATION_SEND_BACKLOG_REASON);
}

/**
 * Close `ws` with `code` and `reason`, then `terminate` it if it has not closed within
 * {@link BACKLOG_CLOSE_TERMINATE_MS}: a peer that has stopped reading never completes the close
 * handshake, and `ws` would hold its unsent buffers until its own 30 s close timeout. The
 * station's backlog close ({@link closeForSendBacklog}) and every close of a listener socket
 * (`agency/listen/listen-socket.ts`). Returns false when the socket was not open (another path is
 * already closing it). Never throws.
 */
export function closeThenTerminate(ws: Pick<WebSocket, 'readyState' | 'close' | 'terminate'>, code: number, reason: string): boolean {
  if (ws.readyState !== OPEN) return false;
  try {
    ws.close(code, reason);
  } catch {
    // Fall through to the terminate.
  }
  const timer = setTimeout(() => {
    try {
      if (ws.readyState !== CLOSED) ws.terminate();
    } catch { /* already gone */ }
  }, BACKLOG_CLOSE_TERMINATE_MS);
  timer.unref?.();
  return true;
}
