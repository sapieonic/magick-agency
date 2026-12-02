import { useEffect, useId, useRef, useState } from 'react';
import type { StyleMomentVerdict, TalkingStyleModelFacetKey } from '@magick-agency/contracts/api/agency/coaching';
import { sendStyleFeedback } from '../../../api/coaching';
import { FEEDBACK, FEEDBACK_CHOICES, FEEDBACK_GIVEN } from '../../../utils/coaching/copy';
import styles from './Coaching.module.css';

/**
 * **Right** and **Not right?** on one cited line (`docs/talking-style.md` TS24, §8.6): Right sends
 * `looks_right` at once; Not right? opens a small popover, "What is wrong? ○ This did happen ○ This
 * did not happen ○ Wrong line", and Send. One answer per call, facet and supervisor (a second
 * replaces the first), so what the supervisor said last is shown beside the buttons.
 *
 * The popover is a non-modal group: focus moves into it, Escape closes it and focus returns to Not
 * right?.
 */
export interface StyleFeedbackProps {
  callId: string;
  facet: TalkingStyleModelFacetKey;
  turnIndex: number;
  tenantId: string;
  accountId: string;
  /** The supervisor's earlier answer on this line, if any. */
  given?: StyleMomentVerdict | null;
  /** What the line is, for the buttons' labels: "Right person checked". */
  label: string;
}

export function StyleFeedback({ callId, facet, turnIndex, tenantId, accountId, given = null, label }: StyleFeedbackProps) {
  const [answer, setAnswer] = useState<StyleMomentVerdict | null>(given);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<Exclude<StyleMomentVerdict, 'looks_right'> | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const name = useId();

  useEffect(() => setAnswer(given), [given]);
  useEffect(() => {
    if (open) popRef.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [open]);

  const send = async (verdict: StyleMomentVerdict) => {
    setBusy(true);
    setFailed(false);
    try {
      await sendStyleFeedback(callId, { facet, turn_index: turnIndex, verdict }, tenantId, accountId);
      setAnswer(verdict);
      setOpen(false);
      setChoice(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    setOpen(false);
    setChoice(null);
    triggerRef.current?.focus();
  };

  return (
    <span className={styles.feedback} data-testid="style-feedback">
      {answer ? (
        <span className={styles.feedbackGiven} role="status">
          {FEEDBACK_GIVEN[answer]}
        </span>
      ) : null}
      <button
        type="button"
        className={styles.feedbackButton}
        aria-pressed={answer === 'looks_right'}
        aria-label={`${FEEDBACK.right}: ${label}`}
        disabled={busy}
        onClick={() => void send('looks_right')}
        data-testid="style-feedback-right"
      >
        {FEEDBACK.right}
      </button>
      <button
        ref={triggerRef}
        type="button"
        className={styles.feedbackButton}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={`${FEEDBACK.notRight} ${label}`}
        disabled={busy}
        onClick={() => setOpen((o) => !o)}
        data-testid="style-feedback-not-right"
      >
        {FEEDBACK.notRight}
      </button>
      {open ? (
        <div
          ref={popRef}
          className={styles.popover}
          role="group"
          aria-label={FEEDBACK.question}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
          }}
          data-testid="style-feedback-popover"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (choice) void send(choice);
            }}
          >
            <fieldset>
              <legend>{FEEDBACK.question}</legend>
              {FEEDBACK_CHOICES.map((c) => (
                <label key={c.verdict}>
                  <input type="radio" name={name} value={c.verdict} checked={choice === c.verdict} onChange={() => setChoice(c.verdict)} />
                  {` ${c.label}`}
                </label>
              ))}
            </fieldset>
            {failed ? (
              <p className={styles.fieldError} role="alert">
                {FEEDBACK.failed}
              </p>
            ) : null}
            <div className={styles.popoverActions}>
              <button type="button" className="btn-secondary" onClick={close}>
                {FEEDBACK.cancel}
              </button>
              <button type="submit" className="btn-primary" disabled={!choice || busy} data-testid="style-feedback-send">
                {FEEDBACK.send}
              </button>
            </div>
          </form>
        </div>
      ) : null}
      {failed && !open ? (
        <span className={styles.fieldError} role="alert">
          {FEEDBACK.failed}
        </span>
      ) : null}
    </span>
  );
}
