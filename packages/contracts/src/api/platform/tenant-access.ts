/**
 * Tenant access controls, phase 1 (docs/tenant-access.md, rulings TA1–TA18): a super-admin puts a
 * tenant's account on hold (`read_only`) or restores it.
 *
 * What a tenant user is shown is a {@link TenantAccessView}: on the session (`SessionResponse.access`,
 * `MeResponse.access`), on the station frame (`{ event: 'tenant_access', access }`, always the agent
 * view), and summarised on every tenant-scoped response in the {@link TENANT_ACCESS_HEADER} header.
 * A refused write is HTTP 423 with a {@link TenantAccessRefusalBody}.
 *
 * Keep every declaration here a plain literal union, `as const` list or object: the literals
 * extractor (`tooling/contracts-literals.mjs`) reads only those, and the agent app's
 * `agency_wire` package mirrors these vocabularies by hand.
 */

/**
 * The access levels on the wire (TA2). `active` is never stored: no `tenant_access` row means
 * active. `notice` and `locked` are reserved names, added here and to the table's CHECK when they
 * are built; every switch over the level stays exhaustive so the compiler finds them.
 */
export const TENANT_ACCESS_LEVELS = ['active', 'read_only'] as const;
export type TenantAccessLevel = (typeof TENANT_ACCESS_LEVELS)[number];

/** The levels the `tenant_access` table holds: every level but `active`. */
export type StoredTenantAccessLevel = Exclude<TenantAccessLevel, 'active'>;

/** Why a super-admin put the account on hold. Required to set (TA11). */
export const TENANT_ACCESS_REASONS = ['payment_due', 'trial_ended', 'compliance_review', 'customer_request', 'other'] as const;
export type TenantAccessReason = (typeof TENANT_ACCESS_REASONS)[number];

/**
 * Who a view is for (TA13). `staff`: a user whose memberships in the tenant include any role but
 * `agent`; they see the super-admin's `message` and the reason. `agent`: everyone else; they see
 * the agent message (or {@link TENANT_ACCESS_STANDARD_AGENT_MESSAGE}) and no reason.
 */
export const TENANT_ACCESS_AUDIENCES = ['staff', 'agent'] as const;
export type TenantAccessAudience = (typeof TENANT_ACCESS_AUDIENCES)[number];

/**
 * The header every tenant-scoped response carries (TA14): `active`, or `read_only; v=<version>`
 * where `<version>` is {@link TenantAccessView.version}. The server writes it
 * (`formatTenantAccessHeader`), clients read it with {@link parseTenantAccessHeader}. Exposed to
 * the browser through CORS (`CORS_EXPOSED_HEADERS`).
 */
export const TENANT_ACCESS_HEADER = 'x-tenant-access';

/** What an agent is shown when the super-admin left the agent message empty (TA13). */
export const TENANT_ACCESS_STANDARD_AGENT_MESSAGE =
  'Your organisation’s account is on hold. Please speak to your supervisor.';

/** The `message` of every 423 (TA5). Never the super-admin's message. */
export const TENANT_ACCESS_REFUSAL_MESSAGE =
  'Not available while your organisation’s account is on hold.';

/** The longest `message`, after trimming. */
export const TENANT_ACCESS_MESSAGE_MAX = 500;
/** The longest `agent_message`, after trimming. */
export const TENANT_ACCESS_AGENT_MESSAGE_MAX = 300;
/** The longest `internal_note`. */
export const TENANT_ACCESS_INTERNAL_NOTE_MAX = 2000;

/** What a tenant user sees. Never carries `internal_note` or `set_by` (TA13). */
export interface TenantAccessView {
  /** Never `active`: an active tenant has no view. */
  level: StoredTenantAccessLevel;
  /** ISO timestamp: when the current level began (kept when only the message changes, TA11). */
  since: string;
  /** Staff: the super-admin's message. Agent: the agent message, or the standard line. */
  message: string;
  /** Staff: why. Agent: always null. */
  reason: TenantAccessReason | null;
  audience: TenantAccessAudience;
  /** Epoch milliseconds of the row's last change; equals the header's `v=`. */
  version: number;
}

/** The body of every 423 (TA5). */
export interface TenantAccessRefusalBody {
  error: 'Locked';
  code: 'tenant_read_only';
  /** {@link TENANT_ACCESS_REFUSAL_MESSAGE}. */
  message: string;
}

/**
 * Read the {@link TENANT_ACCESS_HEADER} header: `active` → `{ level: 'active', version: null }`,
 * `read_only; v=<n>` → `{ level: 'read_only', version: n }`. Anything else, an absent header
 * included, is null (an older server, or a response that is not tenant-scoped).
 */
export function parseTenantAccessHeader(
  v: string | null,
): { level: TenantAccessLevel; version: number | null } | null {
  if (v === null) return null;
  const parts = v.split(';').map((s) => s.trim());
  const level = parts[0];
  if (level === 'active') return parts.length === 1 ? { level: 'active', version: null } : null;
  if (level !== 'read_only' || parts.length !== 2) return null;
  const m = /^v=(\d{1,16})$/.exec(parts[1]!);
  if (!m) return null;
  return { level: 'read_only', version: Number(m[1]) };
}
