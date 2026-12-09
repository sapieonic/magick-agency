/**
 * The agency feature flags: keys, defaults, scopes, `envVar` names,
 * `clientExposed`, owners and descriptions. Super-admins can override them per
 * tenant and account.
 *
 * Data and types only. A registry that registers into a module-level `Map` and an
 * env resolver that reads `process.env` do not belong in a package two browser
 * apps import, so the registry and the env resolution are the server's to build
 * on top of {@link AGENCY_FLAGS}. `FlagDefinition` has no `validate` predicate
 * (a function): the number flags' allowed values are data ({@link AGENCY_NUMBER_FLAG_RANGES}),
 * which the server's registry turns into each one's `validate`.
 */

import type { AllListed } from './primitives';
import type { FeatureFlagPolicy } from './api/platform/super-admin';

export type FlagScope = 'global' | 'tenant' | 'account';
export type FlagType = 'boolean' | 'number' | 'string' | 'json';

/** A flag definition, without `validate` (see the module note). */
export interface FlagDefinition<T = unknown> {
  /** Unique catalog key (matches the `feature_flag_overrides.flag_key`). */
  key: string;
  type: FlagType;
  /** Resolved fallback when no override row and no env default apply. */
  default: T;
  description: string;
  /** Owning team/domain. */
  owner: string;
  /** Which override scopes are permitted for this flag. */
  scopes: FlagScope[];
  /** Optional boot-time default override env var (e.g. staging = on). */
  envVar?: string;
  /** May be returned to tenant-facing clients (the `/api/v1/feature-flags` surface). */
  clientExposed?: boolean;
  /** Future: deterministic percentage bucketing by tenant. */
  rollout?: { percentByTenant?: boolean };
  /**
   * The flag's handling policy, for the few whose change needs more than a toggle (boolean flags
   * only): the super-admin flag routes serve it on the catalog and enforce it on every write.
   * Absent: an ordinary flag.
   */
  policy?: FeatureFlagPolicy;
}

/**
 * The definitions, frozen as the dialer runtime's `defineFlag` freezes each one
 *. Keyed by flag key.
 */
export const AGENCY_FLAGS = Object.freeze({
  /*
   * The agency analysis switch. Agency legs are `webrtc_calls` rows, and this flag
   * gates end-of-call analysis (transcription and the analysis worker) for them.
   *
   * ── `default: false`, deliberately ─────────────────────────────────────────
   *
   * Do not "fix" this default to true. A tenant that never asked for analysis
   * would otherwise get a metered, consent-sensitive feature, including every
   * tenant created afterwards. Analysis is a per-call transcription cost, so that
   * blast radius is a bill. With no override row the gate returns false, nothing
   * is enqueued, and `analysis_status` stays NULL with no error anywhere — that is
   * the intended off state. Turn it on per tenant or account with an override row,
   * where it can be scoped, attributed and removed.
   */
  agency_call_analysis: {
    key: 'agency_call_analysis',
    type: 'boolean',
    // Gated: costs money, consent-sensitive — see above.
    default: false,
    envVar: 'FF_AGENCY_CALL_ANALYSIS', // staging: FF_AGENCY_CALL_ANALYSIS=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides the agency analysis UI
    owner: 'voice',
    description: 'Post-call analysis (transcript + summary + dimensions) for agency campaign calls',
  },

  // ── Agency dialer (human-agent outbound power dialing) ──────────────────────
  // Off by default. v1 has no settlement, so the flag is the per-tenant /
  // per-account kill switch for the dialer.
  agency_dialer_enabled: {
    key: 'agency_dialer_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_DIALER', // staging: FF_AGENCY_DIALER=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides the Agent + Supervisor consoles
    owner: 'voice',
    description: 'Agency dialer: human-agent outbound power dialing (campaigns, agent stations, pacing engine)',
  },

  // ── Late binding: attach the agent at the ANSWER, not before the dial ───────
  //
  // Off changes nothing: `executeDial` writes the `reserved` panel to the agent's
  // socket and attaches it to the bridge before the carrier is dialed, so the
  // agent watches the call ring. On, the panel is built at dial time but held, the
  // leg is placed with no browser socket at all, and both the panel and the socket
  // are delivered synchronously at the carrier answer — so a dial that rings out,
  // is busy, fails or finds an unreachable handset reaches the console as
  // *nothing*. A dial answered by VOICEMAIL still reaches the agent: the carrier
  // reports it `answered` like any other, and answering-machine detection is out of scope, so
  // nothing can tell a machine from a human before the bind (see
  // `contracts.ts` on `AgencyAttemptOutcome`). Shortening that greeting is a
  // wrap-up problem, not a binding one.
  //
  // Two things it is NOT, because both would be reasonable guesses:
  //
  //  1. **It is not over-dialing.** The pacing tick still places at most one dial
  //     per idle agent (`pacing-engine.ts`'s `to_dial`), so the fan-out is
  //     unchanged. Late binding fixes the idle *experience*; only over-dialing
  //     moves idle *time*, and that is blocked on a carrier that can cancel a
  //     ringing leg (`ProviderCapabilities.cancelRinging`) and on a floor of five
  //     or more agents — at two the marginal-abandonment arithmetic allows no
  //     extra dials at all.
  //  2. **It is not provider-gated in code.** VoiceLink is the intended first
  //     cohort, because that is where a cancelled ring silently keeps ringing and
  //     answers into a dismissed console — but the gate is this flag and the
  //     adapter capability, never a branch on a provider name. A per-provider
  //     branch here is how the next carrier gets the wrong behaviour by default.
  //
  // ⚠️ The bind runs INSIDE the attempt's abandonment grace (3 s by default, 1 s at the
  // least; `bridge_grace_ms`, `packages/domain/src/abandonment-predicate.ts`): everything after the answer and
  // before the socket is attached is time the compliance predicate counts as a
  // call that reached nobody. That is why the bind path is synchronous and why the
  // panel's contact context is fetched at dial time rather than at the answer.
  // Anything added to it — an AMD dwell, a second round trip — spends that budget.
  agency_late_binding: {
    key: 'agency_late_binding',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_LATE_BINDING', // staging: FF_AGENCY_LATE_BINDING=true
    scopes: ['global', 'tenant', 'account'],
    // NOT client-exposed: the console receives the same frames in the same order,
    // just later, so there is nothing for the console to show or hide. A flag the client
    // can read is a flag the client can branch on, and the whole point here is
    // that the console needs no knowledge of when the bind happened. The one frame
    // only this mode sends, `dial_activity` (a hidden dial is ringing, and how many
    // before it went unanswered: `agency/station.ts`), keeps that true: the server
    // decides when to send it, and a client just shows what it is sent.
    owner: 'voice',
    description: 'Agency dialer: bind the agent to a campaign call at the carrier answer instead of before the dial',
  },

  // ── The soft phone: an agent dials a typed number outside pacing ────────────
  //
  // `docs/softphone.md`. Off by default, like the dialer: it places real calls on
  // the account's numbers and its outcomes can move roster contacts (SP6), so a
  // tenant gets it by an override row, scoped and attributed. On, EVERY agent in
  // the account has it (SP4, Manas 2026-10-30): there is no per-agent switch, and
  // `agency.softphone.dial` floors at `agent`. Every soft-phone route checks it
  // (`softphone_disabled`), and the console shows the soft phone's nav item and
  // the station's "Switch to soft phone" on it, so it is client-exposed.
  agency_softphone_enabled: {
    key: 'agency_softphone_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_SOFTPHONE', // staging: FF_AGENCY_SOFTPHONE=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides the soft phone
    owner: 'voice',
    description: 'Agency soft phone: agents dial a typed number from the browser, outside campaign pacing',
  },

  // ── The console's call audio on the station socket: A-law, or the PCM16 fallback ──
  //
  // On, the web console opens its station socket with `media=alaw8`: binary G.711
  // A-law 8 kHz frames both ways (`agency/station.ts`, `AgencyStationMediaFormat`),
  // which the server relays to and from VoiceLink without a transcode. Off, it asks
  // for `media=pcm16`: base64 PCM16 16 kHz in JSON, transcoded on the server for every
  // frame. There is no quality difference (the carrier leg is A-law 8 kHz either way);
  // the difference is server CPU per relayed frame, which is what decides how many
  // simultaneous calls one process carries.
  //
  // ── `default: true`, deliberately, unlike every flag above ─────────────────────
  //
  // It is not a capability being granted, it is the way BACK: a tenant whose agents
  // hit a problem with the A-law path is switched to `pcm16` with an override row
  // (`false`), no deploy. The console reads it at each station connect, so the switch
  // reaches an agent on their next socket. A console that cannot read the flags uses
  // `pcm16` (it fails closed to the format every server speaks), and the mobile app
  // ignores it: it always speaks `alaw8`.
  agency_console_alaw8: {
    key: 'agency_console_alaw8',
    type: 'boolean',
    default: true,
    envVar: 'FF_AGENCY_CONSOLE_ALAW8', // FF_AGENCY_CONSOLE_ALAW8=false: every tenant on pcm16
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console picks its station socket's media format from it
    owner: 'voice',
    description: 'Agency console call audio as binary A-law 8 kHz on the station socket (media=alaw8); off falls back to base64 PCM16 (media=pcm16)',
  },

  // ── Contact assignment, agent-led retry and outcome overrides ────────────────
  //
  // Gates the SURFACE: the supervisor's assignment operations and progress, the agent's own
  // contact list, agent retry, and setting a campaign's `assignment_mode` to anything but
  // `pool`, `allow_agent_retry` on, or an outcome `override`. Off, every one of those answers
  // `403 assignment_disabled` (the campaign settings `feature_disabled`), and the console and app
  // hide them.
  //
  // It does NOT gate the runtime: pacing reads `assignment_mode` as stored, so turning the flag
  // off for a tenant with a running `strict` campaign keeps that campaign strict (its agents'
  // queues and callbacks keep working) rather than suddenly dialling every agent's contacts to
  // everyone. Pause it and set it back to `pool` to stop it.
  agency_contact_assignment_enabled: {
    key: 'agency_contact_assignment_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_CONTACT_ASSIGNMENT', // staging: FF_AGENCY_CONTACT_ASSIGNMENT=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console and the app show/hide assignment, My contacts and agent retry
    owner: 'voice',
    description: 'Agency contact assignment: supervisors assign roster contacts to agents, agents work their own queue, agent-led retry and outcome overrides',
  },

  // ── Reports: agent, campaign and account exports (PDF and Excel) ─────────────
  //
  // `docs/reports.md` (RP10). Gates every report route (`403 feature_disabled` when off), the
  // subscription tick's new runs and the report-ready emails for the tenant/account (a run
  // already queued still finishes), and the console's
  // Reports page and export entry points. Off by default: a report renders on our own compute
  // (a Lambda or headless Chromium) and stores files for 90 days, so a tenant gets it by an
  // override row, scoped and attributed. The download route is gated too, so turning it off
  // also hides runs already rendered (their files still expire on the usual lifecycle).
  agency_reports_enabled: {
    key: 'agency_reports_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_REPORTS', // staging: FF_AGENCY_REPORTS=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides Reports and the export buttons
    owner: 'voice',
    description: 'Agency reports: agent, campaign and account performance reports as PDF and Excel, ad hoc or on a schedule',
  },

  // ── Inbound calls on Plivo and Twilio numbers ────────────────────────────────
  //
  // `docs/inbound.md` §8.1. Gates the CONSOLE surfaces only: the account's inbound routes, the
  // Missed inbound list, and their nav items (every `/proxy/agency/inbound/*` route answers
  // `403 inbound_disabled` when off). It does NOT gate the calls: a number a super-admin linked
  // to inbound (IB6) is answered whatever this says, and its calls still get their Missed rows
  // and callbacks, so turning the flag off never drops a caller into silence. Unlinking the
  // number is how a call stops being answered. Off by default: routes play clips and record
  // follow-ups on the tenant's own carrier account, so a tenant gets it by an override row.
  agency_inbound_enabled: {
    key: 'agency_inbound_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_INBOUND', // staging: FF_AGENCY_INBOUND=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides Inbound routes and Missed calls
    owner: 'voice',
    description: 'Agency inbound calls: inbound routes (hours, clips, queue) and the Missed inbound list for calls to numbers linked to inbound on a tenant\'s own carrier account',
  },

  // ── Ringing an away agent's phone for inbound calls (Mode B) ─────────────────
  //
  // `docs/inbound.md`, IQ65. Gates opting in: with it on (and `agency_inbound_enabled` on too)
  // an agent may turn ringing on for their phone, and the app then asks for the `away_ring`
  // break instead of `device_away` when it leaves the foreground; the inbound connector may
  // ring that phone for a waiting caller. Switched off, `away_ring` is refused
  // (`ring_not_allowed`) and the reconcile ends every agent's ringing (`ring_off`, `flag_off`).
  // Off by default: it sends pushes to agents' phones and rings them on the lock screen. Not
  // client-exposed: the app reads `account_allows_ring` from its push device's status, and the
  // console has nothing to show; it is toggled on the generic flag screens.
  agency_inbound_ring_enabled: {
    key: 'agency_inbound_ring_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_INBOUND_RING', // staging: FF_AGENCY_INBOUND_RING=true
    scopes: ['global', 'tenant', 'account'],
    owner: 'voice',
    description: 'Agency inbound ringing: an agent who opts in has their phone rung for inbound callers while the app is in the background',
  },

  // ── Live call listening (docs/listening.md) ──────────────────────────────────
  //
  // The CONSENT gate (LS1): supervisors may listen in to an account's calls only while this is
  // on, so a tenant turns it on once its callers are told calls may be monitored (the inbound
  // notice says so; outbound, the agent's script) and its agents know (the station's standing
  // line, LS2). Gates every live-call route (`403 feature_disabled` when off), the console's Live
  // calls page, the campaign's Live view, the station's standing line and the account's Settings
  // line (LS20 c). It does NOT gate the record of past listens: the Listening history (page and
  // CSV) and a call's "Listened to by" stay for `agency.supervise` whether it is on or off (LS19,
  // amended 2026-11-17). Switched off, the periodic re-check ends every open listen in the account
  // (`permission_revoked`). Off by default: a tenant or account gets it by an override row a
  // super-admin writes, scoped and attributed, with a reason and never in a bulk rollout or
  // globally (its handling policy, LS20). Client-exposed: the console shows those pages and lines
  // from it.
  agency_live_listen_enabled: {
    key: 'agency_live_listen_enabled',
    type: 'boolean',
    default: false,
    // Dev and staging only: true turns it on for every tenant, past its handling policy, with no
    // reason and no audit row; the server logs a warning at boot while it is set (LS22 p).
    envVar: 'FF_AGENCY_LIVE_LISTEN',
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides Live calls, and the station's "Calls may be listened to" line
    owner: 'voice',
    description: 'Agency live call listening: supervisors see calls in progress and listen in silently from the console',
    // The consent gate's guard rails (LS1, LS20): never rolled out to several tenants or turned on
    // globally, and turning it on needs a reason.
    policy: Object.freeze({
      warning:
        'Live call listening lets this tenant\'s supervisors hear calls in progress. Turn it on only for a '
        + 'tenant whose callers are told calls may be monitored: every inbound route that can be listened to '
        + 'plays a notice that mentions monitoring (or agency_live_listen_unrecorded is off), and its agents '
        + 'know. Follow the enablement checklist in the operations runbook, one tenant or account at a time.',
      bulk_allowed: false,
      reason_required_to_enable: true,
    }),
  },

  // ── Listening to calls that are not recorded (LS4) ───────────────────────────
  //
  // `default: true`: with listening on, an unrecorded call (`agency_calls.recording_requested`
  // false) can be listened to like any other; its row says "Recording off". A tenant whose policy
  // ties monitoring to recording turns it off (an override row, `false`), and an unrecorded call's
  // Listen is then disabled ("Listening is turned off for unrecorded calls") and its grant refused
  // `409 listen_recording_off`; the re-check ends a listen already open on one. Not a capability
  // being granted (`agency_live_listen_enabled` is that), a narrowing of it, hence on by default.
  // Client-exposed (LS20): the account's Settings shows, read-only, whether listening is on and
  // whether unrecorded calls are included. The server still computes each live row's `listenable`
  // and refuses the grant itself; the console never decides from this value.
  agency_live_listen_unrecorded: {
    key: 'agency_live_listen_unrecorded',
    type: 'boolean',
    default: true,
    envVar: 'FF_AGENCY_LIVE_LISTEN_UNRECORDED', // FF_AGENCY_LIVE_LISTEN_UNRECORDED=false: only recorded calls, everywhere
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the account's Settings line: "Calls that are not recorded: included / not included"
    owner: 'voice',
    description: 'Agency live call listening: whether calls that are not being recorded may be listened to (off: recorded calls only)',
  },

  // ── Floor assist: Need help and supervisor messages (LF4, LF5, LF11) ─────────
  //
  // Gates Need help (an agent's raise and cancel, `POST`/`DELETE /proxy/agency/sessions/:id/help`:
  // `403 floor_assist_disabled`) and a supervisor's messages to an agent's station
  // (`POST /proxy/agency/sessions/:id/messages`, the same refusal), and the floor read's `help`
  // (null on every row while off). It does NOT gate break limits, giving late callbacks to free
  // agents or the callbacks list: their gates are permissions. Off by default (LF11): a super admin
  // turns it on per tenant or account with an override row. An ordinary flag (no handling policy):
  // neither surface hears or records a call. Client-exposed: the console shows Need help, Talk and
  // Send reminder from it, and the app its Need help.
  agency_floor_assist_enabled: {
    key: 'agency_floor_assist_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_FLOOR_ASSIST', // staging: FF_AGENCY_FLOOR_ASSIST=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console and the app show/hide Need help, Talk to agent and Send reminder
    owner: 'voice',
    description: 'Agency floor assist: agents ask for help from their station, and supervisors send them messages (Talk to agent, Send reminder)',
  },

  // ── Compare agents (docs/compare-agents.md) ──────────────────────────────────
  //
  // Gates every `/proxy/agency/compare/*` route (`403 feature_disabled` when off): the read, the
  // options and the saved views, and the console's Compare agents tab on Reports. Separate from
  // `agency_reports_enabled` because it runs in the primary against the live database (CP6), with
  // its own guards, and a tenant gets it on its own once those are watched. Off by default: a
  // super-admin turns it on per tenant or account with an override row. Client-exposed: the
  // console shows or hides the tab.
  agency_compare_enabled: {
    key: 'agency_compare_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_COMPARE', // staging: FF_AGENCY_COMPARE=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides Reports' Compare agents tab
    owner: 'voice',
    description: 'Agency compare agents: supervisors compare up to three agents of a campaign against its other agents, with findings',
  },

  // ── Team performance (docs/team-performance.md, TP6) ─────────────────────────
  //
  // Gates `GET /proxy/agency/team-performance` (`403 feature_disabled` when off) and the console's
  // Team performance tab on Reports. Separate from `agency_compare_enabled` and
  // `agency_reports_enabled` because it runs in the primary against the live database over the
  // whole account's cohort (TP20), with its own guards, and a tenant gets it on its own once those
  // are watched. Off by default: a super-admin turns it on per tenant or account with an override
  // row. Client-exposed: the console shows or hides the tab.
  agency_team_performance_enabled: {
    key: 'agency_team_performance_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_TEAM_PERFORMANCE', // staging: FF_AGENCY_TEAM_PERFORMANCE=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides Reports' Team performance tab
    owner: 'voice',
    description: 'Agency team performance: supervisors see how the whole team did on one campaign or all campaigns, with one row per agent',
  },

  // ── Campaign templates (docs/campaign-templates.md, CT17) ────────────────────
  //
  // Gates every `/proxy/agency/campaign-templates/*` route (`403 feature_disabled` when off), New
  // campaign's "Start from" picker and filled-in form, the create path's fill-in for sections a
  // create leaves out (CT8) and the soft phone following the account's default template (CT11).
  // Off, New campaign and an API create work exactly as before, and a campaign already made from
  // a template keeps its settings (a copy, CT1). Scoped `global` and `tenant` only: organisation
  // templates are shared by every account of the tenant, so the feature is the tenant's, not an
  // account's. Off by default: a super-admin turns it on per tenant with an override row.
  // Client-exposed: the console shows or hides Settings › Campaign templates and the picker.
  agency_campaign_templates_enabled: {
    key: 'agency_campaign_templates_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_CAMPAIGN_TEMPLATES', // staging: FF_AGENCY_CAMPAIGN_TEMPLATES=true
    scopes: ['global', 'tenant'],
    clientExposed: true, // the console shows/hides Campaign templates and New campaign's picker
    owner: 'voice',
    description: 'Agency campaign templates: named organisation and account templates fill in New campaign and API creates (hours default to Asia/Kolkata), and untagged soft-phone calls follow the default template\'s outcomes when the soft phone sets none of its own',
  },

  // ── Automations and the MagickVoice link (docs/integrations.md, MV19) ────────
  //
  // Gates every `/proxy/agency/integrations/*` route (`403 feature_disabled` when off) and
  // Settings › Integrations, and the automations built on the link. Off, nothing is sent to
  // MagickVoice and the page is hidden; a link already made stays as it is (its key sealed), so
  // turning the flag back on finds it connected. Off by default: a super-admin turns it on per
  // tenant or account with an override row. Client-exposed: the console shows or hides the page.
  agency_automations_enabled: {
    key: 'agency_automations_enabled',
    type: 'boolean',
    default: false,
    envVar: 'FF_AGENCY_AUTOMATIONS', // staging: FF_AGENCY_AUTOMATIONS=true
    scopes: ['global', 'tenant', 'account'],
    clientExposed: true, // the console shows/hides Settings › Integrations
    owner: 'voice',
    description: 'Agency automations: an account links its automations integration (Settings › Integrations) and acts on it after calls',
  },

  // ── Talking style coaching (docs/talking-style.md, TS4, D3) ──────────────────
  //
  // Gates every `/proxy/agency/coaching/*` route (`403 feature_disabled` when off, RBAC checked
  // first), the analysis enqueue's style checklist (off: the job's snapshot carries no
  // `style_rubric_version` and the analysis request is exactly today's), Reports' Coaching tab, the
  // call pages' Talking style panel and the "Compare talking style" entries. Off keeps the data and
  // hides it (TS27): stored style rows, plans and feedback stay, a job already queued finishes with
  // its style part, the retention purge and erasure still run.
  //
  // ── Per tenant ONLY, deliberately (Manas, D3) ────────────────────────────────
  //
  // `scopes: ['tenant']` and no `envVar`: there is no global switch, no account override and no
  // environment default (staging uses an override row like everyone else). The super-admin write
  // route refuses a scope a flag does not list, and resolution reads an account row only when the
  // flag lists `account`, so with `bulk_allowed: false` the only way to turn it on is one override
  // row for one tenant, with a reason. Do not "fix" this to the tri-scoped shape: a contract test
  // fails if `global` or `account` is added or an `envVar` is given. It stands alone: it does not
  // need `agency_compare_enabled` or `agency_reports_enabled` (TS5), but it reads transcripts, so
  // it does nothing without `agency_call_analysis`. Client-exposed: the console shows or hides the
  // Coaching tab, the panel and the entries.
  agency_talking_style_enabled: {
    key: 'agency_talking_style_enabled',
    type: 'boolean',
    default: false,
    // No envVar, deliberately: there is no way to turn this on for every tenant at once.
    scopes: ['tenant'],
    clientExposed: true, // the console shows/hides Coaching, the call page's Talking style panel and the entries
    owner: 'voice',
    description: 'Agency talking style coaching: compare how two agents of a campaign talk on calls, '
      + 'against the result the supervisor chooses, with pointers and a coaching plan',
    // Never rolled out to several tenants or turned on globally, and turning it on needs a reason (TS4).
    policy: Object.freeze({
      warning:
        'Talking style coaching reads this tenant\'s call transcripts to describe how each agent '
        + 'talks, and shows supervisors lines from their agents\' calls (agents see nothing of it in this '
        + 'release). Turn it on only for a tenant that has call analysis on, records its calls, and has told '
        + 'its agents that calls are reviewed for coaching.',
      bulk_allowed: false,
      reason_required_to_enable: true,
    }),
  },

  // ── Talking style: the share of calls read (TS25) ────────────────────────────
  //
  // A whole number from 1 to 100 ({@link AGENCY_NUMBER_FLAG_RANGES}; the server registers the
  // range as the flag's `validate`). A call is in the sample when a stable hash of its id, mod 100,
  // is under this, never "the first N of the day". Per tenant only, like the switch it narrows; no
  // envVar. Not client-exposed: only the enqueue reads it (and Settings › Talking style through its
  // own read).
  agency_talking_style_sample_percent: {
    key: 'agency_talking_style_sample_percent',
    type: 'number',
    default: 100,
    scopes: ['tenant'],
    owner: 'voice',
    description: 'Agency talking style coaching: the share of eligible calls read for talking style, 1 to 100 per cent (by a hash of the call id)',
  },

  // ── Talking style: calls read per day, at most (TS25, D8) ────────────────────
  //
  // Scored calls per tenant per local day, a whole number from 0 to 100,000; default 200 (D8). Spread
  // through the calling day: by any moment, the calls taken today may not exceed the cap times the
  // share of 8:00 AM to 9:00 PM gone so far (`styleCapAllowance` in
  // `@magick-agency/domain/talking-style`), so the first hours cannot spend it. A call past its
  // allowance is stored `capped`. 0 reads no calls. Per tenant only; no envVar; not client-exposed.
  agency_talking_style_daily_cap: {
    key: 'agency_talking_style_daily_cap',
    type: 'number',
    default: 200,
    scopes: ['tenant'],
    owner: 'voice',
    description: 'Agency talking style coaching: the most calls read for talking style per tenant per day (0 to 100,000), spread through 8:00 AM to 9:00 PM',
  },

  // ── Predictive dialling (docs/predictive.md, PD1) ────────────────────────────
  //
  // The governance gate for the second dialling mode: a predictive campaign rings more customers
  // than there are free agents, so it opts out of "a reserved human is there for every call that
  // connects". Phase 2 gates the mode on it: a campaign is made predictive (a create, a PATCH, a
  // retry override, a template's `dialling` section) only while it is on, and a predictive
  // campaign whose flag is turned off dials 1:1 and says why (PD10). Phase 3 reads it for the step
  // 4 card. Off by default.
  //
  // Tenant and account scopes, no global switch and no envVar: predictive is turned on for one
  // tenant or one account at a time, with a reason, never for every tenant at once
  // (`bulk_allowed: false`). Not client-exposed until the console reads it (phase 3, §3). These
  // three choices are decided (Manas, 2026-12-06; docs/predictive.md, PR1).
  agency_predictive_enabled: {
    key: 'agency_predictive_enabled',
    type: 'boolean',
    default: false,
    // No envVar, deliberately: no environment turns predictive on for every tenant.
    scopes: ['tenant', 'account'],
    // Client-exposed since phase 3 (PR1): New campaign, Settings and the template editor show the
    // dialling mode cards only where it is on (docs/predictive.md §3). The server still decides.
    clientExposed: true,
    owner: 'voice',
    description: 'Agency predictive dialling: a campaign may ring more customers than there are free agents, '
      + 'held under an abandoned-call target (gates making a campaign predictive)',
    policy: Object.freeze({
      warning:
        'Predictive dialling rings more customers than there are free agents, so some customers who answer '
        + 'will find nobody free and hear the campaign\'s recorded message. Turn it on only for an account '
        + 'whose supervisors understand the abandoned-call limits that apply to them.',
      bulk_allowed: false,
      reason_required_to_enable: true,
    }),
  },
} satisfies Record<string, FlagDefinition<boolean> | FlagDefinition<number>>);

/**
 * The allowed values of the agency NUMBER flags: whole numbers from `min` to `max`, both
 * inclusive. The server's registry turns each into the flag's `validate` (a function cannot live in
 * this package), so a super-admin write outside it is refused `422 Invalid Value`; the super-admin
 * screens can show the range from here. Keyed by every number flag (a type-level guard below).
 */
export const AGENCY_NUMBER_FLAG_RANGES = Object.freeze({
  agency_talking_style_sample_percent: Object.freeze({ min: 1, max: 100 }),
  agency_talking_style_daily_cap: Object.freeze({ min: 0, max: 100_000 }),
} as const satisfies Record<AgencyNumberFlagKey, { min: number; max: number }>);

/**
 * The flags another flag does nothing without: turned on with one of these resolving off, it reads
 * nothing (talking style coaching reads transcripts, so it needs call analysis, TS5). Advisory, for
 * the super-admin screens' dependency hint ("Call analysis is off for this tenant. Talking style
 * needs it."): no write is refused for it, and resolution does not read it. Keyed by the dependent
 * flag; each value lists agency flag keys.
 */
export const AGENCY_FLAG_REQUIRES: Readonly<Partial<Record<AgencyFlagKey, readonly AgencyFlagKey[]>>> = Object.freeze({
  agency_talking_style_enabled: Object.freeze(['agency_call_analysis'] as const),
});

/** Is `value` allowed for a number flag: a whole number inside its {@link AGENCY_NUMBER_FLAG_RANGES} entry. */
export function agencyNumberFlagValueOk(key: AgencyNumberFlagKey, value: unknown): boolean {
  const range = AGENCY_NUMBER_FLAG_RANGES[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max;
}

/** The twenty agency flag keys. */
export type AgencyFlagKey = keyof typeof AGENCY_FLAGS;

export const AGENCY_FLAG_KEYS = [
  'agency_dialer_enabled',
  'agency_late_binding',
  'agency_call_analysis',
  'agency_softphone_enabled',
  'agency_console_alaw8',
  'agency_contact_assignment_enabled',
  'agency_reports_enabled',
  'agency_inbound_enabled',
  'agency_inbound_ring_enabled',
  'agency_live_listen_enabled',
  'agency_live_listen_unrecorded',
  'agency_floor_assist_enabled',
  'agency_compare_enabled',
  'agency_team_performance_enabled',
  'agency_campaign_templates_enabled',
  'agency_automations_enabled',
  'agency_talking_style_enabled',
  'agency_talking_style_sample_percent',
  'agency_talking_style_daily_cap',
  'agency_predictive_enabled',
] as const satisfies readonly AgencyFlagKey[];

const _allFlagKeysListed: AllListed<AgencyFlagKey, typeof AGENCY_FLAG_KEYS> = true;
void _allFlagKeysListed;

/** The agency flags of `type: 'number'`. Every other agency flag is a boolean. */
export type AgencyNumberFlagKey = {
  [K in AgencyFlagKey]: (typeof AGENCY_FLAGS)[K] extends { type: 'number' } ? K : never;
}[AgencyFlagKey];

/** Flags whose resolved values may reach a browser (`clientExposed: true`). */
export type ClientExposedAgencyFlagKey = {
  [K in AgencyFlagKey]: (typeof AGENCY_FLAGS)[K] extends { clientExposed: true } ? K : never;
}[AgencyFlagKey];

/**
 * The client-exposed flag map the console reads (the agency successor of
 * `GET /proxy/feature-flags` → the console `FeatureFlagMap`), narrowed to agency's
 * exposed keys. `agency_late_binding` is deliberately absent — see its comment — and so is
 * `agency_inbound_ring_enabled`.
 */
export type AgencyClientFlagMap = Record<ClientExposedAgencyFlagKey, boolean>;
