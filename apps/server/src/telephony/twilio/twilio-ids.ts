// Twilio's fixed REST host, its API version, the shapes of the ids we read, and the one
// recording URL we build (docs/twilio.md TW5, TW14). A LEAF: no imports, so the recording
// access (`../recording-access.ts`, which loads no config) and the catalogue entry can read it.

/** Twilio's REST host. A constant: no tenant data and no env can move it (TW5). */
export const TWILIO_API_BASE = 'https://api.twilio.com';
/** The host alone, as the recording access matches it (exactly). */
export const TWILIO_API_HOST = 'api.twilio.com';
/** The REST API version every path is under. */
export const TWILIO_API_VERSION = '2010-04-01';

/** An Account SID (a main account's or a subaccount's). */
export const TWILIO_ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
/** A Call SID: the `providerCallId`, the only id a hangup, status read or recording takes. */
export const TWILIO_CALL_SID = /^CA[0-9a-f]{32}$/;
/** A Recording SID. */
export const TWILIO_RECORDING_SID = /^RE[0-9a-f]{32}$/;
/** A Media Stream SID (`start.streamSid`). */
export const TWILIO_STREAM_SID = /^MZ[0-9a-f]{32}$/;

/** `/2010-04-01/Accounts/{sid}`: the account's own REST root. The SID is checked by the caller. */
export function twilioAccountPath(accountSid: string): string {
  return `/${TWILIO_API_VERSION}/Accounts/${accountSid}`;
}

/**
 * The recording URL we store for a call (§2.8): built by us from a validated Account SID and
 * Recording SID, never taken from a callback. Null when either id is malformed.
 */
export function twilioRecordingUrl(accountSid: string, recordingSid: string): string | null {
  if (!TWILIO_ACCOUNT_SID.test(accountSid) || !TWILIO_RECORDING_SID.test(recordingSid)) return null;
  return `${TWILIO_API_BASE}${twilioAccountPath(accountSid)}/Recordings/${recordingSid}.mp3`;
}

/**
 * Whether `url` is exactly one of `accountSid`'s recordings as {@link twilioRecordingUrl} builds
 * it (TW14's path bound): `https:`, the host `api.twilio.com` with no port and no user info, the
 * path `/2010-04-01/Accounts/{accountSid}/Recordings/RE….mp3`, and no query or fragment, not
 * even an empty one. The path is read after the URL parser has resolved dot segments, so
 * `/../` and escapes cannot reach another of the API's paths: anything but the literal shape is
 * refused. A malformed `accountSid` allows nothing.
 */
export function isTwilioRecordingUrlOf(url: URL, accountSid: string): boolean {
  if (!TWILIO_ACCOUNT_SID.test(accountSid)) return false;
  if (url.protocol !== 'https:' || url.hostname !== TWILIO_API_HOST || url.port !== '') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.search !== '' || url.hash !== '' || url.href.includes('?') || url.href.includes('#')) return false;
  const prefix = `${twilioAccountPath(accountSid)}/Recordings/`;
  if (!url.pathname.startsWith(prefix) || !url.pathname.endsWith('.mp3')) return false;
  return TWILIO_RECORDING_SID.test(url.pathname.slice(prefix.length, -'.mp3'.length));
}
