import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTenant } from '../../../contexts/TenantContext';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { getIntegrationConnections, getIntegrationLink, getIntegrationTemplates, integrationReadMessage } from '../../../api/integrations';
import type {
  AgencyIntegrationConnection,
  AgencyIntegrationLink,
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
   * The roster's columns, for a `contact.*` value: the campaign's when known, else null (a
   * template has no roster, and a column is typed).
   */
  columns: readonly string[] | null;
  /** The editor is on screen (the flag on and a link): the rules are checked as typed (MV93). */
  shown: boolean;
  /** The rules are listed (the flag on, linked or not): a save sends them whole (MV93). */
  listed: boolean;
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

/** What the integration's link answered. */
type LinkRead = { status: 'loading' } | { status: 'ready'; link: AgencyIntegrationLink | null } | { status: 'error'; message: string };

const IDLE = { status: 'idle' as const, data: null, message: null, truncated: false };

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
}: { enabled?: boolean; columns?: readonly string[] | null } = {}): AutomationEditorValue {
  const { tenantId, accountId, role } = useTenant();
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const on = enabled && flagOn;
  const canLink = hasPermission(role, 'agency.integrations.manage');
  const tenant = tenantId ?? undefined;
  const account = accountId ?? undefined;

  const [link, setLink] = useState<LinkRead>({ status: 'loading' });
  const [linkEpoch, setLinkEpoch] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    setLink({ status: 'loading' });
    getIntegrationLink(tenant, account)
      .then((res) => { if (live) setLink({ status: 'ready', link: res.link ?? null }); })
      .catch((err: unknown) => { if (live) setLink({ status: 'error', message: integrationReadMessage(err) }); });
    return () => { live = false; };
  }, [on, tenant, account, linkEpoch]);

  const retryLink = useCallback(() => setLinkEpoch((n) => n + 1), []);
  const gate = useMemo<AutomationGate>(() => {
    if (!on) return { state: 'off' };
    if (link.status === 'loading') return { state: 'checking' };
    if (link.status === 'error') return { state: 'unknown', message: link.message, retry: retryLink };
    return link.link === null ? { state: 'not_linked', canLink } : { state: 'ready' };
  }, [on, link, canLink, retryLink]);
  const ready = gate.state === 'ready';

  const [connections, setConnections] = useState<Omit<EditorRead<AgencyIntegrationConnection[]>, 'retry'>>(IDLE);
  const [templates, setTemplates] = useState<Omit<EditorRead<AgencyIntegrationTemplatesResponse>, 'retry'>>(IDLE);
  const asked = useRef(false);
  const seq = useRef({ connections: 0, templates: 0 });

  const readConnections = useCallback(() => {
    const n = ++seq.current.connections;
    setConnections((r) => ({ ...r, status: 'loading', message: null }));
    getIntegrationConnections(tenant, account)
      .then((res) => { if (n === seq.current.connections) setConnections({ status: 'ready', data: res.connections, message: null, truncated: res.truncated === true }); })
      .catch((err: unknown) => {
        if (n === seq.current.connections) setConnections({ status: 'error', data: null, message: integrationReadMessage(err), truncated: false });
      });
  }, [tenant, account]);
  const readTemplates = useCallback(() => {
    const n = ++seq.current.templates;
    setTemplates((r) => ({ ...r, status: 'loading', message: null }));
    getIntegrationTemplates(tenant, account)
      .then((res) => { if (n === seq.current.templates) setTemplates({ status: 'ready', data: res, message: null, truncated: res.truncated === true }); })
      .catch((err: unknown) => {
        if (n === seq.current.templates) setTemplates({ status: 'error', data: null, message: integrationReadMessage(err), truncated: false });
      });
  }, [tenant, account]);

  /*
    A scope or gate change forgets what was read: the next editor asks again. Reset while
    rendering, not in an effect: an editor mounting in the same commit asks in its own effect,
    which runs before this hook's, and an effect here would undo its ask.
  */
  const scopeKey = `${ready}|${tenant ?? ''}|${account ?? ''}`;
  const [seenScope, setSeenScope] = useState(scopeKey);
  if (seenScope !== scopeKey) {
    setSeenScope(scopeKey);
    asked.current = false;
    seq.current = { connections: seq.current.connections + 1, templates: seq.current.templates + 1 };
    setConnections(IDLE);
    setTemplates(IDLE);
  }

  const load = useCallback(() => {
    if (!ready || asked.current) return;
    asked.current = true;
    readConnections();
    readTemplates();
  }, [ready, readConnections, readTemplates]);

  const templateList = templates.status === 'ready' ? (templates.data?.templates ?? null) : null;
  const checks = useMemo<ConfigCheckOptions>(
    () => ({ automationRules: ready, automationTemplates: templateList }),
    [ready, templateList],
  );
  return useMemo(
    () => ({
      gate,
      connections: { ...connections, retry: readConnections },
      templates: { ...templates, retry: readTemplates },
      load,
      columns,
      shown: ready,
      listed: listedBy(gate),
      checks,
    }),
    [gate, connections, templates, readConnections, readTemplates, load, columns, ready, checks],
  );
}
