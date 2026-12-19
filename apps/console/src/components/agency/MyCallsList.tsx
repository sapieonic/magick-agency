import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, Calendar, PhoneOutgoing, RefreshCw, X } from 'lucide-react';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { useTenant } from '../../contexts/TenantContext';
import { getMyCalls } from '../../api/myCalls';
import { getMyCampaigns } from '../../api/agencyStats';
import { attemptDateRange } from '../../utils/agencyAttemptFilters';
import { INVERTED_RANGE_COPY } from '../../utils/agencyCampaignAttemptParams';
import { CallTypeChips } from './CallTypeChips';
import { FiltersCard } from './FiltersCard';
import { MissedFollowUpCell } from './MissedFollowUpCell';
import { getMissedInboundCall } from '../../api/inbound';
import { useMarkMissedHandled } from '../../hooks/useMarkMissedHandled';
import { hasPermission } from '../../utils/permissions';
import { softphonePrefillState } from '../../utils/softphone/prefill';
import { formatCallTimestamp, formatTalkTime } from '../../utils/agencySpineCopy';
import { dayOfInstant } from '../../utils/format/date';
import {
  AGENCY_CALLS_NO_CAMPAIGN,
  AGENCY_CALLS_NO_CAMPAIGN_LABEL,
  type AgencyCallLogTypeFilter,
  type AgencyMyCallbackDue,
  type AgencyMyCallRow,
  type AgencyMyCallsContact,
  type AgencyMyCallsCounts,
  type AgencyMyCallsOutcomeFilter,
} from '../../types/agency-call-log';
import {
  MY_CALLS_CONTACT_COPY,
  MY_CALLS_DATES_OFF_HINT,
  MY_CALLS_FROM_MY_CUSTOMERS,
  MY_CALLS_FROM_PARAM,
  MY_CALLS_OUTCOME_COPY,
  callbackDueCopy,
  myCallsContactChip,
  myCallsParamsWithoutContact,
  myCallsRefusedFilter,
  myCallBackOf,
  myCallCustomer,
  myCallFollowUp,
  myCallOutcome,
  myCallOutcomePlaceholder,
  myCallTypeLine,
  myCallWhatHappened,
  myCallsChips,
  myCallsEmpty,
  myCallsFiltered,
  myCallsFiltersFromParams,
  myCallsParamsForFilters,
  myCallsParamsForType,
  myCallsTypeFromParams,
  type MyCallsFilters,
} from '../../utils/agency/myCalls';
import { isNotDialled } from '../../utils/agency/callLog';
import { PlayRecording } from './station/StationCustomer';
import spine from './SpineListLayout.module.css';
import styles from '../../pages/agency/AgencyCampaignAttemptsPage.module.css';
import own from './MyCallsList.module.css';

const PAGE_SIZE = 50;
/** The missed-call Outcome cell's test ids on this list (each is completed with the row's id). */
const MY_CALLS_FOLLOW_UP_TEST_IDS = { cell: 'my-call-follow-up', callBack: 'my-call-back', markHandled: 'my-call-handled' };

/**
 * The signed-in person's own calls as one list (`docs/call-log.md` §7, CL9): their dials, the
 * soft-phone calls they placed, the inbound calls they answered and the missed calls that are
 * theirs to ring back, newest first, with chips over it. **To follow up** is first: their open
 * missed calls, then the callbacks they booked that are due today or late.
 *
 * No summary and no link to a call's page. A row whose own campaign lets the agent play its
 * recording (`can_play`, CL62) has **Play**, the station's own player over the agent's recording
 * route, which judges every play again. A number its campaign hides from agents arrives masked
 * from the server (`phone_masked`) and is shown as it arrived.
 *
 * The chip is in the URL (`?type=`); `?view=softphone`, the old Soft-phone calls tab, opens the
 * Soft phone chip. So are the filters: the campaign, the dates, an **outcome** on one chosen
 * campaign that offers it (`?outcome=`, CL61) and **one customer** (`?contact_id=`, CL64), shown
 * as a removable "Calls with …" chip; opened from My customers (`?from_list=my_customers`, CL65)
 * it offers the way back. There is no search by number: on a campaign that hides numbers it
 * would let the hidden digits be guessed (CL36).
 */
export function MyCallsList({ softphone, inbound, missedOpen = null }: {
  /** The reader may dial from the soft phone (the flag and `agency.softphone.dial`). */
  softphone: boolean;
  /** Missed calls are on for the reader (`useMissedCallsAccess().available`). */
  inbound: boolean;
  /**
   * The reader's OWN open Missed calls as the page's Missed calls badge counts them, live
   * (`useMissedCallsAccess().count.open`); null while unknown, and for a supervisor, whose badge
   * counts the account's rows. To follow up's badge counts the same rows: when this number is
   * not the one the list last read, what is owed is read again, so the two badges agree.
   */
  missedOpen?: number | null;
}) {
  const { tenantId, accountId, role } = useTenant();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const type = useMemo(() => myCallsTypeFromParams(params), [params]);
  const filters = useMemo(() => myCallsFiltersFromParams(params), [params]);
  /** The campaigns the reader has worked, for the Campaign filter. A courtesy: rows name theirs. */
  const [campaigns, setCampaigns] = useState<Array<{ id: string; name: string }>>([]);
  const [draftCampaign, setDraftCampaign] = useState(() => filters.campaign ?? '');
  const [draftFrom, setDraftFrom] = useState(() => dayOfInstant(filters.from));
  const [draftTo, setDraftTo] = useState(() => dayOfInstant(filters.to));
  const [draftOutcome, setDraftOutcome] = useState(() => filters.outcome ?? '');
  useEffect(() => {
    setDraftCampaign(filters.campaign ?? '');
    setDraftFrom(dayOfInstant(filters.from));
    setDraftTo(dayOfInstant(filters.to));
    setDraftOutcome(filters.outcome ?? '');
  }, [filters]);
  const fromMyCustomers = params.get(MY_CALLS_FROM_PARAM) === MY_CALLS_FROM_MY_CUSTOMERS;

  const [rows, setRows] = useState<AgencyMyCallRow[]>([]);
  const [callbacks, setCallbacks] = useState<AgencyMyCallbackDue[]>([]);
  const [counts, setCounts] = useState<AgencyMyCallsCounts | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [calling, setCalling] = useState<string | null>(null);
  /** CL61: the outcomes the applied campaign may be filtered by (null: none; undefined: no campaign, or not read yet). */
  const [outcomeFilter, setOutcomeFilter] = useState<AgencyMyCallsOutcomeFilter | null | undefined>(undefined);
  /** CL64: who the customer chip is for, as the server named them. */
  const [contact, setContact] = useState<AgencyMyCallsContact | null>(null);
  /** CL64: the customer is not one of the agent's any more (404). */
  const [contactGone, setContactGone] = useState(false);
  /** A filter the server refused since the page was opened, said in plain words. */
  const [notice, setNotice] = useState<string | null>(null);
  const [backHint, setBackHint] = useState(false);
  /** The URL the outcome notice was said for: any later filter or chip change clears it (C5). */
  const noticeParams = useRef<string | null>(null);
  /** The row whose recording plays: starting one pauses any other (one at a time). */
  const [playing, setPlaying] = useState<string | null>(null);
  // A row that leaves the list unmounts its player without a `pause` reaching React, so the mark
  // would stick and keep the last table on screen through every later load: let it go with its row.
  useEffect(() => {
    if (playing !== null && !rows.some((row) => `${row.type}:${row.id}` === playing)) setPlaying(null);
  }, [rows, playing]);
  /** Where focus goes when the chip or "Show all my calls" takes away what had it. */
  const topRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  /**
   * Whose counts are on screen (tenant and account). The chip and the filters are not in it:
   * the counts are what the reader still owes, whatever chip is on and whatever narrows the
   * rows, so a chip tap or a filter change reads the rows again and keeps the counts.
   */
  const countedFor = useRef<string | null>(null);

  const canMarkHandled = hasPermission(role, 'agency.inbound.read');

  useEffect(() => {
    if (!tenantId || !accountId) return undefined;
    let live = true;
    getMyCampaigns(tenantId, accountId)
      .then((entries) => {
        if (!live) return;
        const named = new Map<string, string>();
        for (const entry of entries) if (entry.campaign_name) named.set(entry.campaign_id, entry.campaign_name);
        setCampaigns([...named].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)));
      })
      // The names are a courtesy on top of the calls: the list is shown without the picker's choices.
      .catch(() => { if (live) setCampaigns([]); });
    return () => {
      live = false;
    };
  }, [tenantId, accountId]);

  const load = useCallback(async (chip: AgencyCallLogTypeFilter, active: MyCallsFilters, recount = false) => {
    if (!tenantId || !accountId) return;
    const mine = ++seq.current;
    const countKey = `${tenantId}/${accountId}`;
    const includeCounts = recount || countedFor.current !== countKey;
    setLoading(true);
    setError(null);
    setMoreError(null);
    try {
      const page = await getMyCalls(
        { type: chip, ...sent(active, chip), limit: PAGE_SIZE, ...(includeCounts ? { includeCounts: true } : {}) }, tenantId, accountId,
      );
      if (mine !== seq.current) return;
      setRows(page.rows);
      setCallbacks(page.callbacks_due ?? []);
      setOutcomeFilter(page.outcome_filter);
      setContact(page.contact ?? null);
      setContactGone(false);
      if (includeCounts) {
        setCounts(page.counts ?? null);
        countedFor.current = page.counts ? countKey : null;
      }
      setNextCursor(page.next_cursor);
    } catch (err: unknown) {
      if (mine !== seq.current) return;
      // The rows on screen belong to the previous chip: a failed load shows none.
      setRows([]);
      setCallbacks([]);
      setNextCursor(null);
      const refused = myCallsRefusedFilter(err);
      if (refused === 'outcome') {
        // CL61: the outcome is no longer offered (the supervisor changed the filter): every
        // outcome is shown, and the page says why. Clearing the URL reads the list again.
        setNotice(MY_CALLS_OUTCOME_COPY.changed);
        setParams((current) => {
          const next = myCallsParamsForFilters(current, { ...myCallsFiltersFromParams(current), outcome: null });
          noticeParams.current = next.toString();
          return next;
        }, { replace: true });
        return;
      }
      if (refused === 'contact') {
        setContact(null);
        setContactGone(true);
        return;
      }
      setError(getErrorMessage(err, 'Could not load your calls.'));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [tenantId, accountId, setParams]);

  useEffect(() => {
    void load(type, filters);
  }, [load, type, filters]);

  // The outcome notice is about the search it was said for: a filter or chip change clears it.
  useEffect(() => {
    if (noticeParams.current !== null && noticeParams.current === params.toString()) return;
    noticeParams.current = null;
    setNotice(null);
  }, [params]);

  /**
   * The Missed calls badge moved (a call was just missed, or one was handled on the Missed
   * list): read what is owed again. Under To follow up the list itself changed, so it is read
   * again with its counts; under another chip only the counts are, and the rows and pages on screen stay.
   * Asked once for each number the badge shows, so a count the two reads never agree on (a row
   * changing between them) cannot loop.
   */
  const followedMissed = useRef<number | null>(null);
  useEffect(() => {
    if (missedOpen === null || loading || counts === null || !tenantId || !accountId) return;
    if (missedOpen === counts.missed_open) {
      followedMissed.current = null;
      return;
    }
    if (followedMissed.current === missedOpen) return;
    followedMissed.current = missedOpen;
    if (type === 'to_follow_up') {
      void load(type, filters, true);
      return;
    }
    const mine = seq.current;
    getMyCalls({ type, ...sent(filters, type), limit: 1, includeCounts: true }, tenantId, accountId)
      .then((page) => {
        if (mine === seq.current && page.counts) setCounts(page.counts);
      })
      // The badge keeps its last number; the next read of the list brings a new one.
      .catch(() => undefined);
  }, [missedOpen, counts, loading, type, filters, load, tenantId, accountId]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    const mine = seq.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await getMyCalls({ type, ...sent(filters, type), limit: PAGE_SIZE, cursor: nextCursor }, tenantId ?? undefined, accountId ?? undefined);
      if (mine !== seq.current) return;
      setRows((current) => [...current, ...page.rows]);
      setNextCursor(page.next_cursor);
    } catch (err: unknown) {
      if (mine === seq.current) setMoreError(getErrorMessage(err, 'Could not load older calls.'));
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, type, filters, tenantId, accountId]);

  const choose = useCallback((next: AgencyCallLogTypeFilter) => {
    setParams(myCallsParamsForType(params, next), { replace: true });
  }, [params, setParams]);

  /** Refresh, and after Mark handled: the list and what is owed, both read again. */
  const reload = useCallback(() => {
    void load(type, filters, true);
  }, [load, type, filters]);
  /** Mark handled: the Missed list's own action. The list and the badge are read again. */
  const { marking, rowError, setRowError, markHandled } = useMarkMissedHandled(reload);

  /**
   * Call back: the soft phone with the caller's number on the pad, the call's campaign chosen
   * and the missed call's id, so the call placed is linked to it (CL1). Nothing is dialled until
   * the agent presses Call. Where the list shows the number hidden, it is not in the list at
   * all: this one Missed row is read by its id at this moment (the Missed list's own rule for
   * whose row it is), for the pad. By id, so it is found however many rows the agent has open.
   */
  const callBack = useCallback(async (row: AgencyMyCallRow) => {
    if (calling) return;
    setRowError(null);
    let number = row.phone_masked ? null : row.phone;
    if (!number) {
      setCalling(row.id);
      try {
        number = (await getMissedInboundCall(row.id, tenantId ?? undefined, accountId ?? undefined)).from_e164;
      } catch {
        number = null;
      } finally {
        setCalling(null);
      }
    }
    if (!number) {
      setRowError({ id: row.id, message: 'We could not open this call on the soft phone. Open Missed calls and call back from there.' });
      return;
    }
    navigate('/dialer/phone', {
      state: softphonePrefillState({ number, campaignId: row.campaign_id, inboundCallId: row.id }),
    });
  }, [calling, tenantId, accountId, navigate, setRowError]);

  const chips = useMemo(() => myCallsChips(counts, type, { softphone, inbound }), [counts, type, softphone, inbound]);
  /** To follow up is everyone still owed a call, whatever the dates (CL14): the date fields say so. */
  const datesOff = type === 'to_follow_up';
  const filtered = myCallsFiltered(filters);
  // Ids compared ignoring case: the URL may carry an id typed or pasted in capitals, the server answers in lower case.
  const sameId = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
  // Opened from "See calls" the list carries the customer's own campaign: that alone is not a
  // filter the agent chose, so a customer with no calls reads "yet", not "match" (C1).
  const onlyTheirCampaign = Boolean(filters.contact) && (filters.campaign === null || sameId(filters.campaign, contact?.campaign_id))
    && !filters.from && !filters.to && !filters.outcome;
  const empty = myCallsEmpty(type, onlyTheirCampaign ? false : datesOff ? filters.campaign !== null : filtered, Boolean(filters.contact));
  const invertedRange = !datesOff && Boolean(draftFrom && draftTo && draftFrom > draftTo);
  /**
   * CL61: the outcome filter is offered for the campaign applied, while the form still names it
   * (another campaign's outcomes are read once it is applied), never under To follow up.
   */
  const outcomeChoices = outcomeFilter && outcomeFilter.outcomes.length > 0 && sameId(outcomeFilter.campaign_id, filters.campaign)
    ? outcomeFilter.outcomes
    : null;
  const outcomeOffered = outcomeChoices !== null && draftCampaign === filters.campaign;
  // Said only where it can help: never under To follow up, which no outcome narrows.
  const outcomeHint = datesOff ? null : !draftCampaign || draftCampaign === AGENCY_CALLS_NO_CAMPAIGN
    ? MY_CALLS_OUTCOME_COPY.chooseCampaign
    : draftCampaign !== filters.campaign ? MY_CALLS_OUTCOME_COPY.applyFirst : null;
  const apply = () => {
    setNotice(null);
    setParams(myCallsParamsForFilters(params, {
      campaign: draftCampaign || null,
      ...{ from: null, to: null, ...attemptDateRange(draftFrom, draftTo) },
      outcome: outcomeOffered && draftOutcome ? draftOutcome : null,
    }), { replace: true });
  };
  const clear = () => {
    setNotice(null);
    setParams(myCallsParamsForFilters(params, { campaign: null, from: null, to: null, outcome: null }), { replace: true });
  };
  /**
   * The customer chip's ✕ and "Show all my calls": every call again, no way back to a list it no
   * longer came from, the refusal gone at once, and focus on the list's top rather than <body>.
   */
  const removeContact = () => {
    setBackHint(false);
    setContactGone(false);
    setParams(myCallsParamsWithoutContact(params), { replace: true });
    topRef.current?.focus();
  };
  /**
   * "Back to My customers" (CL65): My customers is the panel over the station, in the tab this
   * one was opened from, so going back is closing this tab. Where it is shown is said first, so a
   * browser that keeps the tab open (one the agent opened themselves) never leaves the press
   * silent; no timer is left behind. (`noopener` means `window.opener` is null even for a tab
   * "See calls" opened, so it cannot tell the two apart.)
   */
  const backToMyCustomers = () => {
    setBackHint(true);
    window.close();
  };
  const chipText = myCallsContactChip(contact);
  const nothing = rows.length === 0 && callbacks.length === 0;
  const now = new Date();
  const playable = rows.some((row) => row.can_play === true);

  return (
    <div>
      <div className={own.bar} ref={topRef} tabIndex={-1} data-testid="my-calls-top">
        <CallTypeChips chips={chips} selected={type} onChoose={choose} label="Which calls" testIdPrefix="my-calls" badgesOnly />
        <button type="button" className={`${spine.actionButton} btn-secondary`} onClick={reload} disabled={loading} aria-label="Refresh my calls">
          <RefreshCw size={16} />
          Refresh
        </button>
      </div>

      {filters.contact && !contactGone && (
        <div className={own.contactBar} data-testid="my-calls-contact-bar">
          <span className={own.contactChip} data-testid="my-calls-contact-chip">
            <span>{chipText}</span>
            <button
              type="button"
              className={own.contactRemove}
              onClick={removeContact}
              aria-label={MY_CALLS_CONTACT_COPY.remove(chipText)}
              data-testid="my-calls-contact-remove"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </span>
          {fromMyCustomers && (
            <button type="button" className="btn-secondary" onClick={backToMyCustomers} data-testid="my-calls-back">
              <ArrowLeft size={16} aria-hidden="true" />
              {MY_CALLS_CONTACT_COPY.back}
            </button>
          )}
          {backHint && <p className={own.contactHint} role="status" data-testid="my-calls-back-hint">{MY_CALLS_CONTACT_COPY.backHint}</p>}
        </div>
      )}

      {notice && <p className={spine.filterError} role="status" data-testid="my-calls-notice">{notice}</p>}

      <FiltersCard activeCount={(filters.campaign ? 1 : 0) + ((filters.from || filters.to) && !datesOff ? 1 : 0) + (filters.outcome && !datesOff ? 1 : 0)}>
        <div className={spine.fieldRow}>
          <label className={spine.field}>
            <span className={spine.fieldLabel}>Campaign</span>
            <span className={spine.inputWrap}>
              <select
                className={spine.fieldInput}
                value={draftCampaign}
                onChange={(e) => setDraftCampaign(e.target.value)}
                data-testid="my-calls-campaign-filter"
              >
                <option value="">All campaigns</option>
                <option value={AGENCY_CALLS_NO_CAMPAIGN}>{AGENCY_CALLS_NO_CAMPAIGN_LABEL}</option>
                {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                {draftCampaign && draftCampaign !== AGENCY_CALLS_NO_CAMPAIGN && !campaigns.some((c) => c.id === draftCampaign) && (
                  <option value={draftCampaign}>One campaign</option>
                )}
              </select>
            </span>
          </label>
          <label className={spine.field}>
            <span className={spine.fieldLabel}>From date</span>
            <span className={spine.inputWrap}>
              <Calendar size={14} className={spine.inputIcon} aria-hidden="true" />
              <input type="date" className={spine.fieldInput} value={draftFrom} onChange={(e) => setDraftFrom(e.target.value)} disabled={datesOff} />
            </span>
          </label>
          <label className={spine.field}>
            <span className={spine.fieldLabel}>To date</span>
            <span className={spine.inputWrap}>
              <Calendar size={14} className={spine.inputIcon} aria-hidden="true" />
              <input
                type="date"
                className={spine.fieldInput}
                value={draftTo}
                onChange={(e) => setDraftTo(e.target.value)}
                disabled={datesOff}
                aria-describedby={datesOff ? 'my-calls-dates-off' : undefined}
              />
            </span>
            {datesOff && <span className={styles.fieldHint} id="my-calls-dates-off" data-testid="my-calls-dates-off">{MY_CALLS_DATES_OFF_HINT}</span>}
          </label>
          {outcomeOffered ? (
            <label className={spine.field}>
              <span className={spine.fieldLabel}>{MY_CALLS_OUTCOME_COPY.label}</span>
              <span className={spine.inputWrap}>
                <select
                  className={`${spine.fieldInput} ${own.touchTarget}`}
                  value={draftOutcome}
                  onChange={(e) => setDraftOutcome(e.target.value)}
                  disabled={datesOff}
                  aria-describedby={datesOff ? 'my-calls-outcome-off' : undefined}
                  data-testid="my-calls-outcome-filter"
                >
                  <option value="">{MY_CALLS_OUTCOME_COPY.every}</option>
                  {outcomeChoices!.map((o) => <option key={o.code} value={o.code}>{o.label}</option>)}
                </select>
              </span>
              {datesOff && (
                <span className={styles.fieldHint} id="my-calls-outcome-off" data-testid="my-calls-outcome-off">{MY_CALLS_OUTCOME_COPY.notOnFollowUp}</span>
              )}
            </label>
          ) : outcomeHint ? (
            <p className={styles.fieldHint} data-testid="my-calls-outcome-hint">{outcomeHint}</p>
          ) : null}
        </div>
        <div className={spine.filterFooter}>
          {invertedRange && (
            <p className={spine.filterError} role="alert">
              <AlertCircle size={13} aria-hidden="true" />
              {INVERTED_RANGE_COPY}
            </p>
          )}
          <div className={spine.filterActions}>
            <button type="button" className="btn-primary" onClick={apply} disabled={invertedRange} data-testid="my-calls-apply">Apply</button>
            {filtered && <button type="button" className="btn-secondary" onClick={clear} data-testid="my-calls-clear">Clear</button>}
          </div>
        </div>
      </FiltersCard>

      {error && <ErrorAlert message={error} onRetry={() => void load(type, filters)} />}
      {contactGone && (
        <div className={own.contactGone} role="alert" data-testid="my-calls-contact-gone">
          <p>{MY_CALLS_CONTACT_COPY.notFound}</p>
          <button type="button" className="btn-secondary" onClick={removeContact}>{MY_CALLS_CONTACT_COPY.showAll}</button>
        </div>
      )}
      {loading && <LoadingSpinner />}

      {!loading && !error && !contactGone && nothing && (
        <EmptyState icon={<PhoneOutgoing size={32} />} title={empty.title} description={empty.description} />
      )}

      {/* A refresh while a recording plays keeps the table, so the player is not cut off. */}
      {(!loading || playing !== null) && rows.length > 0 && (
        <div className={spine.tableWrap}>
          <table className={spine.table}>
            <caption className={styles.srOnly}>
              {type === 'to_follow_up' ? 'Missed calls you still owe a call back, newest first' : 'Your calls, newest first'}
            </caption>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Type</th>
                <th scope="col">Customer</th>
                <th scope="col">Campaign</th>
                <th scope="col">What happened</th>
                <th scope="col">Outcome</th>
                <th scope="col">Talk time</th>
                {playable && <th scope="col">Recording</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const customer = myCallCustomer(row);
                const happened = myCallWhatHappened(row);
                const followUp = myCallFollowUp(row);
                const outcome = myCallOutcome(row);
                const backOf = myCallBackOf(row);
                return (
                  <tr
                    key={`${row.type}:${row.id}`}
                    data-testid={`my-call-row-${row.id}`}
                    data-type={row.type}
                    className={isNotDialled(row) ? styles.notDialled : undefined}
                  >
                    <td className={styles.when}>{formatCallTimestamp(row.created_at)}</td>
                    <td>
                      <span className={styles.type} data-type={row.type} data-testid={`my-call-type-${row.id}`}>{myCallTypeLine(row)}</span>
                      {backOf && <span className={styles.secondLine}>{backOf}</span>}
                    </td>
                    <td data-testid={`my-call-customer-${row.id}`}>
                      {customer.name && <span>{customer.name}</span>}
                      <span className={customer.name ? styles.secondLine : row.phone === null ? styles.mutedCell : styles.numeric}>
                        {customer.number}
                      </span>
                    </td>
                    <td data-testid={`my-call-campaign-${row.id}`}>
                      {row.campaign_name ?? (
                        <span className={styles.mutedCell}>{row.campaign_id ? 'Campaign' : AGENCY_CALLS_NO_CAMPAIGN_LABEL}</span>
                      )}
                    </td>
                    <td>
                      <span className={styles.outcome} data-outcome={happened.key} data-testid={`my-call-happened-${row.id}`}>{happened.text}</span>
                      {happened.detail && <span className={styles.secondLine}>{happened.detail}</span>}
                    </td>
                    <td>
                      {followUp ? (
                        <MissedFollowUpCell
                          rowId={row.id}
                          followUp={followUp}
                          onCallBack={softphone && row.phone !== null ? () => void callBack(row) : null}
                          callBackDisabled={calling !== null}
                          onMarkHandled={canMarkHandled ? () => void markHandled(row) : null}
                          marking={marking}
                          error={rowError?.id === row.id ? rowError.message : null}
                          testIds={MY_CALLS_FOLLOW_UP_TEST_IDS}
                        />
                      ) : (
                        <>
                          <span className={outcome ? undefined : styles.mutedCell} data-testid={`my-call-outcome-${row.id}`}>
                            {outcome ?? myCallOutcomePlaceholder(row)}
                          </span>
                          {/* The agent's own notes, as text. */}
                          {row.notes && <span className={styles.secondLine}>{row.notes}</span>}
                        </>
                      )}
                    </td>
                    <td className={styles.numeric}>{formatTalkTime(row.talk_seconds)}</td>
                    {playable && (
                      <td className={own.playCell} data-testid={`my-call-recording-${row.id}`}>
                        {row.can_play ? (
                          <PlayRecording
                            callType={row.type}
                            callId={row.id}
                            testIdPrefix={`my-call-${row.id}`}
                            active={playing === null || playing === `${row.type}:${row.id}`}
                            onPlaying={() => setPlaying(`${row.type}:${row.id}`)}
                            onStopped={() => setPlaying((current) => (current === `${row.type}:${row.id}` ? null : current))}
                          />
                        ) : null}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loading && type === 'to_follow_up' && callbacks.length > 0 && (
        <section className={own.callbacks} aria-labelledby="my-calls-callbacks-title" data-testid="my-calls-callbacks">
          <h2 id="my-calls-callbacks-title" className={own.callbacksTitle}>Callbacks due</h2>
          <ul className={own.callbackList}>
            {callbacks.map((callback) => {
              const copy = callbackDueCopy(callback, now);
              return (
                <li key={callback.contact_id} className={own.callback} data-testid={`my-callback-${callback.contact_id}`}>
                  <span className={own.callbackWho}>{callback.customer_name ?? 'A customer'}</span>
                  <span className={copy.late ? own.late : own.due}>{copy.due}</span>
                  <span className={styles.secondLine}>
                    {[callback.campaign_name, copy.booked].filter(Boolean).join(' · ')}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {moreError && <p className={spine.filterError} role="alert">{moreError}</p>}
      {!loading && nextCursor && (
        <div className={spine.more}>
          <button type="button" className="btn-secondary" onClick={() => void loadMore()} disabled={loadingMore} data-testid="my-calls-load-more">
            {loadingMore ? 'Loading…' : 'Load older calls'}
          </button>
        </div>
      )}
    </div>
  );
}

export default MyCallsList;

/**
 * The filters as the read takes them. The outcome is not sent under To follow up (CL61: the
 * server refuses it there; its select says why), as the dates are kept off it by the server.
 */
function sent(filters: MyCallsFilters, chip?: AgencyCallLogTypeFilter): { campaign?: string; from?: string; to?: string; outcome?: string; contact?: string } {
  return {
    ...(filters.campaign ? { campaign: filters.campaign } : {}),
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.to ? { to: filters.to } : {}),
    ...(filters.outcome && chip !== 'to_follow_up' ? { outcome: filters.outcome } : {}),
    ...(filters.contact ? { contact: filters.contact } : {}),
  };
}
