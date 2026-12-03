/**
 * Twilio's inbound client (docs/twilio.md §2.10, TW19, TW20): `InboundCarrierApi` on a tenant's
 * Twilio account, for the carrier-neutral inbound operator service
 * (`../credentials/inbound-service.ts`), built by the inbound registry
 * (`../inbound/inbound-carriers.ts`). One TwiML App per credential; a number pointed at it by its
 * `VoiceApplicationSid` (its own `VoiceUrl` never touched). Shapes: `twilio-inbound.wire.ts`.
 *
 * Every request goes through the account's adapter (`TwilioAdapter.request`): the fixed host
 * (TW5), HTTP Basic with the credential's pair, redirects refused, the request timeout. Every
 * failure is a {@link TwilioApiError}: `auth_rejected` (401, 403), `unreachable` (no answer:
 * network, timeout; 429, 5xx), `refused` (any other answer, an unreadable 2xx, an id or number
 * refused before sending). A 404 an operation reads as "gone" is an answer. Nothing is retried.
 *
 * Tenant accounts only (TW21): the service's own Twilio account has no credential row to hold
 * inbound state, so the registry never builds this on it.
 */
import { createChildLogger } from '@magick-agency/observability';
import type { AppConfig } from '../../config/index.js';
import type { ResolvedCredential } from '../credentials/credential-service.js';
import type { InboundApplication, InboundCarrierApi } from '../inbound/inbound-carrier-api.js';
import type { InboundUrls } from '../inbound/inbound-urls.js';
import { createTwilioAdapter, readTwilioError, TwilioApiError, type TwilioAdapter } from './twilio.adapter.js';
import {
  readTwilioApplication,
  readTwilioApplicationPage,
  readTwilioNumberLookup,
  TWILIO_APP_SID,
  TWILIO_APPLICATIONS_MAX_PAGES,
  twilioApplicationsByNamePath,
  twilioCreateApplicationForm,
  twilioNumberAppForm,
  twilioNumberLookupPath,
  twilioUpdateApplicationForm,
} from './twilio-inbound.wire.js';

const log = createChildLogger({ component: 'twilio-inbound-api' });

const E164 = /^\+[1-9]\d{6,14}$/;

/** The most linked numbers one health check looks up for a SIP trunk (one request each). */
export const TWILIO_TRUNK_CHECK_MAX = 25;

/** The failure an HTTP status means (2xx and the 404 an operation reads itself are the caller's). */
export function twilioInboundStatusFailure(operation: string, status: number, text: string): TwilioApiError {
  const { code, message } = readTwilioError(text);
  const detail = `Twilio answered HTTP ${status}${code !== null ? ` (code ${code})` : ''}${message ? `: ${message}` : ''}`;
  if (status === 401 || status === 403) return new TwilioApiError('auth_rejected', operation, status, detail, code);
  if (status === 429 || status >= 500) return new TwilioApiError('unreachable', operation, status, detail, code);
  return new TwilioApiError('refused', operation, status, detail, code);
}

const ok = (status: number): boolean => status >= 200 && status < 300;

export class TwilioInboundApi implements InboundCarrierApi {
  constructor(private readonly adapter: TwilioAdapter) {}

  /** One request; any failure before an answer (network, timeout) is `unreachable`. */
  private async send(method: 'GET' | 'POST' | 'DELETE', path: string, operation: string, form?: URLSearchParams): Promise<{ status: number; text: string }> {
    try {
      return await this.adapter.request(method, path, operation, form);
    } catch (err) {
      if (err instanceof TwilioApiError) throw err;
      log.warn({ err, operation }, 'Twilio inbound request failed before an answer');
      throw new TwilioApiError('unreachable', operation, null, 'Twilio could not be reached');
    }
  }

  private appPath(appId: string, operation: string): string {
    if (!TWILIO_APP_SID.test(appId ?? '')) throw new TwilioApiError('refused', operation, null, 'malformed application id');
    return `Applications/${appId}.json`;
  }

  async createInboundApplication(appName: string, urls: InboundUrls, token: string): Promise<string> {
    const op = 'Twilio create application';
    const { status, text } = await this.send('POST', 'Applications.json', op, twilioCreateApplicationForm(appName, urls, token));
    if (!ok(status)) throw twilioInboundStatusFailure(op, status, text);
    const app = readTwilioApplication(text, this.adapter.accountSid);
    if (!app) throw new TwilioApiError('refused', op, status, 'Twilio created an application without a readable sid');
    return app.appId;
  }

  async getInboundApplication(appId: string): Promise<InboundApplication | null> {
    const op = 'Twilio get application';
    const { status, text } = await this.send('GET', this.appPath(appId, op), op);
    if (status === 404) return null;
    if (!ok(status)) throw twilioInboundStatusFailure(op, status, text);
    const app = readTwilioApplication(text, this.adapter.accountSid);
    if (!app) throw new TwilioApiError('refused', op, status, 'Twilio sent an unreadable application');
    return app;
  }

  async updateInboundApplication(appId: string, urls: InboundUrls, token: string): Promise<'updated' | 'not_found'> {
    const op = 'Twilio update application';
    const { status, text } = await this.send('POST', this.appPath(appId, op), op, twilioUpdateApplicationForm(urls, token));
    if (status === 404) return 'not_found';
    if (!ok(status)) throw twilioInboundStatusFailure(op, status, text);
    return 'updated';
  }

  async deleteInboundApplication(appId: string): Promise<'deleted' | 'not_found'> {
    const op = 'Twilio delete application';
    const { status, text } = await this.send('DELETE', this.appPath(appId, op), op);
    if (status === 404) return 'not_found';
    if (!ok(status)) throw twilioInboundStatusFailure(op, status, text);
    return 'deleted';
  }

  /**
   * The ids of the account's Apps named exactly `appName`, page by page; the next page only from
   * `next_page_uri` when it is this account's own list path. Bounded by
   * {@link TWILIO_APPLICATIONS_MAX_PAGES} (logged past it).
   */
  async findInboundApplications(appName: string): Promise<string[]> {
    const op = 'Twilio list applications';
    const found: string[] = [];
    let path: string | null = twilioApplicationsByNamePath(appName);
    for (let page = 0; page < TWILIO_APPLICATIONS_MAX_PAGES && path; page++) {
      const { status, text } = await this.send('GET', path, op);
      if (!ok(status)) throw twilioInboundStatusFailure(op, status, text);
      const read = readTwilioApplicationPage(text, this.adapter.accountSid);
      if (!read) throw new TwilioApiError('refused', op, status, 'Twilio sent an unreadable application list');
      for (const app of read.apps) if (app.appName === appName) found.push(app.appId);
      path = read.next;
    }
    if (path) log.warn({ operation: op, pages: TWILIO_APPLICATIONS_MAX_PAGES }, 'Twilio application list longer than the pages read — an App by this name past them is not found');
    return found;
  }

  /** The number's id, App and trunk, or null when the account has no such number of its own. */
  private async lookUpNumber(e164: string, operation: string): Promise<{ numberSid: string; appId: string | null; onTrunk: boolean } | null> {
    if (!E164.test(e164 ?? '')) throw new TwilioApiError('refused', operation, null, 'malformed phone number');
    const { status, text } = await this.send('GET', twilioNumberLookupPath(e164), operation);
    if (status === 404) return null;
    if (!ok(status)) throw twilioInboundStatusFailure(operation, status, text);
    const found = readTwilioNumberLookup(text, e164, this.adapter.accountSid);
    if (found === undefined) throw new TwilioApiError('refused', operation, status, 'Twilio sent an unreadable number');
    return found;
  }

  async getNumberApp(e164: string): Promise<{ appId: string | null; onTrunk: boolean } | null> {
    const found = await this.lookUpNumber(e164, 'Twilio get number');
    return found ? { appId: found.appId, onTrunk: found.onTrunk } : null;
  }

  /**
   * Of `e164s`, those attached to a SIP trunk on the account (TW33: Twilio routes their calls to
   * the trunk, not to their App, and setting the App would take them off it), looked up one by one, the
   * first {@link TWILIO_TRUNK_CHECK_MAX} only (logged past it). A number the account no longer has
   * is not listed. Throws on the first failure, as every lookup does.
   */
  async findNumbersOnTrunk(e164s: readonly string[]): Promise<string[]> {
    const op = 'Twilio get number';
    if (e164s.length > TWILIO_TRUNK_CHECK_MAX) {
      log.warn({ operation: op, numbers: e164s.length, checked: TWILIO_TRUNK_CHECK_MAX }, 'More linked numbers than the trunk check reads — the rest are not checked');
    }
    const out: string[] = [];
    for (const e164 of e164s.slice(0, TWILIO_TRUNK_CHECK_MAX)) {
      if ((await this.lookUpNumber(e164, op))?.onTrunk) out.push(e164);
    }
    return out;
  }

  /**
   * Point the number at `appId` (null: none), by its own id. Never on a number attached to a SIP
   * trunk (`on_trunk`, nothing sent): Twilio clears a number's `TrunkSid` when its
   * `VoiceApplicationSid` is set, so the write would silently take the tenant's number off its
   * trunk. That number is on no App already (attaching it to the trunk cleared it), so clearing one
   * is not sent either.
   */
  async setNumberApp(e164: string, appId: string | null): Promise<'updated' | 'not_found' | 'on_trunk'> {
    const op = 'Twilio update number';
    if (appId !== null && !TWILIO_APP_SID.test(appId)) throw new TwilioApiError('refused', op, null, 'malformed application id');
    const found = await this.lookUpNumber(e164, op);
    if (!found) return 'not_found';
    if (found.onTrunk) {
      log.warn({ operation: op }, 'Number attached to a SIP trunk: its App is not set, so it stays on the trunk');
      return 'on_trunk';
    }
    const { status, text } = await this.send('POST', `IncomingPhoneNumbers/${found.numberSid}.json`, op, twilioNumberAppForm(appId));
    if (status === 404) return 'not_found';
    if (!ok(status)) throw twilioInboundStatusFailure(op, status, text);
    return 'updated';
  }
}

/** The inbound client on a tenant's Twilio credential (the registry's `client`). */
export function createTwilioInboundApi(credential: ResolvedCredential, config: AppConfig): TwilioInboundApi {
  return new TwilioInboundApi(createTwilioAdapter(credential, config));
}
