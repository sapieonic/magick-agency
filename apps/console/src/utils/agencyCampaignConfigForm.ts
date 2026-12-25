import {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  type AgencyAutoDispositionOutcome,
  type AgencyCampaign,
  type AgencyDispositionEntry,
  type AgencyOutcomeDispositions,
  type AgencyRetryOutcome,
  type AgencyRetryPolicy,
  type AgencyRetryRule,
} from '../types/agency-campaign';
import { hhmm } from './format/weekdays';
import { ownUnreachableRule } from '@magick-agency/domain/unreachable-retry';
import { AGENCY_NEW_CAMPAIGN_TIMEZONE, AGENCY_UNANSWERED_RETRY_DEFAULTS, type AgencyAutomationRule, type AgencyDispositionOverride } from '@magick-agency/contracts/agency';
import { ASSIGNMENT_MODE_COPY } from './agencyAssignmentCopy';
import { DEFAULT_DIALLING_CONFIG, diallingFromCampaign, diallingPayload, type DiallingPayloadScope } from './agency/dialling';
import { DEFAULT_ABANDONMENT_CEILING_PCT } from './agency/abandonmentCeiling';
import { DEFAULT_ABANDONMENT_GRACE_MS } from './agency/abandonmentGrace';
import { withAutomationNames, type AutomationNameOf } from './integrations/automationName';
import { dispositionLabel } from './agencySpineCopy';
import {
  type AssignmentConfigState,
  type CampaignConfigState,
  DEFAULT_ASSIGNMENT_CONFIG,
  DEFAULT_DISPOSITIONS,
  DEFAULT_DISPOSITION_RETRY,
  OUR_FAULT_RETRY_DEFAULT,
  OUR_FAULT_RETRY_OUTCOMES,
  OUTCOME_LABELS,
  isBuiltInCode,
} from './agency/config/configConstants';
// The vocabulary, the validation and the calling-window echo live in
// `./agency/config/`, re-exported so every import of this module keeps working.
export * from './agency/config/configConstants';
export * from './agency/config/configValidate';
export { callingWindowEcho, describeDays, isUsableTimezone } from './agency/config/callingWindow';

/**
 * Campaign configuration form logic: the disposition catalog, the
 * calling window, the retry policy and wrap-up.
 *
 * Pure, per the house pattern (`analysisProfileForm.ts`, `escalationForm.ts`) —
 * no form library anywhere in this SPA.
 *
 * ── This module is a good error message, not the enforcement ─────────────────
 * The API validates the same fields in `agency-campaign-config.ts` and answers
 * `{ details: { <field path>: <message> } }`. The rules are mirrored here so an
 * operator learns about an inverted calling window while they are still looking
 * at the field, not after a round trip — and `fieldErrorsFromResponse` maps
 * the server's answer onto the same field paths so a server-only rule still lands on
 * the offending field.
 *
 * **Neither layer is the guarantee.** The server stores these fields behind nothing
 * but `jsonb_typeof`, and the server's API is reachable with a tenant API key without
 * traversing the API at all. The invariants hold where they are
 * consumed: The server's retry engine and calling-hours gate.
 */

/**
 * Turn a label into a legal disposition code.
 *
 * The code is a wire value an agent never sees, and asking an operator to
 * invent one in `snake_case` — next to a field that already says the same
 * thing in English — is the kind of question a form should answer for itself.
 * The result is held to {@link CODE_RE}: lowercase, digits, underscores, 50
 * characters. An empty result is returned as-is so the field stays empty
 * rather than filling with a placeholder the operator did not choose.
 */
export function slugifyCode(label: string): string {
  return label
    // Normalise BEFORE folding case: NFKD expands compatibility characters into
    // ASCII that is sometimes upper-case ('№' → 'No'), and lower-casing first
    // left the capital to be stripped as punctuation — 'Café №2' came out
    // 'cafe_o2', a code with a letter in it the operator never typed.
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50)
    .replace(/_+$/g, '');
}

/**
 * What actually happens when an agent files this outcome, in one sentence.
 *
 * Five checkboxes describe five mechanisms; an operator is choosing a
 * behaviour. The echo is the same argument as {@link callingWindowEcho}: the
 * combination is what matters and no single control shows it, so a
 * `suppress` + `terminal` pair, or a `requires_datetime` with nothing to
 * schedule against, is invisible until it is stated as a whole.
 *
 * The contact's fate is stated ALWAYS, including the plain case. A plain outcome (no
 * retry, callback, terminal or suppress, or a retry of 0 tries) finishes the contact on the
 * server (`resolveDispositionDecision` in `apps/server/src/agency/disposition-policy.ts`:
 * `completed`, no next attempt), and an absent sentence would read as "nothing happens".
 */
export function dispositionSummary(entry: AgencyDispositionEntry): string {
  const asks: string[] = [];
  if (entry.requires_note) asks.push('type a note');
  if (entry.requires_datetime) asks.push('pick a date and time to call back');
  if (entry.requires_promise) asks.push('enter the date the customer promised to pay (and the amount, if they gave one)');

  const parts: string[] = [];
  if (asks.length > 0) {
    parts.push(`The agent has to ${asks.join(' and ')}.`);
  }

  if (entry.suppress) {
    // DS8: the outcome puts the number on THIS campaign's Do Not Call list; other campaigns can
    // still call it, so "nothing dials them again" said more than the outcome does.
    parts.push('The contact is suppressed and the number goes on this campaign’s Do Not Call list — this campaign won’t dial it again. Other campaigns still can.');
  } else if (entry.terminal) {
    parts.push('The contact is finished on this campaign — no more attempts.');
  } else if (entry.retry && entry.retry.max_attempts > 0) {
    const times = entry.retry.max_attempts === 1 ? 'once' : `up to ${entry.retry.max_attempts} times`;
    parts.push(`We call the contact back ${retryCadence(entry.retry.delay_minutes ?? 0)}, ${times}.`);
  } else if (entry.requires_datetime) {
    parts.push('The contact keeps its place in the queue until that time comes round.');
  } else if (entry.requires_promise && entry.promise_follow_up_days) {
    const days = entry.promise_follow_up_days;
    parts.push(`We call the contact ${days} day${days === 1 ? '' : 's'} after the promised date, in calling hours.`);
  } else {
    parts.push('The contact is finished on this campaign — no follow-up call.');
  }

  if (entry.requires_promise && !entry.promise_follow_up_days) {
    parts.push('Recording the promise does not book a call by itself.');
  }

  parts.push(
    entry.is_success
      ? 'It counts as a success.'
      : 'It does not count as a success.',
  );

  const allows = overrideSummary(entry);
  if (allows) parts.push(allows);

  return parts.join(' ');
}

/**
 * What an outcome's override lets the contact's agent do next, as one sentence,
 * or `null` when it grants nothing or nothing would read it (an entry that
 * suppresses or ends the contact; the server refuses an override there).
 */
export function overrideSummary(entry: AgencyDispositionEntry): string | null {
  const override = entry.override;
  if (!override || entry.suppress || entry.terminal) return null;
  const allows: string[] = [];
  if (override.extra_attempts && override.extra_attempts > 0) {
    allows.push(
      `${override.extra_attempts} extra attempt${override.extra_attempts === 1 ? '' : 's'} past the limit`,
    );
  }
  if (override.retry_delay) allows.push('a call before the next scheduled time');
  if (override.calling_hours) allows.push('a call outside calling hours, with a note');
  if (allows.length === 0) return null;
  return `The agent may then make ${joinAnd(allows)}.`;
}

/** `a`, `a and b`, `a, b and c`. */
export function joinAnd(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** `every 4 hours` / `every 20 minutes` / `straight away`. */
function retryCadence(delayMinutes: number): string {
  if (delayMinutes === 0) return 'straight away';
  if (delayMinutes % 60 === 0) {
    const hours = delayMinutes / 60;
    return `every ${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `every ${delayMinutes} minutes`;
}

/** The entry without its `override` key (an outcome that grants nothing). */
function withoutOverride<T extends { override?: unknown }>(entry: T): Omit<T, 'override'> {
  const { override: _override, ...rest } = entry;
  void _override;
  return rest;
}

/**
 * Copy one catalog entry, including its retry rule.
 *
 * A shallow `{ ...entry }` shares the `retry` OBJECT with whatever it was
 * copied from — for {@link EMPTY_CAMPAIGN_CONFIG} that is the module-level
 * {@link DEFAULT_DISPOSITIONS}, which every form in the app then holds a
 * reference into. Nothing mutated it while the rule had no editor; now that one
 * exists, one in-place write would rewrite the default for the rest of the
 * session. Cheaper to make the copy honest than to rely on every future call
 * site replacing the object rather than assigning into it.
 */
function cloneDisposition(entry: AgencyDispositionEntry): AgencyDispositionEntry {
  return {
    ...entry,
    ...(entry.retry ? { retry: { ...entry.retry } } : {}),
    // The override is nested the same way and edited the same way, so it is
    // copied for the same reason.
    ...(entry.override ? { override: { ...entry.override } } : {}),
  };
}

export const EMPTY_CAMPAIGN_CONFIG: CampaignConfigState = {
  dispositions: DEFAULT_DISPOSITIONS.map(cloneDisposition),
  retryPolicy: {},
  window: { start: '09:00', end: '20:00', days: [1, 2, 3, 4, 5], timezone: AGENCY_NEW_CAMPAIGN_TIMEZONE },
  wrapupSeconds: 30,
  autoReturn: true,
  allowWrapupRedial: false,
  inboundSticky: true,
  abandonmentCeilingPct: DEFAULT_ABANDONMENT_CEILING_PCT,
  abandonmentCeilingStoredPct: null,
  abandonmentGraceMs: DEFAULT_ABANDONMENT_GRACE_MS,
  assignment: { ...DEFAULT_ASSIGNMENT_CONFIG },
  outcomeDispositions: {},
  automationRules: [],
  dialling: { ...DEFAULT_DIALLING_CONFIG },
  abandonClipId: null,
  abandonClipStoredId: null,
};

/**
 * The outcome catalog editor's state: the entries, and which rows still take
 * their code from their label.
 *
 * ── Which rows may follow their label ───────────────────────────────────────
 * Rows this session ADDED, and only until their code is typed into. The
 * obvious stateless test, "the code still equals the label's own slug", is
 * wrong on a campaign that already exists: a careful operator who typed
 * `promised_to_pay` beside "Promised to pay" months ago produces an entry that
 * passes it on the very first render, so fixing a typo in the label would
 * silently rewrite a code every historical call record is filed under. A loaded
 * row is therefore never in the set — a code that has been saved once is the
 * operator's, not ours.
 *
 * Indices, kept in step with the list by {@link editCatalog}: the same identity
 * the list itself uses for its keys.
 */
export interface CatalogEditState {
  dispositions: AgencyDispositionEntry[];
  autoCodeRows: ReadonlySet<number>;
}

/** One edit to the catalog, as the editor's controls produce them. */
export type CatalogEdit =
  /** Append an empty row, which follows its label. */
  | { type: 'add' }
  /** Change a row's label — and its code, while the row follows its label. */
  | { type: 'rename'; index: number; label: string }
  /** A hand-typed code, which detaches the row from its label for good. */
  | { type: 'setCode'; index: number; code: string }
  /**
   * Any other field of a row (a flag, the retry rule). A patch that makes the row
   * suppress or end the contact drops its override: the server refuses one there.
   */
  | { type: 'update'; index: number; patch: Partial<AgencyDispositionEntry> }
  /**
   * One part of a row's override. `undefined` / `false` / `0` clears that part,
   * and clearing the last part removes the override, so an "all off" group never
   * saves as `{}` (which the server refuses: at least one part is set).
   */
  | { type: 'setOverride'; index: number; patch: Partial<AgencyDispositionOverride> }
  /** Switch a row's own retry on (seeded from the voicemail default) or off. */
  | { type: 'toggleRetry'; index: number; on: boolean }
  /** Delete a row. A built-in cannot be removed. */
  | { type: 'remove'; index: number }
  /** Swap a row with its neighbour. */
  | { type: 'move'; index: number; delta: -1 | 1 };

/**
 * Apply one edit, returning the next state — or the SAME state object for an
 * edit that changes nothing (a built-in's removal, a move off either end, an
 * index that is not a row), so a caller can skip the write.
 *
 * Pure: it replaces the arrays and the set rather than mutating them, which is
 * what lets the component hold the set in a ref without a mutation of the old
 * one leaking into a render that still reads it.
 */
export function editCatalog(state: CatalogEditState, edit: CatalogEdit): CatalogEditState {
  const { dispositions, autoCodeRows } = state;
  const patchRow = (index: number, patch: Partial<AgencyDispositionEntry>): AgencyDispositionEntry[] =>
    dispositions.map((entry, i) => (i === index ? { ...entry, ...patch } : entry));

  switch (edit.type) {
    case 'add':
      return {
        dispositions: [...dispositions, { code: '', label: '' }],
        autoCodeRows: new Set([...autoCodeRows, dispositions.length]),
      };
    case 'rename': {
      const entry = dispositions[edit.index];
      if (!entry) return state;
      const derive = autoCodeRows.has(edit.index) && !isBuiltInCode(entry.code);
      return {
        dispositions: patchRow(edit.index, {
          label: edit.label,
          ...(derive ? { code: slugifyCode(edit.label) } : {}),
        }),
        autoCodeRows,
      };
    }
    case 'setCode': {
      if (!dispositions[edit.index]) return state;
      const rows = new Set(autoCodeRows);
      rows.delete(edit.index);
      return { dispositions: patchRow(edit.index, { code: edit.code }), autoCodeRows: rows };
    }
    case 'update': {
      const entry = dispositions[edit.index];
      if (!entry) return state;
      // Turning the promise off takes its follow-up with it: a follow-up without a promise is
      // refused (PT10), and leaving it behind would make the operator clear two things.
      if (edit.patch.requires_promise === false) {
        const { promise_follow_up_days: _days, ...rest } = { ...entry, ...edit.patch };
        void _days;
        return { dispositions: dispositions.map((row, i) => (i === edit.index ? rest : row)), autoCodeRows };
      }
      const merged = { ...entry, ...edit.patch };
      if (merged.override && (merged.suppress || merged.terminal)) {
        const rest = withoutOverride(merged);
        return {
          dispositions: dispositions.map((row, i) => (i === edit.index ? rest : row)),
          autoCodeRows,
        };
      }
      return { dispositions: patchRow(edit.index, edit.patch), autoCodeRows };
    }
    case 'setOverride': {
      const entry = dispositions[edit.index];
      if (!entry) return state;
      const next: AgencyDispositionOverride = { ...(entry.override ?? {}), ...edit.patch };
      // Only the parts that are on are kept, so the saved object names exactly
      // what the outcome grants.
      const kept: AgencyDispositionOverride = {};
      if (next.extra_attempts !== undefined && next.extra_attempts > 0) kept.extra_attempts = next.extra_attempts;
      if (next.retry_delay) kept.retry_delay = true;
      if (next.calling_hours) kept.calling_hours = true;
      const rest = withoutOverride(entry);
      const row: AgencyDispositionEntry = Object.keys(kept).length > 0 ? { ...rest, override: kept } : rest;
      return {
        dispositions: dispositions.map((current, i) => (i === edit.index ? row : current)),
        autoCodeRows,
      };
    }
    case 'toggleRetry':
      /*
        Seeded from the voicemail default rather than from zero, for the same
        reason the policy rows are: `max_attempts: 0` is a rule that never fires,
        so seeding it means switching the control on appears to do nothing.
      */
      if (!dispositions[edit.index]) return state;
      return {
        dispositions: patchRow(edit.index, { retry: edit.on ? { ...DEFAULT_DISPOSITION_RETRY } : undefined }),
        autoCodeRows,
      };
    case 'remove': {
      const entry = dispositions[edit.index];
      if (!entry || isBuiltInCode(entry.code)) return state;
      const rows = new Set<number>();
      for (const row of autoCodeRows) {
        if (row < edit.index) rows.add(row);
        else if (row > edit.index) rows.add(row - 1);
      }
      return { dispositions: dispositions.filter((_, i) => i !== edit.index), autoCodeRows: rows };
    }
    case 'move': {
      /*
        Built-ins move like any other: the lock is against *deletion* (removing
        one removes a capability agents need), and it was never against position
        — the order is the agent's number-key order and nothing downstream reads
        it. The row's label-following moves with it.
      */
      const target = edit.index + edit.delta;
      const from = dispositions[edit.index];
      const to = dispositions[target];
      if (!from || !to) return state;
      const next = [...dispositions];
      next[edit.index] = to;
      next[target] = from;
      const rows = new Set(autoCodeRows);
      rows.delete(edit.index);
      rows.delete(target);
      if (autoCodeRows.has(target)) rows.add(edit.index);
      if (autoCodeRows.has(edit.index)) rows.add(target);
      return { dispositions: next, autoCodeRows: rows };
    }
  }
}

/**
 * A fresh, unshared starting config.
 *
 * {@link EMPTY_CAMPAIGN_CONFIG} is a module-level singleton, and seeding
 * `useState` with it hands every builder the same `dispositions` array and the
 * same `window` object. Nothing writes into them in place today — every editor
 * here replaces rather than assigns — but "no call site mutates" is an
 * invariant that has to be re-proved on each change, and there is now an editor
 * for the nested retry rule. A factory costs nothing and removes the question.
 */
export function emptyCampaignConfig(): CampaignConfigState {
  return {
    ...EMPTY_CAMPAIGN_CONFIG,
    dispositions: EMPTY_CAMPAIGN_CONFIG.dispositions.map(cloneDisposition),
    retryPolicy: { ...EMPTY_CAMPAIGN_CONFIG.retryPolicy },
    window: { ...EMPTY_CAMPAIGN_CONFIG.window, days: [...EMPTY_CAMPAIGN_CONFIG.window.days] },
    assignment: { ...EMPTY_CAMPAIGN_CONFIG.assignment },
    outcomeDispositions: { ...EMPTY_CAMPAIGN_CONFIG.outcomeDispositions },
    automationRules: [],
    dialling: { ...EMPTY_CAMPAIGN_CONFIG.dialling },
  };
}

/**
 * Load an existing campaign into the form.
 *
 * the requirement is a **round trip without loss**, so unknown
 * disposition flags and unknown-but-valid values are carried through as they
 * came rather than being normalised into the shapes this form knows.
 */
export function configFromCampaign(campaign: AgencyCampaign): CampaignConfigState {
  return {
    dispositions: (campaign.disposition_catalog ?? DEFAULT_DISPOSITIONS).map(cloneDisposition),
    retryPolicy: { ...(campaign.retry_policy ?? {}) },
    window: {
      start: trimSeconds(campaign.calling_window_start) ?? EMPTY_CAMPAIGN_CONFIG.window.start,
      end: trimSeconds(campaign.calling_window_end) ?? EMPTY_CAMPAIGN_CONFIG.window.end,
      days: campaign.calling_days ? [...campaign.calling_days] : [...EMPTY_CAMPAIGN_CONFIG.window.days],
      timezone: campaign.default_timezone ?? EMPTY_CAMPAIGN_CONFIG.window.timezone,
    },
    wrapupSeconds: campaign.wrapup_seconds ?? EMPTY_CAMPAIGN_CONFIG.wrapupSeconds,
    // `??`, not `||`: `false` is the whole point of the setting, and `||` would
    // silently re-seed a hold-until-clicked campaign as auto-return on every
    // load — then the next save would write the operator's choice away.
    autoReturn: campaign.wrapup_auto_return ?? EMPTY_CAMPAIGN_CONFIG.autoReturn,
    // Absent on a campaign read from a server that predates the setting: off.
    allowWrapupRedial: campaign.allow_wrapup_redial ?? EMPTY_CAMPAIGN_CONFIG.allowWrapupRedial,
    // Absent on a campaign read from a server that predates the setting: on, the column's default.
    inboundSticky: campaign.inbound_sticky_enabled ?? EMPTY_CAMPAIGN_CONFIG.inboundSticky,
    // Loaded as stored and remembered as stored (`abandonmentCeiling.ts`, "The
    // range"); the settings page re-seeds from each save's response.
    abandonmentCeilingPct: campaign.abandonment_ceiling_pct ?? EMPTY_CAMPAIGN_CONFIG.abandonmentCeilingPct,
    abandonmentCeilingStoredPct: campaign.abandonment_ceiling_pct ?? null,
    // Absent on a campaign read from a server that predates the setting: 3 s, the grace it judges by.
    abandonmentGraceMs: campaign.abandonment_grace_ms ?? EMPTY_CAMPAIGN_CONFIG.abandonmentGraceMs,
    assignment: assignmentFromCampaign(campaign),
    // Absent on a campaign read from a server that predates the setting: maps nothing.
    outcomeDispositions: { ...(campaign.outcome_dispositions ?? {}) },
    // Kept whole, as stored (MV86): a rule the editor does not edit goes back exactly as it came.
    automationRules: copyRules(campaign.automation_rules ?? []),
    // Absent on a campaign read from a server that predates predictive dialling: Power, the defaults.
    dialling: diallingFromCampaign(campaign),
    abandonClipId: campaign.abandon_announcement_id ?? null,
    abandonClipStoredId: campaign.abandon_announcement_id ?? null,
  };
}

/** A deep copy of the rules (JSON), so the form never shares an object with what it was read from. */
export function copyRules(rules: readonly AgencyAutomationRule[]): AgencyAutomationRule[] {
  return JSON.parse(JSON.stringify(rules)) as AgencyAutomationRule[];
}

/**
 * The assignment settings off a campaign, each `??` its 0009 default: absent on a
 * campaign read from a server that predates them, which behaves as the defaults.
 */
function assignmentFromCampaign(campaign: AgencyCampaign): AssignmentConfigState {
  const d = DEFAULT_ASSIGNMENT_CONFIG;
  return {
    mode: campaign.assignment_mode ?? d.mode,
    onUnstaff: campaign.on_unstaff ?? d.onUnstaff,
    callbackGraceMinutes: campaign.callback_owner_grace_minutes ?? d.callbackGraceMinutes,
    callbackFallback: campaign.callback_fallback ?? d.callbackFallback,
    allowAgentRetry: campaign.allow_agent_retry ?? d.allowAgentRetry,
    agentRetryRounds: campaign.agent_retry_rounds ?? d.agentRetryRounds,
    agentRetryCooldownMinutes: campaign.agent_retry_cooldown_minutes ?? d.agentRetryCooldownMinutes,
  };
}

/**
 * What a stored campaign still holds of contact assignment beyond the defaults, as
 * short phrases for the settings page's flag-off notice (empty when it holds
 * nothing). Read from the LOADED campaign, never the form, so the notice stays
 * put until a reset is actually saved.
 */
export function storedAssignmentLeftovers(campaign: AgencyCampaign): string[] {
  const a = assignmentFromCampaign(campaign);
  const d = DEFAULT_ASSIGNMENT_CONFIG;
  const parts: string[] = [];
  if (a.mode !== d.mode) parts.push(`the “${ASSIGNMENT_MODE_COPY[a.mode].label}” assignment mode`);
  if (a.allowAgentRetry !== d.allowAgentRetry) parts.push('agent retry');
  if (a.onUnstaff !== d.onUnstaff) parts.push('keeping contacts with agents taken off it');
  if (
    a.callbackGraceMinutes !== d.callbackGraceMinutes
    || a.callbackFallback !== d.callbackFallback
    || a.agentRetryRounds !== d.agentRetryRounds
    || a.agentRetryCooldownMinutes !== d.agentRetryCooldownMinutes
  ) {
    parts.push('changed callback or retry timings');
  }
  const overrides = (campaign.disposition_catalog ?? []).filter((entry) => entry.override != null).length;
  if (overrides > 0) parts.push(`${overrides} outcome override${overrides === 1 ? '' : 's'}`);
  return parts;
}

/**
 * The form with contact assignment put back to the defaults: every setting at
 * `DEFAULT_ASSIGNMENT_CONFIG` and no catalog entry carrying an `override`. The
 * way out after the flag is turned off; saved with an assignment scope that SENDS
 * the defaults (the server lets a default through with the flag off).
 */
export function resetAssignmentConfig(state: CampaignConfigState): CampaignConfigState {
  return {
    ...state,
    assignment: { ...DEFAULT_ASSIGNMENT_CONFIG },
    dispositions: state.dispositions.map((entry) => withoutOverride(cloneDisposition(entry))),
  };
}

/**
 * Which catalog row each mapped outcome follows, by position: the identity
 * {@link followCatalogEdit} keeps a mapping on while that row's code is edited.
 * Positions, as {@link CatalogEditState.autoCodeRows} are, kept in step through
 * removals and moves.
 */
export type MappedRows = Readonly<Partial<Record<AgencyAutoDispositionOutcome, number>>>;

/** The automatic-outcome mapping, and the row each mapped outcome follows. */
export interface MappingFollowState {
  mapping: AgencyOutcomeDispositions;
  rows: MappedRows;
}

/** Where row `row` is after `edit`, or `null` when the edit removed it. */
export function rowAfterEdit(row: number, edit: CatalogEdit): number | null {
  if (edit.type === 'remove') {
    if (row === edit.index) return null;
    return row > edit.index ? row - 1 : row;
  }
  if (edit.type === 'move') {
    const target = edit.index + edit.delta;
    if (row === edit.index) return target;
    if (row === target) return edit.index;
  }
  return row;
}

/**
 * The automatic-outcome mapping after one catalog edit ({@link editCatalog}'s
 * `previous` → `next` through `edit`): each mapped outcome follows its ROW, so a
 * row's code edited by hand (`setCode`), or by its label while the row follows it
 * (`rename`), carries the mapping with it, keystroke by keystroke.
 *
 * The row is the identity, not the code, so the mapping follows through every
 * intermediate value: an emptied code (select-all and retype: the mapping is `''`
 * for that moment and takes the new code on the next keystroke) and a code that
 * briefly equals another row's (backspacing `abc` through `ab` while another row is
 * `ab`). A mapped outcome follows the row it followed last while that row still
 * holds the mapped code, and otherwise the first row with it (a mapping just loaded
 * or picked in the editor), as every catalog lookup reads a code.
 *
 * A REMOVED row is not followed: the mapping keeps naming its code, and
 * `validateConfig` puts the finding on the mapping's row rather than the mapping
 * being dropped without a word. A save still reports an empty, duplicate or missing
 * code where it always did; an empty mapped code is sent as nothing mapped
 * ({@link outcomeDispositionsPayload}), and the empty code is the catalog's finding.
 *
 * Returns the SAME mapping object when no mapped code changed.
 */
export function followCatalogEdit(
  previous: readonly AgencyDispositionEntry[],
  edit: CatalogEdit,
  next: readonly AgencyDispositionEntry[],
  { mapping, rows }: MappingFollowState,
): MappingFollowState {
  const nextRows: Partial<Record<AgencyAutoDispositionOutcome, number>> = {};
  const followed: AgencyOutcomeDispositions = { ...mapping };
  let changed = false;
  for (const outcome of AGENCY_AUTO_DISPOSITION_OUTCOMES) {
    const code = mapping[outcome];
    if (code === undefined) continue;
    const held = rows[outcome];
    const row = held !== undefined && previous[held]?.code === code
      ? held
      : code === '' ? -1 : previous.findIndex((entry) => entry.code === code);
    if (row === -1) continue;
    const after = rowAfterEdit(row, edit);
    const entry = after === null ? undefined : next[after];
    if (after === null || !entry) continue;
    nextRows[outcome] = after;
    if (entry.code !== code) {
      followed[outcome] = entry.code;
      changed = true;
    }
  }
  return { mapping: changed ? followed : mapping, rows: nextRows };
}

/**
 * The `outcome_dispositions` a save sends: the known outcomes only, each with a
 * non-empty code. `{}` when nothing is mapped — sent rather than omitted, because a
 * PATCH replaces the stored map and `{}` is how the last mapping is cleared.
 */
export function outcomeDispositionsPayload(mapping: AgencyOutcomeDispositions): AgencyOutcomeDispositions {
  const out: AgencyOutcomeDispositions = {};
  for (const outcome of AGENCY_AUTO_DISPOSITION_OUTCOMES) {
    const code = mapping[outcome];
    if (code) out[outcome] = code;
  }
  return out;
}

/**
 * The mapping in one line, for the builder's summary rail: `Busy → Retry later;
 * No answer → Callback`, in the editor's row order, or `None`. A code the catalog no
 * longer holds is shown as the code.
 */
export function outcomeDispositionsSummary(
  mapping: AgencyOutcomeDispositions,
  catalog: readonly AgencyDispositionEntry[],
): string {
  const parts: string[] = [];
  for (const outcome of AGENCY_AUTO_DISPOSITION_OUTCOMES) {
    const code = mapping[outcome];
    if (!code) continue;
    parts.push(`${OUTCOME_LABELS[outcome]} → ${dispositionLabel(code, catalog)}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'None';
}

/**
 * Postgres renders a `TIME` column as `HH:MM:SS`; `<input type="time">` wants
 * `HH:MM`. Without this a loaded campaign shows an empty time field, which the
 * operator then re-types — and a round trip that loses a value is exactly what
 * acceptance (c) forbids.
 */
function trimSeconds(value: string | null | undefined): string | null {
  return value ? hhmm(value) : null;
}

/**
 * The rule the server applies to `unreachable` (switched off or not reachable, SO2) and where it
 * comes from: the campaign's own row; else, unset, the campaign's own busy or no-answer rule (the
 * stricter, `ownUnreachableRule`, the rule the server's `resolveRetryDecision` reads); else the
 * platform default. A campaign saved before the outcome existed has no row, so the table and the
 * "doesn't pick up" sentence say what the server will really do with such a call.
 */
export function effectiveUnreachableRule(policy: AgencyRetryPolicy): {
  rule: AgencyRetryRule;
  source: 'own' | 'busy' | 'no_answer' | 'default';
} {
  const rule = ownUnreachableRule(policy);
  if (!rule) return { rule: { ...AGENCY_UNANSWERED_RETRY_DEFAULTS.unreachable }, source: 'default' };
  if (rule === policy.unreachable) return { rule, source: 'own' };
  return { rule, source: rule === policy.busy ? 'busy' : 'no_answer' };
}

/** Plain-English preview of one retry rule. `policy` gives an unset `unreachable` row its real rule. */
export function retryPreview(
  outcome: AgencyRetryOutcome,
  rule: AgencyRetryRule | undefined,
  policy: AgencyRetryPolicy = {},
): string {
  /*
    An UNSET our-fault row is not "not retried" — the server falls back to its own
    default for it, and the callout two elements below this preview says so.
    Rendering the two together was the screen contradicting itself, and the
    preview was the half that was wrong.

    (The same `!rule` collapse is still applied to the customer-fault rows,
    where it is equally untrue — the server defaults those too. That is pre-existing
    and wider than this change; corrected here only for the row this change adds,
    rather than silently redefining four rows an operator already reads.)
  */
  if (!rule && OUR_FAULT_RETRY_OUTCOMES.includes(outcome)) {
    const { max_attempts: max, delay_minutes: delay } = OUR_FAULT_RETRY_DEFAULT;
    return `${OUTCOME_LABELS[outcome]}: retried every ${delay} minutes, up to ${max} times (platform default).`;
  }
  // An unset `unreachable` row is not "not retried" either: the server applies the campaign's own
  // busy or no-answer rule, or its default (`effectiveUnreachableRule`), and the preview says which.
  if (!rule && outcome === 'unreachable') {
    const effective = effectiveUnreachableRule({ ...policy, unreachable: undefined });
    const from = effective.source === 'default'
      ? '(platform default)'
      : `(as for ${OUTCOME_LABELS[effective.source as 'busy' | 'no_answer']})`;
    if (effective.rule.max_attempts === 0) return `${OUTCOME_LABELS[outcome]}: not retried ${from}.`;
    const every = retryCadence(effective.rule.delay_minutes ?? 0);
    return `${OUTCOME_LABELS[outcome]}: retried ${every}, up to ${effective.rule.max_attempts} times ${from}.`;
  }
  if (!rule || rule.max_attempts === 0) {
    return `${OUTCOME_LABELS[outcome]}: not retried.`;
  }
  const every = retryCadence(rule.delay_minutes ?? 0);
  return `${OUTCOME_LABELS[outcome]}: retried ${every}, up to ${rule.max_attempts} time${
    rule.max_attempts === 1 ? '' : 's'
  }.`;
}

/**
 * Keys this form must never SEND, even though it may have loaded them.
 *
 * `invalid` is refused by the server now: its
 * `resolveRetryDecision` returns `suppressed` for that outcome BEFORE it reads
 * `policy?.[outcome]`, so a rule on the key can never fire.
 *
 * This form cannot CREATE the key — `invalid` is in {@link FIXED_ZERO_OUTCOMES}
 * and renders as a static "Fixed at 0" cell with no inputs. But
 * {@link configFromCampaign} hydrates `retry_policy` as a LOSSLESS spread (that
 * is the requirement, a round trip without loss), so a campaign that
 * already carried the key from a direct API caller would be re-sent it here and
 * would start failing validation. Worse, the 400 comes back keyed
 * `retry_policy.invalid`, and the fixed-zero row renders no `<FieldError>` — the
 * operator would get a save that fails with nothing on screen to explain it, and
 * no affordance to clear the key. Stripping it on the way out makes that
 * unreachable instead of merely unlikely, and heals such a campaign on its next
 * save.
 *
 * ⚠️ Stripped SILENTLY, and deliberately so: the key is provably inert, so
 * dropping it changes no behaviour, and warning an operator about a value they
 * can neither see nor set is pure noise. Do not "fix" this into a toast.
 *
 * ⚠️ `connected` is the other {@link FIXED_ZERO_OUTCOMES} entry and is NOT here.
 * It has no short-circuit in the server: it falls through to the ordinary policy lookup,
 * so its rule genuinely overrides the built-in `{max_attempts: 0}`. Stripping it
 * would delete a live key.
 */
const NEVER_SENT_RETRY_OUTCOMES = ['invalid'] as const;

/**
 * Which contact-assignment settings a save sends.
 *
 *  - `all`: every one, always, including the defaults, so a value turned back to
 *    its default is saved too (the same reason `wrapup_auto_return` is always sent).
 *  - `settings_only`: everything but `assignment_mode`. The mode changes only while
 *    the campaign is draft or paused (`409 mode_change_requires_pause` otherwise),
 *    and its control is locked then, so the value cannot have changed; leaving it
 *    out keeps every other save on a running campaign from depending on how the
 *    server compares an unchanged mode.
 *  - `none`: the `agency_contact_assignment_enabled` flag is off. The settings are
 *    not shown and not sent, so the campaign keeps what it stores. The catalog is
 *    still sent whole, stored `override`s included: the server's gate
 *    (`campaign-assignment-gate.ts`) lets through, with the flag off, any setting
 *    or override EQUAL to what the campaign already stores, and any value at its
 *    default; only a change away from both needs the flag. So an unchanged
 *    campaign set up while the flag was on keeps saving its other fields, and
 *    the way back to the defaults (`resetAssignmentConfig`, saved with
 *    `all` / `settings_only`) is always allowed.
 */
export type AssignmentPayloadScope = 'all' | 'settings_only' | 'none';

function assignmentPayload(
  assignment: AssignmentConfigState,
  scope: AssignmentPayloadScope,
): Partial<AgencyCampaign> {
  if (scope === 'none') return {};
  return {
    ...(scope === 'all' ? { assignment_mode: assignment.mode } : {}),
    on_unstaff: assignment.onUnstaff,
    callback_owner_grace_minutes: assignment.callbackGraceMinutes,
    callback_fallback: assignment.callbackFallback,
    allow_agent_retry: assignment.allowAgentRetry,
    agent_retry_rounds: assignment.agentRetryRounds,
    agent_retry_cooldown_minutes: assignment.agentRetryCooldownMinutes,
  };
}

/**
 * The PATCH body.
 *
 * `retry_policy` is sent as-is including `{}`, because the server's
 * `DEFAULT_RETRY_POLICY` falls back **per key** — an empty policy means "the
 * documented defaults", not "retry nothing", and that is the ordinary case. The
 * one exception is {@link NEVER_SENT_RETRY_OUTCOMES}; everything else round-trips
 * untouched, including keys this form does not render.
 */
export function buildConfigPayload(
  state: CampaignConfigState,
  scope: AssignmentPayloadScope = 'all',
  opts: {
    automationRules?: boolean;
    /** The automations' names read on the page, which the rules sent take (MV181). */
    automationName?: AutomationNameOf;
    dialling?: DiallingPayloadScope;
  } = {},
): Partial<AgencyCampaign> {
  const retryPolicy = { ...state.retryPolicy };
  for (const key of NEVER_SENT_RETRY_OUTCOMES) delete retryPolicy[key];

  return {
    ...assignmentPayload(state.assignment, scope),
    disposition_catalog: state.dispositions.map(cloneDisposition),
    retry_policy: retryPolicy,
    calling_window_start: state.window.start,
    calling_window_end: state.window.end,
    calling_days: [...state.window.days],
    default_timezone: state.window.timezone,
    wrapup_seconds: state.wrapupSeconds,
    // Sent unconditionally, including `true`. The column defaults to `true`, so
    // omitting it looks harmless on a new campaign and is not: with the field
    // absent from every PATCH, an operator who turned auto-return off could
    // never turn it back on.
    wrapup_auto_return: state.autoReturn,
    // Sent unconditionally for the same reason: `false` must be sendable to turn
    // it back off.
    allow_wrapup_redial: state.allowWrapupRedial,
    // Sent on every save, flag on or off, for the same reason: optional on the wire (the column
    // defaults to true), so an absent key could never turn it back on. With the inbound flag
    // off the control is hidden and the loaded value goes back as it came.
    inbound_sticky_enabled: state.inboundSticky,
    // Sent on every save, the builder's first one included, so the value on screen
    // is the value the guardrail pauses at. A PATCH that changes it is written to the
    // campaign's activity with its old and new value (`agency_campaign.config_changed`).
    // `abandonmentCeilingStoredPct` is the form's own bookkeeping and is not sent.
    abandonment_ceiling_pct: state.abandonmentCeilingPct,
    // Sent on every save, as the ceiling is, so the value on screen is the grace the campaign's
    // next calls are judged by (each new attempt is stamped with it, AG3). A change is written to
    // the campaign's activity with its old and new value.
    abandonment_grace_ms: state.abandonmentGraceMs,
    // Sent on every save, whatever the assignment scope: it is not an assignment
    // setting, and the whole map is sent because a PATCH replaces it.
    outcome_dispositions: outcomeDispositionsPayload(state.outcomeDispositions),
    /*
      The automation rules only where the rule editor is shown (MV93), and then whole (a PATCH
      replaces the list, MV33): a rule the editor does not edit goes back as it came (MV86). Hidden
      (the flag off, the account not linked), they are not sent, so the stored rules stand.
    */
    ...(opts.automationRules ? { automation_rules: withAutomationNames(copyRules(state.automationRules), opts.automationName ?? (() => null)) } : {}),
    /*
      How it dials only where `agency_predictive_enabled` is on (docs/predictive.md §3): with it off
      nothing predictive is sent, so a campaign keeps what it stores (PD10). The mode not while it
      cannot change (`settings_only`, `dialling_mode_locked`).
    */
    ...diallingPayload(state.dialling, opts.dialling ?? 'none'),
    /*
      The abandon clip whenever it changed, the flag on or off: its picker is shown for every
      campaign (CS39), and the server takes `abandon_announcement_id` on any campaign. Only when it
      changed: re-sending a clip since retired would be refused (404 `announcement_not_found`) for a
      save about something else. `null` clears it.
    */
    ...(state.abandonClipId !== state.abandonClipStoredId
      ? { abandon_announcement_id: state.abandonClipId }
      : {}),
    /*
      Predictive needs the shared list (PD4). With contact assignment off its control is hidden and
      the mode is not sent (`none`), so a campaign stored on another mode could never be made
      predictive; "Use a shared list" puts the form on `pool`, which is sent then (the server's
      assignment gate lets the default through with the flag off).
    */
    ...(scope === 'none' && (opts.dialling ?? 'none') === 'all' && state.dialling.mode === 'predictive'
      && state.assignment.mode === 'pool'
      ? { assignment_mode: state.assignment.mode }
      : {}),
  };
}
