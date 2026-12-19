/**
 * `AgencySoftphoneSettingsRepository`: `agency_softphone_settings`, one optional row
 * per (tenant, account) (0005, docs/softphone.md §3). No row reads as the defaults.
 *
 * The JSONB columns are CHECKed only as arrays (and `call_fields` to at most 20), so
 * their ELEMENTS are this file's to keep sound: {@link validateSoftphoneSettings}
 * refuses a malformed body before it is written, and the read path drops any element
 * that is not the shape the readers index into (a row written by hand or by an older
 * build must not 500 the soft phone's bootstrap).
 *
 * What it does NOT check, because it needs other tables: `default_caller_id` being
 * one of the account's assigned numbers, and `analysis_profile_id` naming a profile
 * of the account. The API layer checks both before `upsert`.
 */
import { getPool } from '@magick-agency/db';
import {
  AGENCY_CALL_FIELD_TYPES,
  SOFTPHONE_CALL_FIELD_KEY_MAX,
  SOFTPHONE_CALL_FIELD_KEY_PATTERN,
  SOFTPHONE_CALL_FIELD_RESERVED_KEYS,
  SOFTPHONE_CALL_FIELDS_MAX,
  type AgencyCallField,
  type AgencyDisposition,
  type AgencySoftphoneSettings,
  type AgencySoftphoneSettingsUpdateRequest,
} from '@magick-agency/contracts/agency';
import type { AgencySoftphoneSettingsRecord } from '../../models/agency.model.js';
// The campaign catalog's validator, reused so a soft-phone catalog is held to exactly
// the campaign's rules (code shape, uniqueness, label, flags, retry rule).
import {
  catalogEntryAttributesRefused,
  validateAgencyCampaignConfig,
  type CampaignConfigOptions,
} from '../../../agency/campaign-config.js';

/** One problem with a settings body: `path` into it and what is wrong (`settings_invalid`'s `details`). */
export interface SoftphoneSettingsIssue {
  path: string;
  message: string;
}

/** Thrown by {@link AgencySoftphoneSettingsRepository.upsert} for a body that fails {@link validateSoftphoneSettings}. */
export class SoftphoneSettingsInvalidError extends Error {
  constructor(readonly issues: SoftphoneSettingsIssue[]) {
    super('Soft-phone settings are invalid');
    this.name = 'SoftphoneSettingsInvalidError';
  }
}

/** What an account with no row reads as. */
export const SOFTPHONE_SETTINGS_DEFAULTS: Readonly<AgencySoftphoneSettings> = Object.freeze({
  disposition_catalog: [],
  call_fields: [],
  analysis_profile_id: null,
  record_calls: false,
  default_caller_id: null,
  // SEC1: only a supervisor may call a DNC-listed number until an account admin says otherwise.
  agents_may_override_dnc: false,
  updated_at: null,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALL_FIELD_LABEL_MAX = 100;
const CALL_FIELD_OPTION_MAX = 100;
/** The `default_caller_id` column is VARCHAR(20). */
const CALLER_ID_MAX = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Issues with one call field (`call_fields[i]`); empty when it is sound. */
function callFieldIssues(raw: unknown, at: string): SoftphoneSettingsIssue[] {
  if (!isRecord(raw)) return [{ path: at, message: 'Each call field must be an object.' }];
  const issues: SoftphoneSettingsIssue[] = [];
  const key = raw['key'];
  if (typeof key !== 'string' || key.length > SOFTPHONE_CALL_FIELD_KEY_MAX || !SOFTPHONE_CALL_FIELD_KEY_PATTERN.test(key)) {
    issues.push({
      path: `${at}.key`,
      message: `key must be snake_case, start with a letter, and be at most ${SOFTPHONE_CALL_FIELD_KEY_MAX} characters.`,
    });
  }
  const label = raw['label'];
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > CALL_FIELD_LABEL_MAX) {
    issues.push({ path: `${at}.label`, message: `label must be 1–${CALL_FIELD_LABEL_MAX} characters.` });
  }
  const type = raw['type'];
  if (typeof type !== 'string' || !(AGENCY_CALL_FIELD_TYPES as readonly string[]).includes(type)) {
    issues.push({ path: `${at}.type`, message: `type must be one of ${AGENCY_CALL_FIELD_TYPES.join(', ')}.` });
  }
  const options = raw['options'];
  if (type === 'choice') {
    if (!Array.isArray(options) || options.length === 0) {
      issues.push({ path: `${at}.options`, message: 'A choice field needs at least one option.' });
    } else {
      const seen = new Set<string>();
      options.forEach((opt, i) => {
        if (typeof opt !== 'string' || opt.trim().length === 0 || opt.length > CALL_FIELD_OPTION_MAX) {
          issues.push({ path: `${at}.options[${i}]`, message: `Each option must be 1–${CALL_FIELD_OPTION_MAX} characters.` });
        } else if (seen.has(opt)) {
          issues.push({ path: `${at}.options[${i}]`, message: `Duplicate option '${opt}'.` });
        } else {
          seen.add(opt);
        }
      });
    }
  } else if (options !== undefined) {
    issues.push({ path: `${at}.options`, message: 'Only a choice field has options.' });
  }
  if (raw['required'] !== undefined && typeof raw['required'] !== 'boolean') {
    issues.push({ path: `${at}.required`, message: 'required must be a boolean.' });
  }
  return issues;
}

/**
 * The soft phone's outcome catalog rules: the campaign catalog's, without `override` (a soft-phone
 * call has no roster contact to carry a grant; overrides are a campaign feature) and without a
 * promise to pay (no campaign contact to keep it on). Its own catalog is validated with them, and
 * a template catalog its untagged calls follow is passed through them ({@link asSoftphoneCatalog}).
 */
export const SOFTPHONE_CATALOG_OPTIONS: CampaignConfigOptions = { allowDispositionOverride: false, allowPromise: false };

/**
 * A catalog (the template outcomes untagged calls follow, CT11) as the soft phone may offer it:
 * each entry without the attributes {@link SOFTPHONE_CATALOG_OPTIONS} refuse
 * (`catalogEntryAttributesRefused`), the outcome itself kept. Pure; the entries are copied.
 */
export function asSoftphoneCatalog(catalog: readonly AgencyDisposition[]): AgencyDisposition[] {
  return catalog.map((entry) => {
    const refused = catalogEntryAttributesRefused(entry as unknown as Record<string, unknown>, SOFTPHONE_CATALOG_OPTIONS);
    if (refused.length === 0) return entry;
    const out: Record<string, unknown> = { ...entry };
    for (const key of refused) delete out[key];
    return out as unknown as AgencyDisposition;
  });
}

/**
 * Every problem with a `PUT /settings` body (docs/softphone.md §3), or none. Pure.
 *
 * - `disposition_catalog`: an array held to the campaign catalog's rules; `[]` is
 *   valid and means the built-in catalog.
 * - `call_fields`: at most `SOFTPHONE_CALL_FIELDS_MAX`, snake_case keys up to
 *   `SOFTPHONE_CALL_FIELD_KEY_MAX` characters, unique; a known type; `options` on a
 *   `choice` field only, distinct and non-empty.
 * - `analysis_profile_id`: a UUID or null (existence is the API layer's check).
 * - `record_calls`: boolean. `default_caller_id`: a non-empty string up to 20
 *   characters, or null (membership is the API layer's check).
 * - `agents_may_override_dnc` (SEC1): boolean when present; absent keeps the stored value.
 */
export function validateSoftphoneSettings(body: unknown): SoftphoneSettingsIssue[] {
  if (!isRecord(body)) return [{ path: '', message: 'Settings must be an object.' }];
  const issues: SoftphoneSettingsIssue[] = [];

  const catalog = body['disposition_catalog'];
  if (!Array.isArray(catalog)) {
    issues.push({ path: 'disposition_catalog', message: 'disposition_catalog must be an array.' });
  } else {
    for (const issue of validateAgencyCampaignConfig({ disposition_catalog: catalog }, {}, SOFTPHONE_CATALOG_OPTIONS)) {
      issues.push({ path: issue.field, message: issue.message });
    }
  }

  const fields = body['call_fields'];
  if (!Array.isArray(fields)) {
    issues.push({ path: 'call_fields', message: 'call_fields must be an array.' });
  } else {
    if (fields.length > SOFTPHONE_CALL_FIELDS_MAX) {
      issues.push({ path: 'call_fields', message: `At most ${SOFTPHONE_CALL_FIELDS_MAX} call fields.` });
    }
    const keys = new Set<string>();
    fields.forEach((raw, i) => {
      const at = `call_fields[${i}]`;
      issues.push(...callFieldIssues(raw, at));
      const key = isRecord(raw) ? raw['key'] : undefined;
      if (typeof key === 'string') {
        if (keys.has(key)) issues.push({ path: `${at}.key`, message: `Duplicate call field key '${key}'.` });
        // Refused at write only: `toSettings` still reads a stored one, and the
        // validator's own-property reads (`call-fields.ts`) keep it harmless.
        if (SOFTPHONE_CALL_FIELD_RESERVED_KEYS.has(key)) {
          issues.push({ path: `${at}.key`, message: `'${key}' is reserved; choose another key.` });
        }
        keys.add(key);
      }
    });
  }

  const profile = body['analysis_profile_id'];
  if (profile !== null && (typeof profile !== 'string' || !UUID_RE.test(profile))) {
    issues.push({ path: 'analysis_profile_id', message: 'analysis_profile_id must be a profile id or null.' });
  }
  if (typeof body['record_calls'] !== 'boolean') {
    issues.push({ path: 'record_calls', message: 'record_calls must be a boolean.' });
  }
  const callerId = body['default_caller_id'];
  if (callerId !== null && (typeof callerId !== 'string' || callerId.trim().length === 0 || callerId.length > CALLER_ID_MAX)) {
    issues.push({ path: 'default_caller_id', message: 'default_caller_id must be a phone number or null.' });
  }
  if (body['agents_may_override_dnc'] !== undefined && typeof body['agents_may_override_dnc'] !== 'boolean') {
    issues.push({ path: 'agents_may_override_dnc', message: 'agents_may_override_dnc must be a boolean.' });
  }
  return issues;
}

/**
 * A stored row → the wire settings, dropping malformed JSONB elements rather than
 * failing the read: a catalog entry without a code, or a call field that is not the
 * shape the console and the field validator index into, is skipped. Mirrors
 * `resolveDisposition`'s defensive read of a campaign catalog.
 */
function toSettings(row: AgencySoftphoneSettingsRecord): AgencySoftphoneSettings {
  const catalog: AgencyDisposition[] = Array.isArray(row.disposition_catalog)
    ? row.disposition_catalog.filter((d): d is AgencyDisposition =>
      isRecord(d) && typeof d['code'] === 'string' && d['code'].length > 0 && typeof d['label'] === 'string')
    : [];
  const fields: AgencyCallField[] = Array.isArray(row.call_fields)
    ? row.call_fields.filter((f): f is AgencyCallField => callFieldIssues(f, '').length === 0)
    : [];
  return {
    disposition_catalog: catalog,
    call_fields: fields,
    analysis_profile_id: row.analysis_profile_id,
    record_calls: row.record_calls,
    default_caller_id: row.default_caller_id,
    // A row read before 0105 ran (never, once migrated) is the safe reading: supervisors only.
    agents_may_override_dnc: row.agents_may_override_dnc === true,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export class AgencySoftphoneSettingsRepository {
  /**
   * The account's settings, as the wire shape: the defaults
   * ({@link SOFTPHONE_SETTINGS_DEFAULTS}, `updated_at: null`) when it has no row.
   * `disposition_catalog: []` still means the built-in catalog; resolving it is the
   * reader's (bootstrap's `untagged.disposition_catalog`, the outcome path).
   */
  async get(tenantId: string, accountId: string): Promise<AgencySoftphoneSettings> {
    const { rows } = await getPool().query<AgencySoftphoneSettingsRecord>(
      'SELECT * FROM agency_softphone_settings WHERE tenant_id = $1 AND account_id = $2',
      [tenantId, accountId],
    );
    const row = rows[0];
    return row ? toSettings(row) : { ...SOFTPHONE_SETTINGS_DEFAULTS };
  }

  /**
   * Replace the account's settings wholesale (`PUT /settings`), creating the row on
   * the first write: one `INSERT … ON CONFLICT (tenant_id, account_id) DO UPDATE`,
   * so two first writes cannot race into a 23505. An absent `agents_may_override_dnc` keeps the
   * stored value (false on a new row), so a client that predates it never switches it (SEC1).
   *
   * @throws SoftphoneSettingsInvalidError when the body fails
   *   {@link validateSoftphoneSettings} — nothing is written. The API layer runs the
   *   validator first to answer `settings_invalid` with `details`; this is the
   *   backstop for any other writer.
   */
  async upsert(
    tenantId: string,
    accountId: string,
    settings: AgencySoftphoneSettingsUpdateRequest,
  ): Promise<AgencySoftphoneSettings> {
    const issues = validateSoftphoneSettings(settings);
    if (issues.length > 0) throw new SoftphoneSettingsInvalidError(issues);
    const { rows } = await getPool().query<AgencySoftphoneSettingsRecord>(
      `INSERT INTO agency_softphone_settings
         (tenant_id, account_id, disposition_catalog, call_fields,
          analysis_profile_id, record_calls, default_caller_id, agents_may_override_dnc)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, COALESCE($8::boolean, false))
       ON CONFLICT (tenant_id, account_id) DO UPDATE
         SET disposition_catalog = EXCLUDED.disposition_catalog,
             call_fields = EXCLUDED.call_fields,
             analysis_profile_id = EXCLUDED.analysis_profile_id,
             record_calls = EXCLUDED.record_calls,
             default_caller_id = EXCLUDED.default_caller_id,
             agents_may_override_dnc = COALESCE($8::boolean, agency_softphone_settings.agents_may_override_dnc)
       RETURNING *`,
      [
        tenantId, accountId,
        JSON.stringify(settings.disposition_catalog),
        JSON.stringify(settings.call_fields),
        settings.analysis_profile_id,
        settings.record_calls,
        settings.default_caller_id,
        settings.agents_may_override_dnc ?? null,
      ],
    );
    return toSettings(rows[0]!);
  }
}

export const agencySoftphoneSettingsRepository = new AgencySoftphoneSettingsRepository();
