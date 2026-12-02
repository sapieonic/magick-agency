import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import {
  TALKING_STYLE_FACETS,
  TALKING_STYLE_MODEL_FACET_KEYS,
  type AgencyCoachingResponse,
  type AgencyStyleEvidenceCall,
  type AgencyStylePointer,
  type TalkingStyleFacetKey,
  type TalkingStyleModelFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { agentColour } from '../compare/CompareCharts';
import { EXAMPLE_LANGUAGES, STYLE_POINTERS, fillExample, isPointerFacet } from '../../../utils/coaching/pointers';
import {
  ALSO_HEADING,
  CONTRAST_HEADING,
  DRILL,
  EVIDENCE_HEADING,
  EXCERPT_GONE,
  EXCERPTS_WITHHELD,
  FACET_COPY,
  NOTHING_WORKING_YET,
  NO_EVIDENCE,
  OPEN_CALL,
  OPEN_IN_COMPARE,
  TRY_SAYING,
  WHAT_GOOD_LOOKS_LIKE,
  WORKING_HEADING,
  adjacentAlsoWords,
  alsoWords,
  answerResultWords,
  evidenceLineWords,
  firstName,
  linkWords,
  nothingDiffersWords,
  pointerFigureWords,
  pointersHeading,
  pointersSub,
  workingWords,
  type ResultWords,
} from '../../../utils/coaching/copy';
import { CompareCard } from '../compare/CompareCard';
import { StyleFeedback } from './StyleFeedback';
import compareStyles from '../compare/Compare.module.css';
import styles from './Coaching.module.css';

/**
 * Regions G and H (`docs/talking-style.md` §8.3, §7): What to work on with the weaker agent (at most
 * three pointers, as the server ranked them) or "Habits worth a look"; each pointer's figures, its
 * link sentence, what good looks like, the example lines in English, Hindi and हिंदी (D10), a drill,
 * the agent's own calls with their excerpts (Open call, Not right?) and a call that shows it. Then
 * Also worth a look, and What is working for each agent. No "Share with" anything (D1).
 */
export interface CoachingPointersProps {
  response: AgencyCoachingResponse;
  names: readonly [string, string];
  campaignId: string;
  /** Any cohort agent's name, for a contrast call from a third agent. */
  nameOf: (agentId: string) => string;
  /** The organisation's name, for the example lines. */
  company: string | null;
  tenantId: string;
  accountId: string;
  /** "Open in Compare agents" for the same two, on the clear-but-nothing-differs answer (§7.2). */
  compareLink: string | null;
}

/**
 * The call page a coached call opens (an evidence call, a plan's call), at its moment when given
 * (`?moment=`): a dialler call's attempt page by its `attempt_id`, a soft-phone call's page by its
 * `manual_call_id`. Never by `call_id`, the media leg, which neither page loads a call by. Null when
 * the page's id is missing (a plan kept before it was recorded): the call is said, not linked.
 */
export function styleCallPath(
  call: Pick<AgencyStyleEvidenceCall, 'call_kind' | 'attempt_id' | 'manual_call_id'>,
  campaignId: string,
  turnIndex?: number,
): string | null {
  const moment = turnIndex === undefined ? '' : `?moment=${turnIndex}`;
  if (call.call_kind === 'campaign') {
    return call.attempt_id ? `/agency/campaigns/${encodeURIComponent(campaignId)}/attempts/${encodeURIComponent(call.attempt_id)}${moment}` : null;
  }
  return call.manual_call_id ? `/agency/softphone/calls/${encodeURIComponent(call.manual_call_id)}${moment}` : null;
}

/** The call page an evidence call opens, at its moment; null when it has no page to open. */
export function evidenceCallPath(call: Pick<AgencyStyleEvidenceCall, 'call_kind' | 'attempt_id' | 'manual_call_id' | 'moment'>, campaignId: string): string | null {
  return styleCallPath(call, campaignId, call.moment.turn_index);
}

function isModelFacet(facet: TalkingStyleFacetKey): facet is TalkingStyleModelFacetKey {
  return (TALKING_STYLE_MODEL_FACET_KEYS as readonly string[]).includes(facet);
}

export function CoachingPointers(props: CoachingPointersProps) {
  const { response, names, campaignId, nameOf, compareLink } = props;
  const result = answerResultWords(response.result);
  const clear = response.verdict.code === 'clear';
  const weakerIndex = clear ? response.agents.findIndex((a) => a.agent_user_id === response.verdict.weaker_agent_id) : -1;
  const weakerName = weakerIndex >= 0 ? names[weakerIndex === 1 ? 1 : 0] : null;
  const indexOf = (id: string) => response.agents.findIndex((a) => a.agent_user_id === id);
  const nameFor = (id: string) => {
    const i = indexOf(id);
    return i >= 0 ? names[i === 1 ? 1 : 0] : nameOf(id);
  };
  const pointers = [...response.pointers].sort((a, b) => a.rank - b.rank);
  const also = response.also;

  // TS14: the closing habits the weaker agent is behind the team on that are neither pointers nor
  // Also worth a look, said in one grey line.
  const listed = new Set<TalkingStyleFacetKey>([...pointers.map((p) => p.facet), ...also.map((a) => a.facet)]);
  const adjacentBehind = clear
    ? response.findings
        .filter((f) => f.agent_user_id === response.verdict.weaker_agent_id && f.code === 'behind_team' && TALKING_STYLE_FACETS[f.facet].adjacent && !listed.has(f.facet))
        .map((f) => f.facet)
    : [];
  const nothingDiffers = clear && pointers.length === 0 && also.length === 0;

  return (
    <>
      <CompareCard title={pointersHeading(clear, weakerName)}>
        {nothingDiffers ? null : (
          <p className={compareStyles.hint} data-testid="coaching-pointers-sub">
            {pointersSub(clear, weakerName, pointers.length, result)}
          </p>
        )}
        {nothingDiffers && weakerName ? (
          <div data-testid="coaching-nothing-differs">
            <p className={compareStyles.emptyNote}>{nothingDiffersWords(weakerName, result)}</p>
            {compareLink ? (
              <Link className={compareStyles.action} to={compareLink}>
                {OPEN_IN_COMPARE}
              </Link>
            ) : null}
          </div>
        ) : null}
        {!clear && pointers.length === 0 ? <p className={compareStyles.emptyNote}>Neither agent is clearly behind the team on any habit in this window.</p> : null}
        {pointers.length > 0 && !response.excerpts_available ? (
          <p className={compareStyles.hint} data-testid="coaching-excerpts-withheld">{EXCERPTS_WITHHELD}</p>
        ) : null}
        {pointers.length > 0 ? (
          <ol className={styles.pointers} data-testid="coaching-pointers">
            {pointers.map((p) => (
              <Pointer key={`${p.agent_user_id}-${p.facet}`} pointer={p} {...props} result={result} nameFor={nameFor} indexOf={indexOf} />
            ))}
          </ol>
        ) : null}
        {also.length > 0 || adjacentBehind.length > 0 ? (
          <div className={styles.also} data-testid="coaching-also">
            {also.length > 0 ? (
              <>
                <h3 className={styles.evidenceTitle}>{ALSO_HEADING}</h3>
                <ul>
                  {also.map((a) => {
                    const agent = response.agents.find((x) => x.agent_user_id === a.agent_user_id);
                    const title = isPointerFacet(a.facet) ? STYLE_POINTERS[a.facet].title : FACET_COPY[a.facet].name;
                    return <li key={`${a.agent_user_id}-${a.facet}`}>{alsoWords(title, a.facet, agent?.facets[a.facet].value ?? null, response.cohort.per_facet[a.facet].median)}</li>;
                  })}
                </ul>
              </>
            ) : null}
            {weakerName ? <p className={styles.grey}>{adjacentAlsoWords(weakerName, adjacentBehind)}</p> : null}
          </div>
        ) : null}
      </CompareCard>

      <CompareCard title={WORKING_HEADING}>
        <div className={styles.working} data-testid="coaching-working">
          {response.agents.map((agent, i) => (
            <div key={agent.agent_user_id} className={styles.workingCard}>
              <strong className={styles.agentName}>
                <span className={compareStyles.dot} style={{ background: agentColour(i) }} aria-hidden="true" />
                {names[i === 1 ? 1 : 0]}
              </strong>
              {agent.strengths.length > 0 ? (
                <ul>
                  {agent.strengths.map((facet) => (
                    <li key={facet}>
                      {workingWords(
                        facet,
                        agent.facets[facet].value,
                        response.findings.some((f) => f.agent_user_id === agent.agent_user_id && f.facet === facet && f.code === 'ahead'),
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.grey}>{NOTHING_WORKING_YET}</p>
              )}
            </div>
          ))}
        </div>
      </CompareCard>
    </>
  );
}

function Pointer({
  pointer,
  response,
  campaignId,
  company,
  tenantId,
  accountId,
  result,
  nameFor,
  indexOf,
}: CoachingPointersProps & {
  pointer: AgencyStylePointer;
  result: ResultWords;
  nameFor: (id: string) => string;
  indexOf: (id: string) => number;
}) {
  const facet = pointer.facet;
  const i = indexOf(pointer.agent_user_id);
  const agent = response.agents[i >= 0 ? i : 0]!;
  const other = response.agents.find((a) => a.agent_user_id !== pointer.agent_user_id) ?? null;
  const name = nameFor(pointer.agent_user_id);
  const entry = isPointerFacet(facet) ? STYLE_POINTERS[facet] : null;
  const figures = pointerFigureWords(
    facet,
    { name, value: agent.facets[facet].value, median: agent.facets[facet].median },
    response.cohort.per_facet[facet].median,
    other ? { name: nameFor(other.agent_user_id), value: other.facets[facet].value } : null,
  );
  const link = pointer.basis === 'practice' ? null : linkWords(facet, response.links[facet], result);
  const fill = { name: firstName(name), company };
  const contrastIndex = pointer.contrast ? indexOf(pointer.contrast.agent_user_id) : -1;

  return (
    <li className={styles.pointer} data-testid="coaching-pointer" data-facet={facet}>
      <span className={styles.rank} aria-hidden="true">
        {pointer.rank}
      </span>
      <div className={styles.pointerBody}>
        <h3 className={styles.pointerTitle}>{entry?.title ?? FACET_COPY[facet].name}</h3>
        <p className={styles.pointerFigures}>{figures}</p>
        {link ? <p className={styles.linkSentence}>{link}</p> : null}
        {entry ? (
          <dl className={styles.guide}>
            <dt>{WHAT_GOOD_LOOKS_LIKE}</dt>
            <dd>{entry.good({ band: response.cohort.talk_share_band, resultSingle: result.single })}</dd>
            <dt>{TRY_SAYING}</dt>
            <dd>
              <ul className={styles.lines} data-testid="coaching-example-lines">
                {EXAMPLE_LANGUAGES.map((l) => (
                  <li key={l.key} lang={l.lang}>
                    <span className={styles.lineLang} lang="en-IN">
                      {l.label}
                    </span>
                    {entry.customer ? <span>{`Customer: “${entry.customer[l.key]}” `}</span> : null}
                    {`“${fillExample(entry.example[l.key], fill)}”`}
                  </li>
                ))}
              </ul>
            </dd>
            <dt>{DRILL}</dt>
            <dd>{entry.drill}</dd>
          </dl>
        ) : null}
        <div className={styles.evidence}>
          <h4 className={styles.evidenceTitle}>{EVIDENCE_HEADING(name)}</h4>
          {pointer.evidence.length === 0 ? <p className={styles.grey}>{NO_EVIDENCE}</p> : null}
          {pointer.evidence.map((call, k) => (
            <EvidenceCall
              key={call.call_id}
              call={call}
              open={k === 0}
              facet={facet}
              speaker={firstName(name)}
              result={result}
              campaignId={campaignId}
              tenantId={tenantId}
              accountId={accountId}
              withheld={!response.excerpts_available}
            />
          ))}
          {pointer.contrast ? (
            <>
              <h4 className={styles.evidenceTitle}>{CONTRAST_HEADING}</h4>
              <EvidenceCall
                call={pointer.contrast}
                open
                facet={facet}
                speaker={firstName(nameFor(pointer.contrast.agent_user_id))}
                who={nameFor(pointer.contrast.agent_user_id)}
                colour={contrastIndex >= 0 ? agentColour(contrastIndex) : null}
                result={result}
                campaignId={campaignId}
                tenantId={tenantId}
                accountId={accountId}
                withheld={!response.excerpts_available}
              />
            </>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function EvidenceCall({
  call,
  open,
  facet,
  speaker,
  who,
  colour = null,
  result,
  campaignId,
  tenantId,
  accountId,
  withheld,
}: {
  call: AgencyStyleEvidenceCall;
  open: boolean;
  facet: TalkingStyleFacetKey;
  /** The agent's first name, said before their lines. */
  speaker: string;
  /** The contrast call's agent, said in its line. */
  who?: string;
  colour?: string | null;
  result: ResultWords;
  campaignId: string;
  tenantId: string;
  accountId: string;
  /** The account's lines are withheld (`excerpts_available` false): no excerpt, no Not right?. */
  withheld: boolean;
}) {
  const line = evidenceLineWords(call, result);
  const contrast = who !== undefined;
  const path = evidenceCallPath(call, campaignId);
  return (
    <details
      className={styles.evidenceCall}
      open={open}
      data-contrast={contrast || undefined}
      style={colour ? ({ '--contrast-colour': colour } as CSSProperties) : undefined}
      data-testid={contrast ? 'coaching-contrast' : 'coaching-evidence'}
    >
      <summary>{who ? `${who} · ${line}` : line}</summary>
      {call.excerpt ? (
        <blockquote className={styles.excerpt}>
          {call.excerpt.map((turn) => (
            <p key={turn.turn_index} className={turn.cited ? styles.cited : undefined}>
              {`${turn.role === 'agent' ? speaker : turn.role === 'customer' ? 'Customer' : 'Speaker'}: ${turn.content}`}
            </p>
          ))}
        </blockquote>
      ) : withheld ? null : (
        <p className={styles.grey}>{EXCERPT_GONE}</p>
      )}
      <div className={styles.evidenceActions}>
        {path ? (
          <Link className={compareStyles.action} to={path} data-testid="coaching-open-call">
            {OPEN_CALL}
          </Link>
        ) : null}
        {isModelFacet(facet) && !withheld ? (
          <StyleFeedback
            callId={call.call_id}
            facet={facet}
            turnIndex={call.moment.turn_index}
            tenantId={tenantId}
            accountId={accountId}
            label={FACET_COPY[facet].name}
          />
        ) : null}
      </div>
    </details>
  );
}
