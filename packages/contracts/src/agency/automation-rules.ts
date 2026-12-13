/**
 * Automation rules (`docs/integrations.md` §6, rulings MV20–MV39): what a campaign asks
 * MagickVoice to do when one of its calls ends a certain way, or when the campaign itself pauses,
 * stops or completes. Stored on the campaign (`agency_campaigns.automation_rules`, 0079) and held
 * by a campaign template's account-only `automations` section.
 *
 * A rule is `trigger` + `conditions` (all must hold) → `action`. The action is either a WhatsApp
 * template message to the customer (`whatsapp_template`) or a MagickVoice automation
 * (`run_automation`); both take a variable map that says where each of the template's or
 * automation's variables comes from (a closed list of sources, {@link AGENCY_AUTOMATION_FACTS}).
 *
 * Phase 1 stores, checks and copies the rules; the run log (`agency_action_runs`, 0080) and its
 * worker send what a run holds. Nothing evaluates a rule at a call's end until phase 2 hooks the
 * outcome-save sites and the campaign's transitions (§9).
 *
 * Types and `as const` lists only, as every dialer-contract file: the shape checks are the
 * server's (`apps/server/src/agency/integrations/automation-rules-schema.ts`, zod), the pure
 * evaluation and rendering the domain's (`@magick-agency/domain/automation-rules`). Part of the
 * dialer contract; `../agency.ts` is the barrel. Not in the mobile app's literal extract: the app
 * neither shows nor switches on these values.
 */

import type { AllListed } from '../primitives';
import type { AgencyCampaignPauseReason } from '../api/agency/agency-campaign';
import type { AgencyAutoDispositionOutcome } from './outcome-dispositions';

/** What makes a rule fire (MV22). */
export const AGENCY_AUTOMATION_TRIGGER_KINDS = [
  'call.dispositioned',
  'call.unanswered',
  'campaign.paused',
  'campaign.stopped',
  'campaign.completed',
] as const;
export type AgencyAutomationTriggerKind = (typeof AGENCY_AUTOMATION_TRIGGER_KINDS)[number];

/** The triggers about one call: their runs name the attempt. */
export const AGENCY_AUTOMATION_CALL_TRIGGER_KINDS = ['call.dispositioned', 'call.unanswered'] as const satisfies readonly AgencyAutomationTriggerKind[];
export type AgencyAutomationCallTriggerKind = (typeof AGENCY_AUTOMATION_CALL_TRIGGER_KINDS)[number];

/** The triggers about the campaign: their runs name the transition's time. */
export const AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS = ['campaign.paused', 'campaign.stopped', 'campaign.completed'] as const satisfies readonly AgencyAutomationTriggerKind[];
export type AgencyAutomationCampaignTriggerKind = (typeof AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS)[number];

/**
 * The code the server writes on a connected call whose wrap-up lapsed with no outcome
 * (`AUTO_DISPOSITION_CODE` in the server's `disposition.ts`). Not a catalog code, yet a
 * `call.dispositioned` rule may name it (MV24, decision 5): the automatic close fires rules as an
 * outcome a person chose does. A server unit test holds the two equal.
 */
export const AGENCY_AUTOMATION_NO_DISPOSITION_CODE = 'no_disposition';

/**
 * The kinds of call a rule may be about (MV21, decision 6). Phase 1 accepts `campaign` only: a
 * paced call of the rule's own campaign. The soft phone's calls and inbound calls are later
 * members of this list, so every rule names its call types from the start.
 */
export const AGENCY_AUTOMATION_CALL_TYPES = ['campaign'] as const;
export type AgencyAutomationCallType = (typeof AGENCY_AUTOMATION_CALL_TYPES)[number];

/** A call ended with one of these outcome codes (a catalog code, or `no_disposition`). */
export interface AgencyAutomationDispositionedTrigger {
  kind: 'call.dispositioned';
  /** 1 to {@link AGENCY_AUTOMATION_LIMITS}.codes_per_trigger codes, each once. */
  codes: string[];
}

/** A call ended unanswered, with one of these outcomes (the unanswered set, OD2's). */
export interface AgencyAutomationUnansweredTrigger {
  kind: 'call.unanswered';
  /** 1 or more of `AGENCY_AUTO_DISPOSITION_OUTCOMES`, each once. */
  outcomes: AgencyAutoDispositionOutcome[];
}

/** The campaign reached a status. */
export interface AgencyAutomationCampaignTrigger {
  kind: AgencyAutomationCampaignTriggerKind;
}

export type AgencyAutomationTrigger =
  | AgencyAutomationDispositionedTrigger
  | AgencyAutomationUnansweredTrigger
  | AgencyAutomationCampaignTrigger;

/** What a condition reads (MV25): two facts of the call, or a column of the customer's roster row. */
export const AGENCY_AUTOMATION_CONDITION_FACTS = ['attempt_number', 'talk_seconds', 'contact_field'] as const;
export type AgencyAutomationConditionFact = (typeof AGENCY_AUTOMATION_CONDITION_FACTS)[number];

/**
 * How a condition compares (MV25). On a number fact: `eq`, `neq`, `gte`, `lte` take a number and
 * `in` a list of numbers; `exists` is refused (a number fact is always there). On a contact field
 * the value is compared as trimmed text (`eq`, `neq`, `in`), as a number (`gte`, `lte`: both sides
 * must read as numbers, or the condition fails), or `exists` (a non-blank value; no `value`).
 */
export const AGENCY_AUTOMATION_CONDITION_OPS = ['eq', 'neq', 'in', 'gte', 'lte', 'exists'] as const;
export type AgencyAutomationConditionOp = (typeof AGENCY_AUTOMATION_CONDITION_OPS)[number];

export interface AgencyAutomationCondition {
  fact: AgencyAutomationConditionFact;
  /** The roster column, for `contact_field` only (a key of the contact's `context`). */
  field?: string;
  op: AgencyAutomationConditionOp;
  /** Absent for `exists`; a list for `in`; else one number or string. */
  value?: string | number | Array<string | number>;
}

/**
 * The facts a variable may take its value from (MV27), a closed list. The call facts exist on the
 * call triggers only; `transition` (the status the campaign reached) on the campaign triggers
 * only, and `pause_reason` (why it paused) on `campaign.paused` only (MV132); `campaign_name` on
 * both.
 *
 *  - `outcome`: the call's outcome (`connected`, `no_answer`, ...), as the wire spells it.
 *  - `disposition_code`: the outcome code chosen, else the automatic outcome stamped on an
 *    unanswered call (OD1), else none.
 *  - `talk_seconds`, `attempt_number`: whole numbers, as text.
 *  - `agent_name`: the name of the agent whose call it was (the session's agent), else none.
 *  - `customer_number`: the number dialled, E.164.
 *
 * Added for the variable catalogue (MV64, phase 2; additive, so a stored rule keeps its meaning):
 *
 *  - `disposition_label`: the catalogue's label for `disposition_code`'s code (its first entry with
 *    that code), else none (`no_disposition`, a code the catalogue no longer has).
 *  - `notes`: the agent's notes on the outcome, trimmed, else none.
 *  - `callback_at`: the call-back time the agent booked, as "20 Nov, 3:00 PM" in the customer's
 *    zone (the contact's, else the campaign's), else none.
 *  - `promise_date`: the promised payment day (PT1), as "20 Nov", else none.
 *  - `promise_amount`: the promised amount, grouped as "1,25,000", no currency symbol (PT5), else none.
 *  - `ended_at`: when the call ended, as "20 Nov, 3:00 PM" in the customer's zone, else none.
 *
 * Added for the campaign triggers (MV132, phase 3; additive):
 *
 *  - `pause_reason`: why the campaign paused, one of {@link AGENCY_AUTOMATION_PAUSE_REASONS} as the
 *    campaign row spells it (`agency_campaigns.pause_reason`). On `campaign.paused` only.
 */
export const AGENCY_AUTOMATION_FACTS = [
  'campaign_name',
  'transition',
  'outcome',
  'disposition_code',
  'talk_seconds',
  'attempt_number',
  'agent_name',
  'customer_number',
  'disposition_label',
  'notes',
  'callback_at',
  'promise_date',
  'promise_amount',
  'ended_at',
  'pause_reason',
] as const;
export type AgencyAutomationFact = (typeof AGENCY_AUTOMATION_FACTS)[number];

/** The facts a campaign trigger has. Every other fact is a call's. */
export const AGENCY_AUTOMATION_CAMPAIGN_FACTS = ['campaign_name', 'transition', 'pause_reason'] as const satisfies readonly AgencyAutomationFact[];

/**
 * The facts only a pause carries (MV132): a stop or a completion has no reason, so a
 * `campaign.stopped` or `campaign.completed` rule naming one is refused at the save rather than
 * skipped on every transition.
 */
export const AGENCY_AUTOMATION_PAUSED_FACTS = ['pause_reason'] as const satisfies readonly AgencyAutomationFact[];

/**
 * Why a campaign paused, the `pause_reason` fact's values (MV132), a closed list: the campaign row's
 * own codes (`agency_campaigns.pause_reason`, its CHECK the authority), never respelled.
 * `supervisor`: a person pressed Pause; `abandonment_ceiling`: the abandonment guardrail paused it;
 * `carrier_auth`, `carrier_account_unavailable`, `carrier_refusing_calls`: its carrier account
 * cannot dial (`CARRIER_ACCOUNT_PAUSE_REASONS`); `account_on_hold`: the tenant's account was put on
 * hold (docs/tenant-access.md TA7; no automation runs for a held tenant, TA10, but the value is the
 * column's). A new automatic pause is added here and there.
 */
export const AGENCY_AUTOMATION_PAUSE_REASONS = [
  'supervisor',
  'abandonment_ceiling',
  'carrier_auth',
  'carrier_account_unavailable',
  'carrier_refusing_calls',
  'account_on_hold',
] as const;
export type AgencyAutomationPauseReason = (typeof AGENCY_AUTOMATION_PAUSE_REASONS)[number];

/**
 * The facts only an outcome a person saved carries (MV65): an unanswered call has no notes, no
 * call-back and no promise, so a `call.unanswered` rule naming one is refused at the save rather
 * than skipped on every call.
 */
export const AGENCY_AUTOMATION_DISPOSITIONED_FACTS = ['notes', 'callback_at', 'promise_date', 'promise_amount'] as const satisfies readonly AgencyAutomationFact[];

/**
 * The variable catalogue the rule editor offers (MV64): each entry's key as the editor names it,
 * a label for people, and where its value comes from in the model (MV27): a roster column
 * (`contact.*`: the editor names the column, `{ source: 'contact_field', field }`) or a fact. The
 * server serves it with the templates (`GET /proxy/agency/integrations/magickvoice/templates`),
 * each entry with the triggers it is valid on, so the console builds the map from this one list.
 * `call.recording_url` is deliberately absent (MV66): no expiring link to a recording can be put in
 * a message.
 */
export const AGENCY_AUTOMATION_VARIABLE_CATALOGUE = [
  { key: 'contact.*', label: 'A column of the customer’s roster row', source: 'contact_field', fact: null, example: 'Ravi Kumar' },
  { key: 'call.disposition', label: 'Outcome code', source: 'fact', fact: 'disposition_code', example: 'will_pay' },
  { key: 'call.disposition_label', label: 'Outcome', source: 'fact', fact: 'disposition_label', example: 'Will pay' },
  { key: 'call.notes', label: 'Agent’s notes', source: 'fact', fact: 'notes', example: 'Will pay after salary' },
  { key: 'call.talk_seconds', label: 'Talk time in seconds', source: 'fact', fact: 'talk_seconds', example: '75' },
  { key: 'call.callback_at', label: 'Call-back time', source: 'fact', fact: 'callback_at', example: '20 Nov, 3:00 PM' },
  { key: 'call.promise_date', label: 'Promised payment date', source: 'fact', fact: 'promise_date', example: '20 Nov' },
  { key: 'call.promise_amount', label: 'Promised amount', source: 'fact', fact: 'promise_amount', example: '1,25,000' },
  { key: 'call.ended_at', label: 'When the call ended', source: 'fact', fact: 'ended_at', example: '20 Nov, 3:00 PM' },
  { key: 'agent.name', label: 'Agent’s name', source: 'fact', fact: 'agent_name', example: 'Asha Rao' },
  { key: 'campaign.name', label: 'Campaign name', source: 'fact', fact: 'campaign_name', example: 'Diwali dues' },
  { key: 'campaign.transition', label: 'What the campaign did (paused, stopped or completed)', source: 'fact', fact: 'transition', example: 'paused' },
  { key: 'campaign.pause_reason', label: 'Why the campaign was paused', source: 'fact', fact: 'pause_reason', example: 'supervisor' },
] as const satisfies ReadonlyArray<{
  key: string;
  label: string;
  source: 'contact_field' | 'fact';
  fact: AgencyAutomationFact | null;
  example: string;
}>;

/** Where one variable's value comes from (MV27). */
export type AgencyAutomationVariableSource =
  | { source: 'contact_field'; field: string }
  | { source: 'fact'; fact: AgencyAutomationFact }
  | { source: 'literal'; value: string };

export const AGENCY_AUTOMATION_VARIABLE_SOURCES = ['contact_field', 'fact', 'literal'] as const;
export type AgencyAutomationVariableSourceKind = (typeof AGENCY_AUTOMATION_VARIABLE_SOURCES)[number];

/** Template or automation variable name → where its value comes from. */
export type AgencyAutomationVariableMap = Record<string, AgencyAutomationVariableSource>;

/** Send one WhatsApp template message to the customer of the call (call triggers only, MV26). */
export interface AgencyAutomationWhatsappAction {
  kind: 'whatsapp_template';
  /** The MagickVoice WhatsApp connection to send from. */
  connection_id: string;
  template_name: string;
  /** The template's language code (`en`, `en_US`, `hi`). */
  language: string;
  variables: AgencyAutomationVariableMap;
}

/** Start one MagickVoice automation (MV26). */
export interface AgencyAutomationRunAction {
  kind: 'run_automation';
  automation_id: string;
  variables: AgencyAutomationVariableMap;
}

export type AgencyAutomationAction = AgencyAutomationWhatsappAction | AgencyAutomationRunAction;

export const AGENCY_AUTOMATION_ACTION_KINDS = ['whatsapp_template', 'run_automation'] as const;
export type AgencyAutomationActionKind = (typeof AGENCY_AUTOMATION_ACTION_KINDS)[number];

/**
 * One rule (`agency_campaigns.automation_rules[n]`). Every field is required but `name` and
 * `conditions` (absent: none), so a stored rule always says whether it is on (MV23).
 */
export interface AgencyAutomationRule {
  /**
   * The client's id for the rule, unique in the campaign's list: lowercase letters, digits, `_`
   * and `-`, at most 40 (MV20). Never generated by the server: it is half of each run's de-dup
   * key, so the same rule saved again must keep it.
   */
  id: string;
  /** A label for people, at most 80 characters. */
  name?: string;
  enabled: boolean;
  /** At least one; phase 1 accepts `['campaign']` only (MV21). */
  call_types: AgencyAutomationCallType[];
  trigger: AgencyAutomationTrigger;
  /** All must hold. Empty on a campaign trigger (it has no call to read). */
  conditions?: AgencyAutomationCondition[];
  action: AgencyAutomationAction;
}

/** The bounds a save is checked against (MV28). */
export const AGENCY_AUTOMATION_LIMITS = {
  rules_per_campaign: 20,
  conditions_per_rule: 20,
  variables_per_action: 20,
  codes_per_trigger: 50,
  values_per_in: 50,
  rule_id_chars: 40,
  rule_name_chars: 80,
  /** A condition's text value, a contact field's name, a literal. */
  text_chars: 500,
  /**
   * A variable's name in the template or automation: a template parameter's `variable` key as
   * MagickVoice lists it (`1`, `customer_name`, `header.name`, `button.0.code`), MV67.
   */
  variable_name_chars: 64,
  /** A rendered variable's value: MagickVoice takes at most this many characters (MV67). */
  variable_value_chars: 1024,
  /** A MagickVoice id (connection, automation). */
  external_id_chars: 128,
  template_name_chars: 512,
} as const;

/**
 * The name a `run_automation` rule gives a value (MV142): letters, digits and `_`, at most
 * {@link AGENCY_AUTOMATION_LIMITS}.variable_name_chars, no dots (an automation's names are its own,
 * not a template's `header.<key>`). The server's save and catalogue and the console's editor all
 * read this one pattern, and say {@link AGENCY_AUTOMATION_VALUE_NAME_MESSAGE} when it fails.
 */
export const AGENCY_AUTOMATION_VALUE_NAME_RE = new RegExp(`^[A-Za-z0-9_]{1,${AGENCY_AUTOMATION_LIMITS.variable_name_chars}}$`);
/** What a refused value name is told, as the console's editor says it. */
export const AGENCY_AUTOMATION_VALUE_NAME_MESSAGE = 'Use only letters, numbers and _ in the name, up to 64 characters.';
/**
 * A MagickVoice id a rule may name (MV28: a connection, an automation): letters, digits, `_` and
 * `-`, at most {@link AGENCY_AUTOMATION_LIMITS}.external_id_chars.
 */
export const AGENCY_AUTOMATION_EXTERNAL_ID_RE = new RegExp(`^[A-Za-z0-9_-]{1,${AGENCY_AUTOMATION_LIMITS.external_id_chars}}$`);

/**
 * A run's status (`agency_action_runs.status`, 0080, MV31). `pending` waits for its next try;
 * `sending` is claimed by the worker; `sent` MagickVoice accepted it; `delivered` and `read` come
 * from phase 3's events; `failed` is final (a refusal, or every try used); `skipped` was never
 * sendable (a variable with no value); `cancelled` was dropped before a send (the automations
 * switched off for the tenant).
 */
export const AGENCY_ACTION_RUN_STATUSES = [
  'pending',
  'sending',
  'sent',
  'delivered',
  'read',
  'failed',
  'skipped',
  'cancelled',
] as const;
export type AgencyActionRunStatus = (typeof AGENCY_ACTION_RUN_STATUSES)[number];

// ── Guards (type level; `pnpm lint`) ─────────────────────────────────────────

const _triggerKindsListed: AllListed<AgencyAutomationTrigger['kind'], typeof AGENCY_AUTOMATION_TRIGGER_KINDS> = true;
const _triggerKindsSplit: AllListed<
  AgencyAutomationTriggerKind,
  readonly [...typeof AGENCY_AUTOMATION_CALL_TRIGGER_KINDS, ...typeof AGENCY_AUTOMATION_CAMPAIGN_TRIGGER_KINDS]
> = true;
const _actionKindsListed: AllListed<AgencyAutomationAction['kind'], typeof AGENCY_AUTOMATION_ACTION_KINDS> = true;
const _sourcesListed: AllListed<AgencyAutomationVariableSource['source'], typeof AGENCY_AUTOMATION_VARIABLE_SOURCES> = true;
// The pause reasons are the campaign row's (`AgencyCampaignPauseReason`), both ways (MV132).
const _pauseReasonsListed: AllListed<AgencyCampaignPauseReason, typeof AGENCY_AUTOMATION_PAUSE_REASONS> = true;
const _pauseReasonsKnown: AllListed<AgencyAutomationPauseReason, readonly AgencyCampaignPauseReason[]> = true;
void [_triggerKindsListed, _triggerKindsSplit, _actionKindsListed, _sourcesListed, _pauseReasonsListed, _pauseReasonsKnown];
