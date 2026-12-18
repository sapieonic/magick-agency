// Notes on vocabulary: "the dialer runtime" below means the private handler
// instance reached through `callCore`; "the public API layer" is the main
// Fastify app that validates, authorises and enriches requests. Both live in
// the same application.
/**
 * ─── AGENCY DIALER — FROZEN CONTRACT ────────────────────────────────────────
 *
 * Types and `as const` vocabularies only. This module has **no runtime behaviour**
 * beyond those constants, so importing it can never pull the agency engine into a
 * caller's graph.
 *
 * Frozen ahead of Phase 1 because three teams build against it in parallel:
 * the public API layer forwards these shapes, the console renders them, and the
 * tests are written against them. Changing anything here after the freeze is a contract
 * change: announce it, do not just edit it.
 *
 * Authority: the agency dialer design.
 * Where this file and the design disagree, this file is what actually ships;
 * every such divergence is called out in a comment naming the reason.
 *
 * **Phase 2 amendment (the pool).** Everything wrap-up, break, disposition, notes
 * and reconnect needs is frozen in the PHASE 2 block of `./agency/actions.ts`, plus
 * four *additive* changes to shapes frozen in Phase 1, each marked `P2:` where it
 * appears:
 *   1. `AgencyStationIntervals.deferred_hangup_ms` — new, required. The dialer runtime is the
 *      only producer of this object, so a required field is additive for every
 *      consumer; the console needs it reliably to render a reconnect countdown.
 *   2. `AgencyStationReadyFrame.active_wrapup` / `.missed_release` /
 *      `.pending_state` / `.pending_break_reason` — new, optional. The last two
 *      deliberately reuse the names and types they already carry on
 *      `AgencyStationAgentStateFrame`, so a console that renders a pending-break
 *      badge from one can render it from the other with no new vocabulary.
 *   3. `AgencyStationAgentStateFrame.pending_state` / `.pending_break_reason` — new,
 *      optional. A break requested mid-call is queued, and the console must be able
 *      to say so after a reconnect, not only from the HTTP response that queued it.
 *   4. `AgencyStationServerFrame` gains `AgencyStationWrapupFrame`. The union was
 *      already declared non-exhaustive (the bridge writes its own frames onto this
 *      socket), so a client that ignores an unknown `event` is unaffected.
 * No Phase 1 field changed type, changed meaning, or was removed.
 *
 * Vocabulary note: an **attempt** is one dial. A **session** is one agent's shift
 * on one campaign. A **station socket** is that session's long-lived WebSocket.
 * The station socket outlives every attempt on it — see
 * `WebRtcBridgeManager.createBridgedCall`.
 *
 * ── Layout ──────────────────────────────────────────────────────────────────
 * This file is the barrel; the declarations live in `./agency/*.ts`, one file per
 * surface, and every name stays importable from `@magick-agency/contracts/agency`.
 * The action error union `AgencyActionErrorCode` and the soft-phone union
 * `AgencySoftphoneErrorCode` are declared in `./errors.ts` with their runtime
 * lists, and re-exported here.
 *
 * **Soft-phone amendment (2026-10-30, `docs/softphone.md`).** `./agency/softphone.ts`
 * is new; two shapes frozen earlier change, each marked `SP:` where it appears:
 *   1. `AgencyStationServerFrame` gains `AgencyStationManualCallFrame`. The union
 *      was already declared non-exhaustive, so a client that ignores an unknown
 *      `event` is unaffected.
 *   2. `AgencySessionStateResponse` gains `kind`, and its `campaign_id` is
 *      `string | null`: `leave` answers it for a soft-phone session, which has no
 *      campaign. It no longer extends `AgencyCampaignScoped`; every other
 *      campaign-scoped response still does.
 *
 * **Live floor amendment (2026-11-19, decisions LF4, LF5, LF16).** `AgencyStationServerFrame`
 * gains the floor assist frames (`supervisor_message`, `help_answered`, `help_cleared`,
 * `./agency/floor-assist.ts`), and `AgencyStationCapability` gains `floor_assist`: a phone is sent
 * those frames only when its upgrade declares it. The union was already declared non-exhaustive,
 * so a client that ignores an unknown `event` is unaffected.
 *
 * **Agent station amendment (2026-11-20, `docs/agent-station.md`, AS18).** Optional fields only, no
 * new frame, nothing renamed or removed: `AgencyReservedAttempt.callback` (BE-4) and `.facts` (BE-6,
 * `./agency/customer-facts.ts`); `AgencyContextDisplay.roles` / `.types` (BE-6);
 * `AgencySessionBootstrap.script` (BE-8, `./agency/agent-script.ts`), `.phone_display` (AS9) and
 * `.call_tones` (AS24, 2026-12-17);
 * `AgencyDisposition.icon` and `AgencyBreakReason.icon` from `AGENCY_TILE_ICONS` (BE-13,
 * `./agency/tile-icons.ts`; an unknown value reads as none); `AgencySessionHelp.state_at_raise`
 * (BE-9). The `queue` frame is also sent on `pool` campaigns (BE-5): an existing frame.
 *
 * **Customer facts amendment (2026-11-21, `docs/agent-station.md`, AS19).** Optional fields and
 * widened vocabularies only: `AgencyContextDisplay.facts` (`AgencyFactField`, the card's chosen
 * facts), `AgencyFactTile.label` / `.key` / `.highlight`, `AgencyContextFieldType` gains `number`,
 * `phone` and `yes_no` (a client that does not know one shows the column as text), and
 * `AGENCY_SCRIPT_FIXED_PLACEHOLDERS` (`./agency/agent-script.ts`): with `facts`, the script's
 * placeholders are those plus the facts' keys.
 *
 * **More details amendment (2026-11-24, `docs/agent-station.md`, AS20).** Optional fields only:
 * `AgencyCustomerFacts.more` (the row's other columns, which the agent opens under the card) and
 * `AgencyContextDisplay.more_hidden` (the columns More details leaves out), with
 * `AGENCY_MORE_DETAILS_MAX`. An older client ignores both.
 *
 * **What agents can see amendment (2026-12-17, docs/decisions.md AV).** Optional fields only,
 * nothing renamed or removed: `AgencyPriorAttempt.attempt_id` / `.call_type` / `.agent_name` /
 * `.by_me` / `.can_play` (`./agency/agent-visibility.ts`). The server now strips what a campaign
 * hides from its agents, but never removes a key an old build requires (AS18): `phone_e164` is
 * sent masked, `context` as `{}` or reduced, `prior_attempts` as `[]` or shortened.
 */

export * from './agency/enums';
export * from './agency/session';
export * from './agency/station-device';
export * from './agency/station';
export * from './agency/actions';
export * from './agency/campaign-stats';
export * from './agency/campaign-lifecycle';
export * from './agency/campaign-defaults';
export * from './agency/campaign-template-sections';
export * from './agency/outcome-dispositions';
export * from './agency/automation-rules';
export * from './agency/performance';
export * from './agency/spine';
export * from './agency/softphone';
export * from './agency/breaks';
export * from './agency/assignment';
export * from './agency/predictive';
export * from './agency/inbound';
export * from './agency/push-devices';
export * from './agency/promise';
export * from './agency/listen';
export * from './agency/floor-assist';
export * from './agency/tile-icons';
export * from './agency/customer-facts';
export * from './agency/agent-script';
export * from './agency/agent-visibility';
export type { AgencyActionErrorCode, AgencySoftphoneErrorCode } from './errors';
export type { AgencyFloorAssistErrorCode, AgencyFloorAssistErrorResponse } from './errors';
export { AGENCY_FLOOR_ASSIST_ERROR_CODES } from './errors';
