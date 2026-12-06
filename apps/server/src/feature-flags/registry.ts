import {
  AGENCY_FLAGS,
  agencyNumberFlagValueOk,
  type AgencyNumberFlagKey,
  type FlagDefinition as ContractFlagDefinition,
  type FlagScope,
  type FlagType,
} from '@magick-agency/contracts/flags';

/**
 * Feature-flag registry — the single source of truth for *which* flags exist.
 *
 * Code declares flags (type, default, scope, owner, description); data
 * (`feature_flag_overrides` rows) sets per-tenant/account/global values. A typo'd
 * or unknown flag key is rejected at write time because it isn't in this catalog.
 *
 * Deliberately dependency-light: it reads `process.env` directly for boot-time
 * `envVar` defaults rather than importing `config/index.js`, so it stays free of
 * the config graph (the service, routes and the dialer runtime all import the registry).
 *
 * The catalog holds the agency flags, and their definitions are not
 * restated here: each is `defineFlag`'d from `AGENCY_FLAGS` in
 * `@magick-agency/contracts/flags`, which carries the keys, defaults, scopes,
 * env vars, owners, descriptions and comments. `FlagScope` / `FlagType` are the
 * contracts', and `FlagDefinition` is the contracts' interface plus a `validate`
 * predicate (a function, so it cannot live in a package the browser apps import). The
 * boolean flags declare none; each number flag's is built here from its range in the
 * contracts' `AGENCY_NUMBER_FLAG_RANGES` ({@link numberFlag}), so a super-admin write outside it
 * is refused `422 Invalid Value`.
 * `test/unit/feature-flags/registry-contracts.test.ts` checks that the two agree.
 * `webrtc_max_duration_seconds` is an `account_settings` column, not a flag.
 */

export type { FlagScope, FlagType };

export interface FlagDefinition<T = unknown> extends ContractFlagDefinition<T> {
  /** Enum/range checks beyond the base type. Returns false to reject a value. */
  validate?: (v: unknown) => boolean;
}

const FLAG_REGISTRY = new Map<string, FlagDefinition>();

/** Register a flag definition, freeze it, and return it. Throws on duplicate key. */
export function defineFlag<T>(def: FlagDefinition<T>): FlagDefinition<T> {
  if (FLAG_REGISTRY.has(def.key)) {
    throw new Error(`Duplicate feature flag registration: ${def.key}`);
  }
  const frozen = Object.freeze({ ...def }) as FlagDefinition<T>;
  FLAG_REGISTRY.set(def.key, frozen as FlagDefinition);
  return frozen;
}

/**
 * A number flag of the contracts, registered with its `validate`: a whole number inside the
 * contracts' `AGENCY_NUMBER_FLAG_RANGES` entry for it. Every other field is the contracts' own.
 */
function numberFlag(key: AgencyNumberFlagKey): FlagDefinition<number> {
  return defineFlag<number>({ ...AGENCY_FLAGS[key], validate: (v) => agencyNumberFlagValueOk(key, v) });
}

/** Look up a flag definition by key. */
export function getFlag(key: string): FlagDefinition | undefined {
  return FLAG_REGISTRY.get(key);
}

/** Every registered flag definition. */
export function allFlags(): FlagDefinition[] {
  return [...FLAG_REGISTRY.values()];
}

/** Flags that may be returned to tenant-facing clients. */
export function clientExposedFlags(): FlagDefinition[] {
  return allFlags().filter((f) => f.clientExposed === true);
}

/**
 * The boot-time default: `parse(process.env[envVar]) ?? def.default`. Boolean
 * parsing mirrors the config schema's `envBoolean` ("false"/"0"/"no"/"" are
 * falsey, any other non-empty string is truthy); a number that fails to parse
 * falls back to the registry default; json is parsed leniently.
 */
export function resolveEnvDefault(def: FlagDefinition): unknown {
  const raw = def.envVar ? process.env[def.envVar] : undefined;
  if (raw === undefined || raw === null) return def.default;

  switch (def.type) {
    case 'boolean':
      return !['false', '0', 'no', ''].includes(raw.toLowerCase().trim());
    case 'number': {
      const n = Number(raw);
      return Number.isFinite(n) ? n : def.default;
    }
    case 'string':
      return raw;
    case 'json':
      try {
        return JSON.parse(raw);
      } catch {
        return def.default;
      }
    default:
      return def.default;
  }
}

/**
 * Declared flags. Add new flags here; the override table never needs a schema
 * change. Defaults are prod-safe (gated capabilities default off; the two default-on
 * flags, `agency_console_alaw8` and `agency_live_listen_unrecorded`, are a way back and a
 * narrowing rather than capabilities).
 *
 * The rationale comments for each entry live beside the definitions in
 * `packages/contracts/src/flags.ts`.
 */
export const FLAGS = {
  agency_call_analysis: defineFlag<boolean>(AGENCY_FLAGS.agency_call_analysis),

  agency_dialer_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_dialer_enabled),

  agency_late_binding: defineFlag<boolean>(AGENCY_FLAGS.agency_late_binding),

  agency_softphone_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_softphone_enabled),

  agency_console_alaw8: defineFlag<boolean>(AGENCY_FLAGS.agency_console_alaw8),

  agency_contact_assignment_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_contact_assignment_enabled),

  agency_reports_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_reports_enabled),

  agency_inbound_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_inbound_enabled),

  agency_inbound_ring_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_inbound_ring_enabled),

  agency_live_listen_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_live_listen_enabled),

  agency_live_listen_unrecorded: defineFlag<boolean>(AGENCY_FLAGS.agency_live_listen_unrecorded),

  agency_floor_assist_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_floor_assist_enabled),

  agency_compare_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_compare_enabled),

  agency_team_performance_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_team_performance_enabled),

  agency_campaign_templates_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_campaign_templates_enabled),

  agency_automations_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_automations_enabled),

  agency_talking_style_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_talking_style_enabled),

  agency_talking_style_sample_percent: numberFlag('agency_talking_style_sample_percent'),

  agency_talking_style_daily_cap: numberFlag('agency_talking_style_daily_cap'),

  agency_predictive_enabled: defineFlag<boolean>(AGENCY_FLAGS.agency_predictive_enabled),
} as const;
