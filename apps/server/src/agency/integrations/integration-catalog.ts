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
 *    `404 integration_automation_not_found`.
 *  - **The templates** are answered with each parameter's `variable` key and a label for people,
 *    whether a rule can send it (approved, every parameter text), and the variable catalogue
 *    (`automationVariableCatalogue`, MV64) so the editor maps from the server's own list.
 */
import type {
  AgencyIntegrationAutomation,
  AgencyIntegrationAutomationResponse,
  AgencyIntegrationAutomationsResponse,
  AgencyIntegrationConnection,
  AgencyIntegrationConnectionsResponse,
  AgencyIntegrationTemplate,
  AgencyIntegrationTemplateParameter,
  AgencyIntegrationTemplatesResponse,
} from '@magick-agency/contracts/api/agency/integrations';
import { AGENCY_AUTOMATION_LIMITS } from '@magick-agency/contracts/agency';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';
import { integrationCheckMessage, isRetryableCheckCode } from './integration-messages.js';
import {
  IntegrationTransportError,
  type IntegrationAutomation,
  type IntegrationAutomationsPage,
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

export type CatalogResult<T> = { ok: true; value: T } | { ok: false; refusal: IntegrationRefusal };

export interface IntegrationCatalogDeps {
  /** The live link's reference without opening its key (`IntegrationLinkService.linkRef`). */
  linkRef(actor: { tenantId: string; accountId: string }): Promise<{ kind: 'ok'; keyRef: string } | { kind: 'not_linked' } | { kind: 'link_failed' }>;
  openKey(actor: { tenantId: string; accountId: string }): Promise<OpenedIntegrationKey>;
  transport(): IntegrationTransport;
}

type Scope = { tenantId: string; accountId: string };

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

/** An automation id a rule may name (MV28's external id): `[A-Za-z0-9_-]`, at most 128. */
export const AUTOMATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** A variable name a rule may give an automation (MV142): `[A-Za-z0-9_]`, at most 64. */
export const AUTOMATION_VARIABLE_NAME_RE = /^[A-Za-z0-9_]{1,64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The variable names an automation's sample payload declares (MV142): the keys of its `variables`
 * object when it has one, else its own top-level keys whose value is a text, a number or a
 * true/false (an object or a list is the event's `data`, not a variable). Only names a rule may
 * use (`[A-Za-z0-9_]{1,64}`), at most 20 (MV28), in the payload's order. Assumed from MagickVoice's
 * spec, which says only that `sample_payload` is an example of what the automation expects.
 */
export function sampleVariableKeys(sample: Record<string, unknown> | null): string[] {
  if (!isPlainRecord(sample)) return [];
  const nested = sample['variables'];
  const source = isPlainRecord(nested) ? nested : sample;
  const keys = Object.entries(source)
    .filter(([key, value]) => AUTOMATION_VARIABLE_NAME_RE.test(key)
      && (source === nested || ['string', 'number', 'boolean'].includes(typeof value)))
    .map(([key]) => key);
  return keys.slice(0, AGENCY_AUTOMATION_LIMITS.variables_per_action);
}

/** An automation as the picker needs it (MV141): only an `active` one can be picked. */
export function toWireAutomation(a: IntegrationAutomation): AgencyIntegrationAutomation {
  // An id the rules' schema would refuse (MV28's external id) cannot be picked, whatever its status.
  const reason = !AUTOMATION_ID_RE.test(a.id) ? 'invalid_id'
    : a.status === 'active' ? null : a.status === 'paused' ? 'paused' : a.status === 'draft' ? 'draft' : 'not_active';
  return {
    id: a.id, name: a.name, status: a.status, selectable: reason === null, unselectable_reason: reason,
    event_names: a.event_names ? [...a.event_names] : null,
    variable_keys: sampleVariableKeys(a.sample_payload),
    updated_at: a.updated_at,
  };
}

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

  constructor(private readonly deps: IntegrationCatalogDeps) {}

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
  automations(scope: Scope): Promise<CatalogResult<AgencyIntegrationAutomationsResponse>> {
    return this.cached(scope, 'automations', async (t, key) => {
      const all = await allAutomationPages((cursor) => t.listAutomations(key, { limit: CATALOG_PAGE_SIZE, ...(cursor ? { cursor } : {}) }));
      return { automations: all.items.map(toWireAutomation), truncated: all.truncated, variables: automationVariableCatalogue() };
    });
  }

  /**
   * One automation by id (MV140): one MagickVoice does not have is `integration_automation_not_found`.
   * That answer is kept like a found one, for the cache's minute (MV143): the editor asks for a
   * missing id each time a page opens, and MagickVoice is asked once a minute at most. Any other
   * failure is never kept.
   */
  async automation(scope: Scope, id: string): Promise<CatalogResult<AgencyIntegrationAutomationResponse>> {
    const result = await this.cached<AgencyIntegrationAutomationResponse | { missing: true }>(scope, `automation:${id}`, async (t, key) => {
      try {
        return { automation: toWireAutomation((await t.getAutomation(key, id)).data) };
      } catch (err) {
        if (err instanceof IntegrationTransportError && err.code === 'not_found') return { missing: true };
        throw err;
      }
    });
    if (!result.ok) return result;
    return 'missing' in result.value ? { ok: false, refusal: AUTOMATION_NOT_FOUND } : { ok: true, value: result.value };
  }

  /** Tests. */
  clear(): void {
    this.cache.clear();
  }

  private async cached<T>(scope: Scope, what: string, read: (t: IntegrationTransport, apiKey: string) => Promise<T>): Promise<CatalogResult<T>> {
    const ref = await this.deps.linkRef(scope);
    if (ref.kind !== 'ok') return { ok: false, refusal: LINK_REFUSALS[ref.kind] };
    // Keyed by the live link and its key version: after a disconnect, a reconnect or a Replace key
    // the old answer is never served (MV80).
    const cacheKey = `${scope.tenantId}:${scope.accountId}:${ref.keyRef}:${what}`;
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

/** Every page of a list, at most {@link CATALOG_MAX_PAGES}; `truncated` when MagickVoice had more (MV80). */
async function allPages<T>(page: (cursor: string | null) => Promise<IntegrationPage<T>>): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < CATALOG_MAX_PAGES; i++) {
    const p = await page(cursor);
    items.push(...p.data);
    if (p.next_cursor === null || p.next_cursor === cursor) return { items, truncated: false };
    cursor = p.next_cursor;
  }
  return { items, truncated: true };
}

/**
 * Every page of the automations, at most {@link CATALOG_MAX_PAGES} (MV80): `has_more` as MagickVoice
 * answers it, so a page with more and no cursor to them is cut there and says so.
 */
async function allAutomationPages(
  page: (cursor: string | null) => Promise<IntegrationAutomationsPage>,
): Promise<{ items: IntegrationAutomation[]; truncated: boolean }> {
  const items: IntegrationAutomation[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < CATALOG_MAX_PAGES; i++) {
    const p = await page(cursor);
    items.push(...p.data);
    if (!p.has_more) return { items, truncated: false };
    if (p.next_cursor === null || p.next_cursor === cursor) return { items, truncated: true };
    cursor = p.next_cursor;
  }
  return { items, truncated: true };
}
