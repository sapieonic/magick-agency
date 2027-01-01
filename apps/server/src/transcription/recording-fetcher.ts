/*
 * The recording fetch is gated by a recording-host allow-list and carries the headers
 * the call's carrier needs (`telephony/recording-access.ts`, B21): none for VoiceLink,
 * the tenant's credential for a BYOC carrier, sent to the first URL only.
 */
import { createChildLogger } from '@magick-agency/observability';
import { trackRecordingFetchFailure, type RecordingFetchFailureReason } from '@magick-agency/observability/metrics/voice';
import {
  discardResponseBody,
  fetchWithAllowedRedirects,
  RecordingHostRefusedError,
  recordingFetchErrorReason,
  recordingUpstreamStatusReason,
} from '../utils/recording-proxy.js';
import { TranscriptionError } from './types.js';

const log = createChildLogger({ component: 'recording-fetcher' });

export interface FetchRecordingOptions {
  /** Hard cap on buffered bytes — the stream is aborted the moment it's exceeded. */
  maxBytes: number;
  /** Overall request timeout (ms). */
  timeoutMs: number;
  /**
   * Recording hosts this fetch may touch (the call's `RecordingAccess`). The URL's
   * PARSED hostname must be exact-or-subdomain of an entry (exact only with
   * `exactHosts`); an empty list refuses every fetch. Required rather than defaulted: a
   * default that type-checks everywhere audits nowhere, and the wrong default here is
   * an SSRF.
   */
  allowedHosts: readonly string[];
  /** Headers for the first request only (a BYOC credential); a redirect hop never gets them. */
  headers?: Readonly<Record<string, string>>;
  /** Match hosts exactly, no subdomains (`RecordingAccess.exactHosts`). */
  exactHosts?: boolean;
  /** Further hosts a redirect hop may go to, exactly (`RecordingAccess.redirectHosts`, RC4). */
  redirectHosts?: readonly string[];
  /** The first URL's own check beyond its host (`RecordingAccess.urlAllowed`, docs/twilio.md TW14). */
  urlAllowed?: (url: URL) => boolean;
  /** The signed address of a recording in a private bucket (`RecordingAccess.signUrl`). */
  signUrl?: (url: string) => Promise<string>;
  /**
   * The call's carrier, for `recording_fetch_failures_total{surface="analysis"}` (RC3). Absent:
   * a failure is not counted.
   */
  provider?: string;
}

export interface FetchedRecording {
  bytes: Buffer;
  mimeType: string;
}

/**
 * Download a call recording's bytes for transcription.
 *
 * Every other recording path *streams* to a client (`proxyCallRecording` returns
 * `upstream.body`). This is the one buffering consumer, so it must be defensive:
 *
 *  - Sends only the headers the call's access gives it (none for VoiceLink, whose
 *    recordings are public carrier-hosted MP3s; the tenant's credential for a BYOC
 *    carrier), to the first URL only. The URL's parsed hostname must be on the
 *    access's allow-list: `recording_url` is persisted from a carrier webhook, so it
 *    is attacker-reachable and an unchecked fetch would be an SSRF. A host off the
 *    list is a PERMANENT failure. Redirects are followed by hand (max 3), each hop
 *    re-checked and stripped of every header but Range: `redirect: 'follow'` would
 *    let an allow-listed host bounce the fetch (and the credential) elsewhere.
 *  - Streams the body with a running byte count and ABORTS the moment `maxBytes`
 *    is exceeded — never `await res.arrayBuffer()` on an unbounded remote response.
 *  - Uses `AbortSignal.timeout(timeoutMs)` so a hung upstream can't stall a worker.
 *  - Maps non-2xx to `TranscriptionError`; 401/403/404 are marked **non-retryable**
 *    (a permanently unfetchable recording must not burn 3 attempts).
 *
 * EGRESS: this fetch runs server-side, as the playback proxy's does, so the
 * recording host must be reachable from this service's own egress. That is NOT
 * implied by the recording being playable in a browser: a VoiceLink/Elision recording
 * is reachable by an Indian end user and historically was not always reachable from
 * our cloud (playback once sent the browser to it for that reason; docs/security.md
 * SEC81 ended that, so playback now shares this dependency). A blocked route surfaces here as
 * a TimeoutError or a network error, both of which default to **retryable**, so
 * the symptom is not "unreachable" — it is a dialer-analysis job that quietly
 * burns its whole retry budget and lands on `analysis_status='failed'`. If
 * analysis starts failing for one provider and only that provider, check egress
 * to its recording host before reading anything into the transcriber.
 */
export async function fetchRecordingBytes(
  recordingUrl: string,
  opts: FetchRecordingOptions,
): Promise<FetchedRecording> {
  const failed = (reason: RecordingFetchFailureReason): void => {
    if (opts.provider) trackRecordingFetchFailure(opts.provider, 'analysis', reason);
  };
  let res: Response;
  try {
    // Allow-list checked on the first URL AND every redirect hop (SSRF).
    res = await fetchWithAllowedRedirects(
      recordingUrl,
      {
        signal: AbortSignal.timeout(opts.timeoutMs),
        ...(opts.headers ? { headers: { ...opts.headers } } : {}),
      },
      opts.allowedHosts,
      {
        exactHosts: opts.exactHosts === true,
        ...(opts.redirectHosts ? { redirectHosts: opts.redirectHosts } : {}),
        ...(opts.urlAllowed ? { urlAllowed: opts.urlAllowed } : {}),
        ...(opts.signUrl ? { signUrl: opts.signUrl } : {}),
      },
    );
  } catch (err) {
    const reason = recordingFetchErrorReason(err);
    failed(reason);
    if (err instanceof RecordingHostRefusedError) {
      // Non-retryable: no number of attempts makes an off-list host acceptable. Hosts only.
      log.warn(
        { host: err.host, redirectedFrom: err.redirectedFrom, reason, hop: err.hop, provider: opts.provider },
        'Recording URL is not on the recording-host allow-list; refusing to fetch',
      );
      throw new TranscriptionError('TRANSCRIPTION_FAILED', err.message, false);
    }
    // AbortSignal.timeout rejects with a TimeoutError (name === 'TimeoutError').
    if ((err as Error)?.name === 'TimeoutError') {
      throw new TranscriptionError('TIMEOUT', `Timed out fetching recording after ${opts.timeoutMs}ms`);
    }
    throw new TranscriptionError(
      'TRANSCRIPTION_FAILED',
      `Failed to fetch recording: ${(err as Error).message}`,
    );
  }

  if (!res.ok) {
    // A permanently unfetchable recording (auth failure, gone) must not burn retries.
    const nonRetryable = res.status === 401 || res.status === 403 || res.status === 404;
    const reason = recordingUpstreamStatusReason(res.status);
    failed(reason);
    await discardResponseBody(res);
    log.warn({ upstreamStatus: res.status, reason, nonRetryable, provider: opts.provider }, 'Recording fetch returned non-2xx');
    throw new TranscriptionError(
      'TRANSCRIPTION_FAILED',
      `Recording fetch failed with status ${res.status}`,
      !nonRetryable,
    );
  }

  const mimeType = inferMimeType(res.headers.get('content-type'), recordingUrl);

  // A Content-Length that already exceeds the cap lets us fail before streaming a byte.
  const declaredLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > opts.maxBytes) {
    throw new TranscriptionError(
      'AUDIO_TOO_LARGE',
      `Recording is ${declaredLength} bytes, exceeds cap of ${opts.maxBytes}`,
      false,
    );
  }

  if (!res.body) {
    throw new TranscriptionError('TRANSCRIPTION_FAILED', 'Recording response had no body');
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        // Abort mid-stream — never buffer past the cap.
        await reader.cancel().catch(() => {});
        throw new TranscriptionError(
          'AUDIO_TOO_LARGE',
          `Recording exceeded byte cap of ${opts.maxBytes} while streaming`,
          false,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    if (err instanceof TranscriptionError) throw err;
    if ((err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') {
      failed('timeout');
      throw new TranscriptionError('TIMEOUT', `Recording stream timed out after ${opts.timeoutMs}ms`);
    }
    failed('network');
    throw new TranscriptionError(
      'TRANSCRIPTION_FAILED',
      `Error while streaming recording: ${(err as Error).message}`,
    );
  }

  const bytes = Buffer.concat(chunks, total);
  if (bytes.length === 0) {
    throw new TranscriptionError('UNSUPPORTED_AUDIO', 'Recording body was empty', false);
  }
  log.debug({ bytes: bytes.length, mimeType }, 'Fetched recording bytes');
  return { bytes, mimeType };
}

/** Resolve a mime type from the Content-Type header, falling back to a URL-extension guess. */
function inferMimeType(contentType: string | null, url: string): string {
  if (contentType) {
    const bare = contentType.split(';')[0]?.trim();
    if (bare && bare.startsWith('audio/')) return bare;
    // Some providers serve recordings as application/octet-stream — infer from the URL.
    if (bare && bare !== 'application/octet-stream' && bare.startsWith('audio')) return bare;
  }
  const lower = url.toLowerCase();
  if (lower.includes('.wav')) return 'audio/wav';
  if (lower.includes('.ogg')) return 'audio/ogg';
  if (lower.includes('.m4a') || lower.includes('.mp4')) return 'audio/mp4';
  if (lower.includes('.flac')) return 'audio/flac';
  return 'audio/mpeg';
}
