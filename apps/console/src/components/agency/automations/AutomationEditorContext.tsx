import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { useTenant } from '../../../contexts/TenantContext';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import {
  getIntegrationAutomations,
  getIntegrationConnections,
  getIntegrationLink,
  getIntegrationTemplates,
  integrationReadMessage,
} from '../../../api/integrations';
import type {
  AgencyIntegrationAutomationsResponse,
  AgencyIntegrationConnection,
  AgencyIntegrationTemplatesResponse,
} from '../../../types/integrations';
import { AUTOMATIONS_FLAG } from '../../../utils/integrations/automationsFlag';
import { hasPermission } from '../../../utils/permissions';
import type { ConfigCheckOptions } from '../../../utils/agency/config/configValidate';

/**
 * Whether the rule editor is shown, and what it reads (`docs/integrations.md` MV85, MV94).
 *
 *  - `off`: `agency_automations_enabled` is off (or the reader cannot edit): nothing is shown and
 *    the rules are neither checked nor sent (MV93).
 *  - `checking`: the account's link is being read.
 *  - `unknown`: the link could not be read; a line says so, with Try again.
 *  - `not_linked`: no MagickVoice link: a line points to Settings › Integrations, linked for those
 *    who may connect (`agency.integrations.manage`).
 *  - `ready`: the flag on and a link made (connected, or one whose last check failed, whose reads
 *    then say so in the server's words): the editor is shown, and the rules are checked and sent.
 */
export type AutomationGate =
  | { state: 'off' }
  | { state: 'checking' }
  | { state: 'unknown'; message: string; retry: () => void }
  | { state: 'not_linked'; canLink: boolean }
  | { state: 'ready' };

/** One of the editor's reads, made the first time an editor on screen asks for it. */
export interface EditorRead<T> {
  status: 'idle' | 'loading' | 'ready' | 'error';
  data: T | null;
  /** The server's words for a refusal (MV80). */
  message: string | null;
  /** The server read its 10 pages of 20 and stopped: the list is cut there (MV80). */
  truncated: boolean;
  retry: () => void;
}

export interface AutomationEditorValue {
  gate: AutomationGate;
  /** The WhatsApp numbers of the linked account (MV78). */
  connections: EditorRead<AgencyIntegrationConnection[]>;
  /** Its templates and the variable catalogue (MV79). */
  templates: EditorRead<AgencyIntegrationTemplatesResponse>;
  /** Ask for both reads; the first editor on screen does, and later calls do nothing. */
  load: () => void;
  /**
   * The linked account's automations and the variable catalogue (MV140): read when the first
   * "run automation" editor on screen asks (`loadAutomations`), apart from the WhatsApp reads.
   */
  automations: EditorRead<AgencyIntegrationAutomationsResponse>;
  loadAutomations: () => void;
  /** Read the list again past the server's cache ("Refresh", MV168); the last list stays until it answers. */
  refreshAutomations: () => void;
  /** An automation's name by its id, once the list was read; null when it is not listed (yet). */
  automationName: (id: string) => string | null;
  /**
   * The roster's columns, for a `contact.*` value: the campaign's when known, else null (a
   * template has no roster, and a column is typed).
   */
  columns: readonly string[] | null;
  /** The column the campaign reads the customer's name from, when known (MV166). */
  nameColumn: string | null;
  /** The editor is on screen (the flag on and a link): the rules are checked as typed (MV93). */
  shown: boolean;
  /** The rules are listed (the flag on, linked or not): a save sends them whole (MV93). */
  listed: boolean;
  /**
   * What is wrong with a rule's automation now, in the server's words, or null (MV180): given by
   * campaign Settings alone, since a new campaign or a template has nothing checked yet.
   */
  attention?: (rule: AgencyAutomationRule) => string | null;
  /** What a page checks its form with: the rules where the editor is shown, against the templates read. */
  checks: ConfigCheckOptions;
}

export const AutomationEditorContext = createContext<AutomationEditorValue | null>(null);

/** The editor's state where a page provides it; null on a page that does not (no editor). */
export function useAutomationEditorContext(): AutomationEditorValue | null {
  return useContext(AutomationEditorContext);
}

/** Whether the editor is on screen: what a page checks and sends the rules by (MV93). */
export function automationEditorShown(value: AutomationEditorValue | null): boolean {
  return value?.shown ?? false;
}

/**
 * Whether the rules are listed on the page: the editor, or the read-only lines and "Other
 * automation rules" with their Remove (the gate anything but `off` or `checking`). Then a save
 * sends `automation_rules` whole (MV93, amended 2026-11-29): the list came from the server's read,
 * and rules are writable with the flag and the link in any state (MV40), so a rule removed while
 * the account is not linked stays removed. They are checked as typed only where the editor is shown.
 */
export function automationRulesListed(value: AutomationEditorValue | null): boolean {
  return value?.listed ?? false;
}

/** {@link automationRulesListed} from the gate alone. */
function listedBy(gate: AutomationGate): boolean {
  return gate.state !== 'off' && gate.state !== 'checking';
}

/**
 * One of the editor's reads on web-ui's `useAsyncResource`: idle until `enabled`, then loading,
 * ready with what the server answered (`pick`), or refused in the server's words (MV80).
 */
function useEditorRead<R extends object, D>(read: () => Promise<R>, pick: (answer: R) => D, enabled: boolean): EditorRead<D> {
  const fetcher = useCallback(async (): Promise<R | null> => {
    try {
      return await read();
    } catch (err) {
      throw new Error(integrationReadMessage(err));
    }
  }, [read]);
  const resource = useAsyncResource<R | null>(fetcher, { initialData: null, enabled });
  const { data, loading, error, reload } = resource;
  const pickRef = useRef(pick);
  pickRef.current = pick;
  return useMemo<EditorRead<D>>(() => ({
    status: !enabled ? 'idle' : loading ? 'loading' : error ? 'error' : 'ready',
    data: !enabled || error || data === null ? null : pickRef.current(data),
    message: enabled ? error : null,
    truncated: enabled && !loading && !error && data !== null && 'truncated' in data && data.truncated === true,
    retry: () => { void reload(); },
  }), [enabled, loading, error, data, reload]);
}

/**
 * The editor's state for a page that holds campaign rules (New campaign, campaign Settings, an
 * account template's editor), given to its steps through {@link AutomationEditorContext}. `enabled`:
 * the reader may edit the campaign (`agency.campaigns.write`, the reads' own floor, MV77); off, the
 * gate is `off` and nothing is read. The flag is the console's flag reading; the link is
 * `GET /proxy/agency/integrations/magickvoice`, read once; the connections and the templates are
 * read from the server only (the browser never calls MagickVoice, MV77), when an editor first asks.
 */
export function useAutomationEditor({
  enabled = true,
  columns = null,
  nameColumn = null,
  attention,
}: {
  enabled?: boolean;
  columns?: readonly string[] | null;
  nameColumn?: string | null;
  attention?: AutomationEditorValue['attention'];
} = {}): AutomationEditorValue {
  const { tenantId, accountId, role } = useTenant();
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const on = enabled && flagOn;
  const canLink = hasPermission(role, 'agency.integrations.manage');
  const tenant = tenantId ?? undefined;
  const account = accountId ?? undefined;

  const readLink = useCallback(() => getIntegrationLink(tenant, account), [tenant, account]);
  const link = useEditorRead(readLink, (res) => res.link ?? null, on);
  const gate = useMemo<AutomationGate>(() => {
    if (!on) return { state: 'off' };
    if (link.status === 'loading' || link.status === 'idle') return { state: 'checking' };
    if (link.status === 'error') return { state: 'unknown', message: link.message ?? '', retry: link.retry };
    return link.data === null ? { state: 'not_linked', canLink } : { state: 'ready' };
  }, [on, link, canLink]);
  const ready = gate.state === 'ready';

  /*
    The lists are read the first time an editor on screen asks (`load`), and a scope or gate
    change forgets that ask: the next editor asks again. Reset while rendering, not in an effect:
    an editor mounting in the same commit asks in its own effect, which runs before this hook's.
  */
  const [asked, setAsked] = useState(false);
  const [askedAutomations, setAskedAutomations] = useState(false);
  const scopeKey = `${ready}|${tenant ?? ''}|${account ?? ''}`;
  const [seenScope, setSeenScope] = useState(scopeKey);
  if (seenScope !== scopeKey) {
    setSeenScope(scopeKey);
    setAsked(false);
    setAskedAutomations(false);
  }
  const readConnections = useCallback(() => getIntegrationConnections(tenant, account), [tenant, account]);
  const readTemplates = useCallback(() => getIntegrationTemplates(tenant, account), [tenant, account]);
  const connections = useEditorRead(readConnections, (res) => res.connections, ready && asked);
  const templates = useEditorRead(readTemplates, (res) => res, ready && asked);
  const load = useCallback(() => {
    if (ready) setAsked(true);
  }, [ready]);
  /** Set by "Refresh" for the one read it starts. */
  const refreshNext = useRef(false);
  const readAutomations = useCallback(() => {
    const refresh = refreshNext.current;
    refreshNext.current = false;
    return refresh ? getIntegrationAutomations(tenant, account, { refresh }) : getIntegrationAutomations(tenant, account);
  }, [tenant, account]);
  const automations = useEditorRead(readAutomations, (res) => res, ready && askedAutomations);
  const loadAutomations = useCallback(() => {
    if (ready) setAskedAutomations(true);
  }, [ready]);
  const rereadAutomations = automations.retry;
  const refreshAutomations = useCallback(() => {
    refreshNext.current = true;
    rereadAutomations();
  }, [rereadAutomations]);
  const automationList = automations.data?.automations;
  const automationName = useCallback(
    (id: string) => automationList?.find((a) => a.id === id)?.name ?? null,
    [automationList],
  );

  const templateList = templates.status === 'ready' ? (templates.data?.templates ?? null) : null;
  const checks = useMemo<ConfigCheckOptions>(
    () => ({ automationRules: ready, automationTemplates: templateList }),
    [ready, templateList],
  );
  return useMemo(
    () => ({
      gate, connections, templates, load, automations, loadAutomations, refreshAutomations, automationName,
      columns, nameColumn, shown: ready, listed: listedBy(gate), checks, attention,
    }),
    [gate, connections, templates, load, automations, loadAutomations, refreshAutomations, automationName, columns, nameColumn, ready, checks, attention],
  );
}
