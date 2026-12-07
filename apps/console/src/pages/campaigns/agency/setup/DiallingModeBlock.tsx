import { useEffect, useId, useState, type ReactNode } from 'react';
import type { AgencyAssignmentMode } from '@magick-agency/contracts/agency';
import {
  AGENCY_PREDICTIVE_CEILING_MAX,
  AGENCY_PREDICTIVE_CEILING_MIN,
  AGENCY_PREDICTIVE_MIN_AGENTS_MAX,
  AGENCY_PREDICTIVE_MIN_AGENTS_MIN,
} from '@magick-agency/contracts/agency';
import { AdvancedFold, ChoiceCardGroup, ChoicePrompt, SetupCard, SetupSection, SwitchRow } from '../../../../components/campaign-setup';
import {
  DIALLING_CONFLICT_COPY,
  DIALLING_FIELDS,
  DIALLING_MODE_CARDS,
  PREDICTIVE_UNAVAILABLE_COPY,
  assignsToAgents,
  isPredictiveFoldField,
  teamSizeNote,
  type DiallingConfigState,
  type PredictiveUnavailableReason,
} from '../../../../utils/agency/dialling';
import type { ConfigFieldErrors } from '../configFieldErrors';
import styles from './DiallingModeBlock.module.css';

export interface DiallingModeBlockProps {
  dialling: DiallingConfigState;
  onChange: (next: DiallingConfigState) => void;
  /** The campaign's contact assignment now: Predictive needs a shared list (PD4). */
  assignmentMode: AgencyAssignmentMode;
  /** "Use a shared list": Predictive and the shared list together, in one change. */
  onUseSharedList: () => void;
  /** The campaign's pause limit (`abandonment_ceiling_pct`), shown beside the target. */
  pauseLimitPct: number;
  /** Agents ticked to call: the team-size fact (PD9). `null` where there are none to count (a template). */
  ticked: number | null;
  /** Why Predictive cannot be chosen, or null. */
  unavailable: PredictiveUnavailableReason | null;
  /** The carrier declares answering-machine detection (PD6): the switch is shown only then. */
  machineDetection: boolean;
  /** The mode cannot change now (not a draft nor paused): the one line saying why, else null. */
  lockedLine: string | null;
  /** Live findings and the server's answer, keyed by body path. */
  errors: ConfigFieldErrors;
  /**
   * The message picker (`AbandonClipPicker`), first in the fold, given the finding on the message
   * (`abandon_announcement_id`) to show and name. Left out where no clip is held (a template).
   */
  clip?: (finding: string | null) => ReactNode;
  readOnly?: boolean;
  /** Where the section's value came from (a template's chip and Reset, CS18). */
  badge?: ReactNode;
  /** The card's element id (Settings' `…/settings#dialling-mode`). */
  id?: string;
  /** Rendered as a card (the steps) or bare (the template editor's section card frames it). */
  framed?: boolean;
  /** Open the predictive settings whatever is in them (a link to the clip). */
  forceFoldOpen?: boolean;
}

/** A number box that keeps what is typed (`3.` stays `3.`); `NaN` while empty, so the finding names it. */
function NumberBox({
  label,
  value,
  onChange,
  min,
  max,
  step,
  unit,
  describedBy,
  invalid,
  disabled,
  testId,
}: {
  label: string;
  value: number;
  onChange: (next: number) => void;
  min: number;
  max: number;
  step: number;
  unit?: string;
  describedBy?: string;
  invalid: boolean;
  disabled: boolean;
  testId: string;
}) {
  const id = useId();
  const textOf = (n: number) => (Number.isFinite(n) ? String(n) : '');
  const valueOf = (text: string) => (text.trim() === '' ? Number.NaN : Number(text));
  const [draft, setDraft] = useState(() => textOf(value));
  const [seen, setSeen] = useState(value);
  if (!Object.is(seen, value)) {
    setSeen(value);
    if (!Object.is(valueOf(draft), value)) setDraft(textOf(value));
  }
  return (
    <div className={styles.numberRow}>
      <label className={styles.fieldLabel} htmlFor={id}>{label}</label>
      <span className={styles.numberControl}>
        <input
          id={id}
          className={styles.numberInput}
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          step={step}
          value={draft}
          disabled={disabled}
          aria-describedby={describedBy}
          aria-invalid={invalid ? true : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            onChange(valueOf(event.target.value));
          }}
          data-testid={testId}
        />
        {unit ? <span className={styles.unit}>{unit}</span> : null}
      </span>
    </div>
  );
}

/**
 * How the campaign dials (docs/predictive.md §3, CS27–): two cards, Power and Predictive, one
 * sentence each; Predictive disabled with its reason in one line where it cannot be chosen; the
 * shared-list conflict (PD4) asked where it happens, nothing changed until a pick; the team-size
 * fact (PD9); and, under the Predictive card, its settings (§5), the message for when no agent is
 * free first. Controlled: the step owns the config. Shown only where `agency_predictive_enabled`
 * is on (the step leaves it out otherwise).
 */
export function DiallingModeBlock({
  dialling,
  onChange,
  assignmentMode,
  onUseSharedList,
  pauseLimitPct,
  ticked,
  unavailable,
  machineDetection,
  lockedLine,
  errors,
  clip,
  readOnly = false,
  badge,
  id,
  framed = true,
  forceFoldOpen = false,
}: DiallingModeBlockProps) {
  const uid = useId();
  const reasonId = `${uid}-reason`;
  const lockedId = `${uid}-locked`;
  const pauseId = `${uid}-pause`;
  const [conflict, setConflict] = useState(false);
  const predictive = dialling.mode === 'predictive';
  const locked = lockedLine !== null;
  const set = (patch: Partial<DiallingConfigState>) => onChange({ ...dialling, ...patch });

  /* The fold: open while a finding is inside it, once chosen here, or when asked; else as the supervisor leaves it. */
  const [ownOpen, setOwnOpen] = useState(false);
  const foldFinding = DIALLING_FIELDS.some((field) => isPredictiveFoldField(field) && errors.message(field) !== null);
  useEffect(() => {
    if (forceFoldOpen) setOwnOpen(true);
  }, [forceFoldOpen]);
  const foldOpen = ownOpen || foldFinding || forceFoldOpen;

  // A conflict left open when the mode moves another way (a template fill, Discard) no longer applies.
  useEffect(() => {
    if (predictive) setConflict(false);
  }, [predictive]);

  function choose(mode: DiallingConfigState['mode']) {
    // The group is disabled then; a choice that reaches here all the same changes nothing.
    if (mode === dialling.mode || locked || readOnly) return;
    if (mode === 'predictive' && unavailable !== null) return;
    if (mode === 'predictive' && assignsToAgents(assignmentMode)) {
      // PD4: neither setting changes until the supervisor picks.
      setConflict(true);
      return;
    }
    setConflict(false);
    if (mode === 'predictive') setOwnOpen(true);
    set({ mode });
  }

  const options = DIALLING_MODE_CARDS.map((card) => ({
    value: card.value,
    title: card.title,
    description: card.description,
    ...(card.value === 'predictive' && unavailable !== null
      ? { disabled: true, disabledReason: PREDICTIVE_UNAVAILABLE_COPY[unavailable] }
      : {}),
  }));
  const team = predictive && ticked !== null ? teamSizeNote(ticked, dialling.minAgents) : null;
  const copy = DIALLING_CONFLICT_COPY.needs_shared_list;

  const body = (
    <div className={styles.block}>
      <ChoiceCardGroup
        legend="How to dial"
        hideLegend
        options={options}
        value={dialling.mode}
        onChange={choose}
        columns={2}
        disabled={readOnly || locked}
        describedBy={[locked ? lockedId : null, errors.describedBy('dialling_mode')].filter(Boolean).join(' ') || undefined}
        testId="dialling-mode-cards"
      />
      {lockedLine !== null ? (
        <p className={styles.hint} id={lockedId} data-testid="dialling-mode-locked">{lockedLine}</p>
      ) : null}
      {/* A predictive campaign that cannot dial predictively now keeps its mode and dials 1:1 (PD10): said, not hidden. */}
      {predictive && unavailable !== null ? (
        <p className={styles.hint} id={reasonId} data-testid="dialling-mode-one-to-one">
          {`${PREDICTIVE_UNAVAILABLE_COPY[unavailable]} Until that changes, this campaign dials 1:1.`}
        </p>
      ) : null}
      {errors.render('dialling_mode')}
      {conflict ? (
        <ChoicePrompt
          text={copy.text}
          acceptLabel={copy.accept}
          declineLabel={copy.decline}
          onAccept={() => {
            setConflict(false);
            setOwnOpen(true);
            onUseSharedList();
          }}
          onDecline={() => setConflict(false)}
          testId="dialling-conflict"
        />
      ) : null}
      {team ? <p className={styles.fact} data-testid="dialling-team-size">{team}</p> : null}
      {predictive ? (
        <AdvancedFold summary="Predictive settings" open={foldOpen} onToggle={setOwnOpen} testId="predictive-settings">
          <div className={styles.fold}>
            <SetupSection title="When no agent is free" headingLevel={4} testId="no-agent-action">
              <p className={styles.actionLine} data-testid="no-agent-action-line">Play a recorded message, then end the call.</p>
              {clip ? clip(errors.message('abandon_announcement_id')) : errors.render('abandon_announcement_id')}
              {errors.render('no_agent_action')}
            </SetupSection>
            <div className={styles.numbers}>
              <div>
                <NumberBox
                  label="Most calls per free agent"
                  value={dialling.ceiling}
                  onChange={(ceiling) => set({ ceiling })}
                  min={AGENCY_PREDICTIVE_CEILING_MIN}
                  max={AGENCY_PREDICTIVE_CEILING_MAX}
                  step={0.1}
                  describedBy={errors.describedBy('predictive_ceiling')}
                  invalid={errors.message('predictive_ceiling') !== null}
                  disabled={readOnly}
                  testId="predictive-ceiling"
                />
                <p className={styles.hint}>{`From ${AGENCY_PREDICTIVE_CEILING_MIN.toFixed(1)} to ${AGENCY_PREDICTIVE_CEILING_MAX.toFixed(1)}. The dialler never rings more than this.`}</p>
                {errors.render('predictive_ceiling')}
              </div>
              <div>
                <NumberBox
                  label="Target abandoned rate"
                  value={dialling.targetPct}
                  onChange={(targetPct) => set({ targetPct })}
                  min={0.1}
                  max={100}
                  step={0.1}
                  unit="%"
                  describedBy={[pauseId, errors.describedBy('predictive_target_abandoned_pct')].filter(Boolean).join(' ')}
                  invalid={errors.message('predictive_target_abandoned_pct') !== null}
                  disabled={readOnly}
                  testId="predictive-target"
                />
                <p className={styles.hint} id={pauseId} data-testid="predictive-pause-limit">
                  {Number.isFinite(pauseLimitPct)
                    ? `The campaign pauses above ${pauseLimitPct}% (the pause limit), so keep the target below it.`
                    : 'Keep it below the pause limit.'}
                </p>
                {errors.render('predictive_target_abandoned_pct')}
              </div>
              <div>
                <NumberBox
                  label="Fewest agents"
                  value={dialling.minAgents}
                  onChange={(minAgents) => set({ minAgents })}
                  min={AGENCY_PREDICTIVE_MIN_AGENTS_MIN}
                  max={AGENCY_PREDICTIVE_MIN_AGENTS_MAX}
                  step={1}
                  describedBy={errors.describedBy('predictive_min_agents')}
                  invalid={errors.message('predictive_min_agents') !== null}
                  disabled={readOnly}
                  testId="predictive-min-agents"
                />
                <p className={styles.hint}>With fewer agents working than this, the campaign dials 1:1.</p>
                {errors.render('predictive_min_agents')}
              </div>
            </div>
            {machineDetection ? (
              <SwitchRow
                label="Check for answering machines"
                hint="A call answered by a machine is ended and tried again later. It is never put through to an agent."
                checked={dialling.machineDetection}
                onChange={(machineDetection) => set({ machineDetection })}
                disabled={readOnly}
                testId="machine-detection"
              />
            ) : null}
            {errors.render('machine_detection')}
          </div>
        </AdvancedFold>
      ) : null}
    </div>
  );

  if (!framed) return body;
  return (
    <SetupCard title="How to dial" actions={badge} id={id} testId="dialling-mode">
      {body}
    </SetupCard>
  );
}
