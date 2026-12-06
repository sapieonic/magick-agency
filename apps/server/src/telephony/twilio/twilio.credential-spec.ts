// Twilio's tenant credential (docs/twilio.md §2.2, TW4, TW6, TW15): the Account SID (public, the
// account reference) and the Auth Token (sealed). The Auth Token, not an API key: Twilio signs
// its webhooks with it, so a credential that could not check a signature could not be used.
// Listed in `../credentials/credential-specs.ts`.
//
// Every request goes to the constant `TWILIO_API_BASE` (TW5) with redirects refused and a
// timeout. The Accounts fetch answers with the account's `auth_token` in its body: only its
// `status` is read, and the body is never logged or kept.
import { z } from 'zod';
import { plivoNumberToE164 } from '@magick-agency/domain/plivo-number';
import type { TelephonyNumberSyncSkipReason } from '@magick-agency/contracts/api/platform/super-admin-telephony-credentials';
import type { CarrierNumber, CredentialSpec, FetchLike } from '../credentials/credential-specs.js';
import { TWILIO_ACCOUNT_SID, TWILIO_API_BASE, twilioAccountPath } from './twilio-ids.js';

export { TWILIO_API_BASE } from './twilio-ids.js';

const CHECK_TIMEOUT_MS = 10_000;
/** Numbers asked for per page. */
export const TWILIO_NUMBERS_PAGE_SIZE = 100;
/** Pages one sync reads at most (1,000 numbers): an account with more is refused, not half-synced. */
export const TWILIO_NUMBERS_MAX_PAGES = 10;
/** The Auth Token's shape (32 lower-case hex characters). */
export const TWILIO_AUTH_TOKEN = /^[0-9a-f]{32}$/;

function twilioAuth(publicConfig: Record<string, string>, secret: Record<string, string>) {
  const accountSid = publicConfig['account_sid']!;
  return {
    accountSid,
    headers: {
      Authorization: `Basic ${Buffer.from(`${accountSid}:${secret['auth_token']!}`).toString('base64')}`,
      Accept: 'application/json',
    },
  };
}

/**
 * The full URL of the next page of one of `accountSid`'s lists, read from a page's
 * `next_page_uri`, or null when it may not be followed. Followed only when it is a path (no
 * scheme, no host: `//host` is refused too) that resolves on `TWILIO_API_BASE` to exactly this
 * account's `resource` list (`/2010-04-01/Accounts/{accountSid}/{resource}`), with no fragment;
 * its query (the page token) is kept. Anything else (another account, another resource, another
 * host) cannot steer the credential to another URL. The host is always the constant.
 */
export function twilioNextPageUrl(nextPageUri: unknown, accountSid: string, resource: string): string | null {
  if (typeof nextPageUri !== 'string' || !nextPageUri.startsWith('/') || nextPageUri.startsWith('//')) return null;
  if (!TWILIO_ACCOUNT_SID.test(accountSid)) return null;
  let url: URL;
  try {
    url = new URL(nextPageUri, TWILIO_API_BASE);
  } catch {
    return null;
  }
  if (url.origin !== TWILIO_API_BASE || url.hash !== '' || nextPageUri.includes('#')) return null;
  if (url.pathname !== `${twilioAccountPath(accountSid)}/${resource}`) return null;
  return `${TWILIO_API_BASE}${url.pathname}${url.search}`;
}

const unreachableReason = (err: unknown): string => {
  const name = err instanceof Error ? err.name : 'Error';
  if (name === 'SyntaxError') return 'Twilio sent an unreadable answer';
  return name === 'TimeoutError' ? 'Twilio did not answer in time' : 'Twilio could not be reached';
};

export const twilioSpec: CredentialSpec = {
  provider: 'twilio',
  displayName: 'Twilio',
  fields: [
    { key: 'account_sid', label: 'Account SID', secret: false, help: 'Twilio console → Account info. Starts with AC. A subaccount’s SID works too; its calls a second are counted with its main account’s.' },
    { key: 'auth_token', label: 'Auth Token', secret: true, help: 'Twilio console → Account info. Write-only: it is never shown again.' },
  ],
  publicSchema: z.object({
    account_sid: z.string().trim().regex(TWILIO_ACCOUNT_SID, 'Expected a Twilio Account SID: AC followed by 32 characters, each 0–9 or a–f'),
  }).strict(),
  secretSchema: z.object({
    auth_token: z.string().trim().regex(TWILIO_AUTH_TOKEN, 'Expected a Twilio Auth Token: 32 characters, each 0–9 or a–f'),
  }).strict(),
  accountRef: (p) => p['account_sid']!,
  hintSource: (s) => s['auth_token']!,

  /**
   * `GET /2010-04-01/Accounts/{sid}.json`. 2xx with `status: "active"` is `ok`; 2xx with
   * `suspended` or `closed`, and 401, 403 and 404, are `rejected`; anything else is `unreachable`.
   */
  async check(publicConfig, secret, ctx = {}) {
    const fetchImpl = ctx.fetch ?? (fetch as FetchLike);
    const { accountSid, headers } = twilioAuth(publicConfig, secret);
    if (!TWILIO_ACCOUNT_SID.test(accountSid)) return { result: 'rejected', reason: 'Not a Twilio Account SID' };
    try {
      const res = await fetchImpl(`${TWILIO_API_BASE}${twilioAccountPath(accountSid)}.json`, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) {
        return { result: 'rejected', reason: `Twilio refused the credential (HTTP ${res.status})` };
      }
      if (res.status === 404) return { result: 'rejected', reason: 'Twilio has no account with this Account SID (HTTP 404)' };
      if (res.status < 200 || res.status >= 300) return { result: 'unreachable', reason: `Twilio answered HTTP ${res.status}` };
      if (!res.json) return { result: 'unreachable', reason: 'Twilio sent no account' };
      // The body holds the account's auth_token: read `status` and drop the rest.
      const body: unknown = await res.json();
      const status = body && typeof body === 'object' ? (body as { status?: unknown }).status : undefined;
      if (status === 'active') return { result: 'ok' };
      if (status === 'suspended' || status === 'closed') {
        return { result: 'rejected', reason: `The Twilio account is ${status}` };
      }
      return { result: 'unreachable', reason: 'Twilio sent an account with no readable status' };
    } catch (err) {
      return { result: 'unreachable', reason: unreachableReason(err) };
    }
  },

  /**
   * `GET …/IncomingPhoneNumbers.json?PageSize=100`, then each `next_page_uri` that is this
   * account's own list ({@link twilioNextPageUrl}; anything else ends the sync `unreachable`), at
   * most `TWILIO_NUMBERS_MAX_PAGES` pages (else `too_many`). A number is kept when its
   * `account_sid` is the credential's (else `other_account`) and `capabilities.voice` is true
   * (else `not_voice`), normalised to E.164 (else `invalid_number`). The label is `friendly_name`.
   * Verified caller IDs are not in this list and are never synced (TW17).
   */
  async listNumbers(publicConfig, secret, ctx = {}) {
    const fetchImpl = ctx.fetch ?? (fetch as FetchLike);
    const { accountSid, headers } = twilioAuth(publicConfig, secret);
    if (!TWILIO_ACCOUNT_SID.test(accountSid)) return { result: 'rejected', reason: 'Not a Twilio Account SID' };
    const numbers: CarrierNumber[] = [];
    const skipped: Array<{ number: string; reason: TelephonyNumberSyncSkipReason }> = [];
    let listed = 0;
    let url: string = `${TWILIO_API_BASE}${twilioAccountPath(accountSid)}/IncomingPhoneNumbers.json?PageSize=${TWILIO_NUMBERS_PAGE_SIZE}`;
    for (let page = 0; page < TWILIO_NUMBERS_MAX_PAGES; page++) {
      let body: unknown;
      try {
        const res = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
        if (res.status === 401 || res.status === 403) {
          return { result: 'rejected', reason: `Twilio refused the credential (HTTP ${res.status})` };
        }
        if (res.status < 200 || res.status >= 300) return { result: 'unreachable', reason: `Twilio answered HTTP ${res.status}` };
        if (!res.json) return { result: 'unreachable', reason: 'Twilio sent no number list' };
        body = await res.json();
      } catch (err) {
        return { result: 'unreachable', reason: unreachableReason(err) };
      }
      const items = (body as { incoming_phone_numbers?: unknown } | null)?.incoming_phone_numbers;
      if (!Array.isArray(items)) return { result: 'unreachable', reason: 'Twilio sent an unreadable number list' };
      for (const item of items as Array<Record<string, unknown> | null>) {
        listed++;
        const rawNumber = typeof item?.['phone_number'] === 'string' ? item['phone_number'].slice(0, 32) : '';
        if (item?.['account_sid'] !== accountSid) {
          skipped.push({ number: rawNumber, reason: 'other_account' });
          continue;
        }
        const capabilities = item?.['capabilities'];
        if (!capabilities || typeof capabilities !== 'object' || (capabilities as { voice?: unknown }).voice !== true) {
          skipped.push({ number: rawNumber, reason: 'not_voice' });
          continue;
        }
        const e164 = plivoNumberToE164(rawNumber);
        if (!e164) {
          skipped.push({ number: rawNumber, reason: 'invalid_number' });
          continue;
        }
        const label = typeof item?.['friendly_name'] === 'string' ? item['friendly_name'].trim().slice(0, 255) : '';
        numbers.push({ phone_number: e164, label: label || null });
      }
      const next = (body as { next_page_uri?: unknown }).next_page_uri;
      if (next === null || next === undefined || next === '') return { result: 'ok', listed, numbers, skipped };
      const nextUrl = twilioNextPageUrl(next, accountSid, 'IncomingPhoneNumbers.json');
      if (!nextUrl) return { result: 'unreachable', reason: 'Twilio sent a next page that is not this account’s number list' };
      url = nextUrl;
    }
    return {
      result: 'too_many',
      reason: `The account lists more than ${TWILIO_NUMBERS_MAX_PAGES * TWILIO_NUMBERS_PAGE_SIZE} numbers, more than one sync reads`,
    };
  },

  /** The service's own Account SID, when it is configured (TW6, CR3). */
  reservedAccountRefs: (telephony) => {
    const sid = telephony.twilio?.accountSid ?? '';
    return sid ? [sid] : [];
  },
};
