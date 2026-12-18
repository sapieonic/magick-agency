import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import type {
  CustomerTimelineCampaignCall,
  CustomerTimelineInboundCall,
  CustomerTimelineSoftphoneCall,
} from '@magick-agency/contracts/api/agency/customer-history';
import { inboundCallPath } from '../../../utils/agency/callLog';
import { useTenant } from '../../../contexts/TenantContext';
import { useUrlScope } from '../../../contexts/UrlScopeContext';
import { PlayRecording } from '../station/StationCustomer';
import styles from './CustomerHistory.module.css';

/** The app path of a call's existing page, or `null` when the caller cannot open it (CH8). */
type CallEntry = CustomerTimelineCampaignCall | CustomerTimelineSoftphoneCall | CustomerTimelineInboundCall;

export function customerCallPagePath(entry: CallEntry): { accountId: string; path: string } | null {
  if (entry.kind === 'inbound_call') {
    // The inbound Call page is a campaign's: a call filed under none has no page (`call_page` null).
    const page = entry.call_page;
    if (!page) return null;
    return { accountId: page.account_id, path: inboundCallPath(page.campaign_id, page.inbound_call_id) };
  }
  if (entry.kind === 'campaign_call') {
    const page = entry.call_page;
    if (!page) return null;
    return { accountId: page.account_id, path: `/agency/campaigns/${page.campaign_id}/attempts/${page.attempt_id}` };
  }
  const page = entry.call_page;
  if (!page) return null;
  return { accountId: page.account_id, path: `/agency/softphone/calls/${page.manual_call_id}` };
}

/**
 * "Open call": the existing call page (recording, transcript, analysis). A call in
 * another account opens under that account's scope, through `useUrlScope().go`,
 * since react-router cannot leave the scope it was rendered in.
 */
export function CustomerCallLink({ entry }: { entry: CallEntry }) {
  const { tenantId, accountId } = useTenant();
  const { go } = useUrlScope();
  const target = customerCallPagePath(entry);
  if (!target) {
    // What agents can see AV6: an agent may play this call's recording where its campaign allows
    // it (`agent_play`), in the account in view (the route is scoped to it).
    if (entry.agent_play === true && entry.account_id === accountId) {
      const play = entry.kind === 'campaign_call'
        ? { callType: 'dialler' as const, callId: entry.attempt_id }
        : entry.kind === 'softphone_call'
          ? { callType: 'soft_phone' as const, callId: entry.manual_call_id }
          : { callType: 'inbound' as const, callId: entry.inbound_call_id };
      return <PlayRecording {...play} />;
    }
    return null;
  }

  if (target.accountId === accountId || !tenantId) {
    return (
      <Link to={target.path} className={styles.callLink} data-testid="customer-call-link">
        Open call <ExternalLink size={12} aria-hidden="true" />
      </Link>
    );
  }
  return (
    <button
      type="button"
      className={styles.callLinkButton}
      data-testid="customer-call-link"
      onClick={() => go({ tenantId, accountId: target.accountId }, target.path)}
    >
      Open call (other account) <ExternalLink size={12} aria-hidden="true" />
    </button>
  );
}
