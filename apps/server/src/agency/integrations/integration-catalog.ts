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
 *  - **The templates** are answered with each parameter's `variable` key and a label for people,
 *    whether a rule can send it (approved, every parameter text), and the variable catalogue
 *    (`automationVariableCatalogue`, MV64) so the editor maps from the server's own list.
 */
import type {
  AgencyIntegrationConnection,
  AgencyIntegrationConnectionsResponse,
  AgencyIntegrationTemplate,
  AgencyIntegrationTemplateParameter,
  AgencyIntegrationTemplatesResponse,
} from '@magick-agency/contracts/api/agency/integrations';
import { automationVariableCatalogue } from '@magick-agency/domain/automation-rules';
import { integrationCheckMessage, isRetryableCheckCode } from './integration-messages.js';
import {
  IntegrationTransportError,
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
