/**
 * ─── NO-AGENT ACTION: WHAT A CUSTOMER WHO ANSWERS WITH NO AGENT FREE GETS ───
 *
 * A LEAF module: no imports, no I/O (docs/predictive.md §4, "No-agent action").
 *
 * When a customer answers and no agent can take the call, the dialler runs the campaign's
 * no-agent action (PD2). The actions are a list that will grow, one kind per action, so this
 * file is the declarative half of each kind: what it needs from the campaign before it can run
 * (so New campaign can validate a campaign's choice) and whether the call it takes still counts
 * as abandoned (PD7). What a kind DOES on a live call is the server's
 * (`apps/server/src/agency/no-agent-actions.ts`), which looks its runner up by the same kind.
 *
 * One kind now, `static_audio`: the campaign's uploaded clip, then a hangup, which is what the
 * abandon clip has always done. Two are planned and NOT declared here until each is taken up,
 * each with its own ruling on PD7: connecting the customer to an AI agent through MagickVoice,
 * and dialling a reserve agent on a phone number and bridging the call.
 */

/** Every no-agent action kind, in the order New campaign offers them. */
export const NO_AGENT_ACTION_KINDS = ['static_audio'] as const;

/** One kind of no-agent action (PD2). The wire enum starts with `static_audio` alone. */
export type NoAgentActionKind = (typeof NO_AGENT_ACTION_KINDS)[number];

/**
 * Something a kind needs the campaign to hold before it can run, so a campaign that chose the
 * kind without it is refused when it is saved, not discovered on a live call.
 *
 * - `clip`: an uploaded clip, the campaign's `abandon_announcement_id`.
 *
 * Later kinds add theirs (a linked MagickVoice account, a phone number).
 */
export type NoAgentActionNeed = 'clip';

/** The declarative half of one kind: what it needs, and how its outcome is counted. */
export interface NoAgentActionSpec {
  readonly kind: NoAgentActionKind;
  /** What the campaign must hold for this kind to run. */
  readonly needs: readonly NoAgentActionNeed[];
  /**
   * Whether a call this kind takes counts as abandoned (PD7). What counts as abandoned does not
   * change: an answered call not joined to one of our agents within the grace (AG1–AG3) is
   * abandoned, whatever the action then does; this says so per kind, so a later kind that does
   * reach a person can be ruled on by itself.
   */
  readonly countsAsAbandoned: boolean;
}

/** Each kind's spec, by kind. */
export const NO_AGENT_ACTION_SPECS: Readonly<Record<NoAgentActionKind, NoAgentActionSpec>> = Object.freeze({
  /** The campaign's clip, then a hangup. Reaches no agent, so it is abandoned (PD7). */
  static_audio: Object.freeze({
    kind: 'static_audio' as const,
    needs: Object.freeze(['clip'] as const),
    countsAsAbandoned: true,
  }),
});

/** The kind a campaign runs when it names none, or names one this build cannot run. */
export const DEFAULT_NO_AGENT_ACTION_KIND: NoAgentActionKind = 'static_audio';

/** Is this value one of the kinds (a stored or posted value read at the edge)? */
export function isNoAgentActionKind(value: unknown): value is NoAgentActionKind {
  return typeof value === 'string' && (NO_AGENT_ACTION_KINDS as readonly string[]).includes(value);
}

/** The spec of one kind. */
export function noAgentActionSpec(kind: NoAgentActionKind): NoAgentActionSpec {
  return NO_AGENT_ACTION_SPECS[kind];
}
