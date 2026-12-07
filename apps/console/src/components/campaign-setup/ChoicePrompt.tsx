import { useEffect, useRef } from 'react';
import styles from './ChoicePrompt.module.css';

export interface ChoicePromptProps {
  /** What the choice is about, in a sentence. */
  text: string;
  /** The button that makes the change (it changes both settings). */
  acceptLabel: string;
  /** The button that leaves both settings as they were. */
  declineLabel: string;
  onAccept: () => void;
  onDecline: () => void;
  testId?: string;
}

/**
 * Two settings that cannot be combined, asked where it happens: a sentence and two buttons, and
 * nothing changes until one is pressed (docs/predictive.md PD4, §3). The first button takes the
 * focus when the prompt appears, so a keyboard user hears the sentence and is on the choice.
 */
export function ChoicePrompt({ text, acceptLabel, declineLabel, onAccept, onDecline, testId }: ChoicePromptProps) {
  const acceptRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    acceptRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className={styles.prompt} role="group" aria-label={text} data-testid={testId}>
      <p className={styles.text} role="status">{text}</p>
      <div className={styles.buttons}>
        <button type="button" className="btn btn-primary" ref={acceptRef} onClick={onAccept} data-testid={testId ? `${testId}-accept` : undefined}>
          {acceptLabel}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onDecline} data-testid={testId ? `${testId}-decline` : undefined}>
          {declineLabel}
        </button>
      </div>
    </div>
  );
}
