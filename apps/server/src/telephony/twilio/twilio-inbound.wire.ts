/**
 * The Twilio REST shapes inbound needs (docs/twilio.md §2.10, TW20): one TwiML App per credential
 * on the tenant's account (create, fetch, update, delete, find by name) and a number's app (read
 * it, set it). Request bodies are built here and responses read here, as pure functions; the
 * inbound client (`twilio-inbound.api.ts`) sends them through the adapter's `request`.
 *
 * A TwiML App is Twilio's Application: `VoiceUrl` is our answer URL, `StatusCallback` our hangup
 * URL, `VoiceFallbackUrl` the fallback; `FriendlyName` is its name (`inbound-<credential id>`,
 * how an App we lost track of is found again). A number is pointed at it with its
 * `VoiceApplicationSid`; clearing that (an empty value) puts the number's own `VoiceUrl` back in
 * force, which inbound never touches. Twilio addresses a number by its own id (`PN…`), so a
 * number is first looked up by its E.164 (`IncomingPhoneNumbers.json?PhoneNumber=…`).
 *
 * Twilio facts (docs/twilio.md, checked against the mock's author's reading): `voice_application_sid`
 * is '' (not null) for a number on no App; a list's next page is `next_page_uri`, a path under
 * the account (followed only when it is this account's own list path).
 */
import type { InboundUrls } from '../inbound/inbound-urls.js';
import { withInboundToken } from '../inbound/inbound-urls.js';
import type { InboundApplication } from '../inbound/inbound-carrier-api.js';
import { TWILIO_ACCOUNT_SID, twilioAccountPath } from './twilio-ids.js';
import { TWILIO_CALLBACK_RETRY_OVERRIDES } from './twilio.adapter.js';

/** A TwiML App id (`AP` + 32 hex): the only id that goes into an Application path. */
export const TWILIO_APP_SID = /^AP[0-9a-f]{32}$/;
/** An IncomingPhoneNumber id (`PN` + 32 hex). */
export const TWILIO_NUMBER_SID = /^PN[0-9a-f]{32}$/;

/** Page size for the App list (one page in the normal case: the list is filtered by name). */
export const TWILIO_APPLICATIONS_PAGE_SIZE = 50;
/**
 * Pages one find-by-name reads at most. The list is filtered by `FriendlyName` at Twilio, so this
 * only matters on a host that ignores the filter; it keeps a super-admin request (and Re-point's
 * recreate path, under the credential's lock) to a few requests.
 */
export const TWILIO_APPLICATIONS_MAX_PAGES = 5;

/**
 * Twilio's connection overrides on the App's `StatusCallback` (docs/twilio.md TW31): retry a
 * status callback we answer 5xx (a fault gives its replay key back, so the retry is processed),
 * as well as a connection that fails (`ct`, Twilio's default). Without them Twilio never retries
 * a 5xx, and an inbound call's hangup and its `CallDuration` would be lost to one fault. A
 * fragment: Twilio reads it, never sends it and leaves it out of the signature, so the URL we
 * store and verify over stays fragment-free; the health check ignores it (`splitInboundToken`),
 * so an App made before it is not flagged, and a Re-point adds it. Not on `VoiceUrl`: the answer
 * is never a 5xx (a fault answers the fallback TwiML). The same overrides as every outbound
 * status and recording callback (`TWILIO_CALLBACK_RETRY_OVERRIDES`, which cites Twilio's page).
 */
export const TWILIO_INBOUND_STATUS_OVERRIDES = `#${TWILIO_CALLBACK_RETRY_OVERRIDES}`;

/** The App's URL fields for a create or update: the answer and hangup URLs carry the token. */
function urlFields(urls: InboundUrls, token: string): Record<string, string> {
  return {
    VoiceUrl: withInboundToken(urls.answerUrl, token),
    VoiceMethod: 'POST',
    StatusCallback: `${withInboundToken(urls.hangupUrl, token)}${TWILIO_INBOUND_STATUS_OVERRIDES}`,
    StatusCallbackMethod: 'POST',
    VoiceFallbackUrl: urls.fallbackAnswerUrl,
    VoiceFallbackMethod: urls.fallbackMethod,
  };
}

/** `POST Applications.json` body. */
export function twilioCreateApplicationForm(appName: string, urls: InboundUrls, token: string): URLSearchParams {
  return new URLSearchParams({ FriendlyName: appName, ...urlFields(urls, token) });
}

/** `POST Applications/{AP}.json` body (an update; the name is left as it is). */
export function twilioUpdateApplicationForm(urls: InboundUrls, token: string): URLSearchParams {
  return new URLSearchParams(urlFields(urls, token));
}

/** `POST IncomingPhoneNumbers/{PN}.json` body: the number's App, or none (an empty value clears it). */
export function twilioNumberAppForm(appId: string | null): URLSearchParams {
  return new URLSearchParams({ VoiceApplicationSid: appId ?? '' });
}

/** `IncomingPhoneNumbers.json?PhoneNumber=…`: the lookup of one number by its E.164. */
export function twilioNumberLookupPath(e164: string): string {
  return `IncomingPhoneNumbers.json?${new URLSearchParams({ PhoneNumber: e164, PageSize: '20' }).toString()}`;
}

/** `Applications.json?FriendlyName=…`: the first page of the find-by-name. */
export function twilioApplicationsByNamePath(appName: string): string {
  return `Applications.json?${new URLSearchParams({ FriendlyName: appName, PageSize: String(TWILIO_APPLICATIONS_PAGE_SIZE) }).toString()}`;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (o: Record<string, unknown>, k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '');

/**
 * A TwiML App resource (`GET`, or the answer to a create or update), or null when it is not an
 * App of `accountSid`: no well-formed `sid`, or an `account_sid` that names another account.
 */
export function readTwilioApplication(text: string, accountSid: string): InboundApplication | null {
  const o = parseObject(text);
  return o ? applicationOf(o, accountSid) : null;
}

function applicationOf(o: Record<string, unknown>, accountSid: string): InboundApplication | null {
  const appId = str(o, 'sid');
  if (!TWILIO_APP_SID.test(appId)) return null;
  const owner = str(o, 'account_sid');
  if (owner !== '' && owner !== accountSid) return null;
  return {
    appId,
    appName: str(o, 'friendly_name'),
    answerUrl: str(o, 'voice_url'),
    answerMethod: str(o, 'voice_method').toUpperCase(),
    hangupUrl: str(o, 'status_callback'),
    hangupMethod: str(o, 'status_callback_method').toUpperCase(),
    fallbackAnswerUrl: str(o, 'voice_fallback_url'),
    fallbackMethod: str(o, 'voice_fallback_method').toUpperCase(),
  };
}

/**
 * The path of the next page, relative to the account's root as the adapter's `request` takes it
 * (`Applications.json?…`), when `nextPageUri` is exactly this account's own `listFile` path with
 * a query; else null (the last page, or a URI we do not follow).
 */
export function twilioNextListPath(nextPageUri: unknown, accountSid: string, listFile: string): string | null {
  if (typeof nextPageUri !== 'string' || nextPageUri === '' || !TWILIO_ACCOUNT_SID.test(accountSid)) return null;
  const prefix = `${twilioAccountPath(accountSid)}/`;
  if (!nextPageUri.startsWith(`${prefix}${listFile}?`)) return null;
  const rest = nextPageUri.slice(prefix.length);
  // A query only: no fragment, no second path, nothing that would leave the list.
  if (/[#\\]/.test(rest) || rest.includes('..') || /\s/.test(rest)) return null;
  return rest;
}

/**
 * One page of `GET Applications.json`: the Apps on it (of this account) and the next page's
 * path ({@link twilioNextListPath}), or null when the body is not a list.
 */
export function readTwilioApplicationPage(text: string, accountSid: string): { apps: InboundApplication[]; next: string | null } | null {
  const o = parseObject(text);
  const list = o?.['applications'];
  if (!o || !Array.isArray(list)) return null;
  const apps: InboundApplication[] = [];
  for (const item of list as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const app = applicationOf(item as Record<string, unknown>, accountSid);
    if (app) apps.push(app);
  }
  return { apps, next: twilioNextListPath(o['next_page_uri'], accountSid, 'Applications.json') };
}

/**
 * The number `e164` from a `GET IncomingPhoneNumbers.json?PhoneNumber=…` answer: its id, the
 * App it is on (null: none, `voice_application_sid` ''), and whether it is attached to a SIP
 * trunk (`trunk_sid` set: Twilio then routes its calls by the trunk, and setting its
 * `VoiceApplicationSid` would clear `trunk_sid`, taking it off the tenant's trunk, TW33). Null when the account lists
 * no such number of its own (a number listed under the account but naming another is not ours);
 * `undefined` when the body is not a number list at all.
 */
export function readTwilioNumberLookup(
  text: string,
  e164: string,
  accountSid: string,
): { numberSid: string; appId: string | null; onTrunk: boolean } | null | undefined {
  const o = parseObject(text);
  const list = o?.['incoming_phone_numbers'];
  if (!o || !Array.isArray(list)) return undefined;
  for (const item of list as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const n = item as Record<string, unknown>;
    if (str(n, 'phone_number') !== e164) continue;
    const owner = str(n, 'account_sid');
    if (owner !== '' && owner !== accountSid) continue;
    const numberSid = str(n, 'sid');
    if (!TWILIO_NUMBER_SID.test(numberSid)) return undefined;
    // Any trunk named at all counts: a number we cannot be sure is off a trunk is not linked.
    const trunk = n['trunk_sid'];
    const onTrunk = trunk !== null && trunk !== undefined && trunk !== '';
    const raw = n['voice_application_sid'];
    if (raw === null || raw === undefined || raw === '') return { numberSid, appId: null, onTrunk };
    // An App id not of Twilio's shape is unreadable, never read as none: Unlink would clear it.
    if (typeof raw !== 'string' || !TWILIO_APP_SID.test(raw)) return undefined;
    return { numberSid, appId: raw, onTrunk };
  }
  return null;
}
