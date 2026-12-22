import styles from './ErasureDncChoice.module.css';

const HINT_ID = 'erasure-dnc-choice-hint';

/**
 * The choice inside the "Erase this number" confirm of both UIs (docs/security.md SEC113): also
 * block the number for good, or delete the data only. Ticked by default: the caller opens every
 * confirm with it ticked.
 */
export function ErasureDncChoice({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <div className={styles.choice}>
      <label className={styles.label}>
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby={HINT_ID}
        />
        Also add this number to Do Not Call
      </label>
      <p id={HINT_ID} className={styles.hint} aria-live="polite">
        {checked
          ? 'The number will not be called again. This block cannot be removed later.'
          : 'Only the data is deleted. The number can be called again if it is uploaded in a future list, unless it is already on the Do Not Call list.'}
      </p>
    </div>
  );
}
