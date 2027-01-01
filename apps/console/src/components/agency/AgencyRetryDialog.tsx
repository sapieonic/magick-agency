import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldOff, X } from 'lucide-react';
import { createRetry, retryPreview } from '../../api/agencyCampaigns';
import { useTenant } from '../../contexts/TenantContext';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { AGENCY_CAMPAIGN_NAME_TAKEN_CODE } from '@magick-agency/contracts/errors';
import { errorCode } from '../../utils/agencyErrors';
import { fieldErrorsFromResponse } from '../../utils/agency/config/configValidate';
import { useModalFocus } from '../../hooks/useModalFocus';
import { useFeatureFlagEnabled } from '../../hooks/useFeatureFlagEnabled';
import { CONTACT_ASSIGNMENT_FLAG } from '../../utils/agencyAssignmentCopy';
import { PREDICTIVE_FLAG, retryPredictiveLine } from '../../utils/agency/dialling';
import { CallerIdPicker } from '../../pages/agency/CallerIdPicker';
import { carrierActive, carrierOfCampaign, sameCarrier } from '../../utils/agencyCarriers';
import { useAgencyCarriers } from '../../hooks/useAgencyCarriers';
import { HoldToConfirmButton, type HoldToConfirmCopy } from './HoldToConfirmButton';
import {
  defaultRetryName,
  describeSelector,
  dispositionBucketLabel,
  outcomeBucketLabel,
  droppedFilterNotice,
  refusedValueNotice,
  isSelectorEmpty,
  mintRetryIdempotencyKey,
  retryRefusalCopy,
  type NonSelectorContactFilter,
} from '../../utils/agencyRetrySelector';
import type { AgencyRetrySelector } from '../../types/agency-spine';
import type {
  AgencyCampaign,
  AgencyRetryCreateRequest,
  AgencyRetryCreateResponse,
  AgencyRetryPreview,
} from '../../types/agency-campaign';
import styles from './AgencyRetryDialog.module.css';

/**
 * Author a retry campaign from a cohort of a finished one.
 *
 * ── This dialog exists because the commit is not reversible ─────────────────
 * `POST .../retry` creates a campaign AND seeds its roster in one transaction,
 * and **there is no campaign delete route**. So the count has
 * to be seen before the button is pressed, and the count has to be
 * explained — which is the whole reason the preview carries a breakdown and an
 * `excluded` pair rather than just a number.
 *
 * ── Why the exclusion note is not a footnote ────────────────────────────────
 * `dnc` and `invalid` suppressions are removed from the seed unconditionally
 * — a customer's recorded request not to be contacted is not an operator
 * choice, and a bad number does not become good. A supervisor who ticks
 * "everything suppressed" and is shown 40 where they expected 300 will report it
 * as a bug unless the other 260 are accounted for on the same screen. So
 * `excluded` renders whenever it is non-zero, in the same block as the count,
 * and says which rule removed them.
 *
 * ── A running parent is stated UP FRONT ─────────────────────────────────────
 * An account may run several campaigns at once (decisions MC6), so a child can
 * dial while its parent still does. Two things about that are not obvious and
 * are said while the supervisor is still authoring: the two share the account's
 * lines (pacing gives each free line to the running campaign with the fewest live
 * calls, MC1), so the parent slows while the child dials; and one customer is
 * never called by both at once (a number live on any campaign of the account is
 * not claimed, MC4). The child is still created in `draft`: Start is the
 * supervisor's, not this dialog's.
 *
 * ── What is NOT here ────────────────────────────────────────────────────────
 * The selector is not editable in this dialog. It arrives from the contacts tab
 * the supervisor already narrowed, or as the default "we did not reach them" set
 * when opened from the campaign header. A second filter editor
 * here would be a second place for the cohort to be decided, and the two would
 * disagree about what the screen behind the dialog is showing.
 */

/**
 * The gesture, in this surface's words.
 *
 * `self`-scoped keys: a page-wide `E`,`E` that creates a campaign is a worse
 * failure than any it prevents, and Tab-then-`E`,`E` keeps the control fully
 * keyboard-operable. `caller` confirmation: the create is an awaited request and
 * this component reports both outcomes itself, so there is no out-of-band
 * deadline to miss.
 */
/**
 * Exported so `HoldToConfirmButton.test.tsx` can drive the REAL retry config
 * rather than a hand-built approximation. `shortcutScope: 'self'` and
 * `confirmation: 'caller'` are the two decisions that make reusing the hang-up
 * control safe here, and a test against a copied literal would keep passing
 * after someone changed this one.
 */
export const RETRY_HOLD_COPY: HoldToConfirmCopy = {
  idPrefix: 'retry-create',
  labels: {
    idle: 'Create retry campaign',
    holding: 'Hold to create…',
    armed: 'Press E again to create',
    ending: 'Creating…',
    failed: 'Create retry campaign',
  },
  hint: 'Press and hold to create the campaign, or press E twice.',
  failedCopy: 'The campaign was not created. Nothing changed.',
  shortcutScope: 'self',
  confirmation: 'caller',
  analyticsControl: 'retry_campaign',
};

/** `HH:MM:SS` from Postgres, `HH:MM` for `<input type="time">`. */
function trimSeconds(value: string | null | undefined): string {
  if (!value) return '';
  return value.length >= 5 ? value.slice(0, 5) : value;
}

export interface AgencyRetryDialogProps {
  open: boolean;
  /** The PARENT. Its config is what the child inherits, and its catalog names the codes. */
  campaign: AgencyCampaign;
  selector: AgencyRetrySelector;
  /**
   * Contacts-tab filters that are not selector dimensions and were left behind.
   * Named on screen — see {@link droppedFilterNotice} for why loudly.
   */
  droppedFilters?: NonSelectorContactFilter[];
  /**
   * Contacts-tab filter VALUES that the API refuses outright and that were
   * therefore stripped from the selector — `dnc`, `invalid`, `in_flight`. Named
   * on screen for the same reason as `droppedFilters`, with a different
   * sentence: those are filters that do not translate, these are contacts that
   * can never be retried by anyone.
   */
  droppedValues?: string[];
  /**
   * Where this was opened from. The only thing it changes is one sentence: from
   * the contacts tab the cohort is the supervisor's own filtered list, and from
   * the campaign header it is a default they did not choose and should be told
   * about.
   */
  origin: 'filters' | 'campaign';
  onClose: () => void;
  onCreated: (result: AgencyRetryCreateResponse) => void;
}

export function AgencyRetryDialog({
  open,
  campaign,
  selector,
  droppedFilters = [],
  droppedValues = [],
  origin,
  onClose,
  onCreated,
}: AgencyRetryDialogProps) {
  const { tenantId, accountId } = useTenant();

  const [preview, setPreview] = useState<AgencyRetryPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  /**
   * The name as typed; `null` while nobody has typed one. Untouched, the field shows the server's
   * free name for it and the create sends none, so the server numbers it again should another
   * campaign take it first: the default is never refused as taken (decisions CN5).
   */
  const [typedName, setTypedName] = useState<string | null>(null);
  /** The server's refusal of the typed name, under its field until it is changed. */
  const [nameError, setNameError] = useState<string | null>(null);
  const [callerIds, setCallerIds] = useState<string[]>([]);
  const [windowStart, setWindowStart] = useState('');
  const [windowEnd, setWindowEnd] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /**
   * Contact assignment: each copied contact keeps its parent contact's agent
   * (the server's default) or lands in the pool. Offered, and sent, only while
   * the `agency_contact_assignment_enabled` flag is on.
   */
  const assignmentEnabled = useFeatureFlagEnabled(CONTACT_ASSIGNMENT_FLAG);
  const predictiveEnabled = useFeatureFlagEnabled(PREDICTIVE_FLAG);
  const [keepAssignments, setKeepAssignments] = useState(true);
  /**
   * Re-arms the hold button after a refusal.
   *
   * `HoldToConfirmButton` resets on a change of its subject and on nothing else,
   * which is what makes it one-shot. With `confirmation: 'caller'` there is no
   * timeout to fall back on, so a refused create would otherwise leave the
   * button reading "Creating…" over a campaign that does not exist.
   */
  const [attemptToken, setAttemptToken] = useState(0);
  /**
   * At-most-once, minted ONCE PER OPENING and deliberately NOT per request.
   *
   * That distinction is the entire mechanism. There is no campaign delete route
   * in the API, so a create whose RESPONSE is lost — a proxy timeout, a
   * pod eviction — leaves the supervisor looking at a failure over a campaign
   * that exists and is fully dialable. What they do next is press the button
   * again, and a key re-minted at that moment would collide with nothing and
   * build a second campaign over the same cohort: every customer in it dialled
   * twice, by two campaigns, with nothing in the product able to undo it.
   *
   * It is held stable across a REFUSAL for the same reason rather than in spite
   * of it: the API rolls a refusal back before writing the key, so pressing again
   * after "nothing matched" creates normally — but if that "refusal" was really
   * a lost success, the same key replays it instead of duplicating it.
   *
   * A ref, not state: nothing renders from it, and a `useState` write inside the
   * open effect would cost a second render on every opening of the dialog.
   */
  const idempotencyKey = useRef<string | undefined>(undefined);
  /** The dialog PANEL, not the overlay — see `useModalFocus`. */
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const generation = campaign.retry_generation ?? 0;
  const name = typedName ?? preview?.suggested_name ?? defaultRetryName(campaign.name, generation);

  /*
    Seeded ONCE per opening, not on every render and not from a `useMemo`
    keyed on the campaign: the name, the caller IDs and the window are all
    editable, and re-deriving them would throw away the supervisor's edit the
    next time anything above re-rendered. The dependency is `open` alone for
    the same reason — reopening is a fresh authoring session, a re-render is
    not.
  */
  useEffect(() => {
    if (!open) return;
    setTypedName(null);
    // The last opening's preview suggests a name that may be taken since.
    setPreview(null);
    setNameError(null);
    setCallerIds([...(campaign.caller_ids ?? [])]);
    setWindowStart(trimSeconds(campaign.calling_window_start));
    setWindowEnd(trimSeconds(campaign.calling_window_end));
    setSubmitError(null);
    setKeepAssignments(true);
    setAttemptToken((n) => n + 1);
    // A fresh intent. Reopening the dialog IS a new one — a supervisor who
    // closed it and came back means to author another campaign, so carrying the
    // previous key over would replay the last one and silently do nothing.
    idempotencyKey.current = mintRetryIdempotencyKey();
  }, [open]);

  // After the render that enables the field again (it is disabled while the create runs).
  useEffect(() => {
    if (nameError !== null) nameRef.current?.focus();
  }, [nameError]);

  const selectorKey = JSON.stringify(selector);

  useEffect(() => {
    if (!open || !tenantId || !accountId) return;
    if (isSelectorEmpty(selector)) {
      // The API answers 400 for a selector with no dimension at all. Refusing here
      // saves a round trip and, more importantly, says the same thing the API
      // would in words a supervisor can act on.
      setPreview(null);
      setPreviewError(
        'Pick at least one thing to select on. To retry the whole roster, select every contact state.',
      );
      return;
    }
    let live = true;
    setPreviewing(true);
    setPreviewError(null);
    retryPreview(campaign.id, selector, tenantId, accountId)
      .then((result) => {
        if (!live) return;
        setPreview(result);
      })
      .catch((err: unknown) => {
        if (!live) return;
        setPreview(null);
        setPreviewError(getErrorMessage(err, 'Could not work out how many contacts this matches.'));
      })
      .finally(() => {
        if (live) setPreviewing(false);
      });
    return () => {
      live = false;
    };
  }, [open, campaign.id, selectorKey, tenantId, accountId]);

  /** Escape closes, and the overlay click does too — the ordinary modal contract. */
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  /**
   * Only what the supervisor CHANGED travels as an override.
   *
   * The child inherits the parent's whole config server-side, so
   * echoing an untouched value back would turn an inheritance into an explicit
   * write — indistinguishable on the row, and wrong the moment the parent's
   * value is what someone meant to carry forward.
   */
  const overrides = useMemo((): Partial<AgencyCampaign> => {
    const patch: Partial<AgencyCampaign> = {};
    const parentCallerIds = campaign.caller_ids ?? [];
    const changed =
      callerIds.length !== parentCallerIds.length
      || callerIds.some((id, i) => id !== parentCallerIds[i]);
    // `callerIds.length > 0` is NOT a "nothing changed" test — it is the reason
    // an empty selection has to block confirmation rather than be sent (see
    // `noCallerIds` below). Deselecting every ID and having the child silently
    // inherit the parent's would be the picker showing one thing and the
    // campaign dialling from another.
    if (changed && callerIds.length > 0) patch.caller_ids = callerIds;
    if (windowStart && windowStart !== trimSeconds(campaign.calling_window_start)) {
      patch.calling_window_start = windowStart;
    }
    if (windowEnd && windowEnd !== trimSeconds(campaign.calling_window_end)) {
      patch.calling_window_end = windowEnd;
    }
    return patch;
  }, [callerIds, windowStart, windowEnd, campaign]);

  /**
   * Every caller ID deselected.
   *
   * Blocked with a reason rather than sent. An empty `caller_ids` is not a
   * legal campaign — the picker requires one and so does the API — and the
   * override build above omits an empty array, so sending anyway would make the
   * child inherit the PARENT's IDs while the picker on screen shows none
   * selected. A supervisor who deliberately cleared the list would then get a
   * campaign dialling from the numbers they just removed, and nothing on the
   * screen would say so.
   *
   * Stated as a disabled reason rather than by preventing the last deselection,
   * because "I want to replace all of these" is an ordinary intent and the
   * natural way to do it is clear-then-pick.
   */
  const noCallerIds = callerIds.length === 0;

  const onConfirm = useCallback(() => {
    if (!tenantId || !accountId || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    setNameError(null);
    const body: AgencyRetryCreateRequest = { selector };
    const trimmed = typedName?.trim();
    if (trimmed) body.name = trimmed;
    if (Object.keys(overrides).length > 0) body.config_overrides = overrides;
    // Absent on a non-secure origin, which the API reads as an unkeyed create —
    // legal, and better than a dialog that cannot open at all.
    if (idempotencyKey.current) body.idempotency_key = idempotencyKey.current;
    if (assignmentEnabled) body.keep_assignments = keepAssignments;

    createRetry(campaign.id, body, tenantId, accountId)
      .then((result) => {
        setSubmitting(false);
        onCreated(result);
      })
      .catch((err: unknown) => {
        setSubmitting(false);
        // Re-arm: without this the button sits at "Creating…" forever, over a
        // campaign that was never created.
        setAttemptToken((n) => n + 1);
        const code = errorCode(err);
        // Taken, or not a name a campaign may have: both are keyed by the field.
        const nameRefusal = fieldErrorsFromResponse(err)['name']
          ?? (code === AGENCY_CAMPAIGN_NAME_TAKEN_CODE
            ? getErrorMessage(err, 'Another campaign in this account has this name. Choose another name.')
            : undefined);
        if (nameRefusal !== undefined) {
          setNameError(nameRefusal);
          return;
        }
        const stated =
          code !== null
            ? retryRefusalCopy(code, {
                maxSeedRows: preview?.max_seed_rows,
                matched: preview?.matched,
              })
            : null;
        setSubmitError(stated ?? getErrorMessage(err, 'The campaign was not created.'));
      });
  }, [
    tenantId,
    accountId,
    submitting,
    selector,
    typedName,
    overrides,
    campaign.id,
    preview,
    onCreated,
    assignmentEnabled,
    keepAssignments,
  ]);

  // Focus in on open, Tab trapped inside, focus restored to the Retry trigger on
  // close. Without it, focus stayed on the trigger BEHIND the overlay and a
  // keyboard user tabbed through the page underneath instead of reaching the
  // self-scoped confirmation control — which made this element's own
  // `aria-modal="true"` untrue for exactly the users who rely on it.
  //
  // ⚠️ ABOVE the `!open` early return, like every other hook here. Below it the
  // component renders a different number of hooks when closed, and React tears
  // the tree down on the next open with "Rendered fewer hooks than expected".
  useModalFocus(open, dialogRef);
  // The parent's carrier account by its label, and whether it is still active, for the
  // caller-ID picker. Read only while open.
  const { carriers } = useAgencyCarriers({ enabled: open });
  const parentCarrier = carrierOfCampaign(campaign);

  if (!open) return null;

  const dropped = droppedFilterNotice(droppedFilters);
  const refused = refusedValueNotice(droppedValues);
  const excludedTotal = preview ? preview.excluded.dnc + preview.excluded.invalid : 0;
  const outcomeBuckets = Object.entries(preview?.by_last_outcome ?? {}).sort(
    ([, a], [, b]) => b - a,
  );
  const dispositionBuckets = Object.entries(preview?.by_last_disposition ?? {}).sort(
    ([, a], [, b]) => b - a,
  );
  const nothingMatched = preview !== null && preview.matched === 0;


  return (
    <div
      className={styles.overlay}
      onClick={() => {
        if (!submitting) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="agency-retry-title"
    >
      <div ref={dialogRef} className={styles.dialog} onClick={(e) => e.stopPropagation()}>
        <div className={styles.header}>
          <div>
            <h2 className={styles.title} id="agency-retry-title">
              Retry these contacts
            </h2>
            <p className={styles.subtitle}>
              A new campaign, seeded from {campaign.name}. The original is left exactly as it is.
            </p>
          </div>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label="Close"
            disabled={submitting}
          >
            <X size={16} />
          </button>
        </div>

        <div className={styles.body}>
          {/*
            The cohort, in words, above the number it produces. A count with no
            statement of what it counted is a number a supervisor cannot check.
          */}
          <p className={styles.cohort} data-testid="retry-cohort">
            {describeSelector(selector, campaign.disposition_catalog)}
          </p>
          {origin === 'campaign' && (
            <p className={styles.originNote}>
              This is the default selection — the contacts we did not reach. Narrow it on the
              Contacts tab first if you want a different set.
            </p>
          )}
          {dropped && (
            <p className={styles.droppedNote} data-testid="retry-dropped-filters">
              {dropped}
            </p>
          )}
          {refused && (
            <p className={styles.droppedNote} data-testid="retry-refused-values">
              {refused}
            </p>
          )}

          <div className={styles.countBlock}>
            {previewing && !preview ? (
              <p className={styles.counting}>Counting…</p>
            ) : previewError ? (
              <p className={styles.countError} data-testid="retry-preview-error">
                {previewError}
              </p>
            ) : preview ? (
              <>
                <p className={styles.count} data-testid="retry-matched">
                  <strong>{preview.matched.toLocaleString()}</strong>
                  {' contact'}
                  {preview.matched === 1 ? '' : 's'}
                  {preview.parent_contacts_total > 0
                    ? ` of ${preview.parent_contacts_total.toLocaleString()}`
                    : ''}
                </p>

                {/*
                  Not decoration, and not a footnote. This is the difference
                  between "40" reading as a wrong number and reading as an
                  answer — see the block comment at the top of this file.
                */}
                {excludedTotal > 0 && (
                  <p className={styles.excluded} data-testid="retry-excluded">
                    <ShieldOff size={14} aria-hidden="true" />
                    <span>
                      {excludedTotal.toLocaleString()} more matched and {excludedTotal === 1 ? 'was' : 'were'}{' '}
                      left out
                      {preview.excluded.dnc > 0
                        ? ` — ${preview.excluded.dnc.toLocaleString()} on the Do Not Call list`
                        : ''}
                      {preview.excluded.dnc > 0 && preview.excluded.invalid > 0 ? ',' : ''}
                      {preview.excluded.invalid > 0
                        ? `${preview.excluded.dnc > 0 ? ' ' : ' — '}${preview.excluded.invalid.toLocaleString()} not a dialable number`
                        : ''}
                      . Neither is ever retried.
                    </span>
                  </p>
                )}

                {nothingMatched && (
                  <p className={styles.empty} data-testid="retry-empty">
                    Nothing to seed, so there is nothing to create. Widen the selection.
                  </p>
                )}

                {outcomeBuckets.length > 0 && (
                  <div className={styles.breakdown} data-testid="retry-by-outcome">
                    <h3 className={styles.breakdownTitle}>How the last call ended</h3>
                    <ul className={styles.breakdownList}>
                      {outcomeBuckets.map(([code, count]) => (
                        <li key={code} className={styles.breakdownRow}>
                          <span>{outcomeBucketLabel(code)}</span>
                          <span className={styles.breakdownCount}>{count.toLocaleString()}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {dispositionBuckets.length > 0 && (
                  <div className={styles.breakdown} data-testid="retry-by-disposition">
                    <h3 className={styles.breakdownTitle}>How the agent wrote it up</h3>
                    <ul className={styles.breakdownList}>
                      {dispositionBuckets.map(([code, count]) => (
                        <li key={code} className={styles.breakdownRow}>
                          <span>{dispositionBucketLabel(code, campaign.disposition_catalog)}</span>
                          <span className={styles.breakdownCount}>{count.toLocaleString()}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : null}
          </div>

          {/*
            Said before the campaign is made. Not a warning: nothing is refused.
            The child can run beside its parent; what the supervisor needs to know
            is that they share the lines and never call one customer twice at once.
          */}
          {campaign.status === 'running' && (
            <p className={styles.parentRunningNote} data-testid="retry-parent-running">
              {campaign.name} is still dialling. The retry will be created as a draft, and you can
              start it while this one runs: the two share your account’s lines, and a customer is
              never called by both at once.
            </p>
          )}

          {/*
            PD12: a retry inherits how its parent dials, the flag on or off (PR28). Said, so a
            predictive parent's retry is not taken for a power one; changed in its own Settings while
            a draft or paused, and with the flag off only to Power (CS45).
          */}
          {campaign.dialling_mode === 'predictive' && (
            <p className={styles.parentRunningNote} data-testid="retry-predictive">
              {retryPredictiveLine(campaign.name, predictiveEnabled)}
            </p>
          )}

          <div className={styles.field}>
            <label className={styles.label} htmlFor="retry-name">
              Campaign name
            </label>
            <input
              ref={nameRef}
              id="retry-name"
              className={styles.input}
              value={name}
              onChange={(event) => {
                setTypedName(event.target.value);
                setNameError(null);
              }}
              disabled={submitting}
              maxLength={255}
              aria-invalid={nameError !== null}
              aria-describedby={nameError !== null ? 'retry-name-error' : undefined}
            />
            {nameError !== null && (
              <p className={styles.submitError} id="retry-name-error" role="alert">
                {nameError}
              </p>
            )}
          </div>

          {/*
            The two overrides that matter, and deliberately only these. A retry
            of a finished campaign is usually authored days later, when the
            caller-ID pool or the window has moved on — everything else the
            child inherits is right by construction, and a full config editor
            here would duplicate the Settings tab the supervisor can reach on
            the child the moment it exists.
          */}
          <details className={styles.overrides}>
            <summary className={styles.overridesSummary}>
              Caller IDs and calling hours
              <span className={styles.overridesHint}>
                Inherited from {campaign.name} unless you change them
              </span>
            </summary>
            <div className={styles.overridesBody}>
              {/* The retry dials on the parent's carrier account (it inherits it), so
                  only that account's numbers can override its caller IDs. */}
              <CallerIdPicker
                selected={callerIds}
                onChange={setCallerIds}
                carrier={parentCarrier}
                carrierLabel={carriers?.find((c) => sameCarrier(c, parentCarrier))?.label ?? null}
                carrierActive={carrierActive(carriers, parentCarrier)}
                disabled={submitting}
              />
              <div className={styles.windowRow}>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="retry-window-start">
                    Calling starts
                  </label>
                  <input
                    id="retry-window-start"
                    className={styles.input}
                    type="time"
                    value={windowStart}
                    onChange={(event) => setWindowStart(event.target.value)}
                    disabled={submitting}
                  />
                </div>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="retry-window-end">
                    Calling ends
                  </label>
                  <input
                    id="retry-window-end"
                    className={styles.input}
                    type="time"
                    value={windowEnd}
                    onChange={(event) => setWindowEnd(event.target.value)}
                    disabled={submitting}
                  />
                </div>
              </div>
            </div>
          </details>

          {assignmentEnabled ? (
            <div className={styles.field}>
              <label className={styles.label}>
                <input
                  type="checkbox"
                  checked={keepAssignments}
                  onChange={(event) => setKeepAssignments(event.target.checked)}
                  disabled={submitting}
                  data-testid="retry-keep-assignments"
                />{' '}
                Keep the parent’s assignments
              </label>
              <p className={styles.overridesHint}>
                {keepAssignments
                  ? campaign.dialling_mode === 'predictive'
                    // PD4: a predictive campaign dials from a shared list, so an owner is kept but not followed.
                    ? 'Each contact keeps the agent it was assigned to, but a predictive campaign dials from a shared list: any free agent may take any customer.'
                    : 'Each contact stays with the agent it was assigned to on the original campaign.'
                  : 'Every contact starts in the pool, unassigned.'}
              </p>
            </div>
          ) : null}

          {submitError && (
            <p className={styles.submitError} role="alert" data-testid="retry-submit-error">
              {submitError}
            </p>
          )}
        </div>

        <div className={styles.footer}>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <HoldToConfirmButton
            attemptId={`retry-${campaign.id}-${attemptToken}`}
            enabled={preview !== null && preview.matched > 0 && !noCallerIds && !submitting}
            disabledReason={
              previewError
                ? 'Fix the selection first.'
                : noCallerIds
                  ? 'Choose at least one caller ID.'
                  : nothingMatched
                    ? 'Nothing matches this selection.'
                    : previewing
                      ? 'Counting the contacts…'
                      : null
            }
            onConfirm={onConfirm}
            copy={RETRY_HOLD_COPY}
          />
        </div>
      </div>
    </div>
  );
}
