import { AGENCY_AUTOMATION_LIMITS } from '@magick-agency/contracts/agency';

/** The roster column a `contact.*` value is read from: picked from the campaign's columns, else typed. */
export function ColumnField({ id, label, value, columns, onChange, invalid, describedBy, testId }: {
  id: string;
  /** Its accessible name; left out where a visible label names it by `id`. */
  label?: string;
  value: string;
  columns: readonly string[] | null;
  onChange: (column: string) => void;
  invalid: true | undefined;
  describedBy: string | undefined;
  testId: string;
}) {
  if (columns && columns.length > 0) {
    const listed = columns.includes(value) || value === '' ? columns : [...columns, value];
    return (
      <select id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} aria-describedby={describedBy} data-testid={testId}>
        <option value="">Choose a column</option>
        {listed.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
    );
  }
  return (
    <input
      id={id}
      type="text"
      aria-label={label}
      placeholder="The column’s name, as in the uploaded file"
      value={value}
      maxLength={AGENCY_AUTOMATION_LIMITS.text_chars}
      onChange={(e) => onChange(e.target.value)}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      data-testid={testId}
    />
  );
}
