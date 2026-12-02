import { useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useDialogFocus } from '@magick-agency/web-ui/hooks/useDialogFocus';
import styles from './Coaching.module.css';

/**
 * A side sheet from the right (`docs/talking-style.md` §8.3 "Why this?", §8.7 the plan): a modal
 * dialog with the shared focus handling (`useDialogFocus`: focus in, Tab kept inside, Escape
 * closes, focus restored), a title, an optional sub-line and a footer for its buttons.
 */
export function CoachingSheet({
  title,
  sub,
  onClose,
  footer,
  children,
  testId,
}: {
  title: string;
  sub?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus({ open: true, dialogRef: ref, onEscape: onClose });
  return (
    <div className={styles.sheetOverlay} onClick={onClose}>
      <div
        ref={ref}
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.sheetHead}>
          <div>
            <h2 className={styles.sheetTitle} id={titleId}>
              {title}
            </h2>
            {sub ? <p className={styles.sheetSub}>{sub}</p> : null}
          </div>
          <button type="button" className={styles.sheetClose} onClick={onClose} aria-label="Close">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        {children}
        {footer ? <div className={styles.sheetFoot}>{footer}</div> : null}
      </div>
    </div>
  );
}
