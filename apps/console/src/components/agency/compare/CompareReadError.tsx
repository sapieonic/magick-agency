import { compareErrors } from '../../../api/compare';
import type { ErrorFamily } from '../../../api/errorFamily';
import styles from './Compare.module.css';

/**
 * A Compare agents read that failed, in the console's words, with Try again when it can clear by
 * itself. Coaching (`docs/talking-style.md` §8.5) shows its own reads' failures through it too,
 * with its own family's words (`errors`).
 */
export function CompareReadError({
  error,
  onRetry,
  fallback,
  errors = compareErrors,
}: {
  error: unknown;
  onRetry: () => void;
  fallback: string;
  /** Whose words and retry rule: Compare's unless a page passes its own family. */
  errors?: ErrorFamily<string>;
}) {
  // Only a failure that can clear by itself is offered again (`isRetryable`); any other refusal
  // needs the reader to change something first.
  const canRetry = errors.isRetryable(error);
  return (
    <div className={`${styles.note} ${styles.errorBox}`} role="alert" data-testid="compare-error">
      <p className={styles.emptyNote}>{errors.message(error, fallback)}</p>
      {canRetry ? (
        <button type="button" className={styles.linkButton} onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
