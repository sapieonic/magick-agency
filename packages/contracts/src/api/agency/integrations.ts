import type { AgencyIntegrationErrorCode } from '../../errors';
import type { AgencyAutomationFact } from '../../agency/automation-rules';

export {
  AGENCY_INTEGRATION_ERROR_CODES,
  AGENCY_INTEGRATION_ERROR_STATUS,
  type AgencyIntegrationErrorCode,
} from '../../errors';

/**
 * The account's link to MagickVoice (docs/integrations.md §2, §4; rulings MV1–MV19), served under
 * `/proxy/agency/integrations/magickvoice`. An account admin pastes a MagickVoice integration key;
 * the server checks it with MagickVoice's `GET /integrations/v1/me`, seals it and keeps one live
 * link per account. Responses never carry the key: only its prefix.
 *
 *  - `GET    /integrations/magickvoice`         → {@link AgencyIntegrationLinkResponse} (`link` null when none)
 *  - `POST   /integrations/magickvoice`         {@link AgencyIntegrationKeyRequest} → 201 {@link AgencyIntegrationLinkResponse}
 *  - `POST   /integrations/magickvoice/verify`  → {@link AgencyIntegrationLinkResponse} (the check's result is on the link)
 *  - `POST   /integrations/magickvoice/rotate`  {@link AgencyIntegrationKeyRequest} → {@link AgencyIntegrationLinkResponse}
 *  - `DELETE /integrations/magickvoice`         → 204
 *  - `PUT    /integrations/magickvoice/signing-secret` {@link AgencyIntegrationSigningSecretRequest} → {@link AgencyIntegrationLinkResponse} (MV108)
 *  - `DELETE /integrations/magickvoice/signing-secret` → {@link AgencyIntegrationLinkResponse} (MV109; whatever the flag says)
 *
 * Every route needs `agency.integrations.manage` (account admin) and an account context
 * (`400 account_scope_required`), then the `agency_automations_enabled` flag
 * (`403 feature_disabled`, MV19). Refusals: {@link AgencyIntegrationErrorCode}.
 */

/** The providers a link can be to. Only MagickVoice for now. */
export const AGENCY_INTEGRATION_PROVIDERS = ['magickvoice'] as const;
export type AgencyIntegrationProvider = (typeof AGENCY_INTEGRATION_PROVIDERS)[number];

/**
 * A MagickVoice integration key: `mvk_live_` and 40 lowercase hex characters. Checked before
 * anything is sent (MV7), on the server and in the form.
 */
export const MAGICKVOICE_KEY_PATTERN = /^mvk_live_[0-9a-f]{40}$/;
/**
 * What a key that does not match {@link MAGICKVOICE_KEY_PATTERN} is told, in the form and in the
 * server's `400 integration_key_invalid`: one sentence for both, as the pattern is one.
 */
export const MAGICKVOICE_KEY_SHAPE_MESSAGE =
  'This does not look like a MagickVoice key. A key starts with mvk_live_ followed by 40 characters (0 to 9 and a to f).';
/** `mvk_live_` and the first six hex characters, as MagickVoice shows a key's prefix. */
export const MAGICKVOICE_KEY_PREFIX_LENGTH = 15;

/** The v1 API's closed list of error codes (the `error.code` of its envelope). */
export const MAGICKVOICE_API_ERROR_CODES = [
  'invalid_request',
  'unauthenticated',
  'insufficient_credits',
  'permission_denied',
  'capability_disabled',
  'not_found',
  'conflict',
  'idempotency_key_reused',
  'validation_failed',
  'rate_limited',
  'internal_error',
  'service_unavailable',
] as const;

/** Codes the client itself produces: no response, too slow, or a body that is not v1's. */
export const MAGICKVOICE_CLIENT_ERROR_CODES = [
  'connection_error',
  'timeout',
  'unexpected_response',
] as const;

export type MagickVoiceApiErrorCode = (typeof MAGICKVOICE_API_ERROR_CODES)[number];
export type MagickVoiceClientErrorCode = (typeof MAGICKVOICE_CLIENT_ERROR_CODES)[number];
export type MagickVoiceErrorCode = MagickVoiceApiErrorCode | MagickVoiceClientErrorCode;

/**
 * Each code's HTTP status and whether a later try may cure it: the one statement of both, read by
 * the fetch transport, the fake, the link's words and the automation worker's backoff
 * (docs/integrations.md MV16, MV38). The API codes are as `@magick-comms/sdk` marks them, with `conflict` retryable (the same idempotent request is still in flight) and
 * `idempotency_key_reused` final. The client's codes have no status: no answer (`connection_error`,
 * `timeout`) tries again; `unexpected_response` is not retryable by its code, because its answer
 * can carry any status: the fetch transport marks it by that status (429 and 5xx try again), and
 * the link reads it as a passing failure (MV10), each saying so where it does.
 */
export const MAGICKVOICE_ERROR_TABLE: Readonly<Record<MagickVoiceErrorCode, { status: number | null; retryable: boolean }>> = {
  invalid_request: { status: 400, retryable: false },
  unauthenticated: { status: 401, retryable: false },
  insufficient_credits: { status: 402, retryable: false },
  permission_denied: { status: 403, retryable: false },
  capability_disabled: { status: 403, retryable: false },
  not_found: { status: 404, retryable: false },
  conflict: { status: 409, retryable: true },
  idempotency_key_reused: { status: 409, retryable: false },
  validation_failed: { status: 422, retryable: false },
  rate_limited: { status: 429, retryable: true },
  internal_error: { status: 500, retryable: true },
  service_unavailable: { status: 503, retryable: true },
  connection_error: { status: null, retryable: true },
  timeout: { status: null, retryable: true },
  unexpected_response: { status: null, retryable: false },
};

/**
 * Why MagickVoice refused a message as `422 validation_failed`: the envelope's `details.reason`
 * on `POST /integrations/v1/messages`, a closed list (docs/integrations.md MV68); and on
 * `POST /integrations/v1/automations/{id}/runs`, `automation_paused` (MV148). The transport
 * reads it into the port's error (`validationReason`), and the automation worker makes it the run's
 * reason, final. A reason this list does not hold reads as none (the run's reason is then
 * `validation_failed`).
 */
export const INTEGRATION_VALIDATION_REASONS = [
  'template_not_found',
  'template_not_approved',
  'missing_variables',
  'unknown_variables',
  'components_required',
  'template_not_supported',
  'text_not_supported',
  'connection_inactive',
  'rejected_by_provider',
  // MV148: a start of a paused automation.
  'automation_paused',
] as const;
export type IntegrationValidationReason = (typeof INTEGRATION_VALIDATION_REASONS)[number];

/** A message's status at MagickVoice, `queued → sent → delivered → read`, or `failed`. Only moves forward. */
export const INTEGRATION_MESSAGE_STATUSES = ['queued', 'sent', 'delivered', 'read', 'failed'] as const;
export type IntegrationMessageStatus = (typeof INTEGRATION_MESSAGE_STATUSES)[number];

/** Why MagickVoice says a message failed (`Message.failure.code`), a closed list; another reads as `unknown`. */
export const INTEGRATION_MESSAGE_FAILURE_CODES = [
  'outside_service_window',
  'recipient_unavailable',
  'template_invalid',
  'template_paused',
  'rate_limited',
  'connection_unavailable',
  'provider_error',
  'unknown',
] as const;
export type IntegrationMessageFailureCode = (typeof INTEGRATION_MESSAGE_FAILURE_CODES)[number];

/**
 * The scopes a MagickVoice integration key can carry. `automations.read` (listing a key's
 * automations and reading a run, MV105) is this build's assumption of the scope's name; a scope this
 * list lacks is still shown, as MagickVoice spells it (MV17).
 */
export const MAGICKVOICE_SCOPES = [
  'messaging.send',
  'messaging.read',
  'automations.trigger',
  'automations.read',
  'events.read',
] as const;
export type MagickVoiceScope = (typeof MAGICKVOICE_SCOPES)[number];

/**
 * Why the last check of a link did not succeed: a transport code, or one of the server's own.
 *  - `integration_mismatch`: MagickVoice now says the key is for another integration or account
 *    than the link was made for (MV11).
 *  - `key_unreadable`: the sealed key could not be opened here (its master key left the keyring).
 */
export type AgencyIntegrationCheckErrorCode = MagickVoiceErrorCode | 'integration_mismatch' | 'key_unreadable';

/** A link's state. A disconnected link is history: it is never served (`link: null`). */
export const AGENCY_INTEGRATION_LINK_STATUSES = ['connected', 'failed', 'disconnected'] as const;
export type AgencyIntegrationLinkStatus = (typeof AGENCY_INTEGRATION_LINK_STATUSES)[number];

/** The last check's failure, in words the operator can act on. */
export interface AgencyIntegrationCheckError {
  code: AgencyIntegrationCheckErrorCode;
  message: string;
  /** True when trying again later may work (MagickVoice unreachable, slow or busy). */
  retryable: boolean;
}

/**
 * A MagickVoice signing secret as an admin pastes it (MV108): 24 to 256 printable ASCII characters
 * with no spaces. MagickVoice's format is not stated, so the check is the loosest that still turns
 * away a sentence or a half-copied value; the server takes the secret as sent.
 */
export const INTEGRATION_SIGNING_SECRET_PATTERN = /^[\x21-\x7e]{24,256}$/;
/** What a secret that does not match {@link INTEGRATION_SIGNING_SECRET_PATTERN} is told, in the form and by the server. */
export const INTEGRATION_SIGNING_SECRET_SHAPE_MESSAGE =
  'This does not look like a signing secret. Copy the whole secret from MagickVoice, all of it: 24 to 256 characters with no spaces.';

/**
 * The link's webhook receiver, as an account admin sees it (MV106–MV110): where MagickVoice sends
 * its signed events for this link, and the signing secret it signs them with (never the secret:
 * its fingerprint only).
 */
export interface AgencyIntegrationWebhook {
  /**
   * The address to paste into MagickVoice (`<base>/api/v1/webhooks/<provider>/<link id>`); null
   * when this server's public base URL for it is not set (`AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL`).
   */
  receiver_url: string | null;
  /** The current secret, or null when none is saved (events are then refused). */
  secret: AgencyIntegrationSigningSecret | null;
  /**
   * ISO-8601: until when the secret replaced last is still accepted (MV110), so MagickVoice can be
   * moved to the new one in either order; null when there is none.
   */
  previous_secret_until: string | null;
}

/** A saved signing secret, as shown: never the secret. */
export interface AgencyIntegrationSigningSecret {
  /** The first 12 hex characters of the secret's SHA-256: tells two secrets apart, reveals nothing. */
  fingerprint: string;
  /** ISO-8601: when it was saved. */
  set_at: string;
}

/** Save or replace the signing secret (MV108). The secret is sealed at once and never sent back. */
export interface AgencyIntegrationSigningSecretRequest {
  signing_secret: string;
}

/** The account's live link, as an account admin sees it. */
export interface AgencyIntegrationLink {
  id: string;
  provider: AgencyIntegrationProvider;
  /** `connected`, or `failed` after a check MagickVoice refused (MV10). */
  status: Exclude<AgencyIntegrationLinkStatus, 'disconnected'>;
  /** The MagickVoice integration the key belongs to. */
  integration: { id: string; name: string };
  /** The MagickVoice account the key acts on. */
  account: { id: string; name: string };
  /** The key's first characters (`mvk_live_3fa9c1`). The key itself is never sent back. */
  key_prefix: string;
  /** 1 for the first key, one more on each Replace key. */
  key_version: number;
  /** The key's scopes at the last successful check, as MagickVoice spelt them. */
  scopes: string[];
  /** The MagickVoice account's capabilities at the last successful check. */
  capabilities: Record<string, boolean>;
  /** ISO-8601: the last successful check. */
  last_verified_at: string | null;
  /** ISO-8601: the last check, whatever its result. */
  last_checked_at: string;
  /** Why the last check failed; null when it succeeded. */
  last_error: AgencyIntegrationCheckError | null;
  /** ISO-8601: when the link was made. */
  connected_at: string;
  updated_at: string;
  /** The webhook receiver and its signing secret (MV106–MV110). */
  webhook: AgencyIntegrationWebhook;
}

export interface AgencyIntegrationLinkResponse {
  link: AgencyIntegrationLink | null;
}

/** Connect and Replace key. The key is sealed at once and never sent back. */
export interface AgencyIntegrationKeyRequest {
  api_key: string;
}

/** A link route's refusal ({@link AgencyIntegrationErrorCode}, statuses in `errors.ts`). */
export interface AgencyIntegrationRefusalBody {
  error: string;
  code: AgencyIntegrationErrorCode;
  message: string;
  /** The transport's code, on `integration_key_refused` and `integration_unavailable`. */
  reason?: AgencyIntegrationCheckErrorCode;
  retryable?: boolean;
}

// ── The rule editor's reads of the linked account (docs/integrations.md MV77–MV80) ──────────────
//
//  - `GET /integrations/magickvoice/connections`            → {@link AgencyIntegrationConnectionsResponse}
//  - `GET /integrations/magickvoice/templates?language=en`  → {@link AgencyIntegrationTemplatesResponse}
//
// Read live from the account's linked MagickVoice account through the server (the browser never
// calls MagickVoice and never sees the key), at most a minute old. `agency.campaigns.write` (whoever
// edits a campaign's settings), the account scope, then `agency_automations_enabled` (`403
// feature_disabled`); `Cache-Control: no-store`. Refusals: `404 integration_not_found` (no live
// link), `422 integration_key_refused` (MagickVoice refused the read for good, or the link's last
// check failed), `503 integration_unavailable` (unreachable, slow or busy; `retryable`),
// `503 integration_store_unavailable` (the saved key cannot be read on this server), each with the
// server's words ({@link AgencyIntegrationRefusalBody}).

/** The query keys the templates route takes. */
export const AGENCY_INTEGRATION_TEMPLATES_QUERY_PARAMS = ['language'] as const;

/** One of the linked account's WhatsApp Business numbers a rule can send from. */
export interface AgencyIntegrationConnection {
  /** The `connection_id` a `whatsapp_template` action names. */
  id: string;
  name: string;
  /** `whatsapp` (a Business number, which sends templates). */
  channel: string;
  /** As MagickVoice says it (`active`, `inactive`). */
  status: string;
  /** True when it can send now (`active`). */
  active: boolean;
  /** The number messages come from. */
  phone_number: string | null;
}

export interface AgencyIntegrationConnectionsResponse {
  connections: AgencyIntegrationConnection[];
  /** True when the account has more than the server reads (10 pages of 20): the list is cut there. */
  truncated: boolean;
}

/** One parameter a template needs, and the key a rule's variable map gives its value under. */
export interface AgencyIntegrationTemplateParameter {
  /**
   * The key in the action's `variables` (`1`, `customer_name`, `header.name`, `button.0.code`);
   * null for a media or location parameter, which rules cannot fill.
   */
  variable: string | null;
  /** For people: "Body {{1}}", "Header {{name}}", "Button 1 {{code}}", "Header image". */
  label: string;
  /** `header`, `body` or `button`. */
  component: string;
  /** `text`, `image`, `video`, `document`, `location`, `currency`, `date_time`. */
  type: string;
  /** MagickVoice's example value, when the template has one. */
  example: string | null;
}

/** Why a template cannot be sent by a rule, when it cannot. */
export const AGENCY_INTEGRATION_TEMPLATE_UNSENDABLE_REASONS = ['not_approved', 'media_required'] as const;
export type AgencyIntegrationTemplateUnsendableReason = (typeof AGENCY_INTEGRATION_TEMPLATE_UNSENDABLE_REASONS)[number];

/** One of the linked account's WhatsApp templates. */
export interface AgencyIntegrationTemplate {
  id: string;
  /** The action's `template_name`. */
  name: string;
  /** The action's `language` (`en`, `en_US`, `hi`). */
  language: string;
  category: string | null;
  /** As MagickVoice says it (`approved`, `pending`, `rejected`, `disabled`, `draft`). */
  status: string;
  /** True when a rule can send it: approved, and every parameter text (a variable key). */
  sendable: boolean;
  /** Why not, when not. */
  unsendable_reason: AgencyIntegrationTemplateUnsendableReason | null;
  /** Every parameter it needs, in send order (header, body, buttons). */
  parameters: AgencyIntegrationTemplateParameter[];
}

/**
 * One entry of the variable catalogue a rule's variable map is built from (MV64): its key as the
 * editor names it, a label, where the value comes from in the model (`contact_field`: the editor
 * names a roster column; `fact`: the fact named), an example, and the triggers it is valid on.
 */
export interface AgencyAutomationVariableCatalogueEntry {
  key: string;
  label: string;
  source: 'contact_field' | 'fact';
  fact: string | null;
  example: string;
  triggers: string[];
}

export interface AgencyIntegrationTemplatesResponse {
  templates: AgencyIntegrationTemplate[];
  /** True when the account has more than the server reads (10 pages of 20): the list is cut there. */
  truncated: boolean;
  /** The server's own variable catalogue, so the editor maps parameters from one list. */
  variables: AgencyAutomationVariableCatalogueEntry[];
}

// ── The rule editor's automation picker (docs/integrations.md MV140–MV143) ──────────────────────
//
//  - `GET /integrations/magickvoice/automations`        → {@link AgencyIntegrationAutomationsResponse}
//  - `GET /integrations/magickvoice/automations/:id`    → {@link AgencyIntegrationAutomationResponse}
//
// The same floor, gates, cache and refusals as the connections and templates (MV77, MV80); an id
// that is not a MagickVoice id is a 400 naming it, one the linked account does not have
// `404 integration_automation_not_found`.

/** Why an automation cannot be picked for a rule, when it cannot (MV141): only an `active` one runs. */
export const AGENCY_INTEGRATION_AUTOMATION_UNSELECTABLE_REASONS = ['paused', 'draft', 'not_active', 'invalid_id'] as const;
export type AgencyIntegrationAutomationUnselectableReason = (typeof AGENCY_INTEGRATION_AUTOMATION_UNSELECTABLE_REASONS)[number];

/** One of the linked account's automations that start on `external.event`, as the picker needs it. */
export interface AgencyIntegrationAutomation {
  /** The `automation_id` a `run_automation` action names. */
  id: string;
  name: string;
  /** As MagickVoice says it (`active`, `paused`, `draft`, or a later word). */
  status: string;
  /** True when a rule can start it now: `active`. */
  selectable: boolean;
  /**
   * Why not, when not: `paused`, `draft`, `not_active` for any other word, or `invalid_id` for an id
   * a rule cannot name (not `[A-Za-z0-9_-]`, at most 128, MV28), whatever its status.
   */
  unselectable_reason: AgencyIntegrationAutomationUnselectableReason | null;
  /** The event names it listens for, when it declares any (a rule sends its trigger's kind, MV26). */
  event_names: string[] | null;
  /**
   * The variable names its sample payload declares (MV142), offered as the names of the rule's
   * variable map: `[A-Za-z0-9_]`, at most 64 characters, at most 20; empty when it declares none.
   */
  variable_keys: string[];
  /** ISO-8601, as MagickVoice sent it. */
  updated_at: string;
  /**
   * What the automation was made for (MV166): `agency_call`, "After a Magick Agency call" there, or
   * `custom`, any other. Null when MagickVoice does not say (an older one). A rule on an
   * `agency_call` automation is written with `missing_values: 'leave_out'` (MV165).
   */
  source?: AgencyIntegrationAutomationSource | null;
  /**
   * What it does and whether it can run now (MV167): on the one-automation read only. Absent from
   * the list, which does not ask MagickVoice for it.
   */
  summary?: AgencyAutomationSummary;
}

/** What a MagickVoice automation was made for (MV166). */
export const AGENCY_INTEGRATION_AUTOMATION_SOURCES = ['agency_call', 'custom'] as const;
export type AgencyIntegrationAutomationSource = (typeof AGENCY_INTEGRATION_AUTOMATION_SOURCES)[number];

/**
 * Whether an automation can run for the next call (MV167). `not_described`: MagickVoice did not say
 * what it does (an older one). `not_checked`: it said, but could not check the senders and templates
 * just now. Neither is ever shown as ready.
 */
export const AGENCY_AUTOMATION_SUMMARY_STATES = ['ready', 'needs_attention', 'paused', 'not_described', 'not_checked'] as const;
export type AgencyAutomationSummaryState = (typeof AGENCY_AUTOMATION_SUMMARY_STATES)[number];

/** Each state's sentence, the words both the server and the console show (MV167). */
export const AGENCY_AUTOMATION_SUMMARY_STATE_WORDS: Readonly<Record<AgencyAutomationSummaryState, string>> = {
  ready: 'Ready to run',
  needs_attention: 'Needs attention',
  paused: 'Switched off in MagickVoice. Calls that finish now are not sent later.',
  not_described: 'Agency cannot check this automation. MagickVoice did not say what it sends, so check it in MagickVoice.',
  not_checked: 'Agency could not check this automation just now. Press Refresh in a minute.',
};

/** One line of "What it does", the server's words; `depth` 0 on the trunk, one more inside each branch arm. */
export interface AgencyAutomationSummaryLine {
  text: string;
  depth: number;
}

/**
 * One thing wrong, the server's words: what it is, and which messages stop and which still go
 * (`effect`, empty when `text` says it all, as a difference between a rule and its automation does).
 */
export interface AgencyAutomationSummaryProblem {
  text: string;
  effect: string;
}

/**
 * One detail the automation reads (MV166). `auto`: Agency fills it from `fact`. `column`: the person
 * setting the rule chooses the column of the campaign's list that holds it (`customer_name`,
 * `customer_email`, and every name that is not a standard one).
 */
export interface AgencyAutomationSummaryInput {
  name: string;
  label: string;
  fill: 'auto' | 'column';
  /** The fact it is filled from, on `auto` only. */
  fact?: AgencyAutomationFact;
  /** The steps that read it, by their 0-based place in the automation; empty when only its own conditions do. */
  steps: number[];
}

/** One message an automation sends, as {@link AgencyAutomationSummary}'s `messages` names it. */
export interface AgencyAutomationSummaryMessage {
  step: number;
  name: string;
}

/** What an automation does, whether it can run now, and what it needs (MV167). */
export interface AgencyAutomationSummary {
  state: AgencyAutomationSummaryState;
  lines: AgencyAutomationSummaryLine[];
  problems: AgencyAutomationSummaryProblem[];
  /**
   * Each message by its step (0-based, as an input's `steps` names it) and how a sentence names it (MV167):
   * "the email “payment_promise”", "the WhatsApp message from Sales phone", no two alike. Never a step's
   * number: MagickVoice's builder counts its steps another way. Absent from an older server.
   */
  messages?: AgencyAutomationSummaryMessage[];
  /** Null when MagickVoice does not list them (an older one): the editor then shows the sample's names. */
  inputs: AgencyAutomationSummaryInput[] | null;
}

/**
 * The query key the two automation reads take (MV168): `refresh=true` reads past the server's
 * one-minute cache, at most once every 10 seconds for one automation (and one list); sooner, it is
 * answered with what was read then.
 */
export const AGENCY_INTEGRATION_AUTOMATIONS_QUERY_PARAMS = ['refresh'] as const;

/**
 * One enabled `run_automation` rule of a campaign, checked (MV168): the automation it starts, as
 * {@link AgencyAutomationSummary}'s state and problems, and any difference between what the rule sends
 * and what the automation now asks for.
 */
export interface AgencyCampaignAutomationCheck {
  rule_id: string;
  automation_id: string;
  /** Null when the automation could not be read. */
  automation_name: string | null;
  state: AgencyAutomationSummaryState;
  problems: AgencyAutomationSummaryProblem[];
}

/**
 * `GET /proxy/agency/campaigns/:id/automation-checks` (MV168): whoever may read the campaign's
 * automation run log (`agency.supervise`). At most a minute old. `rules` is empty when the campaign
 * has no such rule or the account's automations are off.
 */
export interface AgencyCampaignAutomationChecksResponse {
  rules: AgencyCampaignAutomationCheck[];
}

export interface AgencyIntegrationAutomationsResponse {
  automations: AgencyIntegrationAutomation[];
  /** True when the account has more than the server reads (10 pages of 20): the list is cut there. */
  truncated: boolean;
  /** The server's own variable catalogue, so the editor maps values from one list (MV64). */
  variables: AgencyAutomationVariableCatalogueEntry[];
}

export interface AgencyIntegrationAutomationResponse {
  automation: AgencyIntegrationAutomation;
}
