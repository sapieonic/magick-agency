/**
 * ─── AUTOMATIC OUTCOMES FOR UNANSWERED CALLS — THE SHARED RULES (OD2, OD3) ──
 *
 * A LEAF module, read by the server (the write-time validator and the dialer's stamp) and
 * the console (the campaign builder's editor and its validation), so the rule an operator
 * is shown and the rule the server enforces are one definition. Imports nothing beyond the
 * contracts' outcome list. Decisions OD1–OD8 (`docs/decisions.md`).
 */
import {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  type AgencyAutoDispositionOutcome,
} from '@magick-agency/contracts/agency';

const MAPPABLE: ReadonlySet<string> = new Set(AGENCY_AUTO_DISPOSITION_OUTCOMES);

/** Is `value` an outcome a campaign may map (OD2)? */
export function isAutoDispositionOutcome(value: string): value is AgencyAutoDispositionOutcome {
  return MAPPABLE.has(value);
}

/** Why a code cannot be an automatic outcome, or null when it can. */
export type AutoDispositionRefusal = 'missing' | 'suppress' | 'terminal' | 'promise';

/**
 * Whether `code` may be an automatic outcome against `catalog` (OD3): it must name an
 * entry of the catalog (the FIRST with that code, as every catalog lookup reads it) that
 * neither `suppress`es nor is `terminal`. Those two claim a consequence an automatic
 * outcome never has: it is a label only, and the retry policy decides what happens to the
 * contact. Shape-safe on an untrusted catalog (a stored row, a request body).
 *
 * Nor one that asks for a promise to pay (`requires_promise`, PT11): nobody spoke to the
 * customer on an unanswered call, so the label "Promised to pay" would be a record of a
 * promise that was never made, with no date to show for it.
 */
export function autoDispositionRefusal(catalog: unknown, code: string): AutoDispositionRefusal | null {
  const entry = catalogEntryOf(catalog, code);
  if (!entry) return 'missing';
  if (entry.suppress === true) return 'suppress';
  if (entry.terminal === true) return 'terminal';
  if (entry.requires_promise === true) return 'promise';
  return null;
}

/** The FIRST entry of `catalog` (untrusted) with `code`, as every catalog lookup reads it, or null. */
function catalogEntryOf(
  catalog: unknown,
  code: string,
): { suppress?: unknown; terminal?: unknown; requires_promise?: unknown } | null {
  const entries: unknown[] = Array.isArray(catalog) ? catalog : [];
  const entry = entries.find(
    (e): e is { suppress?: unknown; terminal?: unknown; requires_promise?: unknown } =>
      !!e && typeof e === 'object' && (e as { code?: unknown }).code === code,
  );
  return entry ?? null;
}

/**
 * Whether the outcome `code` suppresses the contact in `catalog` (its first entry with that code
 * carries `suppress: true`), read as {@link autoDispositionRefusal} reads it. The automation runs'
 * safety check (docs/integrations.md MV51): a customer whose call ended on a suppress outcome
 * ("Do not call") is never sent a message for it. Null or an unknown code: false.
 */
export function outcomeSuppresses(catalog: unknown, code: string | null): boolean {
  if (code === null) return false;
  return catalogEntryOf(catalog, code)?.suppress === true;
}

/**
 * The label of the outcome `code` in `catalog` (its first entry with that code), trimmed, or null
 * for no code, a code the catalog lacks, or an entry with no label: the automation rules'
 * `disposition_label` fact (docs/integrations.md MV64).
 */
export function outcomeLabel(catalog: unknown, code: string | null): string | null {
  if (code === null) return null;
  const label = (catalogEntryOf(catalog, code) as { label?: unknown } | null)?.label;
  return typeof label === 'string' && label.trim() !== '' ? label.trim() : null;
}
