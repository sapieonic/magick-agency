/**
 * The spreadsheet-formula guard for one CSV cell, and its inverse (docs/security.md SEC66).
 *
 * A LEAF module: no imports, no I/O. One definition for every CSV this product writes: the
 * server's exports (`apps/server/src/agency/agency-csv.ts` re-exports both functions) and the
 * files the console builds in the browser (the Insights tables' "Download CSV",
 * `apps/console/src/utils/agency/insights/csv.ts`).
 *
 * ── Why one shared rule and not a copy per side ─────────────────────────────
 * This is a security control, not formatting. These files leave the organisation and are opened
 * by someone outside it, and a second copy of an injection guard is how one copy goes stale: the
 * copy that was not updated still looks like it is defending something.
 */

/** The characters that make a spreadsheet treat a cell as a formula. */
const FORMULA_SIGIL = /^[=+\-@\t\r]/;

/**
 * The spreadsheet-formula guard, applied to ONE cell's worth of text.
 *
 * A leading `=`, `+`, `-`, `@`, tab or CR makes Excel/Sheets treat the cell as a
 * formula on open. These exports carry tenant-controlled text — display names
 * (an agent's name comes from their own sign-in profile), emails, agent-typed notes,
 * uploaded CSV column values as-is — and they are compliance artifacts opened outside
 * the organisation. Prefixing an apostrophe is the standard neutralisation: it is not
 * shown as data by any spreadsheet and round-trips through a CSV parser as a literal
 * character, so the value stays legible either way.
 *
 * ── Leading spaces are tested through, and that is not pedantry ─────────────
 * The sigil is looked for after any leading SPACES, because a spreadsheet
 * classifies the cell after trimming them — Google Sheets and LibreOffice both
 * do, and `Q3, =SUM(A1:A9)` (the comma-and-space spelling a human actually
 * types) is the realistic hostile value, not `Q3,=SUM(...)`. A guard that only
 * looked at character zero would pass it straight through. The apostrophe is
 * still prefixed at position zero, ahead of the spaces, because that is the
 * position at which a spreadsheet reads it as the text marker.
 */
export function guardFormulaSigil(cell: string): string {
  return FORMULA_SIGIL.test(cell.replace(/^ +/, '')) ? `'${cell}` : cell;
}

/** A cell {@link guardFormulaSigil} prefixed: an apostrophe ahead of a sigil (spaces allowed between). */
const GUARDED_SIGIL = /^'(?= *[=+\-@\t\r])/;

/**
 * The inverse of {@link guardFormulaSigil}, for a file coming back IN: the roster import
 * reads a cell an export of ours guarded (a rejected or skipped row fixed in a spreadsheet
 * and uploaded again, `'+919876543210`) as the value it was. Only the apostrophe the guard
 * would have added is removed, so any other text is read unchanged.
 */
export function unguardFormulaSigil(cell: string): string {
  return GUARDED_SIGIL.test(cell) ? cell.slice(1) : cell;
}
