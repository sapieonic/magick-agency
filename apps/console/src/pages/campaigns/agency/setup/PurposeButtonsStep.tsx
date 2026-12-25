import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CalendarCheck, ClipboardList, IndianRupee, Megaphone, SquarePlus } from 'lucide-react';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import {
  AdvancedFold,
  ChoiceCardGroup,
  SetupCard,
  SetupColumns,
  SetupSection,
  StatusChip,
  type ChoiceCardOption,
} from '../../../../components/campaign-setup';
import type { AgencyDispositionEntry } from '../../../../types/agency-campaign';
import {
  editCatalog,
  followCatalogEdit,
  validateConfig,
  type CampaignConfigState,
  type CatalogEdit,
  type MappedRows,
} from '../../../../utils/agencyCampaignConfigForm';
import { MAX_TILES_WITHOUT_MORE } from '../../../../utils/agency/stationTiles';
import {
  PURPOSE_PRESETS,
  isPurposePresetId,
  presetOf,
  purposePreset,
  withPreset,
  type PurposePresetId,
} from '../../../../utils/campaignSetup/purposePresets';
import { useConfigFieldErrors } from '../configFieldErrors';
import { FieldError } from '../../../../components/common/FieldError';
import {
  automationEditorShown,
  automationRulesListed,
  useAutomationEditorContext,
} from '../../../../components/agency/automations/AutomationEditorContext';
import { AfterEachCallRules } from '../../../../components/agency/automations/AfterEachCallRules';
import { OtherAutomationRules, OutcomeWhatsAppRules } from '../../../../components/agency/automations/OutcomeWhatsAppRules';
import { UnansweredWhatsAppRules } from '../../../../components/agency/automations/UnansweredWhatsAppRules';
import {
  firstOfCode,
  followCatalogEditRuleRows,
  isCampaignRule,
  isCampaignRulePath,
  isRulePath,
  onlyRuleErrors,
  refusalForRulesNow,
  type RuleRows,
  isEditableRule,
  messagesAfter,
  NO_RULE_COUNTS,
  rulesDropped,
  rulesDroppedWords,
  type RuleKindCounts,
  ruleIndexOf,
  rulesAfterButtonsReplaced,
  rulesFor,
  ruleSummary,
  targetOf,
} from '../../../../utils/integrations/automationRuleForm';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { DispositionCatalogEditor } from '../DispositionCatalogEditor';
import { OutcomeDispositionMap } from '../OutcomeDispositionMap';
import { AgentButtonsPreview } from './AgentButtonsPreview';
import { OutcomeButtonList } from './OutcomeButtonList';
import type { SetupSectionSources } from './sectionSources';
import styles from './PurposeButtonsStep.module.css';

export interface PurposeButtonsStepProps {
  config: CampaignConfigState;
  onChange: (next: CampaignConfigState) => void;
  /** The server's `details`, keyed by body path. `validateConfig`'s findings are added live; the server's win. */
  fieldErrors: Record<string, string>;
  /** `edit` is campaign Settings. */
  mode: 'create' | 'edit';
  /** A starting point replaced the buttons: the page resets what it measures from (the save's `reordered`). */
  onPresetApplied?: (presetId: string) => void;
  /** Hold Advanced open (the page sends a `#outcomes` link, or a save was refused inside it). */
  forceAdvancedOpen?: boolean;
  /**
   * Contact assignment (`agency_contact_assignment_enabled`): the full editor under Advanced offers
   * each button's "Allows override". Off, as `CampaignBehaviourSection` without `assignment`.
   */
  overrides?: boolean;
  /**
   * Bumped by the page when it replaced the buttons from outside the step (New campaign's
   * template, filled in or Reset): the step forgets which rows follow their names and which row
   * each automatic outcome follows, and the full editor and any open row start again, as after a
   * starting point.
   */
  buttonsReplaced?: number;
  /**
   * Shown in the buttons' heading: `outcomes` (New campaign's template source, CS18), which covers
   * the automatic outcomes for unanswered calls under Advanced too.
   */
  sectionSources?: SetupSectionSources;
  /**
   * `false`: drawn as a titled block (`SetupSection`) rather than a card of its own, for a page
   * that puts it inside its own card (a campaign template's Outcomes section, CS21). Everything
   * else is the same.
   */
  framed?: boolean;
  /**
   * The rule editor (MV85): "Then send WhatsApp" on each button and on each unanswered outcome,
   * and the rules it does not edit, where the page gives the editor's state
   * (`AutomationEditorContext`) and it is shown. `false` for a page that edits the rules elsewhere
   * (a campaign template, whose automations are a section of their own, MV34). The rules still
   * follow the buttons either way (MV90).
   */
  automations?: boolean;
}

/** Above this many buttons the count chip turns to a warning: the station's tiles go small. */
export const BUTTONS_KEPT_TO = 6;

export const ADVANCED_SUMMARY = 'Advanced settings (most campaigns don’t need these)';

const PRESET_ICONS: Record<PurposePresetId, ReactNode> = {
  payment: <IndianRupee size={20} />,
  sales: <Megaphone size={20} />,
  survey: <ClipboardList size={20} />,
  appointment: <CalendarCheck size={20} />,
  blank: <SquarePlus size={20} />,
};

const PRESET_OPTIONS: ChoiceCardOption<PurposePresetId>[] = PURPOSE_PRESETS.map((preset) => ({
  value: preset.id,
  title: preset.title,
  description: preset.description,
  icon: <span className={styles.presetIcon}>{PRESET_ICONS[preset.id]}</span>,
}));

/** Only this step's findings: the buttons, the automatic outcomes and the automation rules. */
function isStepField(field: string): boolean {
  return field.startsWith('disposition_catalog') || field.startsWith('outcome_dispositions') || field.startsWith('automation_rules');
}

const ROW_FIELD = /^disposition_catalog\[(\d+)\]/;

/**
 * Step 3, Purpose & buttons, "What agents can pick" (CS2–CS4, CS13). Controlled: `config` in,
 * `onChange` out; New campaign and campaign Settings each own the state and the save.
 *
 *  - **A starting point** (CS2) fills the buttons (`purposePresets`). Replacing buttons that are
 *    no preset any more asks first.
 *  - **The buttons** (CS3), one row each with its rule as a sentence (`outcomeRule`). Adding,
 *    removing and moving go through `editCatalog`, as in the full editor.
 *  - **What the agent will see** (CS4), drawn by the station's own tiles.
 *  - **After each call** (CS50): the rules that run a MagickVoice automation when any call finishes.
 *  - **Advanced** (CS13): the full outcome editor and the automatic outcomes for unanswered calls,
 *    on the same config, so every field stays reachable. Open while a finding lives in it.
 *
 * ── One edit state for two editors ───────────────────────────────────────────
 * Which rows still take their code from their label (`autoCodeRows`) and which row each automatic
 * outcome follows (`followCatalogEdit`) are positions. The step holds both for the rows and runs
 * every edit of the full editor through them too. The full editor keeps its own copy of the first,
 * so it is remounted whenever the rows move under it (an add, a removal, a move or a preset here):
 * a fresh editor follows no label, which can only ever leave a code alone.
 */
export function PurposeButtonsStep({
  config,
  onChange,
  fieldErrors: refusal,
  mode,
  onPresetApplied,
  forceAdvancedOpen = false,
  overrides = false,
  buttonsReplaced = 0,
  sectionSources,
  framed = true,
  automations = true,
}: PurposeButtonsStepProps) {
  const automation = useAutomationEditorContext();
  /** The editor is on screen: its rules are checked as typed, and the page sends them (MV93). */
  const editorOn = automations && automationEditorShown(automation);
  /** The flag is on (linked or not): the rules the editor does not edit are listed (MV86). */
  const rulesListed = automations && automationRulesListed(automation);
  const rules: AgencyAutomationRule[] = config.automationRules;
  /*
    A button's summary names the automation it starts (MV146): with any automation rule on this
    step, the list is read once, the same read the editor makes, so the names are there before an
    editor opens. Nothing is read without one, or with the editor not shown.
  */
  const hasAutomationRule = rules.some((rule) => rule.action.kind === 'run_automation' && !isCampaignRule(rule));
  useEffect(() => {
    if (editorOn && hasAutomationRule) automation?.loadAutomations();
  }, [editorOn, hasAutomationRule, automation]);
  /*
    The server's refusal names rules by index, as they were when it came: a rule edited or removed
    since loses its refusal, and one moved by a removal keeps it under its new index (MV92). The
    rules are noted as each refusal arrives (while rendering, so no render pairs it with other rules).
  */
  const [refusedRules, setRefusedRules] = useState({ refusal, rules });
  if (refusedRules.refusal !== refusal) setRefusedRules({ refusal, rules });
  const fieldErrors = useMemo(
    () => refusalForRulesNow(refusal, refusedRules.refusal === refusal ? refusedRules.rules : rules, rules),
    [refusal, refusedRules, rules],
  );
  const autoCodeRows = useRef<ReadonlySet<number>>(new Set());
  const mappedRows = useRef<MappedRows>({});
  /** The button row each WhatsApp message follows, by rule id (MV90): a message follows its row, not a code. */
  const ruleRows = useRef<RuleRows>({});
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [focusNameOf, setFocusNameOf] = useState<number | null>(null);
  const [pendingPreset, setPendingPreset] = useState<PurposePresetId | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const foldRef = useRef<HTMLDivElement>(null);
  const focusFoldRow = useRef<number | null>(null);

  /*
    Buttons replaced from outside: what the step holds about their rows is about rows that are
    gone. Reset while rendering, so no render pairs the new rows with the old rows' state.
  */
  const [seenReplaced, setSeenReplaced] = useState(buttonsReplaced);
  if (seenReplaced !== buttonsReplaced) {
    setSeenReplaced(buttonsReplaced);
    autoCodeRows.current = new Set();
    mappedRows.current = {};
    ruleRows.current = {};
    setEditorEpoch((n) => n + 1);
    setExpanded(null);
    setFocusNameOf(null);
    setPendingPreset(null);
  }

  const dispositions = config.dispositions;
  const currentPreset = useMemo(() => presetOf(dispositions), [dispositions]);

  // ── Findings ────────────────────────────────────────────────────────────────
  const live = useMemo(() => {
    const all = validateConfig(config, editorOn && automation ? automation.checks : {});
    // A campaign trigger's rule is Agents & timing's, under Advanced (MV145).
    return Object.fromEntries(Object.entries(all).filter(([field]) => isStepField(field) && !isCampaignRulePath(field, config.automationRules)));
  }, [config, editorOn, automation]);
  const merged = useMemo(() => ({ ...live, ...fieldErrors }), [live, fieldErrors]);
  const quiet = useMemo(
    () => new Set(Object.keys(live).filter((field) => !(field in fieldErrors))),
    [live, fieldErrors],
  );

  /*
    A row still following its label has no code field of its own to fix: its code finding is the
    name's, said in the name's words (no code is ever shown here), and it does not open Advanced.
  */
  const following = autoCodeRows.current;
  const listMessages = useMemo(() => {
    const out: Record<string, string> = { ...merged };
    for (const row of following) {
      const field = `disposition_catalog[${row}].code`;
      if (!(field in out)) continue;
      const entry = dispositions[row];
      if (!entry || entry.label.trim() === '') delete out[field];
      else out[`disposition_catalog[${row}].label`] ??= nameFinding(dispositions, row);
    }
    return out;
  }, [merged, following, dispositions]);
  const listErrors = useConfigFieldErrors(listMessages, quiet);
  const foldErrors = useConfigFieldErrors(merged, quiet);

  /** Where a rule's finding is fixed: its button's row, the unanswered outcomes under Advanced, or the other rules. */
  const ruleRowOf = (field: string): number | 'fold' | null => {
    const i = ruleIndexOf(field);
    const rule = i === null ? undefined : rules[i];
    if (!rule || !isEditableRule(rule, dispositions)) return null;
    const target = targetOf(rule)!;
    // An "After each call" rule's is said in its own section, on screen (MV176).
    if (target.kind === 'campaign' || target.kind === 'finished') return null;
    return target.kind === 'unanswered' ? 'fold' : dispositions.findIndex((d) => d.code === target.code);
  };

  const findingRows = useMemo(() => {
    const rows = new Set<number>();
    for (const field of Object.keys(listMessages)) {
      const m = ROW_FIELD.exec(field);
      if (m) rows.add(Number(m[1]));
      const ruleRow = editorOn ? ruleRowOf(field) : null;
      if (typeof ruleRow === 'number' && ruleRow >= 0) rows.add(ruleRow);
    }
    return rows;
  }, [listMessages, editorOn, rules, dispositions]);

  const foldFinding = useMemo(
    () => Object.keys(merged).some((field) => isFoldField(field, following) || (editorOn && ruleRowOf(field) === 'fold')),
    [merged, following, editorOn, rules, dispositions],
  );

  /** A row's rule fields with a message: said on the row while it is closed, and named by its Edit. */
  const rowRuleFields = (index: number): string[] => {
    if (!editorOn) return [];
    const code = dispositions[index]?.code;
    if (code === undefined || dispositions.findIndex((d) => d.code === code) !== index) return [];
    const mine = rulesFor(rules, { kind: 'code', code }).map(({ index: i }) => i);
    return Object.keys(listMessages).filter((field) => mine.some((i) => isRulePath(field, i)));
  };

  // Open when one needs fixing, and stay open once it is fixed (a fold that shuts under the
  // supervisor's pointer as they type the fix is worse than one left open).
  useEffect(() => {
    if (foldFinding || forceAdvancedOpen) setAdvancedOpen(true);
  }, [foldFinding, forceAdvancedOpen]);
  const foldOpen = advancedOpen || foldFinding || forceAdvancedOpen;

  // "More options" on a row: the fold opens, and the row's card in the full editor takes focus.
  useEffect(() => {
    const row = focusFoldRow.current;
    if (row === null || !foldOpen) return;
    focusFoldRow.current = null;
    const input = foldRef.current?.querySelector<HTMLInputElement>(`input[aria-label="Outcome ${row + 1} label"]`);
    input?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    input?.focus({ preventScroll: true });
  });

  // ── Edits ───────────────────────────────────────────────────────────────────
  function apply(next: AgencyDispositionEntry[], edit: CatalogEdit) {
    const followed = followCatalogEdit(dispositions, edit, next, {
      mapping: config.outcomeDispositions,
      rows: mappedRows.current,
    });
    mappedRows.current = followed.rows;
    // A rule's outcome is a button's code: the messages follow their button's row (MV90).
    const rulesFollowed = followCatalogEditRuleRows(config.automationRules, dispositions, next, edit, ruleRows.current);
    ruleRows.current = rulesFollowed.rows;
    onChange({
      ...config,
      dispositions: next,
      outcomeDispositions: followed.mapping,
      automationRules: rulesFollowed.rules,
    });
  }

  /** An edit from the rows. */
  function edit(action: CatalogEdit) {
    const next = editCatalog({ dispositions, autoCodeRows: autoCodeRows.current }, action);
    autoCodeRows.current = next.autoCodeRows;
    if (next.dispositions === dispositions) return;
    apply(next.dispositions, action);
    if (action.type === 'add' || action.type === 'remove' || action.type === 'move') {
      setEditorEpoch((n) => n + 1);
      setExpanded((open) => rowAfter(open, action, dispositions.length));
      setFocusNameOf(action.type === 'add' ? dispositions.length : null);
    }
  }

  /** An edit from the full editor under Advanced: its rows are ours too. */
  function editFromFold(next: AgencyDispositionEntry[], action: CatalogEdit) {
    autoCodeRows.current = editCatalog({ dispositions, autoCodeRows: autoCodeRows.current }, action).autoCodeRows;
    // A row open above follows its own row; one added below is not opened above.
    if (action.type === 'remove' || action.type === 'move') {
      setExpanded((open) => rowAfter(open, action, dispositions.length));
      setFocusNameOf(null);
    }
    apply(next, action);
  }

  function applyPreset(id: PurposePresetId) {
    const next = withPreset(config, id);
    onChange({ ...next, automationRules: rulesAfterButtonsReplaced(config.automationRules, dispositions, next.dispositions) });
    autoCodeRows.current = new Set();
    mappedRows.current = {};
    ruleRows.current = {};
    setEditorEpoch((n) => n + 1);
    setExpanded(null);
    setFocusNameOf(null);
    onPresetApplied?.(id);
  }

  function pickPreset(id: PurposePresetId) {
    if (id === currentPreset) return;
    // Buttons that are still a starting point (or none at all) have nothing of the supervisor's to lose.
    if (currentPreset === null && dispositions.length > 0) setPendingPreset(id);
    else applyPreset(id);
  }

  const count = dispositions.length;
  const over = count > BUTTONS_KEPT_TO;

  /** The WhatsApp messages and automations a starting point would take away with the buttons it replaces. */
  function droppedByPreset(id: PurposePresetId): RuleKindCounts {
    if (!rulesListed || rules.length === 0) return NO_RULE_COUNTS;
    return rulesDropped(rules, rulesAfterButtonsReplaced(rules, dispositions, withPreset(config, id).dispositions));
  }

  const setRules = (automationRules: AgencyAutomationRule[]) => onChange({ ...config, automationRules });
  /** The server's refusal of the rules, kept apart from the live findings it wins over. */
  const ruleServer = useMemo(
    () => Object.fromEntries(Object.entries(onlyRuleErrors(fieldErrors)).filter(([field]) => !isCampaignRulePath(field, rules))),
    [fieldErrors, rules],
  );
  const ruleLive = useMemo(
    () => Object.fromEntries(Object.entries(live).filter(([field]) => field.startsWith('automation_rules'))),
    [live],
  );
  /*
    A refusal of the rules with the editor not on screen (the flag off, or no link): a rule the
    server holds names an outcome taken away (MV29). Said here, so the step that holds it says why.
  */
  const hiddenRuleRefusals = editorOn ? [] : Object.entries(ruleServer);

  const Frame = framed ? SetupCard : SetupSection;
  return (
    <Frame
      title="What is this campaign for?"
      helper="Pick a starting point. It fills in the buttons and rules below, and you can change any of them."
      testId="purpose-buttons-step"
    >
      <div className={styles.step}>
        <ChoiceCardGroup
          legend="Starting point"
          hideLegend
          name="purpose-preset"
          columns={5}
          value={currentPreset}
          onChange={(v) => {
            if (isPurposePresetId(v)) pickPreset(v);
          }}
          options={PRESET_OPTIONS}
          testId="purpose-presets"
        />

        <SetupColumns split="main-aside">
          <SetupSection
            title="Buttons agents will see after each call"
            helper="Keep to 6 or fewer so agents can decide quickly. The order is the number key."
            actions={
              <>
                {sectionSources?.outcomes ?? null}
                <StatusChip tone={over ? 'warning' : 'muted'} icon={over ? undefined : null} testId="button-count">
                  {count} of {BUTTONS_KEPT_TO}
                </StatusChip>
              </>
            }
            testId="buttons-block"
          >
            {over ? (
              <p className={styles.countNote} data-testid="button-count-note">
                {count > MAX_TILES_WITHOUT_MORE
                  ? 'With this many, agents see smaller buttons: the first 8, and the rest behind More.'
                  : 'With this many, agents see smaller buttons.'}
              </p>
            ) : null}
            <OutcomeButtonList
              dispositions={dispositions}
              onEdit={edit}
              errors={listErrors}
              findingRows={findingRows}
              expanded={expanded}
              onExpand={(index) => {
                setExpanded(index);
                setFocusNameOf(null);
              }}
              focusNameOf={focusNameOf}
              onMoreOptions={(index) => {
                focusFoldRow.current = index;
                setAdvancedOpen(true);
              }}
              automationRow={(index, entry) => {
                // A code's first button holds its messages, as the station files the code.
                const first = firstOfCode(dispositions).includes(entry);
                return {
                  fields: rowRuleFields(index),
                  summaries: rulesListed
                    ? rulesFor(rules, { kind: 'code', code: entry.code }).map(({ rule }) => [ruleSummary(rule, automation?.automationName), automation?.attention?.(rule)].filter(Boolean).join(' '))
                    : [],
                  messagesOnRemove: rulesListed && dispositions.filter((d) => d.code === entry.code).length === 1
                    ? messagesAfter(rules, dispositions, entry.code)
                    : NO_RULE_COUNTS,
                  whatsapp: automations && first ? (
                    <OutcomeWhatsAppRules
                      target={{ kind: 'code', code: entry.code }}
                      what={entry.label.trim() || `Button ${index + 1}`}
                      rules={rules}
                      onRulesChange={setRules}
                      live={ruleLive}
                      server={ruleServer}
                      testId={`button-whatsapp-${index}`}
                    />
                  ) : null,
                };
              }}
            />
            {automations ? (
              <OtherAutomationRules
                rules={rules}
                dispositions={dispositions}
                onRulesChange={setRules}
                live={ruleLive}
                server={ruleServer}
              />
            ) : null}
            {hiddenRuleRefusals.length > 0 ? (
              <div data-testid="automation-rule-refusals">
                {hiddenRuleRefusals.map(([field, message]) => (
                  <FieldError key={field} id={`purpose-${field.replace(/[^A-Za-z0-9_]/g, '_')}`} message={message} className="error-text" />
                ))}
              </div>
            ) : null}
          </SetupSection>
          <AgentButtonsPreview dispositions={dispositions} />
        </SetupColumns>

        {automations ? (
          <AfterEachCallRules rules={rules} onRulesChange={setRules} dispositions={dispositions} live={ruleLive} server={ruleServer} />
        ) : null}

        <div ref={foldRef}>
          <AdvancedFold
            summary={ADVANCED_SUMMARY}
            open={foldOpen}
            onToggle={(open) => {
              // Held open while something in it needs fixing.
              if (!open && (foldFinding || forceAdvancedOpen)) return;
              setAdvancedOpen(open);
            }}
            testId="purpose-advanced"
          >
            <SetupSection title="All button details" headingLevel={4}>
              <DispositionCatalogEditor
                key={editorEpoch}
                dispositions={dispositions}
                onChange={editFromFold}
                errors={foldErrors}
                overrides={overrides}
                promises
                icons
              />
            </SetupSection>
            <SetupSection title="When a call is not answered" headingLevel={4}>
              <OutcomeDispositionMap
                mapping={config.outcomeDispositions}
                dispositions={dispositions}
                onChange={(outcomeDispositions) => onChange({ ...config, outcomeDispositions })}
                fieldErrors={fieldErrors}
              />
              {automations ? (
                <UnansweredWhatsAppRules rules={rules} onRulesChange={setRules} live={ruleLive} server={ruleServer} />
              ) : null}
            </SetupSection>
          </AdvancedFold>
        </div>
      </div>

      <ConfirmDialog
        open={pendingPreset !== null}
        title="Replace the buttons?"
        message={
          pendingPreset === null
            ? ''
            : `The ${purposePreset(pendingPreset).title} buttons will replace the ${count} button${count === 1 ? '' : 's'} you have now, with any changes you made to them.${
              rulesDroppedWords(droppedByPreset(pendingPreset))
            }${
              mode === 'edit' ? ' Calls already saved keep what was picked. Nothing changes until you save.' : ''
            }`
        }
        confirmLabel="Replace buttons"
        onConfirm={() => {
          const id = pendingPreset;
          setPendingPreset(null);
          if (id) applyPreset(id);
        }}
        onCancel={() => setPendingPreset(null)}
      />
    </Frame>
  );
}

/**
 * Findings that live in the fold: a code the supervisor typed, an override, a promise follow-up,
 * the automatic outcomes, the list as a whole. A row's other findings are fixed in its sentence.
 */
function isFoldField(field: string, following: ReadonlySet<number>): boolean {
  if (field === 'disposition_catalog' || field.startsWith('outcome_dispositions')) return true;
  const m = /^disposition_catalog\[(\d+)\]\.(code|override(\..+)?|promise_follow_up_days)$/.exec(field);
  if (!m) return false;
  return !(m[2] === 'code' && following.has(Number(m[1])));
}

/** What is wrong with a following row's name, when its code (made from the name) is refused. */
function nameFinding(dispositions: readonly AgencyDispositionEntry[], row: number): string {
  const code = dispositions[row]?.code ?? '';
  if (code === '') return 'Use some letters or numbers in the name.';
  if (dispositions.some((entry, i) => i < row && entry.code === code)) {
    return 'Another button already has this name. Give this one a different name.';
  }
  return 'This name is kept for the system’s own use. Give the button another name.';
}

/** Where the open row is after `edit`, or `null` when it went away. A new row opens. */
function rowAfter(open: number | null, edit: CatalogEdit, length: number): number | null {
  if (edit.type === 'add') return length;
  if (open === null) return null;
  if (edit.type === 'remove') {
    if (open === edit.index) return null;
    return open > edit.index ? open - 1 : open;
  }
  if (edit.type === 'move') {
    const target = edit.index + edit.delta;
    if (open === edit.index) return target;
    if (open === target) return edit.index;
  }
  return open;
}
