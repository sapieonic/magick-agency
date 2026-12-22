/**
 * Metric declarations owned by the public API layer (auth, caches, invites,
 * notifications, the push senders). Instruments are declared through the
 * `counter(meter, name, { description })` facade.
 */
import { meter } from '../meter.js';
import { counter, histogram } from '../metric-instruments.js';

export const authAttemptsTotal = counter<'method' | 'status'>(meter, 'auth_attempts_total', {
  description: 'Total authentication attempts',
});

export const localCacheOperationsTotal = counter<'family' | 'result'>(meter, 'local_cache_operations_total', {
  description: 'In-process cache lookups by key family and outcome',
});

// Local entries dropped by a cross-instance invalidation broadcast.
export const localCacheInvalidationsTotal = counter<'source'>(meter, 'local_cache_invalidations_total', {
  description: 'In-process cache invalidation messages processed, by source',
});

// `tenant_id` is bounded by the tenant count (a deliberate exception to the no-tenant-label rule).
export const agencyCampaignNotificationsTotal = counter<'tenant_id' | 'result'>(
  meter,
  'agency_campaign_notifications_total',
  { description: 'Agency campaign-completion notifications, by outcome' },
);

// Per-tenant usage (SEC130, docs/security.md §7): mails Mailjet accepted, one per recipient, for
// the tenant the sender named (`SendEmailParams.tenantId`). `tenant_id` is bounded by the tenant
// count; the `tenant-usage` alert group reads it.
const tenantUsageEmailsTotal = counter<'tenant_id'>(meter, 'tenant_usage_emails_total', {
  description: 'Email recipients Mailjet accepted, by the tenant the mail was sent for (invites, campaign completion, report ready)',
});

/** Count the recipients of one accepted send. Never throws: the mail is already sent. */
export function trackTenantEmailsSent(tenantId: string, recipients: number): void {
  if (!(recipients > 0)) return;
  try { tenantUsageEmailsTotal.inc({ tenant_id: tenantId }, recipients); } catch { /* a lost count */ }
}

// `result` mirrors `InviteEmailResult`; no `tenant_id`.
export const inviteEmailsTotal = counter<'role' | 'result'>(meter, 'invite_emails_total', {
  description: 'Invite emails attempted, by role and outcome',
});

/** The closed set `POST /invites/:token/claim` can answer. */
export type InviteClaimResult =
  | 'claimed'
  | 'bad_request'
  | 'not_found'
  | 'expired'
  | 'already_claimed'
  | 'revoked'
  | 'unauthorized'
  | 'identity_in_use'
  | 'identity_already_bound'
  | 'cross_tenant_identity'
  // An `account_admin`-or-above invitation presented by a sign-in whose email is
  // not the invited address (decision B25). Refused before anything binds.
  | 'address_required'
  // An invitation to a mobile number presented by a sign-in that did not just prove that number
  // (docs/mobile-number-sign-in.md MN4).
  | 'phone_required';

export const inviteClaimsTotal = counter<'result'>(meter, 'invite_claims_total', {
  description: 'Invitation claim attempts, by outcome (invitations to a mobile number accepted at sign-in included)',
});

/** Why a seat was paused; the audit row's `details.cause` says the same (MN6, MN12, MN14). */
export type SeatPauseCause = 'unused' | 'not_invited' | 'released';

export const seatsPausedTotal = counter<'cause'>(meter, 'seats_paused_total', {
  description: 'Seats of people who sign in with a mobile number, paused, by cause',
});

export const phoneInviteLimitRefusalsTotal = counter(meter, 'phone_invite_limit_refusals_total', {
  description: 'Invitations to a mobile number refused because the organisation reached its daily limit (MN10)',
});

export const notificationSendsTotal = counter<'event_key' | 'result'>(meter, 'notification_sends_total', {
  description: 'Notification send attempts, by event key and outcome',
});

// ─── Push senders (Mode B: apps/server/src/notifications/push/, docs/seams.md §3.6) ──────────

/** The push platforms (the contract's `AgencyPushPlatform`). */
export type PushMetricPlatform = 'android' | 'ios';

/**
 * How one send through the push seam ended: `ok` (the carrier accepted it), `skipped` (not sent by
 * design: iOS gets no VoIP push that is not a call), or the seam's failure reason (the contract's
 * `AgencyPushFailureReason`). `rate_limited` includes a send held back unsent while the carrier's
 * `Retry-After` for the device runs.
 */
export type PushSendMetricResult =
  | 'ok' | 'skipped' | 'unregistered' | 'invalid' | 'rate_limited' | 'unavailable' | 'unconfigured';

export const agencyPushSendsTotal = counter<'platform' | 'result'>(meter, 'agency_push_sends_total', {
  description: 'Ring pushes to agents\' phones, by platform (android, ios) and result: ok, skipped (not sent: iOS gets ring and test_ring only), unregistered, invalid, rate_limited, unavailable or unconfigured',
});

export const agencyPushSendSeconds = histogram<'platform'>(meter, 'agency_push_send_seconds', {
  description: 'Seconds a push send that reached for its carrier took, the OAuth or provider token included, by platform',
  unit: 's',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
});

/**
 * One send through the push seam. `seconds` only when the sender reached for the carrier (not for
 * a skipped, unconfigured or held-back send).
 */
export function trackPushSend(platform: PushMetricPlatform, result: PushSendMetricResult, seconds?: number): void {
  agencyPushSendsTotal.inc({ platform, result });
  if (seconds !== undefined) agencyPushSendSeconds.observe({ platform }, Math.max(0, seconds));
}

/**
 * A call refused because of where it was going (docs/security.md SEC16): the built-in block of
 * international-network and premium ranges, or a country the tenant has not allowed. `path` is
 * the dial path that refused it (`softphone`, `roster_ingest`, `pre_dial`, `bridge`), `reason`
 * `blocked_range | country_not_allowed`. The calling code is bounded (about 240 values) and is
 * the only thing of the number kept: no number, no tenant.
 */
export const diallingDestinationRefusalsTotal = counter<'path' | 'reason' | 'calling_code'>(
  meter,
  'dialling_destination_refusals_total',
  { description: 'Calls refused for their destination, by dial path, reason and country calling code' },
);

/** A tenant's first call to a country other than the home one (SEC16), by its calling code. */
export const diallingFirstForeignDestinationTotal = counter<'calling_code'>(
  meter,
  'dialling_first_foreign_destination_total',
  { description: 'Tenants placing their first call to a new non-home country, by calling code' },
);

/** A call refused because the customer's local time was outside the tenant's calling ceiling (SEC10), by dial path. */
export const diallingCeilingRefusalsTotal = counter<'path'>(meter, 'dialling_ceiling_refusals_total', {
  description: 'Calls refused at the bridge for being outside the calling ceiling, by dial path',
});

/**
 * A tenant's highest pause limit could not be read and nothing was cached (docs/security.md SEC18),
 * so the reader held the tenant's campaigns to the lowest supported limit, 0.5%, rather than a
 * maximum higher than the one a super admin may have given. `site`: `guardrail` (the auto-pause),
 * `pacing_brake` (the predictive brake's target), `template_fill_in` (New campaign's fill-in).
 * One per read, so it counts how long and how widely the reads fail; no tenant label.
 */
export const diallingAbandonmentMaxUnreadTotal = counter<'site'>(meter, 'dialling_abandonment_max_unread_total', {
  description: 'Reads of a tenant\'s highest pause limit that failed with nothing cached and fell to the lowest limit, by site',
});

// ─── Audit trail durability (docs/security.md §6, SEC104) ───────────────────────────────────

/** The audit tables a buffered write goes to. */
export type AuditSpillTable = 'audit_logs' | 'platform_audit_log';

/**
 * Audit events the buffered writers could not write after their retries and wrote instead, whole,
 * to an ERROR log line ("Audit events could not be written to the database — kept in this log
 * line", field `audit_events`). Never dropped: the log line is the durable copy until an operator
 * replays it. `critical` is "true" when the batch held an action the security-critical set names
 * (SEC104), which should have been written in its action's own transaction.
 */
export const auditEventsSpilledTotal = counter<'table' | 'critical'>(meter, 'audit_events_spilled_total', {
  description: 'Audit events the buffered writer could not write to the database after its retries and kept in an ERROR log line instead, by table and whether the batch held a security-critical action',
});
