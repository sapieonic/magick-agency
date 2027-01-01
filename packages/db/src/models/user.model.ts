export interface UserRecord {
  id: string;
  firebase_uid: string;
  /** NULL for a person who signs in with a mobile number only (docs/mobile-number-sign-in.md MN2). */
  email: string | null;
  /** Typed by anybody, never proved, a placeholder by default. Never match a person on it: see `phone_e164`. */
  phone_number: string;
  /**
   * The mobile number the person was invited by or signs in with, E.164, unique (MN1, migration
   * 0128). Proved only when `phone_verified_at` is set. The three are optional on the type because
   * rows built by hand (tests, older cached copies) may not carry them; absent means NULL.
   */
  phone_e164?: string | null;
  /** When the person last proved `phone_e164` with a code; NULL: invited, never signed in (MN12). */
  phone_verified_at?: Date | string | null;
  /** When the number was taken off this person because it was invited again long after (MN14). */
  phone_released_at?: Date | string | null;
  display_name: string | null;
  avatar_url: string | null;
  status: 'active' | 'inactive' | 'deleted';
  /**
   * An identity was bound to this row without proving its email address —
   * today only `POST /invites/:token/claim` with an unverified Firebase token.
   *
   * The row is a perfectly ordinary signed-in account; what it must NOT be is
   * REUSED BY ADDRESS, because `users.email` is the lookup key for three paths
   * that hand out authority (`POST /users/invite`, super-admin tenant-create
   * and add-user) and the address here is whatever the inviter typed. Read it
   * through `userRepository.findByProvenEmail`, never by filtering afterwards.
   */
  email_unverified: boolean;
  /**
   * Sign-ins that began at or before this instant are refused (docs/security.md SEC21, migration
   * 0109). Set by Sign out everywhere, by removal from the person's last seat and by deactivation.
   * A cached copy comes back through JSON as a string. Optional on the type because rows built by
   * hand (tests, older cached copies) may not carry it; absent and null both mean never revoked.
   */
  sessions_revoked_at?: Date | string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateUserInput {
  firebase_uid: string;
  /** Exactly one of `email` and `phone_e164`. */
  email?: string | null;
  phone_e164?: string | null;
  phone_number?: string;
  display_name?: string;
  avatar_url?: string;
}
