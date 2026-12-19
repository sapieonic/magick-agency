import { describe, it, expect } from 'vitest';
import {
  CAMPAIGN_ACTIVITY_ACTIONS,
  CORE_AGENCY_EVENT_TYPES,
} from '../../../src/agency/agency-activity-actions.js';
import { PLATFORM_AUDIT_ACTIONS } from '../../../src/audit/platform/catalog.js';

/**
 * The vocabulary the console's action filter is built from.
 *
 * It replaced a hand-maintained copy in the console, so the guarantee has to
 * live here instead: the public API layer's half is checked against the catalog it
 * comes from, and the served list is checked for entries nothing writes. Neither
 * check can reach the voice engine's writes — see the transcription note on
 * `CORE_AGENCY_EVENT_TYPES`.
 *
 * The type-level guards in the module catch both directions at `npm run lint`
 * already. These tests exist because vitest does not type-check: a source file
 * with a type error still runs, so without them `npm test` would pass on exactly
 * the drift the module is here to prevent.
 */

/**
 * Everything the public API layer writes about a campaign is `agency_*` or `dnc_*`. The
 * catalog's other entries are `schedule.*`/`recurring_schedule.*`, which carry
 * no campaign scope and would be a filter that always returns nothing.
 */
const CAMPAIGN_SCOPED_PREFIX = /^(agency_|dnc_)/;

/**
 * The `agency_*` actions that are ACCOUNT-wide and never carry a campaign: the
 * soft-phone settings (docs/softphone.md §6). Offering one here would be a filter
 * that always returns nothing, so the module's type narrows it out and this list
 * states it for the runtime checks.
 */
const ACCOUNT_WIDE: ReadonlySet<string> = new Set([
  'agency_softphone_settings.updated',
  // The account's call settings (docs/call-log.md §5).
  'agency_call_settings.updated',
  'agency_call_settings.calling_window_updated',
  'agency_customer_history.searched',
  'agency_customer_history.exported',
  // The account's listening history exported (docs/listening.md §12).
  'agency_listen_sessions.exported',
  // The account's MagickVoice link (docs/integrations.md §2, MV14): account-wide.
  'agency_integration.connected',
  'agency_integration.checked',
  'agency_integration.key_replaced',
  'agency_integration.disconnected',
  'agency_integration.connect_refused',
  'agency_integration.key_replace_refused',
  'agency_integration.signing_secret_set',
  'agency_integration.signing_secret_replaced',
  'agency_integration.signing_secret_removed',
  'agency_report.requested',
  'agency_report.downloaded',
  'agency_report_subscription.created',
  'agency_report_subscription.updated',
  'agency_report_subscription.deleted',
  // Inbound routes and Missed inbound rows (docs/inbound.md §9): account-wide.
  'agency_inbound_route.created',
  'agency_inbound_route.updated',
  'agency_inbound_route.deleted',
  'agency_inbound_call.handled',
  // A recording uploaded or deleted for inbound routes: account-wide.
  'agency_inbound_clip.uploaded',
  // An abandon clip uploaded for the account's campaigns (docs/predictive.md PR16): account-wide.
  'agency_abandon_clip.uploaded',
  // Mode B: an agent's push devices are theirs, across campaigns.
  'agency_push_device.ring_opt_in_changed',
  'agency_push_device.revoked',
  'agency_inbound_clip.deleted',
  'agency_inbound_call.reassigned',
  'agency_inbound_call.reopened',
  'agency_inbound_call.claimed',
  // Mode B: the ring of an away agent's phone, filed under the inbound call, never a campaign.
  'agency_inbound_call.ring_declined',
  'agency_inbound_call.ring_accepted',
  // Talking style coaching (docs/talking-style.md §10.6): about an agent; no row carries a campaign.
  'agency_call.style_feedback_given',
  'agency_coaching_plan.created',
  'agency_coaching_plan.reviewed',
  'agency_coaching_plan.completed',
  'agency_coaching_plan.cancelled',
]);

const CAMPAIGN_SCOPED = {
  test: (action: string) => CAMPAIGN_SCOPED_PREFIX.test(action) && !ACCOUNT_WIDE.has(action),
};

const served = new Set(CAMPAIGN_ACTIVITY_ACTIONS.map((action) => action.value));

describe('the campaign activity action vocabulary', () => {
  /**
   * The check the hand-maintained copy could never have. Adding an
   * `agency_*`/`dnc_*` action to `PLATFORM_AUDIT_ACTIONS` and not here ships a
   * filter that cannot select rows the public API layer is already writing to the trail.
   */
  it('offers every campaign-scoped action the public API layer writes', () => {
    const missing = PLATFORM_AUDIT_ACTIONS
      .filter((action) => CAMPAIGN_SCOPED.test(action))
      .filter((action) => !(served as ReadonlySet<string>).has(action)); // type-only cast (tests are not type-checked)

    expect(
      missing,
      `in PLATFORM_AUDIT_ACTIONS but not offered as a filter: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  /** The transcription of the voice engine's writes, held to the same standard. */
  it('offers every agency event type the voice engine writes', () => {
    const missing = CORE_AGENCY_EVENT_TYPES.filter((event) => !served.has(event));

    expect(
      missing,
      `written by the voice engine but not offered as a filter: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  /**
   * The other direction, and the worse failure: a checkbox that always returns
   * an empty trail reads to an operator as "this never happened".
   */
  it('offers nothing neither store writes', () => {
    const written = new Set<string>([
      ...PLATFORM_AUDIT_ACTIONS.filter((action) => CAMPAIGN_SCOPED.test(action)),
      ...CORE_AGENCY_EVENT_TYPES,
    ]);
    const unwritten = [...served].filter((action) => !written.has(action));

    expect(
      unwritten,
      `offered as a filter but written by neither store: ${unwritten.join(', ')}`,
    ).toEqual([]);
  });

  /**
   * The scheduler's actions are in the catalog and must stay OUT of this list —
   * they are tenant-wide and never carry a campaign, so every one of them would
   * be a control that returns nothing on this screen.
   */
  // The catalog has no `schedule.*` actions (decision: no scheduler), so the
  // "not campaign-scoped" set is the `user.*` actions.
  it('leaves the scheduler actions out', () => {
    const schedulerActions = PLATFORM_AUDIT_ACTIONS.filter((action) => !CAMPAIGN_SCOPED.test(action));

    expect(schedulerActions.length).toBeGreaterThan(0);
    expect(schedulerActions.filter((action) => (served as ReadonlySet<string>).has(action))).toEqual([]);
  });

  it('leaves the account-wide soft-phone settings action out', () => {
    for (const action of ACCOUNT_WIDE) {
      expect((PLATFORM_AUDIT_ACTIONS as readonly string[]).includes(action), action).toBe(true);
      expect((served as ReadonlySet<string>).has(action), action).toBe(false);
    }
  });

  /**
   * SP7: a supervisor reads the campaign's trail to see an agent switch to the soft
   * phone and back, and the soft-phone calls logged to the campaign, including the
   * ones the reaper closed.
   */
  it('offers the soft-phone switch, the tagged soft-phone calls and the reaper\'s closes', () => {
    for (const action of [
      'agency_session.softphone_started', 'agency_session.softphone_ended',
      'agency_manual_call.placed', 'agency_manual_call.dispositioned',
      'agency_manual_call.orphaned', 'agency_manual_call.lapsed',
    ]) expect(served.has(action as never), action).toBe(true);
  });

  /**
   * `paused` and `stopped` are written by more than one actor, and one action name is
   * one filter option — the two rows it selects are told apart by `source`, not
   * by a duplicated checkbox.
   */
  it('lists each action once, even where both stores write it', () => {
    expect(served.size).toBe(CAMPAIGN_ACTIVITY_ACTIONS.length);
    expect(served.has('agency_campaign.paused')).toBe(true);
    expect(served.has('agency_campaign.stopped')).toBe(true);
  });

  /**
   * The filter is rendered directly from this list, so an entry with no label
   * would render as a nameless checkbox rather than as an obvious bug.
   */
  it('gives every entry a label and one of the three groups', () => {
    for (const action of CAMPAIGN_ACTIVITY_ACTIONS) {
      expect(action.label.trim(), action.value).not.toBe('');
      expect(['Campaign', 'Calls', 'Staffing'], action.value).toContain(action.group);
    }
  });
});
