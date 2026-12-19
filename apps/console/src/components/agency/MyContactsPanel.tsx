import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { History, PhoneOutgoing, RotateCcw, Search, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { myCustomerCallsLink } from '../../utils/agencyStationExit';
import { customerNameFrom } from '@magick-agency/domain/customer-name';
import { useTenant } from '../../contexts/TenantContext';
import { useDialogFocus } from '@magick-agency/web-ui/hooks/useDialogFocus';
import { getMyContactsSummary, listMyContacts } from '../../api/agencyAssignment';
import { callMyContact, retryMyContacts } from '../../api/agencyMyContacts';
import { errorCode } from '../../utils/agencyErrors';
import { formatSpineTimestamp } from '../../utils/agencySpineCopy';
import { myCallerIdLine } from '../../utils/agencyAgentCallerIdCopy';
import {
  MY_CONTACT_FILTER_BUCKETS,
  agentRetryRefusal,
  contactCallGate,
  type CallGate,
  overrideBadge,
  showRetryNotReached,
  MY_CONTACT_BUCKET_LABELS,
  MY_CONTACTS_SEARCH_COPY,
  hasDigit,
  myContactsRefusedField,
} from '../../utils/agencyMyContactsCopy';
import { overrideNoteBlock, overrideNoteLength } from '../../utils/softphone/overrides';
import { formatCount, plural } from '../../utils/format/number';
import {
  trackAgencyAgentRetry,
  trackAgencyMyContactCall,
  trackAgencyMyContactsOpened,
} from '../../analytics/events';
import { AGENCY_OVERRIDE_NOTE_MAX, AGENCY_OVERRIDE_NOTE_MIN } from '@magick-agency/contracts/agency';
import type { AgencyAgentState, AgencyQueueState } from '../../types/agency';
import { phoneForDisplay } from '../../utils/agency/stationFormat';
import { useTenantAccess } from '../../contexts/TenantAccessContext';
import { ON_HOLD_CONTROL_HINT } from '../../utils/tenantAccessCopy';
import type {
  AgencyAgentRetryErrorCode,
  AgencyAssignmentMode,
  AgencyMyContact,
  AgencyMyContactBucket,
  AgencyMyContactsQuery,
  AgencyMyContactsSummary,
} from '@magick-agency/contracts/api/agency/assignment';
import styles from './MyContactsPanel.module.css';

/**
 * My contacts: the agent's own contacts on this campaign, from the station.
 *
 * ── Why a panel over the station, and not a column or a page ────────────────
 * The station's rules (`AgentConsolePage`) freeze its geometry and its tab
 * order, and the idle guide is deliberately text only: an interactive list in
 * the middle column while idle would put controls into the tab sequence
 * between "waiting" and "connected", the moment a misclick hangs up on a person.
 * A sibling page (`/dialer/contacts`) keeps the station rules but closes the
 * station socket — and "Call" places a call on THIS station's session, which
 * would then ring with no console attached.
 *
 * So it is a modal panel opened from the header: the console underneath does
 * not move and keeps its socket, the panel traps its own focus, and the header
 * button is refused in place (with the reason) while a call is reserved, live or
 * in wrap-up. A `reserved` frame closes it — the parent unmounts it the moment
 * the agent state leaves the idle states — so a call never lands behind it.
 *
 * Every refusal is an `AgencyAgentRetryErrorCode`, worded by
 * `agentRetryRefusal`.
 *
 * ── "See calls" (CL65) ──────────────────────────────────────────────────────
 * Each row offers the customer's calls: My calls filtered to them (`contact_id`) and their
 * campaign, with their recordings where the campaign lets the agent play them. In a NEW tab, as
 * the station's own My calls link is (`myCustomerCallsLink`, `utils/agencyStationExit.ts`), so
 * the station keeps its socket and its place in the queue.
 */

const PAGE_SIZE = 25;

/** The search the list shows: what the filter form held when Search (or a count) was pressed. */
interface AppliedFilters {
  bucket: AgencyMyContactBucket | '';
  phone: string;
  q: string;
  /** AV8: an outcome code the campaign lets its agents filter by; '' for every outcome. */
  outcome?: string;
}

/** The list read for `applied`; with `cursor`, the page after it. */
function queryOf(campaignId: string, applied: AppliedFilters, cursor?: string): AgencyMyContactsQuery {
  return {
    campaign_id: campaignId,
    ...(applied.bucket ? { bucket: [applied.bucket] } : {}),
    ...(applied.phone ? { phone: applied.phone } : {}),
    ...(applied.q ? { q: applied.q } : {}),
    ...(applied.outcome ? { last_disposition: [applied.outcome] } : {}),
    ...(cursor ? { cursor } : {}),
    limit: PAGE_SIZE,
  };
}

export interface MyContactsPanelProps {
  campaignId: string;
  campaignName?: string | null;
  assignmentMode: AgencyAssignmentMode | null;
  /** The station session "Call" dials from; null while it is not connected. */
  sessionId: string | null;
  agentState: AgencyAgentState;
  dialing: boolean;
  /** The agent's queue as the station states it (`outside_calling_hours` asks for a note up front). */
  queue: AgencyQueueState | null;
  onClose: () => void;
  /** A call was placed: the station takes it from here. */
  onCalled: (contact: AgencyMyContact) => void;
  /** Injectable clock for the due-now test. */
  now?: () => number;
}

/** Why the note prompt opened: the window is closed and this contact may be called outside it. */
export const NOTE_NEEDED_REASON =
  'It is outside calling hours for this work. You may still call this customer. Say why in a note.';

/** Under the title: what each row's "See calls" opens (CL65). */
export const SEE_CALLS_NOTE = 'See calls opens a customer’s calls in a new tab. Your station stays open here.';

/** A disabled Call's reason while the note prompt is open for another contact. */
export const NOTE_PROMPT_OPEN_REASON = 'Finish or cancel the note above first.';

/** A pending "Call" waiting for the agent's calling-hours note. */
interface NotePrompt {
  contact: AgencyMyContact;
  /** Why the note is asked for (the server's refusal, or the closed window up front). */
  reason: string;
}

export function MyContactsPanel({
  campaignId,
  campaignName,
  assignmentMode,
  sessionId,
  agentState,
  dialing,
  queue,
  onClose,
  onCalled,
  now = Date.now,
}: MyContactsPanelProps) {
  const { tenantId, accountId } = useTenant();
  const panelRef = useRef<HTMLDivElement>(null);

  const [summary, setSummary] = useState<AgencyMyContactsSummary | null>(null);
  const [rows, setRows] = useState<AgencyMyContact[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** An action's outcome, in words, in the panel's one polite live region. */
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const [bucket, setBucket] = useState<AgencyMyContactBucket | ''>('');
  const [phone, setPhone] = useState('');
  const [text, setText] = useState('');
  const [applied, setApplied] = useState<AppliedFilters>({ bucket: '', phone: '', q: '' });
  /** AV8: the outcome chosen in the form (applied with Search). */
  const [outcome, setOutcome] = useState('');

  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [confirmRetry, setConfirmRetry] = useState(false);
  // On hold (docs/tenant-access.md TA4) neither Call nor Retry can go through: both are disabled.
  const { readOnly } = useTenantAccess();
  const heldTitle = readOnly ? ON_HOLD_CONTROL_HINT : undefined;
  const [busy, setBusy] = useState<string | null>(null);
  // Escape closes the panel, except while a call or retry is in flight.
  useDialogFocus({ open: true, dialogRef: panelRef, onEscape: () => { if (busy === null) onClose(); } });
  const [notePrompt, setNotePrompt] = useState<NotePrompt | null>(null);
  const [note, setNote] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    trackAgencyMyContactsOpened({ campaign_id: campaignId, assignment_mode: assignmentMode });
  }, [campaignId, assignmentMode]);

  /*
    The summary counts do not depend on the search, so a search reads only the
    list. The summary is read with it on open, when the campaign changes, after a
    retry, and on the next load after one that did not land (failed, or was
    overtaken by a newer search), so a failed summary is retried as before.
  */
  const needsSummary = useRef(true);
  useEffect(() => {
    needsSummary.current = true;
  }, [campaignId, tenantId, accountId]);

  const load = useCallback(async () => {
    if (!tenantId || !accountId) return;
    const mine = ++seq.current;
    const withSummary = needsSummary.current;
    setLoading(true);
    setError(null);
    try {
      const [nextSummary, page] = await Promise.all([
        withSummary ? getMyContactsSummary(campaignId, tenantId, accountId) : null,
        listMyContacts(queryOf(campaignId, applied), tenantId, accountId),
      ]);
      if (mine !== seq.current) return;
      if (nextSummary) {
        setSummary(nextSummary);
        needsSummary.current = false;
      }
      setRows(page.rows);
      setCursor(page.next_cursor);
      setPicked(new Set());
    } catch (err: unknown) {
      if (mine !== seq.current) return;
      // AV8, AV14: a search the campaign's setting refuses (it may have changed since the summary
      // was read). Said in plain words, and the summary read again with the next load.
      const refused = myContactsRefusedField(err);
      if (refused === 'last_disposition') {
        needsSummary.current = true;
        setOutcome('');
        setNotice({ tone: 'error', text: MY_CONTACTS_SEARCH_COPY.outcomeFilterChanged });
        setApplied((current) => ({ ...current, outcome: '' }));
        return;
      }
      if (refused === 'phone' || refused === 'q') {
        needsSummary.current = true;
        setError(refused === 'phone' ? MY_CONTACTS_SEARCH_COPY.maskedPhone : MY_CONTACTS_SEARCH_COPY.maskedDigits);
        return;
      }
      setError(agentRetryRefusal(err, 'We could not get your customers. Try again.'));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [campaignId, tenantId, accountId, applied]);

  useEffect(() => {
    void load();
  }, [load]);

  const onLoadMore = useCallback(async () => {
    if (!cursor || !tenantId || !accountId) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const page = await listMyContacts(queryOf(campaignId, applied, cursor), tenantId, accountId);
      if (mine !== seq.current) return;
      setRows((current) => [...current, ...page.rows]);
      setCursor(page.next_cursor);
    } catch (err: unknown) {
      setNotice({ tone: 'error', text: agentRetryRefusal(err, 'We could not get more customers. Try again.') });
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, campaignId, tenantId, accountId, applied]);

  /**
   * AV3: this campaign hides customers' numbers from its agents (the server sends them masked).
   * The summary says so whatever the list holds; an older server's rows say it instead.
   */
  const numbersHidden = summary?.phone_display !== undefined
    ? summary.phone_display === 'masked'
    : rows.some((row) => row.phone_display === 'masked');

  // AV8: the outcomes the campaign lets its agents filter by, with their counts; none when it does not.
  const outcomeFilter = summary?.outcome_filter && summary.outcome_filter.outcomes.length > 0 ? summary.outcome_filter : null;
  // An outcome no longer offered (the filter turned off, or the outcome taken off it) is cleared,
  // in the form and in the search shown, so the list never asks for what the server refuses.
  useEffect(() => {
    if (summary === null) return;
    const offered = (code: string | undefined) => !code || (outcomeFilter?.outcomes.some((o) => o.code === code) ?? false);
    if (!offered(outcome)) setOutcome('');
    if (!offered(applied.outcome)) setApplied((current) => ({ ...current, outcome: '' }));
  }, [summary, outcomeFilter, outcome, applied.outcome]);

  const onSearch = (event: FormEvent) => {
    event.preventDefault();
    // AV14: where numbers are hidden the server searches only a whole number (`+` and its digits)
    // and refuses a word search with a digit in it.
    if (numbersHidden && phone.trim() !== '' && !phone.trim().startsWith('+')) {
      setNotice({ tone: 'error', text: MY_CONTACTS_SEARCH_COPY.maskedPhone });
      return;
    }
    if (numbersHidden && hasDigit(text)) {
      setNotice({ tone: 'error', text: MY_CONTACTS_SEARCH_COPY.maskedDigits });
      return;
    }
    setApplied({ bucket, phone: phone.trim(), q: text.trim(), outcome });
  };

  const pickBucket = (next: AgencyMyContactBucket) => {
    const value = applied.bucket === next ? '' : next;
    setBucket(value);
    setApplied((current) => ({ ...current, bucket: value }));
  };

  // ── Retry not reached ───────────────────────────────────────────────────────
  const retryScope: 'all' | 'selected' = picked.size > 0 ? 'selected' : 'all';
  const retryCount = picked.size > 0 ? picked.size : (summary?.retry.eligible ?? 0);

  const onRetry = useCallback(async () => {
    if (!tenantId || !accountId) return;
    setBusy('retry');
    setNotice(null);
    const ids = [...picked];
    const event = { campaign_id: campaignId, scope: retryScope, requested: retryCount };
    try {
      const result = await retryMyContacts(
        { campaign_id: campaignId, ...(ids.length > 0 ? { contact_ids: ids } : { all: true }) },
        tenantId,
        accountId,
      );
      trackAgencyAgentRetry({
        ...event,
        outcome: 'reopened',
        reopened: result.reopened,
        skipped_total: result.skipped_total,
        code: null,
      });
      setNotice({
        tone: 'ok',
        text: `${plural(result.reopened, 'contact')} back in your queue — they’ll be dialled as they come up.`
          + (result.skipped_total > 0
            ? ` ${formatCount(result.skipped_total)} couldn’t be retried.`
            : ''),
      });
      setConfirmRetry(false);
      needsSummary.current = true;
      await load();
    } catch (err: unknown) {
      trackAgencyAgentRetry({
        ...event,
        outcome: 'refused',
        reopened: 0,
        skipped_total: 0,
        code: errorCode(err) as AgencyAgentRetryErrorCode | null,
      });
      setNotice({ tone: 'error', text: agentRetryRefusal(err, 'Nobody was called again. Try again.') });
      setConfirmRetry(false);
    } finally {
      setBusy(null);
    }
  }, [tenantId, accountId, picked, campaignId, retryScope, retryCount, load]);

  // ── Call one contact ──────────────────────────────────────────────────────
  const placeCall = useCallback(async (contact: AgencyMyContact, overrideNote?: string) => {
    if (!tenantId || !accountId || !sessionId) return;
    setBusy(contact.id);
    setNotice(null);
    const event = { campaign_id: campaignId, bucket: contact.bucket, with_override_note: overrideNote !== undefined };
    try {
      const result = await callMyContact(
        contact.id,
        {
          campaign_id: campaignId,
          session_id: sessionId,
          ...(overrideNote !== undefined ? { override_note: overrideNote.trim() } : {}),
        },
        tenantId,
        accountId,
      );
      trackAgencyMyContactCall({
        ...event,
        outcome: 'placed',
        code: null,
        override_applied_count: result.override_applied.length,
        retry_round_spent: result.retry_round_spent,
      });
      setNotePrompt(null);
      setNote('');
      onCalled(contact);
    } catch (err: unknown) {
      const code = errorCode(err) as AgencyAgentRetryErrorCode | null;
      trackAgencyMyContactCall({
        ...event,
        outcome: 'refused',
        code,
        override_applied_count: 0,
        retry_round_spent: false,
      });
      const message = agentRetryRefusal(err, 'The call was not placed. Try again.');
      if (code === 'override_note_invalid' && overrideNote === undefined) {
        // The contact's window is closed and it holds an unspent calling-hours
        // override: the server asks for the agent's reason (`override_note_invalid`
        // with no note sent; without the override it would be
        // `outside_calling_hours`). Ask for the note instead of only refusing.
        setNotePrompt({ contact, reason: NOTE_NEEDED_REASON });
      } else if (notePrompt?.contact.id === contact.id) {
        // A refusal of the prompt's own call (a note that was sent included) stays
        // inside the prompt, beside the note. Never re-targeted to another contact.
        setNotePrompt({ contact, reason: message });
      } else {
        setNotice({ tone: 'error', text: message });
      }
    } finally {
      setBusy(null);
    }
  }, [tenantId, accountId, sessionId, campaignId, onCalled, notePrompt]);

  const onCall = (contact: AgencyMyContact) => {
    // Known to be outside the window already: the note is needed, so ask first.
    if (contact.override?.calling_hours && queue?.reason === 'outside_calling_hours') {
      setNotePrompt({ contact, reason: NOTE_NEEDED_REASON });
      return;
    }
    void placeCall(contact);
  };

  const station = useMemo(() => ({ sessionId, agentState, dialing }), [sessionId, agentState, dialing]);
  // The row checkboxes pick what "Retry" sends, so they exist only while it is offered.
  const retryOffered = summary !== null && showRetryNotReached(summary);
  const nowMs = now();
  const noteLength = overrideNoteLength(note);

  const countButton = (key: AgencyMyContactBucket, label: string, extra?: string | null) => (
    <button
      type="button"
      className={styles.count}
      aria-pressed={applied.bucket === key}
      onClick={() => pickBucket(key)}
      data-testid={`my-count-${key}`}
    >
      <span className={styles.countValue}>{formatCount(summary?.counts[key] ?? 0)}</span>
      <span className={styles.countLabel}>{label}</span>
      {extra ? <span className={styles.countExtra}>{extra}</span> : null}
    </button>
  );

  return (
    <div className={styles.overlay} role="presentation" onClick={() => { if (busy === null) onClose(); }}>
      <div
        ref={panelRef}
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="my-contacts-title"
        onClick={(event) => event.stopPropagation()}
        data-testid="my-contacts"
      >
        <div className={styles.header}>
          <div>
            <h2 className={styles.title} id="my-contacts-title">My customers</h2>
            <p className={styles.subtitle}>
              {campaignName ? `The customers given to you on ${campaignName}.` : 'The customers given to you.'}
            </p>
            {/* What "See calls" does, said where a phone shows it (a tooltip never shows on touch). */}
            <p className={styles.subtitle} data-testid="my-see-calls-note">{SEE_CALLS_NOTE}</p>
            {/* A dedicated caller ID (DN1): every call to these contacts goes out
                from it. Null is the campaign's shared rotation, which needs no line. */}
            {summary?.caller_id ? (
              <p className={styles.subtitle} data-testid="my-caller-id">{myCallerIdLine(summary.caller_id)}</p>
            ) : null}
          </div>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Close My customers">
            <X size={16} />
          </button>
        </div>

        <div className={styles.summary} data-testid="my-summary">
          {countButton('pending', MY_CONTACT_BUCKET_LABELS.pending)}
          {countButton(
            'callback',
            MY_CONTACT_BUCKET_LABELS.callback,
            queue?.reason === 'callbacks_later' && queue.next_due_at
              ? `next ${formatSpineTimestamp(queue.next_due_at)}`
              : null,
          )}
          {countButton('not_reached', MY_CONTACT_BUCKET_LABELS.not_reached)}
          {countButton('reached', MY_CONTACT_BUCKET_LABELS.reached)}
          {countButton('exhausted', MY_CONTACT_BUCKET_LABELS.exhausted)}
          {countButton('suppressed', MY_CONTACT_BUCKET_LABELS.suppressed)}
        </div>

        {retryOffered && summary ? (
          <div className={styles.retryRow}>
            {confirmRetry ? (
              <div className={styles.confirm} role="group" aria-label="Confirm retry" data-testid="my-retry-confirm">
                <p>
                  {`Put ${plural(retryCount, 'contact')} you didn’t reach back in your queue? They’re dialled as they come up, and each uses one of its ${plural(summary.retry.rounds, 'retry', 'retries')}.`}
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void onRetry()}
                  disabled={busy !== null || readOnly}
                  title={heldTitle}
                  data-testid="my-retry-confirm-yes"
                >
                  {busy === 'retry' ? 'Retrying…' : 'Retry'}
                </button>
                <button type="button" className="btn-secondary" onClick={() => setConfirmRetry(false)} disabled={busy !== null}>
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmRetry(true)}
                disabled={busy !== null || readOnly}
                title={heldTitle}
                data-testid="my-retry"
              >
                <RotateCcw size={14} aria-hidden="true" />
                {retryScope === 'selected'
                  ? `Retry selected (${formatCount(retryCount)})`
                  : `Retry not reached (${formatCount(retryCount)})`}
              </button>
            )}
          </div>
        ) : null}

        <form className={styles.filters} onSubmit={onSearch} role="search">
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Phone</span>
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder={numbersHidden ? 'Whole number, with +' : 'Digits'}
              inputMode="tel"
              data-testid="my-phone-search"
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Name or details</span>
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={numbersHidden ? 'Name or words, no digits' : 'Text in the contact’s details'}
              data-testid="my-text-search"
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Show</span>
            <select value={bucket} onChange={(e) => setBucket(e.target.value as AgencyMyContactBucket | '')}>
              <option value="">Everyone</option>
              {MY_CONTACT_FILTER_BUCKETS.map((value) => (
                <option key={value} value={value}>{MY_CONTACT_BUCKET_LABELS[value]}</option>
              ))}
            </select>
          </label>
          {outcomeFilter ? (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Outcome</span>
              <select value={outcome} onChange={(e) => setOutcome(e.target.value)} data-testid="my-outcome-filter">
                <option value="">Every outcome</option>
                {outcomeFilter.outcomes.map((o) => (
                  <option key={o.code} value={o.code}>{`${o.label} (${formatCount(o.count)})`}</option>
                ))}
              </select>
            </label>
          ) : null}
          <button type="submit" className="btn-secondary">
            <Search size={14} aria-hidden="true" /> Search
          </button>
        </form>

        <p className={notice?.tone === 'error' ? styles.noticeError : styles.notice} aria-live="polite" data-testid="my-notice">
          {notice?.text ?? ''}
        </p>

        {notePrompt ? (
          <div className={styles.notePrompt} role="group" aria-label="Note for calling outside hours" data-testid="my-note-prompt">
            <p className={styles.noteReason}>{notePrompt.reason}</p>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {`Why call ${phoneForDisplay(notePrompt.contact.phone_e164, notePrompt.contact.phone_display ?? 'full')} now? (${AGENCY_OVERRIDE_NOTE_MIN}–${AGENCY_OVERRIDE_NOTE_MAX} characters)`}
              </span>
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={3}
                maxLength={AGENCY_OVERRIDE_NOTE_MAX * 2}
                data-testid="my-note"
              />
            </label>
            <p className={styles.noteCount}>{`${noteLength} / ${AGENCY_OVERRIDE_NOTE_MAX}`}</p>
            <div className={styles.noteActions}>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void placeCall(notePrompt.contact, note)}
                disabled={overrideNoteBlock(note) !== null || busy !== null || readOnly}
                title={heldTitle}
                data-testid="my-note-call"
              >
                Call with this note
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => { setNotePrompt(null); setNote(''); }}
                disabled={busy !== null}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <div className={styles.listWrap}>
          {error ? <p className={styles.noticeError} role="alert">{error}</p> : null}
          {loading ? <p className={styles.muted}>Getting your customers…</p> : null}
          {!loading && !error && rows.length === 0 ? (
            <p className={styles.muted} data-testid="my-empty">
              {applied.bucket || applied.phone || applied.q || applied.outcome
                ? 'Nothing matches. Clear the search to see all your customers.'
                : 'No customers are given to you on this work yet.'}
            </p>
          ) : null}
          {!loading && rows.length > 0 ? (
            <ul className={styles.list}>
              {rows.map((contact) => {
                // While the note prompt is open for one contact, no other row can
                // dial: its Call would otherwise race the prompt's own.
                const gate: CallGate = notePrompt && notePrompt.contact.id !== contact.id
                  ? { ok: false, reason: NOTE_PROMPT_OPEN_REASON }
                  : contactCallGate(contact, station, nowMs);
                const badge = overrideBadge(contact.override);
                const reasonId = `my-call-reason-${contact.id}`;
                const calls = myCustomerCallsLink(contact);
                const who = myContactName(contact) ?? phoneForDisplay(contact.phone_e164, contact.phone_display ?? 'full');
                return (
                  <li key={contact.id} className={styles.row} data-testid={`my-row-${contact.id}`}>
                    {retryOffered ? (
                      <input
                        type="checkbox"
                        className={styles.pick}
                        aria-label={`Include ${phoneForDisplay(contact.phone_e164, contact.phone_display ?? 'full')} in the retry`}
                        checked={picked.has(contact.id)}
                        disabled={!contact.retry.eligible}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setPicked((current) => {
                            const next = new Set(current);
                            if (checked) next.add(contact.id);
                            else next.delete(contact.id);
                            return next;
                          });
                        }}
                      />
                    ) : <span className={styles.pick} aria-hidden="true" />}
                    <div className={styles.who}>
                      <span className={styles.phone} data-testid={`my-phone-${contact.id}`}>{phoneForDisplay(contact.phone_e164, contact.phone_display ?? 'full')}</span>
                      {contact.hero.length > 0 ? (
                        <span className={styles.hero}>
                          {contact.hero.map((field) => field.value).filter(Boolean).join(' · ')}
                        </span>
                      ) : null}
                      {badge ? <span className={styles.badge} data-testid={`my-override-${contact.id}`}>{badge}</span> : null}
                    </div>
                    <div className={styles.status}>
                      <span className={styles.bucket} data-bucket={contact.bucket}>{MY_CONTACT_BUCKET_LABELS[contact.bucket]}</span>
                      <span className={styles.when}>
                        {contact.state === 'pending' ? `Next ${formatSpineTimestamp(contact.next_attempt_at)}` : ''}
                      </span>
                    </div>
                    <div className={styles.callCell}>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onCall(contact)}
                        disabled={!gate.ok || busy !== null || readOnly}
                        title={heldTitle}
                        aria-describedby={gate.ok ? undefined : reasonId}
                        data-testid={`my-call-${contact.id}`}
                      >
                        <PhoneOutgoing size={14} aria-hidden="true" />
                        {busy === contact.id ? 'Calling…' : 'Call'}
                      </button>
                      {!gate.ok ? (
                        <span id={reasonId} className={styles.callReason}>{gate.reason}</span>
                      ) : null}
                      <Link
                        to={calls.to}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`btn-secondary ${styles.seeCalls}`}
                        aria-label={`See calls with ${who} (opens in a new tab)`}
                        data-testid={`my-see-calls-${contact.id}`}
                      >
                        <History size={14} aria-hidden="true" />
                        {calls.label}
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {cursor && !loading ? (
            <div className={styles.more}>
              <button type="button" className="btn-secondary" onClick={() => void onLoadMore()} disabled={loadingMore}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The customer's name among the row's hero values, by the domain's guess over the column names
 * (the panel has no `context_display`), or null: what "See calls" names them by before the number.
 */
function myContactName(contact: Pick<AgencyMyContact, 'hero'>): string | null {
  return customerNameFrom(Object.fromEntries(contact.hero.map((h) => [h.name, h.value])), null) ?? null;
}

/** The header button's lock reason, or null when My contacts may open. */
export function myContactsLockReason(
  agentState: AgencyAgentState,
  connected: boolean,
): string | null {
  if (agentState === 'reserved' || agentState === 'on_call') return 'Finish this call first.';
  if (agentState === 'wrapup') return 'Save what happened first.';
  if (!connected) return 'Your screen is not connected.';
  return null;
}
