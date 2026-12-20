import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useDiallingLimits } from '../../../../contexts/DiallingLimitsContext';
import type { AgencyPhoneDisplay } from '@magick-agency/contracts/agency';
import { AdvancedFold, SetupCard, SetupColumns, SetupSection } from '../../../../components/campaign-setup';
import { validateConfig, type CampaignConfigState } from '../../../../utils/agencyCampaignConfigForm';
import { dailyTargetError } from '../../../../utils/agency/stationSettings';
import { hasAdvancedFinding, pickedLine, staffingHint } from '../../../../utils/campaignSetup/agentsTiming';
import type { StaffingAgent } from '../../../../hooks/useCampaignStaffing';
import { useConfigFieldErrors } from '../configFieldErrors';
import { RetryPolicyTable } from '../RetryPolicyTable';
import { AbandonmentCeilingFields } from '../AbandonmentCeilingFields';
import { AbandonmentGraceField } from '../AbandonmentGraceField';
import { WrapupFields } from '../WrapupFields';
import { OutcomeDispositionMap } from '../OutcomeDispositionMap';
import { AssignmentFields } from '../AssignmentFields';
import { InboundStickyField } from '../InboundStickyField';
import { AgentPicker } from './AgentPicker';
import { DiallingModeBlock } from './DiallingModeBlock';
import { ChoicePrompt } from '../../../../components/campaign-setup';
import {
  DIALLING_CONFLICT_COPY,
  abandonClipPlacement,
  toPower,
  type AbandonClipPlacement,
  type PredictiveUnavailableReason,
} from '../../../../utils/agency/dialling';
import type { AgencyAssignmentMode } from '@magick-agency/contracts/agency';
import { CallingHoursBlock } from './CallingHoursBlock';
import { UnansweredRuleBlock } from './UnansweredRuleBlock';
import { AgentScreenRows, RecordingRows, WrapupRow, type AgentScreenPatch, type RecordingControls } from './AgentScreenRows';
import type { SetupSectionSources } from './sectionSources';
import { FieldError } from '../../../../components/common/FieldError';
import { automationEditorShown, useAutomationEditorContext } from '../../../../components/agency/automations/AutomationEditorContext';
import { CampaignAutomationRules, CampaignAutomationSummaries } from '../../../../components/agency/automations/CampaignAutomationRules';
import { isCampaignRulePath } from '../../../../utils/integrations/automationRuleForm';
import styles from './AgentsTimingStep.module.css';

export { readyLine } from '../../../../utils/campaignSetup/agentsTiming';

/**
 * Step 4, "Agents & timing" ("Who calls, and when"): CS10–CS14.
 *
 * Left, who will call (CS10): the account's people as tick cards, and a line saying how
 * customers reach them under the campaign's assignment mode. Right, when to call (CS11: hour
 * presets or Custom, day pills), the one "doesn't pick up" rule (CS12) and the agent screen's
 * switches (wrap-up time, recording and the call summary behind their capabilities, the phone
 * number and the daily target; CS14: only what exists). Below, the Advanced fold (CS13), which
 * opens by itself while a finding is inside it.
 *
 * Controlled: the page owns the config, the ticks, the recording state and the save. Findings
 * are the form's own (`validateConfig`, and the daily target's) shown quietly as they happen,
 * with the server's `fieldErrors` from the last save winning, as `CampaignBehaviourSection` does.
 */
export interface AgentsTimingStepProps {
  config: CampaignConfigState;
  onChange: (next: CampaignConfigState) => void;
  /** The server's `details` from the last save, keyed by body path. */
  fieldErrors: Record<string, string>;
  /** New campaign or Settings: only the wording of a failed profile list differs. */
  mode: 'create' | 'edit';
  /** The ticks; `agents`, `loading`, `error`, `onRetry` and `invitePath` from `useCampaignStaffing`. */
  staffing: {
    agents: readonly StaffingAgent[];
    selected: readonly string[];
    onChange: (ids: string[]) => void;
    loading: boolean;
    error: string | null;
    onRetry?: () => void;
    invitePath?: string | null;
  };
  /** The recording state and the account's gates (`RecordingRows`). */
  recording: RecordingControls;
  /**
   * The daily target, how the customer's number is shown and the call tones (`AgentScreenRows`,
   * from the page's station form). Left out, none of these rows shows.
   */
  agentScreen?: {
    dailyTarget: string;
    phoneDisplay: AgencyPhoneDisplay;
    callTones: boolean;
    onChange: (patch: AgentScreenPatch) => void;
  };
  /** The break limits editor (`BreakLimitsEditor`), rendered last in Advanced when given. */
  breakLimits?: ReactNode;
  /** The `agency_contact_assignment_enabled` flag is on (as `CampaignBehaviourSection` takes it). */
  assignment?: { modeLocked: boolean };
  /**
   * How the campaign dials (docs/predictive.md §3): given where `agency_predictive_enabled` is on,
   * and with it off on a campaign stored as predictive with `unavailable: 'flag_off'` (CS45: the cards
   * only, to switch to Power; nothing about it is checked and the message stays in Advanced); left
   * out, no card is shown and nothing about it is checked. `unavailable`: why Predictive
   * cannot be chosen; `machineDetection`: the carrier declares the answering-machine check;
   * `lockedLine`: why the mode cannot change now (not a draft nor paused), else null;
   * `carrierChanged`: the carrier account was chosen in this edit (New campaign: always), so a
   * predictive save on a carrier that cannot would be refused; `clipSet`: whether the campaign has
   * a message (null when it cannot be told; left out, the form's `abandonClipId` says), a
   * predictive campaign without one being a finding here.
   */
  dialling?: {
    unavailable: PredictiveUnavailableReason | null;
    carrierChanged?: boolean;
    machineDetection: boolean;
    lockedLine: string | null;
    clipSet?: boolean | null;
    forceFoldOpen?: boolean;
  };
  /**
   * The campaign's message (`AbandonClipField`), given the finding on it, shown for every campaign
   * (CS39): first in the predictive settings while How to dial shows Predictive, otherwise in
   * Advanced beside the abandonment limit (the flag on or off). Its element id is
   * `anchors.abandonClip` in either place.
   */
  abandonClip?: (finding: string | null, placement: AbandonClipPlacement) => ReactNode;
  /** The `agency_inbound_enabled` flag is on: "Put callers through to their agent". */
  inbound?: boolean;
  /**
   * The automatic outcomes for unanswered calls (`OutcomeDispositionMap`) in Advanced, as CS13
   * lists them. On by default; `false` when another step shows them.
   */
  unansweredOutcomes?: boolean;
  /**
   * Open the Advanced fold whatever is in it (e.g. a break-limit finding the page holds, or a link
   * to a setting inside it). Held open while true; once opened this way it stays open, as a fold
   * the supervisor opened does, until they close it.
   */
  forceAdvancedOpen?: boolean;
  /**
   * Element ids for links into the step (Settings' `…/settings#<id>`): When to call, the Agent
   * screen switches, and under Advanced the retry rules (the table and the abandonment limit) and
   * the agents' rules (contact assignment, inbound callers and the break limits).
   */
  anchors?: { whenToCall?: string; agentScreen?: string; retries?: string; agentRules?: string; dialling?: string; abandonClip?: string };
  /** The viewer cannot write campaigns: every control is locked. */
  readOnly?: boolean;
  /**
   * Shown at the heading of the block that edits each section (New campaign's template sources,
   * CS18): `hours` on When to call; `retries` on the "doesn't pick up" rule and the retry table;
   * `wrapup` on the wrap-up row; `recording` on the record and call summary rows; `agent_screen`
   * on the number display and daily target rows; and under Advanced `safety`, `assignment`,
   * `inbound` and `breaks` on their blocks.
   */
  sectionSources?: SetupSectionSources;
  /** Injectable for tests; the custom window's echo is clock-derived. */
  now?: Date;
}

const ADVANCED_SUMMARY = 'Advanced settings (most campaigns don’t need these)';

export function AgentsTimingStep({
  config,
  onChange,
  fieldErrors,
  mode,
  staffing,
  recording,
  agentScreen,
  breakLimits,
  assignment,
  dialling,
  abandonClip,
  inbound = false,
  unansweredOutcomes = true,
  forceAdvancedOpen = false,
  anchors,
  readOnly = false,
  now,
  sectionSources,
}: AgentsTimingStepProps) {
  const uid = useId();
  const hintId = `${uid}-staffing-hint`;
  const foldId = `${uid}-advanced`;
  const foldRef = useRef<HTMLDivElement>(null);
  const sources = sectionSources ?? {};
  /** A block under Advanced with its section's source on a line above its own heading. */
  const sourced = (key: keyof SetupSectionSources, block: ReactNode) =>
    (sources[key] ? (
      <div className={styles.sourced} data-testid={`sourced-${key}`}>
        <div className={styles.sourceLine}>{sources[key]}</div>
        {block}
      </div>
    ) : block);

  /* ── Findings ───────────────────────────────────────────────────────────── */
  /** The flag off on a campaign stored as predictive (CS45): How to dial only to switch to Power. */
  const diallingFlagOff = dialling?.unavailable === 'flag_off';
  /** How it dials is checked only where the flag is on: with it off nothing predictive is sent. */
  const diallingChecked = dialling !== undefined && !diallingFlagOff;
  const automation = useAutomationEditorContext();
  /** The rule editor is on screen: the campaign's own rules are checked as typed (MV93, MV145). */
  const editorOn = !readOnly && automationEditorShown(automation);
  const rules = config.automationRules;
  const dailyTarget = agentScreen?.dailyTarget;
  // The organisation's highest pause limit (SEC19b): the abandonment field's check goes up to it.
  const { maxAbandonmentCeilingPct } = useDiallingLimits();
  const live = useMemo(() => {
    if (readOnly) return {};
    // The rules' findings are Purpose & buttons', but a campaign trigger's are this step's (MV145).
    const found = Object.fromEntries(
      Object.entries(validateConfig(config, {
        ...(editorOn && automation ? automation.checks : {}),
        ...(diallingChecked && dialling ? { dialling: dialling.clipSet === undefined ? {} : { clip: dialling.clipSet } } : {}),
        maxAbandonmentCeilingPct,
      }))
        .filter(([field]) => !field.startsWith('automation_rules') || isCampaignRulePath(field, config.automationRules)),
    );
    const target = dailyTarget === undefined ? null : dailyTargetError(dailyTarget);
    return target ? { ...found, daily_target_calls: target } : found;
  }, [readOnly, config, dailyTarget, editorOn, automation, dialling, diallingChecked, maxAbandonmentCeilingPct]);
  const merged = useMemo(() => ({ ...live, ...fieldErrors }), [live, fieldErrors]);
  const quiet = useMemo(
    () => new Set(Object.keys(live).filter((field) => !(field in fieldErrors))),
    [live, fieldErrors],
  );
  const errors = useConfigFieldErrors(merged, quiet);
  /** The campaign rules' findings and the server's refusal of them, kept apart (MV92). */
  const campaignRuleLive = useMemo(
    () => Object.fromEntries(Object.entries(live).filter(([field]) => isCampaignRulePath(field, rules))),
    [live, rules],
  );
  const campaignRuleServer = useMemo(
    () => Object.fromEntries(Object.entries(fieldErrors).filter(([field]) => isCampaignRulePath(field, rules))),
    [fieldErrors, rules],
  );
  /* A refusal of a campaign rule with the editor not on screen: said here, so the step that holds it says why. */
  const hiddenCampaignRuleRefusals = editorOn ? [] : Object.entries(campaignRuleServer);

  const setRetry = (retryPolicy: CampaignConfigState['retryPolicy']) => onChange({ ...config, retryPolicy });

  /*
    PD4, the other way: an assignment to agents asked on a predictive campaign waits for the
    supervisor's pick ("Switch to Power" or "Keep the shared list"); neither setting changes before.
  */
  const [assignmentConflict, setAssignmentConflict] = useState<AgencyAssignmentMode | null>(null);
  const predictive = dialling !== undefined && config.dialling.mode === 'predictive';
  /** "Switch to Power" turned the answering-machine check off: How to dial says so. */
  const [machineOffSignal, setMachineOffSignal] = useState(0);
  const assignmentRef = useRef<HTMLDivElement>(null);
  /** Focus back on the chosen assignment once its prompt goes, not lost to the page. */
  const focusAssignment = () => {
    requestAnimationFrame(() => {
      assignmentRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
    });
  };
  /* Where the message is chosen (CS39): under Predictive while it is chosen there, else in Advanced. */
  const clipPlacement = abandonClipPlacement({ predictiveEnabled: diallingChecked, mode: config.dialling.mode });
  useEffect(() => {
    if (!predictive) setAssignmentConflict(null);
  }, [predictive]);
  const onAssignmentChange = (next: CampaignConfigState['assignment']) => {
    if (predictive && next.mode !== 'pool' && next.mode !== config.assignment.mode) {
      setAssignmentConflict(next.mode);
      return;
    }
    onChange({ ...config, assignment: next });
  };

  /* ── Advanced ───────────────────────────────────────────────────────────── */
  const [ownOpen, setOwnOpen] = useState(false);
  const advancedFinding = hasAdvancedFinding(merged, unansweredOutcomes)
    || Object.keys(merged).some((field) => isCampaignRulePath(field, rules))
    || (abandonClip !== undefined && clipPlacement === 'advanced' && 'abandon_announcement_id' in merged);
  // A fold the page opened stays open once it lets go, as one the supervisor opened does.
  useEffect(() => {
    if (forceAdvancedOpen) setOwnOpen(true);
  }, [forceAdvancedOpen]);
  const advancedOpen = ownOpen || forceAdvancedOpen || advancedFinding;
  const openAdvanced = () => {
    setOwnOpen(true);
    requestAnimationFrame(() => foldRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
  };

  return (
    <div className={styles.step}>
      <SetupColumns testId="agents-timing-columns">
        <SetupCard title="Who will call" helper={pickedLine(staffing.selected.length)} testId="who-will-call">
          <AgentPicker
            agents={staffing.agents}
            selected={staffing.selected}
            onChange={staffing.onChange}
            loading={staffing.loading}
            error={staffing.error}
            onRetry={staffing.onRetry}
            invitePath={staffing.invitePath ?? null}
            disabled={readOnly}
            describedBy={hintId}
          />
          <p id={hintId} className={styles.hint} data-testid="staffing-hint">
            {staffingHint(config.assignment)}
          </p>
        </SetupCard>

        <SetupCard testId="call-timing">
          <SetupSection
            title="When to call"
            helper="Calls only go out inside these hours."
            actions={sources.hours}
            testId="when-to-call"
            id={anchors?.whenToCall}
          >
            <CallingHoursBlock
              window={config.window}
              onChange={(window) => onChange({ ...config, window })}
              errors={errors}
              readOnly={readOnly}
              now={now}
            />
          </SetupSection>

          <SetupSection title="If the customer doesn’t pick up" actions={sources.retries} testId="unanswered-rule">
            <UnansweredRuleBlock
              retryPolicy={config.retryPolicy}
              onChange={setRetry}
              readOnly={readOnly}
              onSeeDetails={openAdvanced}
            />
          </SetupSection>

          <SetupSection title="Agent screen" testId="agent-screen" id={anchors?.agentScreen}>
            <div className={styles.rows}>
              <WrapupRow
                wrapupSeconds={config.wrapupSeconds}
                autoReturn={config.autoReturn}
                onChange={(wrapupSeconds) => onChange({ ...config, wrapupSeconds })}
                errors={errors}
                readOnly={readOnly}
                badge={sources.wrapup}
              />
              <RecordingRows
                recording={recording}
                errors={errors}
                profilesErrorConsequence={mode === 'create'
                  ? 'You can save without one and set it later in the campaign’s Settings.'
                  : 'Saving without changing this leaves the campaign’s current profile alone.'}
                readOnly={readOnly}
                badge={sources.recording}
              />
              {agentScreen ? (
                <AgentScreenRows
                  dailyTarget={agentScreen.dailyTarget}
                  phoneDisplay={agentScreen.phoneDisplay}
                  callTones={agentScreen.callTones}
                  onChange={agentScreen.onChange}
                  errors={errors}
                  readOnly={readOnly}
                  badge={sources.agent_screen}
                />
              ) : null}
            </div>
          </SetupSection>
        </SetupCard>
      </SetupColumns>

      {dialling ? (
        <DiallingModeBlock
          dialling={config.dialling}
          onChange={(next) => onChange({ ...config, dialling: next })}
          assignmentMode={config.assignment.mode}
          onUseSharedList={() => onChange({
            ...config,
            assignment: { ...config.assignment, mode: 'pool' },
            dialling: { ...config.dialling, mode: 'predictive' },
          })}
          pauseLimitPct={config.abandonmentCeilingPct}
          ticked={staffing.selected.length}
          unavailable={dialling.unavailable}
          carrierChanged={dialling.carrierChanged}
          machineDetection={dialling.machineDetection}
          machineOffSignal={machineOffSignal}
          lockedLine={dialling.lockedLine}
          errors={errors}
          clip={abandonClip ? (finding) => abandonClip(finding, 'predictive') : undefined}
          clipAnchorId={anchors?.abandonClip}
          readOnly={readOnly}
          badge={sources.dialling}
          id={anchors?.dialling}
          forceFoldOpen={dialling.forceFoldOpen}
        />
      ) : null}

      <div ref={foldRef}>
        <AdvancedFold
          summary={ADVANCED_SUMMARY}
          open={advancedOpen}
          onToggle={setOwnOpen}
          id={foldId}
          testId="advanced-settings"
        >
          <div className={styles.advanced}>
            <div className={styles.advanced} id={anchors?.retries}>
              {sourced('retries', <RetryPolicyTable retryPolicy={config.retryPolicy} onChange={setRetry} errors={errors} />)}
              {sourced('safety', (
                <>
                  <AbandonmentCeilingFields
                    ceilingPct={config.abandonmentCeilingPct}
                    storedPct={config.abandonmentCeilingStoredPct}
                    onChange={(abandonmentCeilingPct) => onChange({ ...config, abandonmentCeilingPct })}
                    errors={errors}
                    readOnly={readOnly}
                  />
                  <AbandonmentGraceField
                    graceMs={config.abandonmentGraceMs}
                    onChange={(abandonmentGraceMs) => onChange({ ...config, abandonmentGraceMs })}
                    errors={errors}
                    readOnly={readOnly}
                  />
                  {abandonClip && clipPlacement === 'advanced' ? (
                    <SetupSection
                      title="Message for abandoned calls"
                      headingLevel={4}
                      id={anchors?.abandonClip}
                      testId="abandon-clip-advanced"
                    >
                      {abandonClip(errors.message('abandon_announcement_id'), 'advanced')}
                    </SetupSection>
                  ) : null}
                </>
              ))}
            </div>
            {unansweredOutcomes ? (
              <OutcomeDispositionMap
                mapping={config.outcomeDispositions}
                dispositions={config.dispositions}
                onChange={(outcomeDispositions) => onChange({ ...config, outcomeDispositions })}
                fieldErrors={fieldErrors}
              />
            ) : null}
            <WrapupFields
              wrapupSeconds={config.wrapupSeconds}
              autoReturn={config.autoReturn}
              allowRedial={config.allowWrapupRedial}
              onChange={(patch) => onChange({ ...config, ...patch })}
              errors={errors}
              seconds={false}
            />
            {assignment || inbound || breakLimits ? (
              <div className={styles.advanced} id={anchors?.agentRules}>
                {assignment ? sourced('assignment', (
                  <>
                    <div ref={assignmentRef}>
                      <AssignmentFields
                        assignment={config.assignment}
                        onChange={onAssignmentChange}
                        errors={errors}
                        modeLocked={assignment.modeLocked}
                      />
                    </div>
                    {assignmentConflict !== null ? (
                      <ChoicePrompt
                        text={DIALLING_CONFLICT_COPY.shared_list_needed.text}
                        acceptLabel={DIALLING_CONFLICT_COPY.shared_list_needed.accept}
                        declineLabel={DIALLING_CONFLICT_COPY.shared_list_needed.decline}
                        onAccept={() => {
                          // Power: the answering-machine check goes off with it, said under How to dial.
                          if (config.dialling.machineDetection) setMachineOffSignal((n) => n + 1);
                          onChange({
                            ...config,
                            assignment: { ...config.assignment, mode: assignmentConflict },
                            dialling: toPower(config.dialling),
                          });
                          setAssignmentConflict(null);
                          focusAssignment();
                        }}
                        onDecline={() => {
                          setAssignmentConflict(null);
                          focusAssignment();
                        }}
                        testId="assignment-conflict"
                      />
                    ) : null}
                  </>
                )) : null}
                {inbound ? sourced('inbound', (
                  <InboundStickyField
                    checked={config.inboundSticky}
                    onChange={(inboundSticky) => onChange({ ...config, inboundSticky })}
                  />
                )) : null}
                {breakLimits ? sourced('breaks', breakLimits) : null}
              </div>
            ) : null}
            {readOnly ? <CampaignAutomationSummaries rules={rules} /> : (
              <CampaignAutomationRules
                rules={rules}
                onRulesChange={(automationRules) => onChange({ ...config, automationRules })}
                live={campaignRuleLive}
                server={campaignRuleServer}
              />
            )}
            {hiddenCampaignRuleRefusals.length > 0 ? (
              <div data-testid="campaign-automation-refusals">
                {hiddenCampaignRuleRefusals.map(([field, message]) => (
                  <FieldError key={field} id={`agents-${field.replace(/[^A-Za-z0-9_]/g, '_')}`} message={message} className="error-text" />
                ))}
              </div>
            ) : null}
          </div>
        </AdvancedFold>
      </div>
    </div>
  );
}
