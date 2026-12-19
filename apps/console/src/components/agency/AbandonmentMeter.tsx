import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  ABANDONMENT_CEILING_MAX_PCT,
  ABANDONMENT_SCALE_MAX_PCT,
  DEFAULT_ABANDONMENT_CEILING_PCT,
  editableScaleMaxPct,
  abandonmentScaleTicks,
  ceilingAfterKey,
  ceilingFromTrackFraction,
  ceilingLabelAlign,
  ceilingPctText,
  ceilingSliderBounds,
  ceilingValueText,
  meterPosition,
  rateAboveCeiling,
} from '../../utils/agency/abandonmentCeiling';
import { pct } from '../../utils/format/number';
import styles from './AbandonmentMeter.module.css';

/**
 * The abandonment meter: a track on a 0–10% scale, the ceiling drawn as a red
 * line across it, the region past the line tinted, and (optionally) the measured
 * rate as a fill.
 *
 * ── One component, two places ───────────────────────────────────────────────
 * The campaign builder and campaign settings draw it `editable`, and the line is
 * then the slider: the supervisor drags it, or focuses it and uses the keys. The
 * Insights Health panel draws it read-only with the rolling 24-hour rate as the
 * fill. Same scale, same line, same tint: the line the supervisor drags is the
 * line they later watch the rate approach, in the same spot. Only the read-only
 * meter's scale can grow (`scaleMaxPct`, from `insightsScaleMaxPct`), when the
 * ceiling or the rate is above 10%; the editable one stays on 0–10%, unless a super admin raised
 * the organisation's maximum (`editable.maxPct`, SEC19b), when it takes that in. Every number the
 * meter shows goes through `utils/agency/abandonmentCeiling.ts`, so drag, keys and
 * typed value round and clamp alike and are tested there, not through pointer
 * events.
 *
 * ── Why the tint ────────────────────────────────────────────────────────────
 * "Pauses past here" without a word of copy: the stretch of the scale where a
 * measured rate would pause the campaign is the stretch that is red. Moving the
 * line visibly grows or shrinks it, which is the thing the supervisor is choosing.
 *
 * ── One pointer ─────────────────────────────────────────────────────────────
 * A drag belongs to the pointer that started it. A second finger on the track,
 * or a pen while the mouse is down, neither moves the line nor ends the drag;
 * losing pointer capture (the browser took the gesture, the element went away)
 * ends it; and a mouse move with no button held is ignored, so a release the page
 * never heard (outside the window, without capture) cannot leave the line stuck
 * to the cursor.
 *
 * ── Accessibility ───────────────────────────────────────────────────────────
 * Editable, the line is a WAI-ARIA slider (`role="slider"`, value text from
 * `ceilingValueText`) and the drawn labels are hidden from assistive technology,
 * because the slider already says all of them. Read-only, the whole meter is
 * hidden: it is a picture of figures its caller states in text (the Insights KPI
 * names the rate and the ceiling), and a second reading of them is noise.
 */

interface AbandonmentMeterEditable {
  onChange: (next: number) => void;
  /** The slider's accessible name. */
  label: string;
  /** Ids for the slider's `aria-describedby` (the field's hint, its error). */
  describedBy?: string;
  /**
   * The organisation's maximum pause limit (SEC19b): the most the drag and the keys go to, and
   * the scale grows to take it in (`editableScaleMaxPct`). Absent: the platform's 10%.
   */
  maxPct?: number;
}

interface AbandonmentMeterProps {
  /** The ceiling, in percent. A non-finite value (a cleared field) draws no line. */
  ceilingPct: number;
  /** The measured rate, in percent, as a fill; red when above the ceiling (`rateAboveCeiling`). */
  ratePct?: number;
  /**
   * The right-hand end of the scale, read-only only (Insights passes
   * `insightsScaleMaxPct`). The editable meter is always on 0–10%: the drag maps
   * the track to that scale.
   */
  scaleMaxPct?: number;
  /** Present: the line is a slider. Absent: a picture. */
  editable?: AbandonmentMeterEditable;
  /**
   * `limit` (default): the line is where the campaign pauses, red, with the stretch past it tinted.
   * `target` (read-only): a goal the dialler steers to, drawn as a neutral marker with no tint, so
   * a rate over it does not read as about to pause; a rate over it is filled amber (`data-over`),
   * the brake's warning, never the limit's red.
   */
  tone?: 'limit' | 'target';
}

export function AbandonmentMeter({
  ceilingPct,
  ratePct,
  scaleMaxPct = ABANDONMENT_SCALE_MAX_PCT,
  editable,
  tone = 'limit',
}: AbandonmentMeterProps) {
  const target = tone === 'target' && !editable;
  const trackRef = useRef<HTMLSpanElement>(null);
  const sliderRef = useRef<HTMLSpanElement>(null);
  // The pointer that owns the drag, or `null`. The ref is what the handlers read
  // (a move can arrive before the render that the down caused); the state is only
  // for the no-transition styling.
  const activePointerRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const startDrag = (pointerId: number) => {
    activePointerRef.current = pointerId;
    setDragging(true);
  };
  const endDrag = () => {
    activePointerRef.current = null;
    setDragging(false);
  };
  /** True for an event from the pointer that owns the drag. */
  const isActive = (event: PointerEvent<HTMLSpanElement>) =>
    activePointerRef.current !== null && event.pointerId === activePointerRef.current;

  // The drag maps the track onto 0–10% (or the organisation's raised maximum, rounded up to a
  // multiple of 5), so an editable meter is never drawn on another scale.
  const maxPct = editable?.maxPct ?? ABANDONMENT_CEILING_MAX_PCT;
  const scaleMax = editable ? editableScaleMaxPct(maxPct) : scaleMaxPct;
  const set = Number.isFinite(ceilingPct);
  // A cleared field still needs somewhere for the slider to sit (it must stay
  // focusable to be set again by key), so it sits at the default, drawn muted.
  const position = meterPosition(set ? ceilingPct : DEFAULT_ABANDONMENT_CEILING_PCT, scaleMax);
  const ratePosition = ratePct !== undefined && Number.isFinite(ratePct) ? meterPosition(ratePct, scaleMax) : null;
  const over = ratePct !== undefined && set && rateAboveCeiling(ratePct, ceilingPct);
  const bounds = ceilingSliderBounds(ceilingPct, maxPct);

  /** The ceiling under the pointer, or `null` while the track has no width (not laid out). */
  function ceilingAt(clientX: number): number | null {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return ceilingFromTrackFraction((clientX - rect.left) / rect.width, maxPct);
  }

  function moveTo(clientX: number) {
    const next = ceilingAt(clientX);
    if (next !== null && !Object.is(next, ceilingPct)) editable?.onChange(next);
  }

  const handlers = editable
    ? {
        // Down anywhere on the track jumps the line to the pointer, as a native
        // range input does, and starts the drag. Capture keeps the moves coming
        // when the pointer leaves the track (optional: jsdom has no capture).
        // A down while another pointer is dragging is ignored: one drag at a time.
        onPointerDown: (event: PointerEvent<HTMLSpanElement>) => {
          if (event.pointerType === 'mouse' && event.button !== 0) return;
          if (activePointerRef.current !== null) return;
          event.preventDefault(); // no text selection, and the focus goes where we put it
          event.currentTarget.setPointerCapture?.(event.pointerId);
          sliderRef.current?.focus();
          startDrag(event.pointerId);
          moveTo(event.clientX);
        },
        onPointerMove: (event: PointerEvent<HTMLSpanElement>) => {
          if (!isActive(event)) return;
          // A mouse with no button held is not dragging, whatever we last heard.
          if (event.pointerType === 'mouse' && event.buttons === 0) return;
          moveTo(event.clientX);
        },
        onPointerUp: (event: PointerEvent<HTMLSpanElement>) => {
          if (!isActive(event)) return;
          event.currentTarget.releasePointerCapture?.(event.pointerId);
          endDrag();
        },
        onPointerCancel: (event: PointerEvent<HTMLSpanElement>) => {
          if (isActive(event)) endDrag();
        },
        // After an up the drag is already over, so this only ends one the browser
        // took away (a system gesture, capture released elsewhere).
        onLostPointerCapture: (event: PointerEvent<HTMLSpanElement>) => {
          if (isActive(event)) endDrag();
        },
      }
    : {};

  function onKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (!editable) return;
    const next = ceilingAfterKey(ceilingPct, event.key, maxPct);
    if (next === null) return;
    event.preventDefault(); // the arrows and Page keys would otherwise scroll the page
    if (!Object.is(next, ceilingPct)) editable.onChange(next);
  }

  // Editable, the line is the slider; read-only, the same span without its role.
  const sliderProps = editable
    ? {
        ref: sliderRef,
        'data-editable': 'true',
        role: 'slider',
        tabIndex: 0,
        'aria-label': editable.label,
        'aria-describedby': editable.describedBy,
        'aria-valuemin': bounds.min,
        'aria-valuemax': bounds.max,
        'aria-valuenow': set ? ceilingPct : undefined,
        'aria-valuetext': ceilingValueText(ceilingPct),
        'aria-orientation': 'horizontal' as const,
        onKeyDown,
      }
    : {};

  return (
    <span
      className={styles.meter}
      data-editable={editable ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-tone={target ? 'target' : undefined}
      aria-hidden={editable ? undefined : 'true'}
      data-testid="abandonment-meter"
    >
      <span className={styles.valueRow} aria-hidden="true">
        {set ? (
          <span
            className={styles.value}
            data-align={ceilingLabelAlign(position)}
            style={{ left: `${position}%` }}
            data-testid="abandonment-meter-value"
          >
            {ceilingPctText(ceilingPct)}
          </span>
        ) : null}
      </span>
      <span className={styles.hit} {...handlers}>
        <span ref={trackRef} className={styles.track}>
          {set && !target ? <span className={styles.beyond} style={{ left: `${position}%` }} aria-hidden="true" data-testid="abandonment-meter-beyond" /> : null}
          {ratePosition !== null ? (
            <span
              className={styles.fill}
              data-over={String(over)}
              style={{ width: `${ratePosition}%` }}
              aria-hidden="true"
              data-testid="abandonment-meter-rate"
            />
          ) : null}
          <span
            className={styles.line}
            data-unset={set ? undefined : 'true'}
            style={{ left: `${position}%` }}
            data-testid="abandonment-meter-ceiling"
            {...sliderProps}
          />
        </span>
      </span>
      <span className={styles.scale} aria-hidden="true" data-testid="abandonment-meter-scale">
        {abandonmentScaleTicks(scaleMax).map((tick) => (
          <span key={tick} className={styles.tick} style={{ left: `${meterPosition(tick, scaleMax)}%` }}>
            {pct(tick)}
          </span>
        ))}
      </span>
    </span>
  );
}
