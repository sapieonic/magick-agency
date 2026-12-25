// `agent` is the Agency Dialer role. It sits BELOW `viewer` in
// ROLE_HIERARCHY, so it inherits nothing that existed before it — see the note
// on ROLE_HIERARCHY in `src/rbac/roles.ts`. Mirrored in the `membership_role`
// Postgres enum and in the console's `Role` union.
export type MembershipRole =
  | 'tenant_owner'
  | 'tenant_admin'
  | 'account_admin'
  | 'operator'
  | 'viewer'
  | 'agent';

export interface MembershipRecord {
  id: string;
  user_id: string;
  tenant_id: string;
  account_id: string | null;
  role: MembershipRole;
  status: 'active' | 'inactive' | 'revoked';
  /**
   * With `status = 'inactive'`: when the seat was paused because the person's mobile number went
   * unused (docs/mobile-number-sign-in.md MN12). Means nothing on any other status.
   * Optional on the type because rows built by hand may not carry it.
   */
  paused_at?: Date | null;
  /**
   * When a supervisor turned a paused seat back on, or gave the seat to a person with only a number
   * (MN12, MN13): the pause counts from the later of this and `users.phone_verified_at`.
   */
  resumed_at?: Date | null;
  /**
   * The invitation to a mobile number the seat was given with (MN6), which may be issued on another
   * of the person's seats. Null: given without one, or to a person invited by email, or turned back
   * on after a pause, so that it holds the number whatever becomes of an invitation (MN13, MN14).
   */
  phone_invite_id?: string | null;
  /**
   * What this organisation calls the person until they accept its invitation to their number (MN19);
   * null: `users.display_name` is theirs to see. The same on every seat of theirs in the organisation.
   */
  invited_name?: string | null;
  invited_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateMembershipInput {
  user_id: string;
  tenant_id: string;
  account_id?: string | null;
  role: MembershipRole;
  invited_by?: string;
}
