import type { Role } from './auth';

/**
 * The single-use invite an agency supervisor sends an agent, as the public
 * lookup and claim endpoints describe it.
 *
 * ── Why an invite needs its own token at all ───────────────────────────────
 * Until this existed, an invited agent's membership was activated by MATCHING
 * the address they signed in with against the stub row `POST /users/invite`
 * wrote. That match is the whole mechanism, and it fails silently in both
 * directions: `POST /auth/session` provisions a brand-new tenant for an address
 * the public API layer does not recognise, so an agent who signed up, or signed in with Google
 * on a slightly different address, landed in a private empty tenant of their own
 * while the membership their supervisor created sat unclaimed — and nothing told
 * either of them. `AgencyLoginPage`'s `UnrecognisedAccount` is what the browser
 * could do about that after the fact; it can only name the problem, because by
 * the time it renders the public API layer has already provisioned the stray tenant.
 *
 * The token closes it from the other end. On the claim endpoint the TOKEN is the
 * authority rather than the address, so the membership is claimed by whoever
 * holds the emailed link — which also means an invited agent with no Google
 * account has a way in for the first time.
 */
export interface AgencyInvite {
  /**
   * The address the invite was sent to.
   *
   * Rendered, and — on the email/password path — pre-filled into a READ-ONLY
   * field. The invited address is the one value that must not drift, and locking
   * it removes an entire class of typo failure at the exact moment somebody is
   * typing an address for the first time.
   *
   * `null` on an invitation to a mobile number, where {@link phone_last4} says which.
   */
  email: string | null;
  /**
   * The last four digits of the invited mobile number, on an invitation to a mobile number
   * (docs/mobile-number-sign-in.md MN5); `null` or absent on one sent to an email address. Exactly
   * one of `email` and `phone_last4` is set.
   *
   * Only the ending, because this link is made to be passed on (over WhatsApp) and anyone holding it
   * can read this answer. The agent types their own number; the page checks its ending against this
   * before a code is sent, so a wrong number costs no SMS.
   */
  phone_last4?: string | null;
  /** The RBAC role the membership carries. Scoped to `agent` today. */
  role: Role;
  /**
   * The workspace they are joining, by name — never its id.
   *
   * NULLABLE, and the public API layer means it: `invites.routes.ts` sends `tenant?.name ??
   * null` deliberately, so that a tenant lookup which returns nothing renders a
   * THINNER invitation rather than a broken one, and so that an unauthenticated
   * caller is never handed a raw tenant UUID as a substitute. Declared as a plain
   * `string` here, the page rendered "You have been set up as Agent at ." — an
   * empty `<strong>` mid-sentence, on the one page in the product that most has
   * to not look like phishing. The page drops the clause instead, the same way it
   * already branches on a missing {@link inviter_name}.
   */
  tenant_name: string | null;
  /** Who sent it. Null when the public API layer cannot name them (a system or API invite). */
  inviter_name: string | null;
  /**
   * What they are being added to, in the product's own words — e.g.
   * "Magick Agency Dialer". Rendered unchanged and never assembled here: it
   * is whitelabel-dependent and the public API layer owns the wording.
   */
  product_name: string;
  /** ISO 8601. Shown so a stale link is diagnosable before it is used. */
  expires_at: string;
  /**
   * Whether only a sign-in AT {@link email} can claim this invitation —
   * `inviteRequiresMatchingAddress` (`../../rbac`) of the membership's CURRENT
   * role, so every role but `agent` (decision B25, amended by docs/security.md SEC31).
   *
   * Sent so the page can say so BEFORE anything is claimed: with it set, a Google
   * account on another address gets "this invitation must be accepted with
   * <email>" and a way to sign out, never the "use this account anyway" offer the
   * other roles get. It is advice to the page, not the control — the claim route
   * refuses a mismatched identity with {@link InviteClaimRefusalStatus}
   * `address_required` whatever the page did, and the console reads a missing
   * field (a server older than the rule) as `false` and lets that refusal speak.
   *
   * Computed from the membership rather than from {@link role}, which is the role
   * the invitation was ISSUED for: somebody promoted between the invite and the
   * claim is held to the rule of the seat they are about to take.
   */
  requires_matching_address: boolean;
}

/**
 * The claim refusals that are about the ACCOUNT presenting the token, not about
 * the invitation — the server leaves the invitation outstanding for both, and
 * another sign-in still claims it.
 *
 *  - `identity_in_use`: the Firebase account already belongs to a different user
 *    row here.
 *  - `address_required`: the invitation is for a role other than `agent`
 *    ({@link AgencyInvite.requires_matching_address}) and the sign-in's email is
 *    not the invited address — or it has none. The 409's body also carries the
 *    invited address as `email`, which `GET /invites/:token` already discloses
 *    to the same token holder.
 *
 *  - `phone_required` (docs/mobile-number-sign-in.md MN4): the invitation is to a mobile number and
 *    this sign-in did not just prove that number with a code: another number, or an email or Google
 *    sign-in. The 409's body carries the invited number's ending as `phone_last4`.
 *
 * Deliberately NOT members of {@link InviteUnavailableStatus}: that union tears
 * the page down to a terminal screen, and these need the page — and its sign-out
 * — to stay.
 */
export type InviteClaimRefusalStatus = 'identity_in_use' | 'address_required' | 'phone_required';

/**
 * Why an invite cannot be used, as the endpoints report it.
 *
 * Distinct facts rather than one "invalid", because each has a different next
 * step and only some of them are the recipient's to take: an expired invite needs
 * a resend, a claimed one needs the sign-in page, a revoked one needs a
 * conversation with the supervisor, and a not-found one is usually a link that
 * an email client wrapped and truncated.
 *
 * ── `identity_already_bound` is the public API layer's fifth answer, and it is newer ─────
 * `POST /invites/:token/claim` answers 409 with it when the invited USER ROW
 * already has a real Firebase account behind it — normally somebody who was
 * invited and then signed in by some other route before opening the link. The public API layer
 * refuses to rebind the row (it would be an account takeover primitive if the
 * invitation were sent to an address the claimant does not control) and leaves the
 * invitation outstanding.
 *
 * It is modelled here rather than left to fall through to a generic conflict for
 * the reason the other four are modelled: there IS a next step, and it is a
 * specific one — sign in at the agency door with the account that address already
 * has. A generic "something went wrong" would send somebody who is fully set up
 * back to their supervisor for a new invitation that cannot help them.
 *
 * NOTE the deliberately absent sixth: the public API layer also answers `identity_in_use`, when
 * the FIREBASE account being claimed with belongs to a different user row. That
 * is not an unavailable invitation — the invitation is untouched and can still be
 * claimed with another account — so it is a claim failure with its own error type
 * (`InviteIdentityInUseError`), not a member of this union. Adding it here would
 * tear down the page and hide the one control that resolves it. `address_required`
 * is absent for the same reason (`InviteAddressRequiredError`); both are
 * {@link InviteClaimRefusalStatus}.
 */
export type InviteUnavailableStatus =
  | 'claimed'
  | 'expired'
  | 'revoked'
  | 'not_found'
  | 'identity_already_bound';

/**
 * The answer to `GET /invites/:token`.
 *
 * Discriminated on `status` so the invite body is reachable only on the one
 * status that carries it — a shape where `invite` were optional would let a
 * terminal screen render half an invitation.
 */
export type InviteLookup =
  | { status: 'pending'; invite: AgencyInvite }
  | { status: InviteUnavailableStatus };
