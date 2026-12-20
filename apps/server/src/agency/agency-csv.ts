/**
 * CSV primitives shared by every agency export.
 *
 * A LEAF module — no I/O; its one import is the formula guard, itself a leaf. Shared by the activity-trail export
 * (`agency-activity.ts`), the attempts and roster exports (`agency-spine.ts`), the
 * customer-history export and the import's rejected- and skipped-rows downloads
 * (`agency-rejected-csv.ts`, whose files the import reads back: `unguardFormulaSigil`).
 *
 * ── Why extracted rather than copied ────────────────────────────────────────
 * `guardFormulaSigil` is a security control, not formatting. These files
 * predictably leave the organisation and are opened by someone outside it, and
 * a second copy of an injection guard is how one copy goes stale: the copy that
 * was not updated still looks like it is defending something. One definition,
 * one place to fix.
 */

/*
 * The formula guard and its inverse live in `@magick-agency/domain/csv-formula-guard`
 * (docs/security.md SEC66), so the console's browser-built CSVs run the same rule as these
 * exports. Re-exported here so every server caller keeps one import site.
 */
import { guardFormulaSigil } from '@magick-agency/domain/csv-formula-guard';

export { guardFormulaSigil, unguardFormulaSigil } from '@magick-agency/domain/csv-formula-guard';

/**
 * RFC 4180 quoting, plus the formula guard above.
 *
 * The comma-split hole that {@link sanitizePreambleValue} has to close by hand
 * does NOT exist here: a value containing a comma is quoted, so a parser reads
 * the whole thing back as one cell and there is no second, unguarded cell for a
 * sigil to land in. Quoting is what makes the single leading-position guard
 * sufficient — which is exactly why the preamble, being unquoted, cannot reuse
 * it unchanged.
 */
export function escapeCsvValue(value: string): string {
  if (value === '') return '';
  const guarded = guardFormulaSigil(value);
  if (/[",\r\n]/.test(guarded)) return `"${guarded.replace(/"/g, '""')}"`;
  return guarded;
}

/**
 * A number the writer may put in a cell as written, with no formula guard: what
 * {@link csvNumberCell} returns. A plain string cell is always guarded, so a value
 * reaches a file unguarded only by being built as one of these, from a `number`.
 */
export interface CsvNumberCell {
  readonly kind: 'number';
  readonly value: number;
}

/** One cell for {@link toCsvLine}: text (quoted and guarded) or a {@link CsvNumberCell}. */
export type CsvCell = string | CsvNumberCell;

/**
 * A number as a cell, written as `String(value)` and NOT through the formula guard, so a
 * negative number stays a number in a spreadsheet (`-0.4`, not `'-0.4`).
 *
 * Why it is safe to skip the guard here, and only here: a finite JavaScript number prints as
 * digits, at most one leading `-`, a `.` and an exponent (`1e+21`, `-5e-7`), and a cell that is
 * only that is a number to a spreadsheet, never a formula. The guard exists for text, and
 * text never gets here: the caller must hold a `number` (a JSON number from a stored result),
 * not a string that looks like one (`"-1+2"`, `"=1"`), which stays a guarded string cell.
 *
 * `NaN` and `±Infinity` (which JSON cannot carry, so a stored result never holds them) are
 * written as an empty cell, as "nothing" is: `NaN` in a file would read as text that is no value.
 */
export function csvNumberCell(value: number): CsvNumberCell {
  return { kind: 'number', value };
}

/** One cell as the file holds it: {@link escapeCsvValue} for text, a number as written. */
export function escapeCsvCell(cell: CsvCell): string {
  if (typeof cell === 'string') return escapeCsvValue(cell);
  return Number.isFinite(cell.value) ? String(cell.value) : '';
}

export function toCsvLine(values: readonly CsvCell[]): string {
  return `${values.map(escapeCsvCell).join(',')}\n`;
}

/**
 * Strips what a `#` comment line cannot survive, then applies the same
 * leading-character guard as {@link escapeCsvValue}.
 *
 * A preamble line is raw text ending at the next `\n` the writer emits, not a
 * quoted RFC-4180 field — there is no closing quote to contain an embedded
 * newline. A campaign named `"Q3\n=SUM(A1:A9),1000000"` would otherwise end
 * the current `#` line early and start a new, un-prefixed line of
 * attacker-chosen text: one forged preamble line, or — with a second
 * newline — a fabricated row ahead of the real header. CR/LF is therefore
 * stripped outright rather than escaped; there is no safe way to keep it.
 *
 * ── The formula guard is applied PER COMMA-DELIMITED FIELD, not once ────────
 * It needs its own justification at all, because a preamble line always starts
 * with `#` and a spreadsheet reading the WHOLE line as one cell is already
 * inert. But the line is not comma-quoted either, so a value containing a comma
 * splits into further, independently-classified cells when a spreadsheet parses
 * the row.
 *
 * `Q3, =SUM(A1:A9)` as a campaign name is the case, and it is the one a guard
 * tested against the START of the whole value silently misses: the value begins
 * with `Q`, so nothing is prefixed, the line is emitted as
 * `# Campaign: Q3, =SUM(A1:A9)`, and the second cell holds a live formula.
 * Guarding every field the split can produce is what actually closes it.
 *
 * Splitting rather than **forbidding** commas is deliberate: a campaign name is
 * the operator's own text and a compliance export that quietly mangled it would
 * be answering a chain-of-custody question with a different name than the one on
 * the screen. The comma stays; only the sigil behind it is neutralised.
 */
export function sanitizePreambleValue(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .split(',')
    .map(guardFormulaSigil)
    .join(',');
}

export function preambleLine(text: string): string {
  return `# ${text}\n`;
}
