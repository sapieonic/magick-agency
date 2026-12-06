import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { LogOut, MicOff, WifiOff } from 'lucide-react';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { useTenant } from '../../contexts/TenantContext';
import { useAuth } from '../../contexts/AuthContext';
import { leaveAgencySession } from '../../api/agency';
import {
  switchToSoftphone,
  type SoftphoneSessionOnCampaignRefusal,
  type SoftphoneSessionOnSoftphoneRefusal,
  type SoftphoneRefusal,
} from '../../api/softphone';
import { trackAgencySoftphoneSwitch, trackFeatureGateUnavailable } from '../../analytics/events';
import { SOFTPHONE_FLAG, useFeatureFlagEnabled, useStationMediaFormat } from '../../hooks/useFeatureFlagEnabled';
import { useAgencyAudio } from '../../hooks/useAgencyAudio';
import { useAgencyStation } from '../../hooks/useAgencyStation';
import { useServerClock } from '../../hooks/useServerClock';
import { useSoftphone } from '../../hooks/useSoftphone';
import { hasPermission } from '../../utils/permissions';
import { usePermission } from '../../hooks/usePermission';
import { audioTarget } from '../../utils/softphone/audioTarget';
import { refusalCopy } from '../../utils/softphone/refusalCopy';
import { readSoftphonePrefill } from '../../utils/softphone/prefill';
import { closeSoftphoneSession } from './softphone/closeSoftphoneSession';
import { agencyAudioNotice } from '../../utils/agencyAudioCopy';
import { readCuePrefs } from '../../utils/agencyCuePrefs';
import { agentLandingPath } from '../../utils/agencyStationExit';
import { SOFTPHONE_SURFACE } from '../../utils/agencyAgentSurfaces';
import { SoftphoneScreen } from '../../components/softphone/StationSoftphone';
import { SOFTPHONE_LEAVE_BLOCKED_COPY, SOFTPHONE_STAYS_OPEN_COPY } from '../../components/softphone/SoftphoneHeader';
import { AgentNav } from '../../components/agency/AgentNav';
import { AgentAccountMenu } from '../../components/agency/AgentAccountMenu';
import { SideNeedHelpButton, StationBanner, StationFrame, type FrameView } from '../../components/agency/station/StationFrame';
import { SupervisorBanner } from '../../components/agency/station/SupervisorBanner';
import { FloorAssistAnnouncer, useFloorAssistAnnouncer, useSupervisorMessageShown } from '../../components/agency/SupervisorMessages';
import { FLOOR_ASSIST_FLAG } from '../../utils/agency/floorAssistFlag';
import type { HelpWhere } from '../../utils/agency/helpTelemetry';
import { useStationHelp } from './station/useStationHelp';
import { EscapeLink, JoinFrame, type Who } from '../../components/agency/station/StationJoinScreens';
import { StationListenFirstNotice, StationListenNotice } from '../../components/agency/StationListenNotice';
import { useReadAloud } from '../../hooks/useSpeech';
import { SIDE_COPY, SOFTPHONE_PAGE_COPY } from '../../utils/agency/sideViewCopy';
import { DOING_WORDS, SOFTPHONE_CLOSE_COPY, STATION_COPY, joinRefusedLine } from '../../utils/agency/stationCopy';
import { brand } from '../../brand';
import stationStyles from '../../components/agency/station/Station.module.css';
import side from '../../components/agency/station/SideView.module.css';
import { CapabilityUnavailable } from '../../components/common/CapabilityUnavailable';
import { useSoftphoneSession } from './softphone/useSoftphoneSession';
import type { StationSocketBootstrap } from '../../hooks/agencyStation/types';
import type { AgencyManualCall, AgencySoftphoneSessionResponse } from '../../types/softphone';
import type { TenantAccount } from '../../types/auth';

/** The Close soft phone confirmation: where it lands, and how to come back. */
export const SOFTPHONE_CLOSE_CONFIRM_MESSAGE =
  'You will go back to My work. To dial again, choose Soft phone at the top of the page.';

/**
 * `/dialer/phone` — the soft phone for an agent who is not on a campaign
 * (`docs/softphone.md` §2, §7).
 *
 * Full-viewport and outside the console shell, gated like `/station`; the page reads
 * `agency_softphone_enabled` itself rather than through `RequireFlag`, because
 * the flag turned off must not take a call away from the agent on it: with the
 * flag off it rehydrates only a soft-phone session that already exists in this
 * account (the server's `rehydrate_only`), into finish mode (`useSoftphone`); one
 * in a sibling account can only be closed (`StrandedScreen`); and it is
 * `CapabilityUnavailable` otherwise, as the route gate was. It opens a soft-phone session (`break/soft_phone`
 * from birth, never `available`, so pacing can never reserve it), connects the
 * station socket for it, and renders `SoftphoneView` on top of that socket, the
 * station's microphone and its playback.
 *
 * An agent already live on a campaign is refused (`session_on_campaign`): one
 * session per agent across tenants (OS1), one pair of ears. The answer is not a second
 * session but the switch on that one (§4.2), which this page offers — the
 * station then shows the soft phone in place, on its own socket, and "Return to
 * campaign" takes them back. A soft-phone session open in a sibling account is
 * refused too (`session_on_softphone`, `ElsewhereScreen`): the page closes it
 * there and opens one here.
 */
export default function SoftphonePage() {
  const { tenantId, accountId, role } = useTenant();
  const { user } = useAuth();
  const mayDial = hasPermission(role, 'agency.softphone.dial');
  const flagOn = useFeatureFlagEnabled(SOFTPHONE_FLAG);
  const { state, retry } = useSoftphoneSession({ tenantId, accountId, enabled: mayDial, startAllowed: flagOn });
  const off = state.status === 'off';

  // What `RequireFlag` reported when it gated this route.
  useEffect(() => {
    if (off) trackFeatureGateUnavailable({ gate_type: 'feature_flag', gate: SOFTPHONE_FLAG });
  }, [off]);

  if (role !== undefined && !mayDial) return <CapabilityUnavailable />;

  if (state.status === 'off') return <CapabilityUnavailable />;

  // Every screen before the soft phone opens is in the station's frame and words (AS15).
  const who: Who = { agentName: user?.display_name?.trim() || user?.email || 'Agent', brandMark: brand.shortName };

  if (state.status === 'off_stranded') {
    return <StrandedScreen who={who} sessionId={state.sessionId} call={state.call} tenantId={tenantId} sessionAccountId={state.sessionAccountId} />;
  }

  if (state.status === 'on_campaign') {
    return <CampaignSessionScreen who={who} refusal={state.refusal} tenantId={tenantId} accountId={accountId} />;
  }

  if (state.status === 'softphone_elsewhere') {
    return <ElsewhereScreen who={who} refusal={state.refusal} tenantId={tenantId} accountId={accountId} onClosed={retry} />;
  }

  if (state.status === 'error') {
    return (
      <JoinFrame
        who={who}
        view={{ screen: 'softphone_failed', tone: 'problem', icon: 'warning', title: SOFTPHONE_PAGE_COPY.failedTitle, subtitle: SOFTPHONE_PAGE_COPY.failedSubtitle }}
        testId="softphone-failed"
        footLeft={<EscapeLink toCampaign={false} campaignId="" />}
        footRight={(
          <button type="button" className={`${stationStyles.btn} ${stationStyles.btnBig} ${stationStyles.btnBrand}`} onClick={retry} data-testid="softphone-retry">
            {SOFTPHONE_PAGE_COPY.tryAgain}
          </button>
        )}
      >
        {/* The station's words for the refusal's code; with no answer at all, the internet. */}
        <p className={stationStyles.fatalLine}>{openRefusedLine(state.refusal)}</p>
      </JoinFrame>
    );
  }

  if (state.status === 'loading') {
    return (
      <StationFrame
        view={{ screen: 'softphone_opening', tone: 'start', icon: 'phone', title: SOFTPHONE_PAGE_COPY.openingTitle, subtitle: SOFTPHONE_PAGE_COPY.openingSubtitle }}
        agentName={who.agentName}
        workName={null}
        brandMark={who.brandMark}
        bodyClassName={stationStyles.bodyCenter}
      >
        <section className={`${stationStyles.card} ${stationStyles.cardNarrow}`} aria-busy="true" data-testid="softphone-opening">
          <LoadingSpinner />
          <p className={stationStyles.fatalLine}>{SOFTPHONE_PAGE_COPY.openingBody}</p>
        </section>
      </StationFrame>
    );
  }

  return (
    <SoftphoneConsole
      session={state.session}
      socket={state.socket}
      startAllowed={state.startAllowed}
      tenantId={tenantId}
      accountId={accountId}
      user={user}
    />
  );
}

/**
 * Why the soft phone did not open, in the station's words (AS15): `refusalCopy` by the refusal's
 * code; live in another organisation (OS1) as the station's join says it, naming the place
 * (`tenant_name`, OS2); with no answer at all, the internet.
 */
export function openRefusedLine(refusal: SoftphoneRefusal | null): string {
  if (refusal === null) return SOFTPHONE_PAGE_COPY.failedNoAnswer;
  if (refusal.code === 'unknown' && refusal.raw_code === 'session_in_other_tenant') {
    return joinRefusedLine({ code: 'session_in_other_tenant', status: refusal.status, placeName: refusal.tenant_name ?? null });
  }
  return refusalCopy(refusal);
}

function SoftphoneConsole({
  session,
  socket,
  startAllowed,
  tenantId,
  accountId,
  user,
}: {
  session: AgencySoftphoneSessionResponse;
  socket: StationSocketBootstrap;
  startAllowed: boolean;
  tenantId: string | null;
  accountId: string | null;
  user: ReturnType<typeof useAuth>['user'];
}) {
  const navigate = useNavigate();
  const location = useLocation();
  // A Missed inbound call's Call back (`utils/softphone/prefill.ts`): read once, at open.
  const [prefill] = useState(() => readSoftphonePrefill(location.state));
  const audio = useAgencyAudio();
  const stationState = useAgencyStation(socket, {
    tenantId: tenantId ?? undefined,
    accountId: accountId ?? undefined,
    audio: audio.sink,
    mediaFormat: useStationMediaFormat(),
  });
  const clock = useServerClock(stationState.clockOffsetMs);
  const { connection } = stationState;
  const stationIsGone = connection === 'disconnected' || connection === 'session_gone' || connection === 'superseded';

  // One owner for the microphone: arm on the dial, open the uplink on `bridged_at`.
  const target = audioTarget({ stationIsGone, live: stationState.live, manualCall: stationState.manualCall });
  useEffect(() => {
    audio.sync({
      attemptId: target.id,
      bridged: target.bridged,
      send: stationState.sendMedia,
      format: stationState.mediaFormat,
    });
  }, [audio.sync, target.id, target.bridged, stationState.sendMedia, stationState.mediaFormat]);

  const cueVolume = useMemo(() => {
    try {
      return readCuePrefs(window.localStorage).volume;
    } catch {
      return readCuePrefs(undefined).volume;
    }
  }, []);

  /**
   * Warm the playback context and probe the microphone on the agent's FIRST
   * gesture on the page — typing the number, a click, a key — so the permission
   * prompt and the autoplay unlock happen before anything is dialled, not while
   * the customer's phone rings. The station does this on "Go available"; this
   * page has no such button, and a context first made from a socket frame is
   * suspended and plays silence (`useAgencyAudio.preflight`). Once per page: the
   * probe releases the microphone straight away, and skips itself while a call
   * holds it (a reload mid-call still needs the playback warmed).
   *
   * The Call press runs it too, for a click that came with no pointer or key
   * before it (assistive tech activating the button directly).
   */
  const preflightedRef = useRef(false);
  const preflightOnce = useCallback(() => {
    if (preflightedRef.current) return;
    preflightedRef.current = true;
    audio.preflight();
  }, [audio.preflight]);
  useEffect(() => {
    const onGesture = () => {
      preflightOnce();
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
    };
    window.addEventListener('pointerdown', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
    return () => {
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
    };
  }, [preflightOnce]);
  const { resume: resumeAudio } = audio;
  const softphoneAudio = useMemo(
    () => ({
      muted: audio.muted,
      sending: audio.sending,
      toggleMute: audio.toggleMute,
      resume: () => {
        preflightOnce();
        resumeAudio();
      },
    }),
    [audio.muted, audio.sending, audio.toggleMute, resumeAudio, preflightOnce],
  );

  const supervises = usePermission('agency.supervise');
  const sp = useSoftphone({
    tenantId: tenantId ?? undefined,
    accountId: accountId ?? undefined,
    userId: user?.id ?? null,
    sessionId: session.session_id,
    connection,
    frameCall: stationState.manualCall,
    clock,
    audio: softphoneAudio,
    surface: 'softphone_page',
    cueVolume,
    startAllowed,
    presetNumber: prefill?.number ?? null,
    presetCampaignId: prefill?.campaignId ?? null,
    presetCallbackOf: prefill?.inboundCallId ?? null,
    supervises,
  });

  /*
    Floor assist (LF4, LF5, LF39): Need help in the top bar and supervisors' messages under the band,
    as on the station's soft phone. This page's socket is a station socket like the station's (a
    console has floor assist without declaring it), so `ready.help`, `help_answered`, `help_cleared`
    and `supervisor_message` reach it; the server takes a raise on a soft-phone session in any state
    (AS5), so raising is offered whatever the call is doing.
  */
  const floorAssistOn = useFeatureFlagEnabled(FLOOR_ASSIST_FLAG);
  const help = useStationHelp({
    offered: floorAssistOn,
    everywhere: true,
    sessionId: session.session_id,
    tenantId: tenantId ?? undefined,
    accountId: accountId ?? undefined,
    station: stationState,
    clock,
  });
  const announced = useFloorAssistAnnouncer(stationState.supervisorMessages, help.announcement);
  // On a call: connected or owing its outcome, the pad's own rule. Dialling or ringing is not.
  const helpWhere: HelpWhere = { surface: 'softphone', onCall: sp.padEnabled };
  useSupervisorMessageShown(stationState.supervisorMessages, helpWhere.onCall);

  const [closeOpen, setCloseOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeFailure, setCloseFailure] = useState<string | null>(null);
  const confirmClose = async () => {
    setClosing(true);
    setCloseFailure(null);
    try {
      await leaveAgencySession(session.session_id, tenantId ?? undefined, accountId ?? undefined);
      navigate(agentLandingPath('station'));
    } catch (err) {
      void err;
      setCloseFailure(SOFTPHONE_CLOSE_COPY.stillOpen);
      setClosing(false);
    }
  };

  const micNotice = agencyAudioNotice(audio.error);
  const readAloud = useReadAloud();
  // Read aloud stops when the screen moves on (a new phase of the call), as on the station.
  const { stop: stopReading } = readAloud;
  useEffect(() => {
    stopReading();
  }, [sp.phase, stopReading]);
  const recoverable = connection === 'disconnected' || connection === 'superseded';
  const leaveReason = sp.call ? STATION_COPY.finishCallFirst : null;

  return (
    <>
      <SoftphoneScreen
        sp={sp}
        connection={connection}
        clock={clock}
        shortcutsEnabled={!closeOpen}
        testId="softphone-page"
        inboundNote={SIDE_COPY.inboundNotHerePage}
        frame={{
          agentName: user?.display_name?.trim() || user?.email || 'Agent',
          workName: SIDE_COPY.softphonePageWork,
          brandMark: brand.shortName,
          needHelp: (
            <>
              <span className={side.pageNav}>
                <AgentNav current="phone" variant="header" lockedReason={leaveReason ? SOFTPHONE_LEAVE_BLOCKED_COPY : null} leaveHint={SOFTPHONE_STAYS_OPEN_COPY} />
              </span>
              {/* That a supervisor may listen (LS2), behind the same info button as the station's. */}
              <StationListenNotice />
              <SideNeedHelpButton
                help={help}
                connected={connection === 'open'}
                where={helpWhere}
                raisedAt={stationState.help?.raised_at ?? null}
                nowMs={clock.now}
              />
            </>
          ),
          // Switching account or signing out loads a new page, so both wait for the call as the nav does.
          menu: () => <AgentAccountMenu lockedReason={leaveReason ? SOFTPHONE_LEAVE_BLOCKED_COPY : null} />,
          banners: (
            <>
              {micNotice ? (
                <StationBanner
                  tone="problem"
                  icon={<MicOff size={22} />}
                  role="alert"
                  testId="mic-failure"
                  action={micNotice.action ? (
                    <button type="button" className={stationStyles.btn} onClick={audio.resume}>{micNotice.action}</button>
                  ) : undefined}
                >
                  <b>{micNotice.headline}</b> <small>{micNotice.remedy}</small>
                </StationBanner>
              ) : null}
              {recoverable ? (
                <StationBanner
                  tone={connection === 'superseded' ? 'quiet' : 'problem'}
                  icon={<WifiOff size={22} />}
                  testId="softphone-reconnect"
                  action={
                    <button type="button" className={stationStyles.btn} onClick={stationState.reconnect} data-testid="try-again">
                      {connection === 'superseded' ? STATION_COPY.useThisComputer : STATION_COPY.tryAgainNow}
                    </button>
                  }
                >
                  {connection === 'superseded' ? STATION_COPY.otherDeviceSubtitle : STATION_COPY.internetGaveUpSubtitle}
                </StationBanner>
              ) : null}
              <SupervisorBanner station={stationState} help={help} />
              <StationListenFirstNotice />
            </>
          ),
          cueFlash: null,
          // No station campaign here; the soft phone's facts follow the call's campaign (S3(b)).
          phoneDisplay: 'full',
          readAloud,
        }}
        wayOut={{
          reason: leaveReason ? (
            <span className={stationStyles.footHint} data-testid="softphone-close-reason">{leaveReason}</span>
          ) : null,
          // Close soft phone, the way out: the screen shows it only while nothing is dialled (AS1).
          button: (
            <button
              type="button"
              className={`${stationStyles.btn} ${stationStyles.btnBig} ${side.wayOut}`}
              onClick={() => setCloseOpen(true)}
              data-testid="softphone-close"
            >
              <LogOut size={24} aria-hidden="true" />
              {SIDE_COPY.closeSoftphone}
            </button>
          ),
        }}
      />
      <FloorAssistAnnouncer lines={announced} />

      <ConfirmDialog
        open={closeOpen}
        title={SIDE_COPY.closeSoftphoneTitle}
        message={
          closeFailure
            ? SOFTPHONE_CLOSE_COPY.stillOpen
            : SOFTPHONE_CLOSE_CONFIRM_MESSAGE
        }
        confirmLabel={closing ? SIDE_COPY.closingSoftphone : SIDE_COPY.closeSoftphone}
        disabled={closing}
        onConfirm={() => void confirmClose()}
        onCancel={() => {
          if (!closing) setCloseOpen(false);
        }}
      />
    </>
  );
}

/**
 * `off_stranded`: the soft phone is off for this account and the agent's
 * soft-phone session is in a SIBLING account of the tenant, which this account
 * cannot rehydrate (the server rehydrates only a session in the account asked
 * for, docs/softphone.md §6) and cannot open beside (one live session per agent
 * per tenant). The one thing this page can still do is close the session — so
 * the agent is not locked out of their calls by it — and say who can save what
 * happened on a call it still owes (a supervisor, on the agent's behalf).
 *
 * The close is sent with the SESSION's account: `leave` is scoped to the
 * session's account, and this account's would be the 404 of a session that does
 * not exist here. A failed close says the soft phone is still open, in the
 * station's words (`SOFTPHONE_CLOSE_COPY`), never the error's.
 */
function StrandedScreen({
  who,
  sessionId,
  call,
  tenantId,
  sessionAccountId,
}: {
  who: Who;
  sessionId: string;
  call: AgencyManualCall | null;
  tenantId: string | null;
  sessionAccountId: string;
}) {
  const navigate = useNavigate();
  const [closing, setClosing] = useState(false);
  const [failed, setFailed] = useState(false);
  const onClose = async () => {
    if (closing) return;
    setClosing(true);
    setFailed(false);
    try {
      await leaveAgencySession(sessionId, tenantId ?? undefined, sessionAccountId);
      navigate(agentLandingPath('station'));
    } catch {
      setFailed(true);
      setClosing(false);
    }
  };
  return (
    <JoinFrame
      who={who}
      view={{ screen: 'softphone_stranded', tone: 'quiet', icon: 'device', title: SOFTPHONE_PAGE_COPY.elsewhereTitle, subtitle: SOFTPHONE_PAGE_COPY.strandedSubtitle }}
      testId="softphone-stranded"
      footLeft={<EscapeLink toCampaign={false} campaignId="" />}
      footRight={(
        <button
          type="button"
          className={`${stationStyles.btn} ${stationStyles.btnBig} ${stationStyles.btnBrand}`}
          onClick={() => void onClose()}
          aria-disabled={closing || undefined}
          aria-busy={closing || undefined}
          data-testid="softphone-stranded-close"
        >
          {closing ? SOFTPHONE_PAGE_COPY.closing : SIDE_COPY.closeSoftphone}
        </button>
      )}
    >
      <p className={stationStyles.fatalLine}>{SOFTPHONE_PAGE_COPY.strandedBody}</p>
      {call && call.requires_disposition ? <p className={stationStyles.fatalLine} data-testid="softphone-stranded-owed">{SOFTPHONE_PAGE_COPY.strandedOwed}</p> : null}
      <p className={stationStyles.fatalLine}>{SOFTPHONE_PAGE_COPY.strandedClose}</p>
      {failed ? <p className={stationStyles.refusal} data-testid="softphone-stranded-failure">{SOFTPHONE_CLOSE_COPY.stillOpen}</p> : null}
    </JoinFrame>
  );
}

/**
 * The account a live-session refusal names, as the console can act on it: its name
 * (the refusal's, else the account list's; null when neither has one) and whether
 * the console can switch to it — the account is in the caller's list, so
 * `setActiveAccountId` lands on an account the switcher shows and the server
 * scopes every call to. Mocked contexts in tests may carry no list.
 */
function siblingAccount(
  accounts: TenantAccount[] | undefined,
  refusal: { account_id: string; account_name: string | null },
): { name: string | null; switchable: boolean } {
  const listed = (accounts ?? []).find((a) => a.id === refusal.account_id) ?? null;
  return { name: refusal.account_name ?? listed?.name ?? null, switchable: listed !== null };
}

/**
 * `softphone_elsewhere`: the soft phone is on for this account, and the agent's
 * soft-phone session is open in a SIBLING account of the tenant. The server never
 * rehydrates it here — every route on it is scoped to its own account, so this
 * console could dial nothing from it — and cannot open a second one beside it (one
 * live session per agent, across tenants since OS1).
 *
 * The remedy is one click: close that session and open the soft phone here
 * (`closeSoftphoneSession`, the campaign join's close too). It reads and leaves the
 * session with the refusal's `account_id`, and closes nothing while a call there is
 * live or owes its outcome, saying so; then the open is retried. The second way is
 * going to that account (when the console can switch to it), where the same page
 * rehydrates the session — the way to finish a call it still holds.
 */
function ElsewhereScreen({
  who,
  refusal,
  tenantId,
  accountId,
  onClosed,
}: {
  who: Who;
  refusal: SoftphoneSessionOnSoftphoneRefusal;
  tenantId: string | null;
  accountId: string | null;
  onClosed: () => void;
}) {
  const { accounts, setActiveAccountId } = useTenant();
  const there = siblingAccount(accounts, refusal);
  const [closing, setClosing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [callPending, setCallPending] = useState(false);
  const goThereRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (callPending) goThereRef.current?.focus();
  }, [callPending]);

  const onClose = async () => {
    if (closing || !tenantId || !accountId) return;
    setClosing(true);
    setFailure(null);
    const closed = await closeSoftphoneSession({
      tenantId,
      accountId,
      sessionId: refusal.session_id,
      sessionAccountId: refusal.account_id,
    });
    if (closed.kind === 'closed') {
      onClosed();
      return;
    }
    setClosing(false);
    if (closed.kind === 'call_pending') setCallPending(true);
    // The station's words by what happened, never the close's error (AS15).
    else setFailure(closed.kind === 'no_session' ? SOFTPHONE_CLOSE_COPY.notFound : SOFTPHONE_CLOSE_COPY.stillOpen);
  };

  const goThere = there.switchable ? (
    <button
      ref={goThereRef}
      type="button"
      className={callPending ? `${stationStyles.btn} ${stationStyles.btnBig} ${stationStyles.btnGo}` : `${stationStyles.btn} ${stationStyles.btnQuiet}`}
      // The switch reloads the console (B26), so the soft phone's own path goes with it: the
      // agent came here to use the soft phone in that account.
      onClick={() => !closing && setActiveAccountId(refusal.account_id, { path: SOFTPHONE_SURFACE.to })}
      aria-disabled={closing || undefined}
      data-testid="softphone-elsewhere-go-there"
    >
      {SOFTPHONE_PAGE_COPY.goThere(there.name)}
    </button>
  ) : null;
  const close = (
    <button
      type="button"
      className={`${stationStyles.btn} ${stationStyles.btnBig} ${stationStyles.btnBrand}`}
      onClick={() => void onClose()}
      aria-disabled={closing || undefined}
      aria-busy={closing || undefined}
      data-testid="softphone-elsewhere-close"
    >
      {closing ? SOFTPHONE_PAGE_COPY.closing : SOFTPHONE_PAGE_COPY.elsewhereClose}
    </button>
  );

  return (
    <JoinFrame
      who={who}
      view={{ screen: 'softphone_elsewhere', tone: 'quiet', icon: 'device', title: SOFTPHONE_PAGE_COPY.elsewhereTitle, subtitle: SOFTPHONE_PAGE_COPY.elsewhereSubtitle }}
      testId="softphone-elsewhere"
      footLeft={<><EscapeLink toCampaign={false} campaignId="" />{callPending ? null : goThere}</>}
      footRight={callPending ? goThere : close}
    >
      <p className={stationStyles.fatalLine}>{SOFTPHONE_PAGE_COPY.elsewhereBody(there.name)}</p>
      {callPending ? (
        <p className={stationStyles.fatalLine} data-testid="softphone-elsewhere-call-pending">{SOFTPHONE_PAGE_COPY.elsewhereCallOpen(there.name)}</p>
      ) : null}
      {failure ? <p className={stationStyles.refusal} data-testid="softphone-elsewhere-failure">{failure}</p> : null}
    </JoinFrame>
  );
}

/**
 * The 409 `session_on_campaign` answer: the agent is still at a campaign station.
 * The remedy is switching THAT session to the soft phone (§4.2) — queued behind a
 * call or wrap-up exactly like a break — and the station then shows the soft
 * phone in place.
 *
 * ── A campaign session in a sibling account ──────────────────────────────────
 * One live session per agent (across tenants, OS1), so the session may be in another account
 * (`refusal.account_id`). Every route on it is scoped to that account, and so is the
 * station that shows the soft phone in place: switching it with this account's id
 * is a 404, and `/station` in this account cannot open that campaign. So the switch
 * is sent with the session's account and, once it is taken, the CONSOLE moves to
 * that account (`setActiveAccountId`, what the account switcher does), landing on
 * the station: the soft phone then runs entirely in the account its session
 * lives in, with no call made across accounts. "Go to station" moves the same way.
 * When the console cannot switch to that account (it is not in the caller's list)
 * the screen says where the session is and offers no button that would fail.
 */
function CampaignSessionScreen({
  who,
  refusal,
  tenantId,
  accountId,
}: {
  who: Who;
  refusal: SoftphoneSessionOnCampaignRefusal;
  tenantId: string | null;
  accountId: string | null;
}) {
  const navigate = useNavigate();
  const { accounts, setActiveAccountId } = useTenant();
  const [switching, setSwitching] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const stationPath = `/station?campaign=${encodeURIComponent(refusal.campaign_id)}`;
  const midCall = refusal.state === 'reserved' || refusal.state === 'on_call' || refusal.state === 'wrapup';
  const elsewhere = refusal.account_id !== accountId;
  const there = siblingAccount(accounts, refusal);
  const placeName = elsewhere ? there.name ?? 'another account' : null;
  const view: FrameView = {
    screen: 'softphone_on_calls',
    tone: 'quiet',
    icon: 'device',
    title: SOFTPHONE_PAGE_COPY.onCallsTitle,
    subtitle: SOFTPHONE_PAGE_COPY.onCallsSubtitle,
  };

  /**
   * To the station, in the session's account when it is another. Switching
   * account reloads the console, so the station path goes with the switch
   * rather than after it (B26).
   */
  const goToStation = () => {
    if (elsewhere) setActiveAccountId(refusal.account_id, { path: stationPath });
    else navigate(stationPath);
  };

  const onSwitch = async () => {
    if (switching) return;
    setSwitching(true);
    setFailure(null);
    const result = await switchToSoftphone(refusal.session_id, tenantId ?? undefined, refusal.account_id);
    trackAgencySoftphoneSwitch({
      action: 'start',
      queued: result.ok ? Boolean(result.value.pending_state) : false,
      outcome: result.ok ? 'accepted' : 'refused',
      code: result.ok ? null : result.refusal.code,
    });
    if (result.ok) {
      goToStation();
      return;
    }
    setSwitching(false);
    // The station's words for the refusal's code (AS15), the status sense of `dial_failed`.
    setFailure(refusalCopy(result.refusal, 'status'));
  };

  if (elsewhere && !there.switchable) {
    return (
      <JoinFrame who={who} view={view} testId="softphone-on-campaign" footLeft={<EscapeLink toCampaign={false} campaignId="" />}>
        <p className={stationStyles.fatalLine} data-testid="softphone-on-campaign-elsewhere">
          {SOFTPHONE_PAGE_COPY.onCallsCannotMove(refusal.campaign_name, there.name)}
        </p>
      </JoinFrame>
    );
  }

  const goTo = elsewhere ? (
    <button type="button" className={`${stationStyles.btn} ${stationStyles.btnQuiet}`} onClick={goToStation} data-testid="softphone-go-to-station">
      {SOFTPHONE_PAGE_COPY.goToCalls(refusal.campaign_name, placeName)}
    </button>
  ) : (
    <Link className={`${stationStyles.btn} ${stationStyles.btnQuiet}`} to={stationPath} data-testid="softphone-go-to-station">
      {SOFTPHONE_PAGE_COPY.goToCalls(refusal.campaign_name, null)}
    </Link>
  );
  return (
    <JoinFrame
      who={who}
      view={view}
      testId="softphone-on-campaign"
      footLeft={<><EscapeLink toCampaign={false} campaignId="" />{goTo}</>}
      footRight={(
        <button
          type="button"
          className={`${stationStyles.btn} ${stationStyles.btnBig} ${stationStyles.btnGo}`}
          onClick={() => void onSwitch()}
          aria-disabled={switching || undefined}
          aria-busy={switching || undefined}
          data-testid="softphone-switch-from-campaign"
        >
          {switching ? SOFTPHONE_PAGE_COPY.switching : SOFTPHONE_PAGE_COPY.useSoftphone(placeName)}
        </button>
      )}
    >
      <p className={stationStyles.fatalLine}>{SOFTPHONE_PAGE_COPY.onCallsDoing(refusal.campaign_name, placeName, DOING_WORDS[refusal.state] ?? DOING_WORDS.available)}</p>
      <p className={stationStyles.fatalLine}>
        {midCall ? SOFTPHONE_PAGE_COPY.onCallsAfterCall : SOFTPHONE_PAGE_COPY.onCallsNow}
        {placeName ? ` ${SOFTPHONE_PAGE_COPY.onCallsMoves(placeName)}` : ''}
      </p>
      {failure ? <p className={stationStyles.refusal} data-testid="softphone-switch-failure">{failure}</p> : null}
    </JoinFrame>
  );
}
