import { useEffect, useId, useRef } from 'react';
import styles from './ChoicePrompt.module.css';

export interface ChoicePromptProps {
  /** What the choice is about, in a sentence. */
  text: string;
  /** The button that makes the change (it changes both settings). */
  acceptLabel: string;
  /** The button that leaves both settings as they were. */
  declineLabel: string;
  /**
   * Each handler removes the prompt; the caller then puts the focus back on the control the choice
   * was about (the cards, contact assignment), so it is not lost to the page.
   */
  onAccept: () => void;
  onDecline: () => void;
  testId?: string;
}

/**
 * Two settings that cannot be combined, asked where it happens: a sentence and two buttons, and
 * nothing changes until one is pressed (docs/predictive.md PD4, §3). The first button takes the
 * focus when the prompt appears; the group is named by the sentence (`aria-labelledby`), so a
 * screen reader says it once, as the focus enters, not again as a live region. The prompt is
 * scrolled into view with room under it (`scroll-margin`), so on a phone the focused button is not
 * left under the sticky save bar.
 */
export function ChoicePrompt({ text, acceptLabel, declineLabel, onAccept, onDecline, testId }: ChoicePromptProps) {
  const textId = useId();
  const promptRef = useRef<HTMLDivElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    acceptRef.current?.focus({ preventScroll: true });
    promptRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <div ref={promptRef} className={styles.prompt} role="group" aria-labelledby={textId} data-testid={testId}>
      <p className={styles.text} id={textId}>{text}</p>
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
