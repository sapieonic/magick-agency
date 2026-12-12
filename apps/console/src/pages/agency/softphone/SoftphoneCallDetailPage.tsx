import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { formatPromise } from '../../../utils/format/promise';
import { usePageCrumbs } from '../../../components/layout/PageCrumbs';
import { ALL_CALLS_PATH } from '../../../utils/consoleNav';
import { Info, Lock, MessageSquare, PhoneMissed, PhoneOff, SearchX } from 'lucide-react';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { useTenant } from '../../../contexts/TenantContext';
import { useGovernance } from '../../../contexts/GovernanceContext';
import { usePermission } from '../../../hooks/usePermission';
import { retryCallAnalysis } from '../../../api/analysisRetry';
import { fetchManualCallRecordingBlobUrl, getManualCall, getSoftphoneBootstrap } from '../../../api/softphone';
import { ListenedToBy } from '../../../components/listen/ListenedToBy';
import { errorCode, errorStatus } from '../../../utils/agencyErrors';
import { AGENCY_ANALYTICS_CAPABILITY, AGENCY_RECORDING_CAPABILITY } from '../../../utils/agencyCampaignRecording';
import { CallDetailView, FactCard, type CallFact, type CallFactCard } from '../../../components/calls/CallDetailView';
import { ANALYSIS_STATUS_MESSAGES } from '../../../utils/vocabulary';
import { formatSpineTimestamp, formatTalkTime } from '../../../utils/agencySpineCopy';
import { attemptOutcomeLabel } from '../../../types/agency-spine';
import { catalogForCall, loggedToLabel, manualCallOutcome } from '../../../utils/softphone/callLabels';
import { fieldLabel, formatFieldValue } from '../../../utils/softphone/callFields';
import { callEndSummary } from '../../../utils/softphone/callState';
import { formatDialNumber } from '../../../utils/softphone/phoneInput';
import { allCallsPath, campaignCallLogPath } from '../../../utils/agency/callLog';
import { dncEntryFacts, dncEntryReach } from '../../../utils/softphone/overrides';
import type {
  AgencyCallField,
  AgencyManualCall,
  AgencyManualCallDetail,
  AgencyManualCallOverrides,
  AgencySoftphoneBootstrap,
} from '../../../types/softphone';
import { momentParam, useCallTalkingStyle } from '../../../components/agency/coaching/CallStylePanel';
import styles from '../AgencyAttemptCallPage.module.css';

const ROLE_LABELS = { agent: 'Agent', customer: 'Customer' };
const ANALYSIS_MESSAGES: Record<string, string> = {
  awaiting_recording: ANALYSIS_STATUS_MESSAGES.awaiting_recording!,
  pending: ANALYSIS_STATUS_MESSAGES.pending!,
  failed: ANALYSIS_STATUS_MESSAGES.failed!,
  expired: ANALYSIS_STATUS_MESSAGES.expired!,
  deleted: ANALYSIS_STATUS_MESSAGES.deleted!,
};

const CONTACT_STATE_LABELS: Record<string, string> = {
  pending: 'Waiting to be called',
  in_flight: 'Being called',
  connected: 'Connected, awaiting its outcome',
  completed: 'Completed',
  exhausted: 'Out of attempts',
  suppressed: 'Do not call',
};

/** The facts that say whose call it was and where it was logged. */
export function manualIdentityFacts(call: AgencyManualCall): CallFact[] {
  return [
    { label: 'Agent', value: call.agent_name ?? 'Former member', muted: call.agent_name === null },
    { label: 'Logged to', value: loggedToLabel(call), muted: call.tag === null },
    {
      label: 'What happened',
      value: call.outcome ? attemptOutcomeLabel(call.outcome) : call.state === 'ended' ? callEndSummary(call) : 'On a call now',
      hint: 'What the line did — the same classification a campaign call gets.',
    },
  ];
}

/**
 * When the outcome was saved, and by whom: the name the detail route joins
 * (`dispositioned_by_name`), so a supervisor's save on the agent's behalf says
 * which supervisor. Without a name (none sent, or the user row is gone) the
 * sentence says only what is known.
 */
export function savedByLine(call: AgencyManualCall, dispositionedByName: string | null | undefined): string | null {
  if (!call.dispositioned_at) return null;
  const when = formatSpineTimestamp(call.dispositioned_at);
  const name = dispositionedByName?.trim() || null;
  if (call.dispositioned_on_behalf) {
    return name ? `${when} · by ${name}, on the agent’s behalf` : `${when} · by a supervisor, on the agent’s behalf`;
  }
  return name ? `${when} · by ${name}` : when;
}

/** The outcome the agent saved, labelled as the agent's. */
export function manualOutcomeCard(
  call: AgencyManualCall,
  bootstrap: AgencySoftphoneBootstrap | null,
  dispositionedByName: string | null = null,
): CallFactCard {
  const outcome = manualCallOutcome(call, catalogForCall(call, bootstrap));
  const facts: CallFact[] = [
    {
      label: 'Outcome',
      value: call.disposition_code ? outcome.text : outcome.kind === 'awaiting' ? 'No outcome yet' : 'Not written up',
      muted: call.disposition_code === null,
      ...(call.disposition_code && outcome.text !== call.disposition_code ? { hint: `Filed as “${call.disposition_code}”` } : {}),
    },
    {
      label: 'Saved',
      value: savedByLine(call, dispositionedByName),
    },
  ];
  if (call.callback_at) facts.push({ label: 'Call back', value: formatSpineTimestamp(call.callback_at) });
  // Promise to pay (PT1): only when the outcome recorded one.
  if (call.promise_date) {
    facts.push({ label: 'Promise to pay', value: formatPromise({ date: call.promise_date, amount: call.promise_amount ?? null }) });
  }
  facts.push({ label: 'Notes', value: call.notes ?? 'None', muted: call.notes === null, prose: true });
  return { title: 'Outcome', facts, source: 'Agent' };
}

/** The call details the agent entered, by the account's field labels; keys since removed still show. */
export function manualFieldsCard(call: AgencyManualCall, fields: readonly AgencyCallField[]): CallFactCard | null {
  const keys = [
    ...fields.map((f) => f.key),
    ...Object.keys(call.fields).filter((k) => !fields.some((f) => f.key === k)),
  ];
  if (keys.length === 0) return null;
  const facts: CallFact[] = keys.map((key) => {
    const field = fields.find((f) => f.key === key);
    const value = formatFieldValue(field, call.fields[key]);
    return { label: fieldLabel(fields, key), value: value ?? 'Not filled in', muted: value === null };
  });
  return { title: 'Call details', facts, source: 'Agent' };
}

/**
 * The agent's reasons for calling through a refusal (SP1, SP2) — only when one was used.
 * The DNC entry is shown as the agent saw it (its reach, reason and date), never as an
 * id; an entry removed since says so.
 */
export function manualOverridesCard(
  overrides: AgencyManualCallOverrides,
  call?: Pick<AgencyManualCall, 'tag'>,
): CallFactCard | null {
  const facts: CallFact[] = [];
  if (overrides.dnc_note) {
    facts.push({ label: 'Called through Do Not Call', value: overrides.dnc_note, prose: true });
    const entry = overrides.dnc_entry;
    if (entry) {
      const campaignName = entry.campaign_id && call?.tag?.campaign_id === entry.campaign_id ? call.tag.campaign_name : null;
      facts.push({ label: 'Listed for', value: dncEntryReach(entry, campaignName) });
      for (const fact of dncEntryFacts(entry)) {
        facts.push({ label: fact.label === 'Added' ? 'Listed on' : fact.label, value: fact.value });
      }
    } else if (overrides.dnc_entry_id) {
      facts.push({ label: 'DNC entry', value: 'Removed from the list since this call', muted: true });
    }
  }
  if (overrides.hours_note) {
    facts.push({ label: 'Called outside calling hours', value: overrides.hours_note, prose: true });
  }
  return facts.length > 0 ? { title: 'Overrides', facts, source: 'Agent' } : null;
}

function contactCard(call: AgencyManualCall): CallFactCard | null {
  if (!call.contact) return null;
  return {
    title: 'Roster contact',
    facts: [
      { label: 'Now', value: CONTACT_STATE_LABELS[call.contact.state] ?? call.contact.state },
      {
        label: 'This call',
        value: call.contact.claimed ? 'Settled the contact with its outcome' : 'Linked only — the campaign was not waiting on it',
      },
    ],
  };
}

function recordCard(call: AgencyManualCall): CallFactCard {
  const facts: CallFact[] = [
    { label: 'Number', value: formatDialNumber(call.destination_e164), mono: true },
    { label: 'Caller ID', value: formatDialNumber(call.caller_id), mono: true },
    { label: 'When', value: formatSpineTimestamp(call.created_at) },
  ];
  if (call.talk_seconds !== null) facts.push({ label: 'Talk time', value: formatTalkTime(call.talk_seconds), mono: true });
  return { title: 'Call record', facts };
}

/** Why a detail has no media sections, by `call_availability` (see the page's comment). */
const NO_MEDIA_COPY: Record<AgencyManualCallDetail['call_availability'], { icon: ReactNode; title: string; description: string }> = {
  never_placed: {
    icon: <PhoneMissed size={28} />,
    title: 'No call was placed',
    description: 'This dial ended before a call was placed, so there is no recording or transcript. The record below is all there is.',
  },
  purged: {
    icon: <PhoneOff size={28} />,
    title: 'This call’s recording and transcript are no longer available',
    description: 'They passed their retention window and were deleted. The call record and the agent’s notes below are kept.',
  },
  available: {
    icon: <Lock size={28} />,
    title: 'The recording and analysis are available to supervisors',
    description: 'This call was placed. Its recording, transcript and AI summary can be opened by a supervisor; the call record and the agent’s notes are below.',
  },
};

/**
 * `/agency/softphone/calls/:callId` — one soft-phone call, for a supervisor.
 *
 * The campaign call's detail (`CallDetailView`): recording, summary, sentiment,
 * custom dimensions, transcript — plus what only a manual call has: the agent's
 * call details and outcome, each labelled **Agent**, beside the analysis labelled
 * **AI**, and the agent's override notes when a DNC entry or a closed calling
 * window was dialled through. Without the media the page shows the record alone,
 * and says why from `call_availability`, never from `media` alone: `never_placed`
 * (refused, or failed before dialling), `purged` (past retention), or `available`
 * with no media, which is a caller without `agency.supervise` — a call's
 * recording, transcript and analysis are supervise-only (docs/softphone.md §6), so
 * the call WAS placed and the page must not say otherwise.
 */
export default function SoftphoneCallDetailPage() {
  const { callId } = useParams<{ callId: string }>();
  const { tenantId, accountId } = useTenant();
  /** An agent sees their own soft-phone calls here; retrying a summary is a supervisor's action (`docs/call-log.md` §11). */
  const canRetryAnalysis = usePermission('agency.supervise');
  const { isEnabled } = useGovernance();
  // `listen_sessions`: who listened in live (LS13), when the server sends it.
  const [detail, setDetail] = useState<AgencyManualCallDetail | null>(null);
  const [bootstrap, setBootstrap] = useState<AgencySoftphoneBootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState(false);

  const load = useCallback(async () => {
    if (!callId) return;
    setLoading(true);
    setError(null);
    setTerminal(false);
    try {
      setDetail(await getManualCall(callId, tenantId ?? undefined, accountId ?? undefined));
    } catch (err) {
      setError(getErrorMessage(err, 'We couldn’t load this call.'));
      setTerminal(errorStatus(err) === 403 || errorStatus(err) === 404 || errorCode(err) === 'call_not_found');
    } finally {
      setLoading(false);
    }
  }, [callId, tenantId, accountId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!tenantId || !accountId) return;
    getSoftphoneBootstrap(tenantId, accountId)
      .then(setBootstrap)
      .catch(() => setBootstrap(null));
  }, [tenantId, accountId]);

  const fetchRecording = useCallback(
    async (tenant: string, account: string | undefined) =>
      callId ? fetchManualCallRecordingBlobUrl(callId, tenant, account) : null,
    [callId],
  );

  const cards = useMemo(() => {
    if (!detail) return [];
    const list: CallFactCard[] = [manualOutcomeCard(detail.call, bootstrap, detail.dispositioned_by_name ?? null)];
    const fields = manualFieldsCard(detail.call, bootstrap?.call_fields ?? []);
    if (fields) list.push(fields);
    const overrides = manualOverridesCard(detail.overrides, detail.call);
    if (overrides) list.push(overrides);
    const contact = contactCard(detail.call);
    if (contact) list.push(contact);
    return list;
  }, [detail, bootstrap]);

  /*
    The trail back, in the top bar: "Campaigns / All calls / <campaign> / <when>". The
    campaign the call was logged to leads to that campaign's Call log, with the Soft phone chip on.
  */
  const current = detail && detail.call.id === callId ? detail : null;

  // The Talking style panel (`docs/talking-style.md` §8.6), from the detail's own `style`; the
  // page opened at `?moment=` scrolls the transcript to that turn and pulses it once.
  const { search } = useLocation();
  const talkingStyle = useCallTalkingStyle({
    style: current ? current.style : undefined,
    outcome: current ? manualCallOutcome(current.call, catalogForCall(current.call, bootstrap)).text : null,
    moment: momentParam(search),
    tenantId: tenantId ?? undefined,
    accountId: accountId ?? undefined,
  });
  const tag = current?.call.tag ?? null;
  usePageCrumbs([
    { label: 'All calls', to: ALL_CALLS_PATH },
    ...(tag ? [{ label: tag.campaign_name, to: campaignCallLogPath(tag.campaign_id, 'soft_phone') }] : []),
    { label: current ? formatSpineTimestamp(current.call.created_at) : 'Call' },
  ]);

  if (loading) {
    return (
      <div>
        <LoadingSpinner />
      </div>
    );
  }

  if (error) {
    return (
      <div>
        {terminal ? (
          <EmptyState
            icon={<SearchX size={28} />}
            title="We can’t show this call"
            description={error}
            action={<Link to={allCallsPath({ type: 'soft_phone' })} className="btn-secondary">Back to All calls</Link>}
          />
        ) : (
          <ErrorAlert message={error} onRetry={() => void load()} />
        )}
      </div>
    );
  }

  if (!detail) return null;
  const { call, media, call_availability: availability } = detail;

  if (!media) {
    const absent = NO_MEDIA_COPY[availability];
    return (
      <div>
        <EmptyState icon={absent.icon} title={absent.title} description={absent.description} />
        <div className={styles.attemptRecord}>
          <FactCard card={recordCard(call)} icon={<Info size={16} />} />
          {cards.map((card) => (
            <FactCard key={card.title} card={card} icon={<MessageSquare size={16} />} />
          ))}
          <ListenedToBy sessions={detail.listen_sessions} />
        </div>
      </div>
    );
  }

  return (
    <>
    <CallDetailView
      call={media}
      subtitle={`Soft phone · ${loggedToLabel(call)}`}
      roleLabels={ROLE_LABELS}
      identityFacts={manualIdentityFacts(call)}
      identityCards={cards}
      analysisEnabled={isEnabled(AGENCY_ANALYTICS_CAPABILITY)}
      analysisTitle="Call summary"
      analysisMessages={ANALYSIS_MESSAGES}
      analysisSource="AI"
      retryLabel="Try again"
      recordingEnabled={isEnabled(AGENCY_RECORDING_CAPABILITY)}
      fetchRecording={fetchRecording}
      // `undefined` below `agency.supervise` withholds the button.
      onRetryAnalysis={
        canRetryAnalysis
          ? async () => {
              await retryCallAnalysis(media.id, tenantId ?? undefined, accountId ?? undefined);
            }
          : undefined
      }
      onReload={() => void load()}
      talkingStyle={talkingStyle}
    />
    {/* Supervisors who listened in live (`docs/listening.md` LS13). */}
    <ListenedToBy sessions={detail.listen_sessions} />
    </>
  );
}
