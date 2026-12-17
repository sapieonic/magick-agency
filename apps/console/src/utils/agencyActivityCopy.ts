import { formatDate } from '@magick-agency/web-ui/format';
import type { ActivityRetention, ActivityRow } from '../types/agency-activity';
import { telephonyProviderAlias } from '@magick-agency/web-ui/telephonyProviders';
import { carrierAccountPauseCopy } from './agencyCarriers';
import { dedupeKeyName } from '../types/agency-campaign';
import { dateFormatter } from './format/date';
import { AUDIT_RESOURCE_TYPE_LABELS } from '@magick-agency/contracts/api/platform/audit';
import { AGENCY_LISTEN_END_REASON_LABELS } from '../types/listen-history';
import { AGENCY_CALL_ORIGINS, type AgencyCallOrigin, type AgencyListenEndReason } from '../types/live-calls';
import { durationWords } from './format/duration';
import { formatCount, plural } from './format/number';
import { shortName } from './listen/listenCopy';
import { PHONE_DISPLAY_LABELS } from './agency/stationSettings';
import { graceSecondsText } from './agency/abandonmentGrace';
import { liveCallPagePath } from './listen/liveCallsTable';
import { ACCOUNT_HOLD_PAUSE } from './tenantAccessCopy';

/**
 * The copy decisions for the campaign Activity view, kept pure so the ones that
 * matter can be tested without rendering anything.
 *
 * The rule running through all of them: this surface's failure mode is looking
 * complete while being short, so every gap is stated in words rather than
 * implied by an absence.
 */

/**
 * What the trail cannot cover, sourced from the API rather than hardcoded.
 *
 * The server's audit table is monthly-partitioned and the retention purge DROPs whole
 * partitions, so a campaign older than the window returns a partial trail that
 * looks like a complete one. The number is configured server-side (in the
 * retention Lambda, not even in the server's own config), so a copy in this client
 * would be a second number that goes stale and tells the operator the wrong
 * thing — the same reason the ingest wizard fetches its limits.
 *
 * Returns `null` only when there is genuinely nothing to say: nothing has aged
 * out yet. `unknown` gets a sentence too, because "we do not know how far back
 * this goes" is information, and silence would be read as "all of it".
 */
export function retentionNotice(retention: ActivityRetention | null): string | null {
  if (!retention) {
    return 'How far back this trail goes could not be checked, because part of it could not be '
      + 'loaded. Treat anything older than the oldest row below as unconfirmed.';
  }
  if (retention.source === 'unbounded') return null;
  if (retention.source === 'partition_bound' && retention.earliest_retained_at) {
    // Scoped to the DIALER's records on purpose. The horizon is derived from the
    // dialer's own storage; the console keeps its records on a separate schedule
    // that this figure says nothing about. Stating it unqualified would claim a
    // guarantee for dispositions, do-not-call marks and staffing changes that
    // has not been checked — the retention trap, one store further along.
    return `The dialler’s records go back to ${formatDate(retention.earliest_retained_at)}. `
      + 'Anything older has passed its retention window and is no longer stored. Console records '
      + 'follow their own retention schedule, which this date does not cover.';
  }
  return 'How far back this trail goes could not be determined, so treat anything older than the '
    + 'oldest row below as unconfirmed rather than absent.';
}

/**
 * Timestamps for an audit table: seconds and a named zone.
 *
 * The shared `formatDate` stops at minutes and names no timezone, which is fine
 * for "updated 5 minutes ago" and useless here — a whole audit flush shares one
 * displayed minute with no ordering cue, and a reviewer comparing the screen
 * against the CSV (which is ISO-8601 UTC) has nothing to reconcile them by.
 *
 * In the console's display locale (`utils/format/date`), like every other date it
 * shows: `11 Nov 2026, 06:10:00 pm GMT+5:30`. It used to follow the browser's.
 */
const ACTIVITY_TIMESTAMP: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
};

export function formatActivityTimestamp(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return dateFormatter(ACTIVITY_TIMESTAMP).format(date);
}

/**
 * The server has no user table, so a non-`system:` actor on a dialer row is the
 * CLIENT that made the request (an originator string such as
 * `magick-agency-console`), never a person. Rendered plainly it reads as the
 * name of whoever acted, which on an attribution surface is the worst possible
 * cell — so it is labelled for what it is, and points at the console row that
 * does name the person.
 */
export const CLIENT_ACTOR_TOOLTIP =
  'The dialler does not record who pressed the button — it records which application asked. '
  + 'The matching “Console” row for this action names the person.';

/**
 * The banner for a page missing the server's half.
 *
 * Deliberately names WHAT is missing rather than saying "some data is
 * unavailable": a supervisor who does not know that status changes and the
 * automatic pause are the missing part cannot judge whether what is on screen
 * answers their question.
 */
export function partialNotice(reason: string | null): string {
  const cause = reason === 'core_unreachable'
    ? 'The voice service could not be reached'
    : 'The voice service returned an error';
  return `${cause}, so this trail is missing the campaign's status changes and any automatic `
    + 'pause. What is shown below is complete for everything else. Refresh to try again.';
}

/**
 * The export stopped at the server's ceiling — say so, and say what to do.
 *
 * The unknown-ceiling branch is not a formality. The row limit is a response
 * header, and a header can arrive as something this
 * client cannot read as a number — so "truncated, size unknown" is a real
 * runtime state (see `parseRowLimit` in `api/agencyActivity.ts`), not a
 * theoretical one. It gets its own sentence rather than a number-shaped hole in
 * the first one, because a truncated export that cannot say HOW truncated is
 * still a truncated export and must still warn: the remedy — narrow the range,
 * export again — is the same either way, and it is the half the operator acts
 * on.
 */
export function truncationNotice(rowLimit: number | null): string {
  const remedy = 'Narrow the date range and export again to get the rest.';
  if (rowLimit === null) {
    return 'This export stopped at the server’s limit, so it does not contain every entry that '
      + `matched your filters. ${remedy}`;
  }
  return `Only the most recent ${rowLimit.toLocaleString()} entries were exported. ${remedy}`;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * Campaign settings as the builder names them, for the `config_changed` summary. The
 * row carries wire field names; a field missing here (one added later) is spelled out
 * from its name rather than dropped, because an audit summary must never hide a change.
 */
export const CONFIG_FIELD_LABEL: Readonly<Record<string, string>> = {
  name: 'name',
  caller_ids: 'caller IDs',
  telephony_provider: 'carrier',
  telephony_credential_id: 'carrier account',
  calling_window_start: 'calling hours start',
  calling_window_end: 'calling hours end',
  calling_days: 'calling days',
  default_timezone: 'default time zone',
  wrapup_seconds: 'wrap-up time',
  wrapup_auto_return: 'automatic return after wrap-up',
  allow_wrapup_redial: 'redial from wrap-up',
  assignment_mode: 'assignment mode',
  on_unstaff: 'when an agent is unstaffed',
  callback_owner_grace_minutes: 'callback owner grace',
  callback_fallback: 'callback fallback',
  allow_agent_retry: 'agent retry',
  agent_retry_rounds: 'agent retry rounds',
  agent_retry_cooldown_minutes: 'agent retry cool-down',
  retry_policy: 'retry policy',
  disposition_catalog: 'call outcomes',
  outcome_dispositions: 'automatic outcomes for unanswered calls',
  automation_rules: 'automations',
  // The contact details' layout and the customer card (agent station BE-6, AS19): which column is
  // the name and the line under it, the facts on the card (their names, script keys and
  // highlight), and how each column is read.
  context_display: 'contact details and customer facts',
  break_reasons: 'break reasons',
  record_calls: 'call recording',
  analysis_profile_id: 'analysis profile',
  abandon_announcement_id: 'abandon announcement',
  abandonment_ceiling_pct: 'abandonment ceiling',
  abandonment_grace_ms: 'time for the audio to connect',
  inbound_sticky_enabled: 'putting callers through to their agent',
  // Agent station (AS6, AS9, BE-8): campaign Settings › What agents see, and Script.
  daily_target_calls: 'daily target',
  phone_display: 'customer’s number on screen',
  // AS24: "Call tones", in campaign Settings › What agents see (New campaign: Agents & timing).
  call_tones: 'call tones',
  // What agents can see (AV): campaign Settings › What agents can see.
  agent_visibility: 'what agents can see',
  agent_script: 'script',
  // Predictive dialling (docs/predictive.md §5), as §5 names them.
  dialling_mode: 'dialling mode',
  predictive_ceiling: 'most calls per free agent',
  predictive_target_abandoned_pct: 'target abandoned rate',
  predictive_min_agents: 'fewest agents',
  no_agent_action: 'when no agent is free',
  machine_detection: 'answering-machine check',
};

/** `phone_display`'s values as campaign Settings names them (AS9), never the wire's. */
const PHONE_DISPLAY_WORDS: Readonly<Record<string, string>> = PHONE_DISPLAY_LABELS;

function configFieldLabel(field: string): string {
  return CONFIG_FIELD_LABEL[field] ?? field.replace(/_/g, ' ');
}

function configValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.map(String).join(', ');
  return String(value);
}

/**
 * One side of a carrier-account change, never its id. `null` is the service's own
 * account (every campaign's default). A tenant's account is named by the label the row
 * carries, as it was when the change was made; `label === null` means the server found
 * no such account then; a row without a label (written before labels were recorded)
 * says only that it was the tenant's own.
 */
function carrierAccountValue(id: unknown, label: unknown, hasLabel: boolean): string {
  if (id === null || id === undefined) return 'the default account';
  if (typeof label === 'string' && label.trim().length > 0) return `“${label.trim()}”`;
  return hasLabel ? 'an account no longer available' : 'your own account';
}

type ConfigFieldChange = { from?: unknown; to?: unknown; from_label?: unknown; to_label?: unknown };

/** "from → to" for one changed field, in the operator's words. */
function configChangeValues(field: string, change: ConfigFieldChange): string {
  if (field === 'telephony_provider') {
    // The carrier by its alias, never the identifier the API stores (Swar, Pravah).
    const name = (v: unknown) => (typeof v === 'string' && v.trim() ? telephonyProviderAlias(v) : 'none');
    return `${name(change.from)} → ${name(change.to)}`;
  }
  if (field === 'telephony_credential_id') {
    return `${carrierAccountValue(change.from, change.from_label, 'from_label' in change)} → `
      + carrierAccountValue(change.to, change.to_label, 'to_label' in change);
  }
  if (field === 'abandonment_grace_ms') {
    // Stored in ms; said in seconds, as the setting reads (`3 seconds → 5 seconds`).
    const words = (v: unknown) => (typeof v === 'number' ? graceSecondsText(v) : configValue(v));
    return `${words(change.from)} → ${words(change.to)}`;
  }
  if (field === 'phone_display') {
    // A value this console does not know is spelled out rather than dropped (an audit row hides nothing).
    const words = (v: unknown) => (typeof v === 'string' ? PHONE_DISPLAY_WORDS[v] ?? v : configValue(v));
    return `${words(change.from)} → ${words(change.to)}`;
  }
  return `${configValue(change.from)} → ${configValue(change.to)}`;
}

/** "a", "a and b", "a, b and c". */
function listSentence(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * `agency_campaign.config_changed`: every changed setting, with before and after where
 * the row carries them (the small ones; a JSON setting such as the retry policy is named
 * only). `null` when the row names nothing, so the raw detail shows instead.
 */
function configChangedSummary(detail: Record<string, unknown>): string | null {
  const fields = Array.isArray(detail['fields'])
    ? (detail['fields'] as unknown[]).filter((f): f is string => typeof f === 'string')
    : [];
  if (fields.length === 0) return null;
  const changes = (detail['changes'] && typeof detail['changes'] === 'object'
    ? detail['changes']
    : {}) as Record<string, ConfigFieldChange | undefined>;
  const parts = fields.map((field) => {
    const change = changes[field];
    return change && 'from' in change && 'to' in change
      ? `${configFieldLabel(field)} (${configChangeValues(field, change)})`
      : configFieldLabel(field);
  });
  return `Changed ${listSentence(parts)}.`;
}

/** "Priya S.’s call", or "an agent’s call" when the read could not name the agent. */
function listenedCallLabel(detail: Record<string, unknown>): string {
  const name = str(detail['agent_name']);
  return name ? `${shortName(name)}’s call` : 'an agent’s call';
}

/**
 * `agency_call.listen_started` / `_ended` (docs/listening.md LS19 e): whose call the supervisor
 * (the row's actor) listened to, for how long and how it ended, in the Listening history's words
 * (`AGENCY_LISTEN_END_REASON_LABELS`). The page merges a supervisor's reconnects into one row first
 * (`mergeListenActivityRows`), so an ended row's duration is the whole listen's.
 */
function listenSummary(action: string, detail: Record<string, unknown>): string {
  const call = listenedCallLabel(detail);
  if (action === 'agency_call.listen_started') return `Started listening to ${call}.`;
  const seconds = num(detail['duration_seconds']);
  const reason = str(detail['end_reason']);
  const words = reason && reason in AGENCY_LISTEN_END_REASON_LABELS
    ? AGENCY_LISTEN_END_REASON_LABELS[reason as AgencyListenEndReason]
    : null;
  const how = words ? ` · ended: ${words.charAt(0).toLowerCase()}${words.slice(1)}` : '';
  return seconds === null ? `Listened to ${call}` : `Listened to ${call} for ${durationWords(seconds)}${how}`;
}

/**
 * A one-line summary of a row's detail, or `null` to fall back to the raw
 * key/value list.
 *
 * Only the handful of actions where the detail IS the answer get a sentence.
 * `auto_paused` is the reason this exists: "Paused" without the measured rate
 * and the ceiling it breached does not tell a compliance reviewer anything, and
 * that pair is the whole content of the row.
 *
 * Unrecognised actions deliberately return `null` rather than a generic
 * rendering, so the raw detail is shown instead of being summarised away.
 */
export function activityDetailSummary(row: ActivityRow): string | null {
  const detail = row.detail ?? {};

  if (row.action === 'agency_campaign.auto_paused') {
    // The carrier refused the account's credentials, or the carrier account is no longer
    // active: what to do is the whole content.
    const carrierCopy = carrierAccountPauseCopy(str(detail['reason']));
    if (carrierCopy) return carrierCopy;
    // The tenant's account was put on hold (docs/tenant-access.md TA7): never the raw code.
    if (str(detail['reason']) === 'account_on_hold') return `Paused: ${ACCOUNT_HOLD_PAUSE.cause}. ${ACCOUNT_HOLD_PAUSE.action}`;
    const measured = num(detail['measured_pct']);
    const ceiling = num(detail['ceiling_pct']);
    if (measured !== null && ceiling !== null) {
      return `Abandonment reached ${measured}%, over the ${ceiling}% ceiling.`;
    }
    return str(detail['reason']) ? `Reason: ${str(detail['reason'])}` : null;
  }

  if (row.action === 'agency_disposition.created') {
    const code = str(detail['disposition_code']);
    if (!code) return null;
    // `on_behalf` is the audit case the flag exists for — a disposition filed by
    // someone other than the agent who took the call — so it is never buried in
    // an expander.
    return detail['on_behalf'] === true
      ? `Filed “${code}” on behalf of the agent who took the call.`
      : `Filed “${code}”.`;
  }

  if (row.action === 'agency_campaign.config_changed') return configChangedSummary(detail);

  if (row.action === 'agency_call.listen_started' || row.action === 'agency_call.listen_ended') {
    return listenSummary(row.action, detail);
  }

  // A supervisor's summary retry (docs/call-log.md §11): one call, or a list's at once.
  if (row.action === 'agency_call.analysis_retried') {
    return detail['from_status'] === 'expired'
      ? 'Asked for the call’s summary again (it had expired before the recording arrived).'
      : 'Asked for the call’s summary again.';
  }
  if (row.action === 'agency_call.analysis_retried_bulk') {
    const requeued = num(detail['requeued']);
    if (requeued === null) return null;
    const remaining = num(detail['remaining']) ?? 0;
    const phrase = plural(requeued, 'call summary', 'call summaries');
    return remaining > 0
      ? `Asked again for ${phrase} that could not be created; ${formatCount(remaining)} more were left.`
      : `Asked again for ${phrase} that could not be created.`;
  }

  if (row.action === 'agency_campaign.roster_upload_started') {
    const file = str(detail['file_name']);
    if (!file) return null;
    const mode = detail['mode'] === 'replace' ? 'replacing the roster' : 'adding to the roster';
    // `dedupe_columns` since 0031; a row written before it carries one `dedupe_column`.
    const columns = Array.isArray(detail['dedupe_columns'])
      ? detail['dedupe_columns'].map(str).filter((c): c is string => c !== null)
      : [];
    const legacy = str(detail['dedupe_column']);
    const dedupe = dedupeKeyName((columns.length > 0 ? columns : legacy ? [legacy] : []).map((c) => `“${c}”`));
    const rule = dedupe
      ? `duplicates found on ${dedupe}`
      : detail['dedupe_phones'] === false ? 'no duplicate check' : 'duplicates found on the phone number';
    return `Uploaded “${file}”, ${mode}, ${rule}.`;
  }

  if (
    row.action === 'agency_campaign.roster_upload_completed'
    || row.action === 'agency_campaign.roster_upload_failed'
  ) {
    const read = num(detail['rows_read']);
    const accepted = num(detail['accepted']);
    const rejected = num(detail['rejected']);
    const duplicates = num(detail['duplicates']);
    // Rows already in the campaign (IM3); the server writes the key only when there were any.
    const skipped = num(detail['skipped']);
    const counts = read !== null && accepted !== null && rejected !== null
      ? `${read.toLocaleString()} rows read: ${accepted.toLocaleString()} accepted, `
        + (skipped ? `${skipped.toLocaleString()} already in the campaign, ` : '')
        + `${rejected.toLocaleString()} rejected`
        + (duplicates ? ` (${duplicates.toLocaleString()} duplicates)` : '') + '.'
      : null;
    if (row.action === 'agency_campaign.roster_upload_completed') return counts;
    const how = detail['status'] === 'cancelled'
      ? 'Cancelled.'
      : str(detail['error_code']) ? `Failed: ${str(detail['error_code'])}.` : 'Failed.';
    return counts ? `${how} ${counts}` : how;
  }

  if (row.action === 'agency_campaign.roster_cleared') {
    const cleared = num(detail['cleared']);
    if (detail['roster_state'] === 'unconfirmed' || cleared === null) {
      return 'Clearing the roster was asked for, and whether it happened could not be confirmed.';
    }
    return `${cleared.toLocaleString()} ${cleared === 1 ? 'contact' : 'contacts'} removed from the roster.`;
  }

  if (row.action === 'dnc_entry.created' || row.action === 'dnc_entry.deleted') {
    const scope = str(detail['scope']);
    const verb = row.action === 'dnc_entry.created' ? 'Added to Do Not Call' : 'Removed from Do Not Call';
    // The audit's scope label (`dncScopeLabel` on the server), in the scope words every
    // surface uses (DS7); an account-and-campaign row matches one campaign. A label this
    // build does not know is shown as it came.
    const where = scope === 'tenant' ? 'every campaign'
      : scope === 'account' ? 'every campaign of one account'
      : scope === 'campaign' || scope === 'account_campaign' ? 'one campaign'
      : scope;
    return where ? `${verb}, for ${where}.` : null;
  }

  const from = str(detail['from']);
  const to = str(detail['to']);
  if (from && to) return `${from} → ${to}`;
  const status = str(detail['status']);
  if (status) return `Status is now ${status}.`;

  return null;
}

/**
 * Where the row came from, in the operator's vocabulary.
 *
 * The console trail and the dialer trail record some of the same actions, and a
 * Pause legitimately produces two rows — the supervisor's press and the
 * campaign's transition. The labels say which is which instead of exposing the
 * `source` wire values, which mean nothing to the person reading the trail.
 */
export const ACTIVITY_SOURCE_LABEL: Record<string, string> = {
  master: 'Console',
  core: 'Dialler',
};

/**
 * The Console/Dialer explanation, as a single persistent legend rather than a
 * per-row tooltip.
 *
 * It used to live in a `title` on each row's tag — invisible to keyboard and
 * screen-reader users, and the same sentence repeated once per row for
 * everyone else. It is one fact about the whole table (why a Pause can appear
 * twice), not a fact that varies row to row, so it is said once, in prose that
 * stays in the accessibility tree without needing focus.
 */
export const ACTIVITY_SOURCE_LEGEND =
  '“Recorded by” names which system logged the row: Console is someone in this organisation pressing '
  + 'a control, Dialler is the campaign itself changing state — so the same pause can legitimately '
  + 'appear once as each.';

/** The table's accessible name — the campaign it belongs to, when known. */
export function activityTableCaption(campaignName: string | null): string {
  return campaignName
    ? `Activity log for ${campaignName}`
    : 'Activity log';
}

/**
 * What each record type in the "On what" column is, in words: the audit log's resource-type
 * labels (the contract's, the server's Audit Log filter's own), plus `call`, the target the
 * dialer's rows carry. The cell used to print the raw type (`agency_manual_call`) beside a full
 * UUID.
 */
export const ACTIVITY_TARGET_LABELS: Readonly<Record<string, string>> = {
  ...AUDIT_RESOURCE_TYPE_LABELS,
  call: 'Call',
};

/** A record type in words; an unknown one reads as "Record" rather than as its code. */
export function activityTargetLabel(type: string | null): string {
  return (type && ACTIVITY_TARGET_LABELS[type]) || 'Record';
}

/**
 * Where a row's target opens in the console, or `null` when it has no page of its own
 * (then the id is shown short, copyable). A listen row's call (`agency_call`) opens by the
 * `origin` and `correlation_id` in its `detail`: the attempt, or the soft-phone call; an inbound
 * call has no page in the console. Routes are written without the URL scope.
 * A soft-phone call's page is behind `agency_softphone_enabled` (`softphoneEnabled`); its
 * rows stay in the history after the soft phone is turned off, and then are not linked to a
 * page that would only say it is unavailable.
 */
export function activityTargetPath(
  target: { type: string | null; id: string | null },
  campaignId: string,
  softphoneEnabled: boolean,
  detail: Record<string, unknown> = {},
): string | null {
  if (!target.id) return null;
  switch (target.type) {
    // A listen row (LS19 e): the call is opened by its spine row, as the Live calls table opens it.
    case 'agency_call': {
      const origin = str(detail['origin']);
      if (!origin || !(AGENCY_CALL_ORIGINS as readonly string[]).includes(origin)) return null;
      return liveCallPagePath({ origin: origin as AgencyCallOrigin, campaign_id: campaignId, correlation_id: str(detail['correlation_id']) }, softphoneEnabled);
    }
    case 'agency_attempt':
    case 'agency_disposition':
      return `/agency/campaigns/${campaignId}/attempts/${target.id}`;
    case 'agency_contact':
      return `/agency/campaigns/${campaignId}/contacts/${target.id}`;
    case 'agency_manual_call':
      return softphoneEnabled ? `/agency/softphone/calls/${target.id}` : null;
    default:
      return null;
  }
}

/**
 * What a raw detail key is, in words: `session_id` reads "Agent session". The ids of an audit
 * resource type read as that type's label, so "On what" and the details name a thing alike.
 */
const DETAIL_KEY_LABELS: Readonly<Record<string, string>> = {
  session_id: AUDIT_RESOURCE_TYPE_LABELS.agency_session!,
  dnc_entry_id: AUDIT_RESOURCE_TYPE_LABELS.dnc_entry!,
  dnc_overridden: 'Called despite Do Not Call',
  hours_overridden: 'Called outside calling hours',
  disposition_code: 'Outcome',
  on_behalf: 'On behalf of the agent',
  note: 'Note',
  reason: 'Reason',
  replay: 'Saved again',
};

/**
 * A detail key in words: the known ones by name, any other one turned into a sentence-case
 * phrase (`call_id` → "Call", `retry_count` → "Retry count") rather than shown as a code.
 */
export function activityDetailKeyLabel(key: string): string {
  const known = DETAIL_KEY_LABELS[key];
  if (known) return known;
  const words = key.replace(/_id$/, '').replace(/[_.]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a detail value is an id: shown short and copyable, not as 36 characters. */
export function isActivityId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** A detail value in words: yes or no for a flag, the text as it is, anything else as JSON. */
export function activityDetailValue(value: unknown): string {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}
