/**
 * The rule editor's reads of the linked MagickVoice account (docs/integrations.md MV77–MV80): its
 * WhatsApp Business numbers and its templates, read live through the IntegrationTransport port with
 * the account's sealed key (`openKey`), so the browser never calls MagickVoice and never sees the key.
 * Served by `GET /proxy/agency/integrations/magickvoice/connections` and `…/templates`
 * (`api/routes/proxy-agency-integrations.routes.ts`).
 *
 *  - **Bounded:** at most {@link CATALOG_MAX_PAGES} pages of {@link CATALOG_PAGE_SIZE} per read (a
 *    page well under the adapter's 64 KiB cap), so a read is at most that many calls; an answer
 *    cut there says so (`truncated: true`), so the editor can tell the admin the list goes on.
 *  - **A minute's cache** per link and key version (`keyRef`), read and language
 *    ({@link CATALOG_CACHE_TTL_MS}), at most {@link CATALOG_CACHE_MAX} entries (the oldest dropped
 *    first): an editor that reopens asks MagickVoice once a minute at most. Before a hit is served
 *    the account's live link is read (`linkRef`, one indexed row, no key opened), so after a
 *    disconnect, a reconnect to another MagickVoice account or a Replace key the old answer is never
 *    served (MV80). Only a success is kept.
 *  - **Refusals** in the link routes' codes and words (MV9): no live link `404
 *    integration_not_found`; a link whose last check failed `422 integration_key_refused` (re-check
 *    it); a key that does not open here `503 integration_store_unavailable`; MagickVoice's refusal
 *    `422 integration_key_refused`, or `503 integration_unavailable` when a later try may cure it
 *    (`isRetryableCheckCode`), each with `reason` and `retryable`. MagickVoice's own message is
 *    never sent on.
 *  - **The automations** (MV140–MV143): the account's `external.event` automations, each with
 *    whether a rule can pick it (`active` only), the event names it declares and the variable names
 *    its sample payload declares, with the variable catalogue; and one by id, `not_found` refused as
 *    `404 integration_automation_not_found`. Each says what it was made for (`source`); the one read
 *    by id also says what it does and whether it can run now (`summary`, `automation-summary.ts`,
 *    MV167), which the list never asks MagickVoice for.
 *  - **A campaign's rules checked** (`checkRules`, MV168): each enabled rule that starts an
 *    automation, from the same one-automation reads, so at most a minute old.
 *  - **Refresh** (MV168): reads past the minute's cache, at most once every
 *    {@link CATALOG_REFRESH_EVERY_MS} for one automation (or the list); sooner, it is answered with
 *    what that refresh read, a refusal included, so a press never asks MagickVoice more often.
 *  - **The templates** are answered with each parameter's `variable` key and a label for people,
 *    whether a rule can send it (approved, every parameter text), and the variable catalogue
 *    (`automationVariableCatalogue`, MV64) so the editor maps from the server's own list.
 */
import type {
  AgencyCampaignAutomationCheck,
  AgencyIntegrationAutomation,
  AgencyIntegrationAutomationResponse,
  AgencyIntegrationAutomationsResponse,
  AgencyIntegrationConnection,
  AgencyIntegrationConnectionsResponse,
  AgencyIntegrationTemplate,
  AgencyIntegrationTemplateParameter,
  AgencyIntegrationTemplatesResponse,
} from '@magick-agency/contracts/api/agency/integrations';
import { AGENCY_AUTOMATION_EXTERNAL_ID_RE, AGENCY_AUTOMATION_LIMITS, AGENCY_AUTOMATION_VALUE_NAME_RE, type AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';
import { checkRule, forwardsAll, summarizeAutomation, type AutomationReading } from './automation-summary.js';
import { integrationCheckMessage, isRetryableCheckCode } from './integration-messages.js';
import {
  IntegrationTransportError,
  type IntegrationAutomation,
  type IntegrationConnection,
  type IntegrationPage,
  type IntegrationTemplate,
  type IntegrationTemplateParameter,
  type IntegrationTransport,
} from './integration-transport.js';
import { TtlCache } from '@magick-agency/db/utils/ttl-cache';
import { transportRefusal, type IntegrationRefusal, type OpenedIntegrationKey } from './integration-link-service.js';

export const CATALOG_PAGE_SIZE = 20;
export const CATALOG_MAX_PAGES = 10;
export const CATALOG_CACHE_TTL_MS = 60_000;
export const CATALOG_CACHE_MAX = 500;
/** The least time between two refreshes of one automation, or of the list (MV168). */
export const CATALOG_REFRESH_EVERY_MS = 10_000;
/** How many automations a campaign's check asks MagickVoice for at once (MV168); a campaign holds at most 20 rules. */
export const CATALOG_CHECKS_AT_ONCE = 5;

export type CatalogResult<T> = { ok: true; value: T } | { ok: false; refusal: IntegrationRefusal };

export interface IntegrationCatalogDeps {
  /** The live link's reference without opening its key (`IntegrationLinkService.linkRef`). */
  linkRef(actor: { tenantId: string; accountId: string }): Promise<{ kind: 'ok'; keyRef: string } | { kind: 'not_linked' } | { kind: 'link_failed' }>;
  openKey(actor: { tenantId: string; accountId: string }): Promise<OpenedIntegrationKey>;
  transport(): IntegrationTransport;
}

/** The most automations of one account the worker's starts may ask about in a minute (MV172). */
export const WAIT_READS_PER_MINUTE = 20;
/** How long an automation that could not be read is not asked about again: the first look it would have sped up. */
export const WAIT_READ_RETRY_MS = 15 * 60_000;

type Scope = { tenantId: string; accountId: string };
const waitKey = (scope: Scope, id: string): string => `${scope.tenantId}:${scope.accountId}:${id}`;

const LINK_FAILED: IntegrationRefusal = {
  code: 'integration_key_refused',
  message: 'The MagickVoice link is not working. Re-check it in Settings › Integrations, then try again.',
  retryable: false,
};
const NOT_LINKED: IntegrationRefusal = {
  code: 'integration_not_found',
  message: 'This account is not connected to MagickVoice. Connect it in Settings › Integrations.',
};
const KEY_UNREADABLE: IntegrationRefusal = {
  code: 'integration_store_unavailable',
  message: integrationCheckMessage('key_unreadable'),
  reason: 'key_unreadable',
  retryable: false,
};

/** A parameter's label for people: "Body {{1}}", "Header {{name}}", "Button 1 {{code}}", "Header image". */
export function parameterLabel(p: IntegrationTemplateParameter): string {
  const part = p.component === 'header' ? 'Header' : p.component === 'button' ? `Button ${(p.button_index ?? 0) + 1}` : 'Body';
  if (p.variable === null) return `${part} ${p.type}`;
  const placeholder = p.name ?? (p.position !== null ? String(p.position) : p.variable.split('.').pop()!);
  return `${part} {{${placeholder}}}`;
}

export function toWireTemplate(t: IntegrationTemplate): AgencyIntegrationTemplate {
  const media = t.parameters.some((p) => p.variable === null);
  const unsendable = t.status !== 'approved' ? 'not_approved' : media ? 'media_required' : null;
  return {
    id: t.id, name: t.name, language: t.language, category: t.category, status: t.status,
    sendable: unsendable === null, unsendable_reason: unsendable,
    parameters: t.parameters.map((p): AgencyIntegrationTemplateParameter => ({
      variable: p.variable, label: parameterLabel(p), component: p.component, type: p.type, example: p.example,
    })),
  };
}


function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The variable names an automation's sample payload declares (MV142). MagickVoice's v1 API defines
 * `sample_payload` as `{ variables?: Record<string, string>, data?: object } | null`, so the names
 * are the keys of its `variables` object. The fallback, a payload with no `variables` object read
 * by its own top-level keys whose value is a text, a number or a true/false (an object or a list is
 * the event's `data`, not a variable), is defensive: a payload of another shape still offers its
 * names rather than none. Only names a rule may use (`[A-Za-z0-9_]{1,64}`), at most 20 (MV28), in
 * the payload's order.
 */
export function sampleVariableKeys(sample: Record<string, unknown> | null): string[] {
  if (!isPlainRecord(sample)) return [];
  const nested = sample['variables'];
  const source = isPlainRecord(nested) ? nested : sample;
  const keys = Object.entries(source)
    .filter(([key, value]) => AGENCY_AUTOMATION_VALUE_NAME_RE.test(key)
      && (source === nested || ['string', 'number', 'boolean'].includes(typeof value)))
    .map(([key]) => key);
  return keys.slice(0, AGENCY_AUTOMATION_LIMITS.variables_per_action);
}

/** An automation as the picker needs it (MV141): only an `active` one can be picked. */
export function toWireAutomation(a: IntegrationAutomation): AgencyIntegrationAutomation {
  // An id the rules' schema would refuse (MV28's external id) cannot be picked, whatever its status.
  const reason = !AGENCY_AUTOMATION_EXTERNAL_ID_RE.test(a.id) ? 'invalid_id'
    : a.status === 'active' ? null : a.status === 'paused' ? 'paused' : a.status === 'draft' ? 'draft' : 'not_active';
  return {
    id: a.id, name: a.name, status: a.status, selectable: reason === null, unselectable_reason: reason,
    event_names: a.event_names ? [...a.event_names] : null,
    variable_keys: sampleVariableKeys(a.sample_payload),
    updated_at: a.updated_at,
    // MV166: null when MagickVoice does not say (an older one), or says a word this build does not know.
    source: a.source === 'agency_call' || a.source === 'custom' ? a.source : null,
  };
}

/** One automation as the cache keeps it: its wire form with the summary, and what only the checks read. */
interface ReadAutomation {
  automation: AgencyIntegrationAutomation;
  forwardsAll: boolean;
}

/** An enabled rule that starts an automation: what a campaign's checks are of (MV168). */
type StartingRule = AgencyAutomationRule & { action: { kind: 'run_automation' } };
const startsAutomation = (rule: AgencyAutomationRule): rule is StartingRule =>
  rule?.enabled === true && rule.action?.kind === 'run_automation' && typeof rule.action.automation_id === 'string';

const AUTOMATION_NOT_FOUND: IntegrationRefusal = {
  code: 'integration_automation_not_found',
  message: 'The MagickVoice account has no automation with this id. It may have been deleted there.',
};

export function toWireConnection(c: IntegrationConnection): AgencyIntegrationConnection {
  return { id: c.id, name: c.name, channel: c.channel, status: c.status, active: c.status === 'active', phone_number: c.phone_number };
}

/** MagickVoice's refusal in the link routes' codes and words (module note): the link service's one mapping. */
export const refusalOf = (err: unknown): IntegrationRefusal => transportRefusal(err);

/** Why a link's key cannot be used for a read, in the link routes' codes. */
const LINK_REFUSALS: Record<Exclude<OpenedIntegrationKey['kind'], 'key'>, IntegrationRefusal> = {
  not_linked: NOT_LINKED,
  link_failed: LINK_FAILED,
  key_unreadable: KEY_UNREADABLE,
};

/** A refusal met inside a cached read: thrown so nothing is kept (`TtlCache` never keeps an error). */
class Refused extends Error {
  constructor(readonly refusal: IntegrationRefusal) { super(refusal.code); }
}

/** `value` frozen to the bottom: a cached answer is shared by every caller, so none may change it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export class IntegrationCatalog {
  /** Single flight: callers asking for one key at once share its one read. */
  private readonly cache = new TtlCache<unknown>({ ttlMs: CATALOG_CACHE_TTL_MS, maxEntries: CATALOG_CACHE_MAX, name: 'integration-catalog' });

  /** The refreshes of the last {@link CATALOG_REFRESH_EVERY_MS} and what each answered, by the cache's key. */
  private readonly refreshes = new Map<string, { at: number; answer: Promise<CatalogResult<unknown>> }>();

  /** Whether each automation's last read had a wait step (MV172), at most {@link CATALOG_CACHE_MAX}, the oldest let go first. */
  private readonly waits = new Map<string, boolean>();
  /** {@link learnWait}'s reads of the last {@link WAIT_READ_RETRY_MS}: one per automation, whoever asks. */
  private readonly waitReads = new Map<string, { account: string; at: number; answer: Promise<boolean> }>();

  constructor(private readonly deps: IntegrationCatalogDeps, private readonly now: () => number = Date.now) {}

  /** The account's WhatsApp Business numbers. */
  connections(scope: Scope): Promise<CatalogResult<AgencyIntegrationConnectionsResponse>> {
    return this.cached(scope, 'connections', async (t, key) => {
      const all = await allPages((cursor) => t.listConnections(key, { channel: 'whatsapp', limit: CATALOG_PAGE_SIZE, ...(cursor ? { cursor } : {}) }));
      return { connections: all.items.map(toWireConnection), truncated: all.truncated };
    });
  }

  /** The account's templates (in `language`, when given), and the variable catalogue. */
  templates(scope: Scope, language?: string): Promise<CatalogResult<AgencyIntegrationTemplatesResponse>> {
    return this.cached(scope, `templates:${language ?? ''}`, async (t, key) => {
      const all = await allPages((cursor) => t.listTemplates(key, {
        ...(language ? { language } : {}), limit: CATALOG_PAGE_SIZE, ...(cursor ? { cursor } : {}),
      }));
      return { templates: all.items.map(toWireTemplate), truncated: all.truncated, variables: automationVariableCatalogue() };
    });
  }

  /** The account's `external.event` automations, and the variable catalogue (MV140). */
  automations(scope: Scope, opts: { refresh?: boolean } = {}): Promise<CatalogResult<AgencyIntegrationAutomationsResponse>> {
    return this.cached(scope, 'automations', async (t, key) => {
      const all = await allPages((cursor) => t.listAutomations(key, { limit: CATALOG_PAGE_SIZE, ...(cursor ? { cursor } : {}) }));
      return { automations: all.items.map(toWireAutomation), truncated: all.truncated, variables: automationVariableCatalogue() };
    }, opts);
  }

  /**
   * One automation by id (MV140): one MagickVoice does not have is `integration_automation_not_found`.
   * That answer is kept like a found one, for the cache's minute (MV143): the editor asks for a
   * missing id each time a page opens, and MagickVoice is asked once a minute at most. Any other
   * failure is never kept.
   */
  async automation(scope: Scope, id: string, opts: { refresh?: boolean } = {}): Promise<CatalogResult<AgencyIntegrationAutomationResponse>> {
    const result = await this.readAutomation(scope, id, opts);
    if (!result.ok) return result;
    return 'missing' in result.value ? { ok: false, refusal: AUTOMATION_NOT_FOUND } : { ok: true, value: { automation: result.value.automation } };
  }

  /**
   * A campaign's enabled rules that start an automation, checked in their order (MV168), each
   * automation read once however many rules start it. One that cannot be asked about is
   * `not_checked`, and once the link itself refuses, the rest are not asked: the same answer waits
   * for each. Never a refusal: the checks are a hint beside the campaign.
   */
  async checkRules(scope: Scope, rules: unknown): Promise<AgencyCampaignAutomationCheck[]> {
    const starting = Array.isArray(rules) ? (rules as AgencyAutomationRule[]).filter(startsAutomation) : [];
    const ids = [...new Set(starting.map((r) => r.action.automation_id))];
    const readings = new Map<string, AutomationReading>();
    let refused = false;
    for (let i = 0; i < ids.length && !refused; i += CATALOG_CHECKS_AT_ONCE) {
      await Promise.all(ids.slice(i, i + CATALOG_CHECKS_AT_ONCE).map(async (id) => {
        const result = await this.readAutomation(scope, id);
        if (!result.ok) refused = true;
        else if ('missing' in result.value) readings.set(id, { kind: 'missing' });
        else {
          const { automation, forwardsAll: forwards } = result.value;
          readings.set(id, { kind: 'read', name: automation.name, summary: automation.summary!, forwardsAll: forwards });
        }
      }));
    }
    return starting.map((rule) => checkRule(rule, readings.get(rule.action.automation_id) ?? { kind: 'unknown' }));
  }

  /**
   * Whether the automation has a wait step (MV172), as its last read here said; null when it has not
   * been read since the server started. Kept past the cache's minute, since the calls that start it
   * come at any time after somebody looked. Never asks MagickVoice.
   */
  hasWait(scope: Scope, id: string): boolean | null {
    return this.waits.get(waitKey(scope, id)) ?? null;
  }

  /**
   * {@link hasWait}, read once from MagickVoice when it is not known (MV172): whoever asks meanwhile
   * shares the read, a failed one is not made again for {@link WAIT_READ_RETRY_MS}, and an account
   * makes at most {@link WAIT_READS_PER_MINUTE}. False when it could not be learned. Never throws.
   */
  async learnWait(scope: Scope, id: string): Promise<boolean> {
    const known = this.hasWait(scope, id);
    if (known !== null) return known;
    const key = waitKey(scope, id);
    const now = this.now();
    for (const [k, { at }] of this.waitReads) if (now - at >= WAIT_READ_RETRY_MS) this.waitReads.delete(k);
    const asked = this.waitReads.get(key);
    if (asked) return asked.answer;
    const account = `${scope.tenantId}:${scope.accountId}`;
    const lately = [...this.waitReads.values()].filter((r) => r.account === account && now - r.at < 60_000).length;
    if (lately >= WAIT_READS_PER_MINUTE) return false;
    const answer = this.readAutomation(scope, id).then(() => this.hasWait(scope, id) ?? false, () => false);
    this.waitReads.set(key, { account, at: now, answer });
    return answer;
  }

  private noteWait(scope: Scope, id: string, waits: boolean): void {
    const key = waitKey(scope, id);
    this.waits.delete(key);
    if (this.waits.size >= CATALOG_CACHE_MAX) this.waits.delete(this.waits.keys().next().value!);
    this.waits.set(key, waits);
  }

  private readAutomation(scope: Scope, id: string, opts: { refresh?: boolean } = {}): Promise<CatalogResult<ReadAutomation | { missing: true }>> {
    return this.cached<ReadAutomation | { missing: true }>(scope, `automation:${id}`, async (t, key) => {
      try {
        const automation = (await t.getAutomation(key, id)).data;
        this.noteWait(scope, id, automation.steps?.some((s) => s.kind === 'wait') ?? false);
        return { automation: { ...toWireAutomation(automation), summary: summarizeAutomation(automation) }, forwardsAll: forwardsAll(automation) };
      } catch (err) {
        if (err instanceof IntegrationTransportError && err.code === 'not_found') {
          this.noteWait(scope, id, false);
          return { missing: true };
        }
        throw err;
      }
    }, opts);
  }

  /** Tests. */
  clear(): void {
    this.cache.clear();
    this.refreshes.clear();
    this.waits.clear();
    this.waitReads.clear();
  }

  private async cached<T>(
    scope: Scope, what: string, read: (t: IntegrationTransport, apiKey: string) => Promise<T>, opts: { refresh?: boolean } = {},
  ): Promise<CatalogResult<T>> {
    const ref = await this.deps.linkRef(scope);
    if (ref.kind !== 'ok') return { ok: false, refusal: LINK_REFUSALS[ref.kind] };
    // Keyed by the live link and its key version: after a disconnect, a reconnect or a Replace key
    // the old answer is never served (MV80).
    const cacheKey = `${scope.tenantId}:${scope.accountId}:${ref.keyRef}:${what}`;
    if (!opts.refresh) return this.load(scope, cacheKey, read);
    const now = this.now();
    for (const [key, { at }] of this.refreshes) if (now - at >= CATALOG_REFRESH_EVERY_MS) this.refreshes.delete(key);
    const last = this.refreshes.get(cacheKey);
    if (last) return last.answer as Promise<CatalogResult<T>>;
    this.cache.invalidate(cacheKey);
    const answer = this.load(scope, cacheKey, read);
    this.refreshes.set(cacheKey, { at: now, answer });
    return answer;
  }

  /** The kept answer under `cacheKey`, or a read of MagickVoice kept there. */
  private async load<T>(scope: Scope, cacheKey: string, read: (t: IntegrationTransport, apiKey: string) => Promise<T>): Promise<CatalogResult<T>> {
    try {
      const value = await this.cache.getOrLoad(cacheKey, async () => {
        const opened = await this.deps.openKey(scope);
        if (opened.kind !== 'key') throw new Refused(LINK_REFUSALS[opened.kind]);
        return deepFreeze(await read(this.deps.transport(), opened.apiKey));
      });
      return { ok: true, value: value as T };
    } catch (err) {
      return { ok: false, refusal: err instanceof Refused ? err.refusal : refusalOf(err) };
    }
  }
}

/**
 * Every page of a list, at most {@link CATALOG_MAX_PAGES}; `truncated` when MagickVoice had more
 * (MV80). A list that answers `has_more` (the automations, MV140) is read by it, so a page with more
 * and no cursor to them is cut there and says so; one that does not end on `has_more: false` reads
 * on by its cursor and ends at its last one. Only a `has_more` actually sent ends a read: a page that
 * leaves it out (the adapter leaves it absent, MV158) is read on by its `next_cursor`.
 */
async function allPages<T>(
  page: (cursor: string | null) => Promise<IntegrationPage<T> & { has_more?: boolean }>,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < CATALOG_MAX_PAGES; i++) {
    const p = await page(cursor);
    items.push(...p.data);
    if (p.has_more === false) return { items, truncated: false };
    if (p.next_cursor === null || p.next_cursor === cursor) return { items, truncated: p.has_more === true };
    cursor = p.next_cursor;
  }
  return { items, truncated: true };
}
