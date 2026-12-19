// Pure resolution of the recording URL surfaced to clients. Kept separate from
// `recording-proxy.ts` so response formatters and CSV exports can resolve the URL
// without pulling the proxy's dependencies into their import graph.

/**
 * Resolve the recording URL to surface to a client, for any kind of call: `null` when the
 * call has no recording, else the given relative proxy path (`proxyPath`, each caller's own
 * streaming route).
 *
 * docs/security.md SEC80: never the carrier's own URL. A recording of a call on the
 * service's VoiceLink account used to be handed out as stored (`isDirectRecordingProvider`,
 * removed): a permanent, unauthenticated link to the audio that anyone holding it could play
 * for ever, with no account check, no audit and no way to take it back. Every recording now
 * goes through an authenticated route that streams the bytes (`recording-proxy.ts`).
 */
export function resolveClientRecordingUrl(input: {
  recordingUrl: string | null | undefined;
  /** The telephony provider the call ran on (the call record's `provider`). Kept for callers; the answer no longer depends on it. */
  provider: string;
  /** The tenant credential the call was pinned to. Kept for callers; the answer no longer depends on it. */
  telephonyCredentialId: string | null | undefined;
  /** Relative streaming route for this call kind. */
  proxyPath: string;
}): string | null {
  if (!input.recordingUrl) return null;
  return input.proxyPath;
}
