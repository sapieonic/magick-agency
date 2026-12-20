export interface SuperAdminRecord {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  status: 'active' | 'inactive';
  is_system: boolean;
  /** Two-step sign-in confirmed (`mfa_enabled_at IS NOT NULL`, docs/security.md SEC40). */
  mfa_enabled: boolean;
  /** The session token version every token carries (SEC47). */
  token_version: number;
  created_at: Date;
  updated_at: Date;
}

export interface CreateSuperAdminInput {
  email: string;
  password_hash: string;
  name: string;
}

/** SuperAdminRecord without password_hash or token_version — safe to return from API */
export type SafeSuperAdminRecord = Omit<SuperAdminRecord, 'password_hash' | 'token_version'>;

/** What the session middleware reads: the safe record and the token version (SEC47). */
export type SuperAdminSessionRecord = SafeSuperAdminRecord & { token_version: number };

/**
 * The admin's sealed TOTP secret and its state (SEC40–SEC42). `sealed` is null when no secret is
 * stored; `enabled_at` null with a sealed secret is an enrolment started and not yet confirmed.
 */
export interface SuperAdminMfaState {
  sealed: { kek_id: string; wrapped_dek: Buffer; ciphertext: Buffer } | null;
  secret_version: number;
  enabled_at: Date | null;
  last_used_step: number | null;
}
