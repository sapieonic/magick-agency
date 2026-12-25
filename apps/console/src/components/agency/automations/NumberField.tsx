import { useState } from 'react';

/** The number `text` reads as, or undefined: whole numbers from 0, or with `decimals` any plain one. */
function read(text: string, decimals: boolean): number | undefined {
  const plain = text.trim();
  return (decimals ? /^\d+(\.\d+)?$/ : /^\d+$/).test(plain) ? Number(plain) : undefined;
}

/**
 * A number typed as text: the owner gets the number, or undefined while the box does not read as
 * one, and what was typed stays in the box either way.
 */
export function NumberField({ value, onChange, decimals = false, id, label, invalid, describedBy, testId }: {
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  decimals?: boolean;
  id?: string;
  /** Its accessible name; left out where a visible label names it by `id`. */
  label?: string;
  invalid: true | undefined;
  describedBy: string | undefined;
  testId: string;
}) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  // Changed from outside (another rule in its place, a page's Discard): show that.
  const shown = read(text, decimals) === value ? text : value === undefined ? '' : String(value);
  return (
    <input
      id={id}
      type="text"
      inputMode={decimals ? 'decimal' : 'numeric'}
      aria-label={label}
      value={shown}
      onChange={(e) => {
        setText(e.target.value);
        onChange(read(e.target.value, decimals));
      }}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      data-testid={testId}
    />
  );
}
