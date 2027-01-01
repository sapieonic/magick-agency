import type { Membership, User } from './auth';

/**
 * A row from `GET /tenants/:id/members` — the whole point of the reshape in
 * `api/tenants.ts` is to turn the wire's flat, `user`-nested shape into this.
 *
 * ── What `invite_state` means (pending vs signed-up status after inviting an
 * agent) ──────────────────────────────
 * ONE rule, applied to every role: `'pending'` iff the person has never
 * completed Firebase sign-in — their stored identity is still the placeholder
 * stub the public API layer writes when it invites an address it has never seen — and
 * `'active'` otherwise. It is therefore a fact about the PERSON, rendered on
 * each of their membership rows, and the public API layer's super-admin `is_pending` flag
 * answers the same question from the same check, so the two surfaces cannot
 * disagree about one user.
 *
 * **It does not say whether this person has ever opened THIS workspace.**
 * Somebody who already had a login reads `'active'` from the moment
 * they are invited here. That is correct under the field's own wording
 * (pending vs signed up) and it is the whole of what the field claims — an
 * earlier revision derived it per-membership from an invite-claim record
 * instead, and that labelled four kinds of genuinely working member `pending`
 * forever. Do not reintroduce a per-workspace reading of this value, and do not
 * word UI copy as though a `'pending'` badge were about an unopened invitation.
 *
 * It nonetheless lives on `membership` rather than on `user`, for two reasons
 * that survive the semantic change: the wire puts it there (a top-level sibling
 * of `role` and `status`, which is what lets the rest-spread in
 * `listTenantMembers` carry it through), and `user` is where `firebase_uid`
 * lives — the raw `pending_<uuid>` stub this field exists to answer *for*,
 * without the browser ever being handed it.
 *
 * ── Optional, and the two readers disagree about what absence means ────────
 * Additive the same way `InviteUserResult`'s fields are: an older public API layer sends
 * nothing. There is deliberately no single default. The BADGE renders a neutral
 * placeholder and claims neither state, because either default would be a
 * positive claim on no evidence; `inviteNotKnownJoined` treats
 * absent as "not known to have joined" so the Resend control stays offered,
 * because defaulting it the other way would remove the only remedy for an
 * expired invitation from every agent at once. Both docstrings explain their
 * own direction; the asymmetry is intended and should not be collapsed.
 *
 * Only two values exist and there is no third — do not add an "unknown" branch
 * on the strength of a hypothetical one.
 */
export interface TenantMember {
  membership: Membership & { invite_state?: 'active' | 'pending' };
  user: User;
}

/**
 * The roles these two routes accept, mirroring the public API layer's validators — NOT the
 * whole `Role` union. `tenant_owner` is absent because ownership transfers are
 * not an invite or a role change, and the public API layer rejects it on both.
 *
 * `agent` is accepted on both (Agency Dialer): a supervisor staffing a dialer
 * campaign creates one the ordinary way. See `TeamPage`'s pickers for why it is
 * offered now when it deliberately was not before.
 */
export interface InviteSeatsInput {
  /** The role of the organisation-wide seat or the single account's seat. With
   * `accounts`, the first account's role (each seat carries its own). */
  role: 'account_admin' | 'operator' | 'viewer' | 'agent';
  account_id?: string;
  /** Several accounts at once (AX10), each with its role. */
  accounts?: InviteAccountSeat[];
}

/** An invitation to an email address. */
export interface InviteByEmailInput extends InviteSeatsInput {
  email: string;
}

/**
 * An invitation to a mobile number (docs/mobile-number-sign-in.md): agents only (MN3), so every
 * role sent must be `agent`.
 */
export interface InviteByPhoneInput extends InviteSeatsInput {
  /** E.164 (`+919876543210`), as `parseSignInNumber` (`@magick-agency/domain/sign-in-number`) writes it. */
  phone: string;
  /**
   * The person's name, 1..{@link INVITE_NAME_MAX_LENGTH} characters after trimming. Required: a
   * mobile sign-in carries no name, so without it every list would show a bare number (MN7). Kept
   * only when the person is new here; somebody who already has a name keeps their own.
   */
  name: string;
}

/** `POST /users/invite`: an email address or a mobile number, exactly one of the two. */
export type InviteUserInput = InviteByEmailInput | InviteByPhoneInput;

export const INVITE_NAME_MAX_LENGTH = 100;

/**
 * The `code` of a refused invitation to a mobile number, in `{ error, code, message }`:
 *  - `phone_sign_in_off` (409): mobile number sign-in is not switched on for this service (MN9);
 *  - `phone_agents_only` (400): a role other than `agent` was asked for, or the number belongs to
 *    somebody who holds another role here (MN3);
 *  - `phone_country_not_allowed` (400): codes are not sent to this number's country (MN9);
 *  - `phone_already_member` (409): the person holds one of these seats; `message` says whose it is;
 *  - `phone_invite_limit` (429): the organisation reached its daily number of invitations to mobile
 *    numbers (MN10);
 *  - `phone_released` (409): on a new link or a resume, the number was taken off this person (MN14).
 */
export const PHONE_INVITE_ERROR_CODES = [
  'phone_sign_in_off',
  'phone_agents_only',
  'phone_country_not_allowed',
  'phone_already_member',
  'phone_invite_limit',
  'phone_released',
] as const;
export type PhoneInviteErrorCode = (typeof PHONE_INVITE_ERROR_CODES)[number];

/**
 * The `code` of a role change refused 409 because the person has no email address
 * (docs/mobile-number-sign-in.md MN3): `PUT /users/:id/role` and the super-admin's role change.
 * `PUT /users/:id/access` answers the same word as a {@link MemberAccessErrorCode}.
 */
export const ROLE_NEEDS_EMAIL = 'email_required' as const;

export interface UpdateRoleInput {
  role: 'tenant_admin' | 'account_admin' | 'operator' | 'viewer' | 'agent';
}

/**
 * Whether the public API layer actually told the invitee, and why not when it did not.
 *
 * A discriminated union rather than a boolean plus an optional string, because
 * the reasons go to different people: `not_configured` is an operator's (no
 * `mailjet` block, or no `CONSOLE_BASE_URL` to build the link from) and `failed`
 * is the mail provider's. Collapsing them would send both to the same place.
 *
 * `not_implemented` ("this role has no invitation") was a third, sent for every
 * role but `agent` while only agents had a claim page. **The current server no
 * longer emits it** — every role is mailed a token-bound link — but a client must
 * still tolerate it from an older server during a rolling deploy, which the
 * widened `string` below already does.
 *
 * `reason` is declared as a widened `string` on the failure arm on purpose:
 * the public API layer may add one, and a client that has to be redeployed to keep parsing a
 * response is a client that breaks on an additive server change. Nothing here
 * branches on the value — only on `sent`.
 */
export type InviteEmailResult =
  | { sent: true }
  | { sent: false; reason: string };

/**
 * `POST /users/invite` — the 201 body.
 *
 * ── Why this is read at all, when it used to be discarded ──────────────────
 * The hand-off panel tells the supervisor that nobody emailed the invitee and
 * hands them the link to pass on themselves. That is true today and it is a
 * sentence with an expiry date: the public API layer shipped `invite_email` and `sign_in_url`
 * for exactly this hand-off (PR #221), so the moment a transport is wired up the
 * panel would go on insisting "we didn't email them" about an email that had just
 * been sent. Reading the response is what makes the panel stop saying it.
 *
 * Every field is optional because a public API layer that predates those keys is a public API layer
 * this client still has to work against — an absent `invite_email` is treated as
 * "not sent", which is both the current truth and the safe direction to be wrong
 * in: it shows a hand-off nobody needed rather than hiding one somebody did.
 */
export interface InviteUserResult {
  user?: {
    id: string;
    email: string | null;
    phone_e164?: string | null;
    /**
     * On an invitation to a number: the name the person goes by in this organisation. Somebody it
     * knew already keeps their name (docs/mobile-number-sign-in.md MN1), so it can differ from the name
     * typed; somebody only another organisation knew is called what was typed until they accept (MN19).
     */
    display_name?: string | null;
  };
  /** The invitation to a number turned a paused seat of theirs back on (MN13). Absent otherwise. */
  access_resumed?: true;
  /**
   * How the person was invited. `phone`: nothing was sent to them (there is no `invite_email`), and
   * the caller passes on `sign_in_url` or simply tells them to sign in with their number
   * (docs/mobile-number-sign-in.md MN8). Absent on an older server, which knows only `email`.
   */
  channel?: 'email' | 'phone';
  /*
    Every field optional, and the callers also tolerate the whole body being
    absent: `apiFetch` answers `undefined` for a 204, and a `.` into that inside a
    render would take the page down after the membership had already been written.
  */
  /** Absent on an older public API layer. Treated as `{ sent: false }`. */
  invite_email?: InviteEmailResult;
  /**
   * The link the public API layer would put in the email, or `null` when it has no
   * `CONSOLE_BASE_URL` to build one from — the KEY is always present on a public API layer
   * that has it, because a sometimes-absent key is indistinguishable from one a
   * client forgot to read.
   *
   * Preferred over the client's own derivation when non-null: it is the same
   * product rule (the agency door for an `agent` only) computed from the server's
   * configured base rather than from `window.location.origin`, so a supervisor on
   * a preview deployment hands out a link to the real app rather than to the
   * preview. The local derivation stays as the fallback and is the only thing that
   * works with no `CONSOLE_BASE_URL` at all.
   */
  sign_in_url?: string | null;
  /**
   * An invitation to several accounts (AX10): the accounts whose seat could not be written
   * (the address changed hands while it was being written). Absent when every seat was.
   */
  accounts_not_added?: string[];
  /**
   * The seat the invitation was issued on: with several accounts (AX10), the strongest one
   * (`ROLE_HIERARCHY`), whatever order they were sent in. Its `role` is what the mail, the join
   * link and the invited-address rule read, so the hand-off reads it too. Absent on an older
   * public API layer.
   */
  membership?: Pick<Membership, 'id' | 'account_id' | 'role'>;
}

/**
 * `POST /invites/resend` — the 200 body.
 *
 * The public API layer answers with the same two fields `POST /users/invite` does, minus the
 * user: it is the same act (mint a binding credential and try to mail it), run a
 * second time. Shaped as a `Pick` rather than restated so the two cannot drift —
 * a supervisor reading "we emailed them" after a resend and after a first invite
 * has to be reading the same fact.
 */
export type ResendInviteResult = Pick<InviteUserResult, 'invite_email' | 'sign_in_url' | 'channel'>;

/**
 * `GET /tenants/:id/members` — the WIRE shape, before the console's
 * `listTenantMembers` reshapes it into {@link TenantMember}.
 *
 * One row per ACTIVE membership, the membership's own fields spread at the top level,
 * `user` reduced to four named fields (never `firebase_uid`, which can hold a
 * `pending_<uuid>` stub), and `invite_state` derived from that stub. Floor
 * `tenant.read`. An account-scoped caller sees only their account's rows (and
 * not the tenant-wide ones); a tenant-wide caller sees the whole roster.
 *
 * `?include=paused` adds the paused seats (docs/mobile-number-sign-in.md MN12): `status` is
 * `inactive` and `paused_at` is set. Without it they are left out, so a list that picks agents to
 * work with never offers somebody who cannot sign in.
 */
export interface TenantMembersResponse {
  members: Array<
    Membership & {
      user: Pick<User, 'id' | 'email' | 'phone_e164' | 'display_name' | 'avatar_url'> | null;
      invite_state: 'active' | 'pending';
    }
  >;
}

/**
 * `POST /users/:id/resume` (floor `user.invite`): turn a member's paused seats in the caller's reach
 * back on (docs/mobile-number-sign-in.md MN13). 404 when none is paused there, 403 when a seat is
 * not below the caller's role. The person signs in again with their mobile number.
 */
export interface ResumeMemberResponse {
  /** How many seats were turned back on. */
  resumed: number;
}

// ── Account access (docs/decisions.md AX4–AX12) ────────────────────────────────

/** A role a member can hold in an account, or across every account. */
export type AccessRole = 'tenant_admin' | 'account_admin' | 'operator' | 'viewer' | 'agent';

/** One account seat on a member. */
export interface AccountSeat {
  account_id: string;
  /** The account's current name, for display. */
  account_name: string;
  role: AccessRole | 'tenant_owner';
}

/**
 * `GET /users/:id/access` (floor `user.manage_access`).
 *
 * - `all_accounts`: the member's organisation-wide seat ("All accounts, now and future")
 *   and its role, or `null` when they have none.
 * - `accounts`: their seats in single accounts. A member with an organisation-wide seat
 *   may still hold a seat in one account, with a role of its own there.
 *
 * A caller whose own seat is in one account sees only the seats in that account, and
 * `other_accounts` counts the rest (never their names), so a supervisor learns that an
 * agent also works elsewhere without learning where.
 *
 * `editable` says whether the caller may change anything; when false, `reason` is the
 * refusal a `PUT` would get.
 */
export interface MemberAccessResponse {
  user_id: string;
  all_accounts: { role: AccessRole | 'tenant_owner' } | null;
  accounts: AccountSeat[];
  other_accounts: number;
  editable: boolean;
  reason?: MemberAccessErrorCode;
  /**
   * A short tag of the seats this answer shows (opaque). Sent back on the `PUT`, it is
   * refused 409 `access_changed` when the member's access, as the caller sees it, changed
   * since this was read (another admin's save in between).
   */
  version: string;
}

/**
 * `PUT /users/:id/access`: replace the member's seats in one transaction.
 *
 * - `{ scope: 'all', role }`: one organisation-wide seat; every single-account seat is
 *   removed.
 * - `{ scope: 'accounts', accounts }`: exactly these accounts, each with its role; any
 *   organisation-wide seat is removed.
 *
 * From a caller whose own seat is in one account, `accounts` is that account's part only
 * (empty to remove the member from it), and seats elsewhere are left as they are.
 *
 * `version`, when sent, is the `GET`'s: the save is refused 409 `access_changed` if the
 * access the caller was shown has changed since.
 */
export type UpdateMemberAccessBody =
  | { scope: 'all'; role: AccessRole; version?: string }
  | { scope: 'accounts'; accounts: Array<{ account_id: string; role: AccessRole }>; version?: string };

/** The 200 body: the member's access after the save, as `GET` reads it. */
export type UpdateMemberAccessResponse = MemberAccessResponse;

/**
 * The `code` of a refused access change, in `{ error, code, message }`:
 *  - `own_access` (403): nobody changes their own access, so nobody removes their own
 *    last account (AX6);
 *  - `owner_access_fixed` (403): the organisation owner's access cannot be changed (AX6);
 *  - `role_not_manageable` (403): a role the caller holds or is below, on either side of
 *    the change;
 *  - `agents_only` (403): a supervisor adds and removes agents only (AX5);
 *  - `outside_your_account` (403): a caller with one account's seat changed another
 *    account, or asked for "All accounts" (AX5);
 *  - `account_not_found` (400): an account that is not this organisation's;
 *  - `no_accounts` (400): the change would leave the member with no account; Remove is
 *    the way to take someone out of the organisation (AX7);
 *  - `access_changed` (409): the member's access changed while the request was in flight;
 *  - `email_required` (409): a role other than `agent` for somebody with no email address
 *    (docs/mobile-number-sign-in.md MN3).
 */
export const MEMBER_ACCESS_ERROR_CODES = [
  'own_access',
  'owner_access_fixed',
  'role_not_manageable',
  'agents_only',
  'outside_your_account',
  'account_not_found',
  'no_accounts',
  'access_changed',
  'email_required',
] as const;
export type MemberAccessErrorCode = (typeof MEMBER_ACCESS_ERROR_CODES)[number];

/**
 * `POST /users/invite` with several accounts (AX10): the same invitation, with a seat in
 * each listed account and the role given for it. Mutually exclusive with `account_id`;
 * one email and one join link cover every seat.
 */
export interface InviteAccountSeat {
  account_id: string;
  role: InviteUserInput['role'];
}
