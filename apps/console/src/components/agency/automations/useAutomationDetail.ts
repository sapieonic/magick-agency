import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgencyIntegrationAutomation } from '../../../types/integrations';
import { getIntegrationAutomation, integrationReadMessage } from '../../../api/integrations';
import { useTenant } from '../../../contexts/TenantContext';
import { errorCode } from '../../../utils/agencyErrors';

/** One automation read alone: what it does and needs (MV167), and its name when a cut list lacks it (MV140). */
export interface AutomationDetail {
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** The last answer for this id, kept while it is read again. */
  automation: AgencyIntegrationAutomation | null;
  /** MagickVoice does not have it. */
  missing: boolean;
  /** The server's words for a refusal. */
  message: string | null;
  /** Read it again past the server's cache (MV168). */
  refresh: () => void;
}

interface State {
  id: string;
  loading: boolean;
  automation: AgencyIntegrationAutomation | null;
  missing: boolean;
  message: string | null;
}

const NOTHING: Omit<State, 'id' | 'loading'> = { automation: null, missing: false, message: null };

/** The automation a rule names, read when `wanted`; only the latest read's answer is shown. */
export function useAutomationDetail(id: string, wanted: boolean): AutomationDetail {
  const { tenantId, accountId } = useTenant();
  const [state, setState] = useState<State | null>(null);
  const latest = useRef(0);
  const on = wanted && id !== '';

  const read = useCallback((refresh: boolean) => {
    const mine = ++latest.current;
    const answered = (next: Omit<State, 'id' | 'loading'>) => {
      if (mine === latest.current) setState({ id, loading: false, ...next });
    };
    setState((now) => ({ ...(now?.id === id ? now : { id, ...NOTHING }), message: null, loading: true }));
    const args = [id, tenantId ?? undefined, accountId ?? undefined] as const;
    (refresh ? getIntegrationAutomation(...args, { refresh }) : getIntegrationAutomation(...args))
      .then((res) => answered({ ...NOTHING, automation: res.automation }))
      .catch((err: unknown) => answered({
        ...NOTHING,
        missing: errorCode(err) === 'integration_automation_not_found',
        message: integrationReadMessage(err),
      }));
  }, [id, tenantId, accountId]);

  useEffect(() => {
    if (!on) return;
    read(false);
    return () => { latest.current += 1; };
  }, [on, read]);

  const refresh = useCallback(() => { if (on) read(true); }, [on, read]);
  if (!on) return { status: 'idle', ...NOTHING, refresh };
  if (state === null || state.id !== id) return { status: 'loading', ...NOTHING, refresh };
  const { automation, missing, message } = state;
  return { status: state.loading ? 'loading' : message !== null ? 'error' : 'ready', automation, missing, message, refresh };
}
