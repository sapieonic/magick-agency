# Predictive dialling

A second way for a campaign to dial: ring more customers than there are free agents, from a
forecast of how many will answer and which agents will soon be free, held under an abandoned-call
target by a brake. Today every campaign is a power campaign: one call per free agent, with the
agent reserved before the dial (`architecture.md`, "Pacing"). Designed 2026-12-04; Manas's
decisions of 2026-12-06 are §1 and §2 and win over everything below. Being built in three phases (§6):
phase 1 is built; Manas accepted its rulings PR1–PR15 and gave the go for phase 2 on 2026-12-06;
phase 2 is built and reviewed, its rulings (§12) pending Manas; phase 3 is built (§13), its rulings (§14) pending Manas.

## 1. Decisions (Manas, 2026-12-06)

| ID | Decision | Status |
|---|---|---|
| PD1 | **Two modes, chosen per campaign.** A campaign is either *Power* (today's behaviour, the default) or *Predictive*. The supervisor chooses when creating the campaign. The choice is offered only behind a governance feature flag (`agency_predictive_enabled`), off by default. The founding rule "a reserved human must be there for every call that connects" (`intent-and-plan.md`) keeps holding for every power campaign; a predictive campaign opts out of it by its owner's explicit choice | **Decided** (Manas, 2026-12-06) |
| PD2 | **What happens when a customer answers and no agent is free is an action, chosen per campaign, from a list that will grow.** In scope now: *play a static audio* (the campaign's uploaded clip, as the abandon clip plays today). Planned, not in scope: *connect the customer to an AI agent through MagickVoice*; *dial a reserve agent on a phone number and bridge the call*. The action is built as an extension point (§4) so the later two add a kind, not a rewrite | **Decided** (Manas, 2026-12-06) |
| PD3 | **Plivo only for now, built to extend.** Predictive is offered on a campaign whose carrier declares the capabilities it needs (§4), never by testing a provider's name. Plivo is the only carrier that declares them today; VoiceLink cannot cancel a ringing call (`cancelsRinging: false`) and has no machine detection. Shared interfaces and classes to extend (§4) are part of the first build, not a later refactor. **Amended by PR2 (Manas, 2026-12-06):** any carrier that declares `cancelsRinging` qualifies, Twilio included; "Plivo only" no longer holds | **Decided** (Manas, 2026-12-06), amended by PR2. **Opt-out, pending Manas (GS9, [`gossip.md`](gossip.md)):** a carrier may declare `predictive: false` and is then never offered predictive, though it cancels ringing; GosSIP alone does |
| PD4 | **Shared lists only.** A predictive campaign uses the `pool` assignment mode: an answered call goes to whichever agent is free, so a customer owned by one agent (`strict`, `preferred`, CA3) could reach another. The two cannot be combined. New campaign and Settings must handle the conflict with care (§3), never by silently changing one of the two settings | **Decided** (Manas, 2026-12-06) |
| PD5 | **Single process only, for now.** A predictive campaign dials only while the server runs without media workers (`MEDIA_WORKERS=0`). With media workers a carrier call and an agent's station can sit in different processes, and the call must be joined to whichever agent is free; inbound refuses the same case for the same reason (IB8, IQ13, `scaling.md`). This conflicts with the plan to scale to 500 calls through media workers; lifting it is later work (§6, stage 9) | **Decided** (Manas, 2026-12-06) |
| PD6 | **Answering-machine detection is a campaign option**, off by default, offered only where the carrier declares it (Plivo). No market-specific rules: no per-country abandoned-call limits, ring times or repeat-call rules in this release | **Decided** (Manas, 2026-12-06) |

S7 ("AI calling is out of scope") still stands. PD2's MagickVoice action, when it is taken up,
needs S7 amended first.

## 2. Defaults proposed with the decisions (accepted by Manas, 2026-12-06)

| ID | Default | Status |
|---|---|---|
| PD7 | **What counts as abandoned does not change.** An answered call not joined to one of our agents within the campaign's grace (1–5 s, AG2) is abandoned, whatever the no-agent action then does. A static audio does not reach an agent, so it is counted as abandoned, as the abandon clip is today. The later actions (an AI agent, a reserve agent's phone) will each need a ruling on whether a call they take still counts | **Decided** (Manas, 2026-12-06) |
| PD8 | **The brake.** The ratio (calls per free agent) adjusts itself. Every 15 s it compares free agents with answered customers waiting, smoothed over the last minute, and moves the ratio up or down, never above the campaign's ceiling and never below 1. Every minute it counts the campaign's abandoned calls today over answered calls today: over the target, it drops straight to 1:1 until the rate recovers; if more than half the last minute's answers (with at least 20) were abandoned, it halves the ratio at once. Nothing is enforced before 50 answered calls in the day. The existing 24-hour guardrail (3% by default) stays as the last line of defence and still pauses the campaign | **Decided** (Manas, 2026-12-06) |
| PD9 | **Too few agents means 1:1.** Below the campaign's minimum (default 10 agents on the campaign and not on a break), a predictive campaign dials as a power campaign | **Decided** (Manas, 2026-12-06) |
| PD10 | **What a predictive campaign does where it cannot dial predictively** (the flag turned off after it started, media workers on, a carrier that stops declaring the capability): it dials 1:1, keeps its mode, and its health strip says why ("Dialling 1:1: predictive is off on this server"). It is never refused or paused for it | **Decided** (Manas, 2026-12-06) |
| PD11 | **Measure before changing anything.** Stages 1 and 2 (§6) ship first: live answer-rate and handle-time estimates per campaign and a simulator, alongside power dialling, with no change for callers. Building the rest waits for a go/no-go on what they show for our campaigns | **Decided** (Manas, 2026-12-06) |
| PD12 | **Retry campaigns inherit the mode** and the pacing settings, like the other inherited keys (`RETRY_INHERITED_CONFIG_KEYS`) | **Decided** (Manas, 2026-12-06) |

## 3. Choosing the mode in New campaign and Settings

The choice sits in step 4, *Agents & timing* ("Who calls, and when", CS1), because the team's
size and how contacts are shared decide whether predictive can work. The requirements, before
any mock-up:

- **Two cards, one sentence each.** *Power*: "One call for each free agent. Every customer who
  answers reaches an agent." *Predictive*: "Rings more customers than free agents so agents wait
  less. A few customers may answer when nobody is free." Power is selected by default.
- **Predictive is shown, not hidden, when it cannot be chosen,** disabled with the reason in one
  line: the account does not have it (the flag), the campaign's caller IDs are on a carrier that
  cannot do it, or the server runs media workers. With the flag off the card is not shown at all.
- **The shared-list conflict (PD4) is explained where it happens.** Choosing Predictive while the
  campaign's contacts are assigned to agents (`strict` or `preferred`) shows: "Predictive needs a
  shared list: any free agent may take any customer." with "Use a shared list" and "Keep Power".
  Choosing an assignment mode other than shared on a predictive campaign shows the reverse. Neither
  setting changes until the supervisor picks.
- **Team size is shown as a fact, not a block.** With fewer agents ticked than the minimum (PD9)
  the card says "With fewer than 10 agents this campaign will dial 1:1 until more join."
- **The predictive settings (§5) fold under the card,** with the no-agent action and its clip
  first, since a predictive campaign cannot start without one.
- **Templates** carry the mode and its settings as a section (`campaign-template-sections.ts`),
  checked as a campaign is (CT4); a template's Predictive is offered as Power where the account
  cannot use it, and says so.
- **Mode changes only while the campaign is a draft or paused,** as `assignment_mode` does, and
  every change is audited (`agency_campaign.config_changed`, AC3).

## 4. Extension points

Three interfaces carry PD2, PD3 and the two modes. Names are proposals.

- **Pacing strategy.** The pacing engine asks the campaign's strategy how many dials to place.
  `PowerPacing` is today's sum (`MIN(limit − occupied, idle)`); `PredictivePacing` adds the
  forecast and the brake (as built in phase 1, the brake's ratio only; the forecast of agents
  soon free is measured but not yet in the demand, PR14). Both are pure rules in `packages/domain`, tested without a server, and
  both stay inside the account's headroom split (MC1–MC2).
- **No-agent action.** One interface, one implementation per kind, looked up by the campaign's
  chosen kind: `static_audio` now (over `abandon-clip.ts`); `ai_agent` (through MagickVoice) and
  `reserve_phone` later. Each kind declares what it needs (a clip, a linked MagickVoice account,
  a phone number) so New campaign can validate it, and whether its outcome is abandoned (PD7).
  The wire enum starts with `static_audio` alone.
- **Carrier capabilities.** The carrier catalogue already declares `cancelsRinging`
  (`telephony/carrier-catalog.ts`). It gains `machineDetection`; predictive requires
  `cancelsRinging`, the machine-detection option requires `machineDetection`. A new carrier gets
  predictive by declaring both and passing the carrier conformance test, with no change to pacing.

## 5. Campaign settings (predictive only)

| Setting | What it does | Default |
|---|---|---|
| Dialling mode | Power or Predictive (PD1) | Power |
| Most calls per free agent | The ceiling the brake never goes above | 2.0 (1.0–3.0) |
| Target abandoned rate | What the brake aims for; kept below the pause limit so the brake acts first | 2% |
| Pause limit (exists) | `abandonment_ceiling_pct`, the 24-hour guardrail; at most the tenant's maximum, 10% unless a super admin raised it, and run at no more than it, the target kept under it (`docs/security.md` SEC17, SEC18) | 3% |
| Fewest agents | Below this, dial 1:1 (PD9) | 10 |
| When no agent is free | The no-agent action (PD2) and its clip | Static audio, required |
| Answering-machine check | PD6, where the carrier declares it | Off |

## 6. Build plan

Three phases. Each ends with the server's integration lanes, unit suites, lint and the affected
UI and Dart suites green, and its own review. The stages are the units of work inside them.

| Stage | Work | Size |
|---|---|---|
| 0 | Decisions | S, done 2026-12-06 (PD1–PD12) |
| 1 | Measure: per-campaign rolling answer probability, time to answer and handle time; forecast gauges. No behaviour change | M |
| 2 | Forecaster, brake and simulator in `packages/domain` (a discrete-event simulator to tune the brake on our numbers) | M–L |
| 3 | Settings, template section, flag, audit, the conditions check and the step 4 cards (§3) | M |
| 4 | Ring first, pick the agent at the answer: a dial with no agent, an agent-neutral panel, the longest-waiting free agent reserved at the answer inside the grace, `reserved_agent_id` written at the join | L |
| 5 | Predictive pacing and the brake live; cancelling surplus ringing calls on a carrier that can | M–L |
| 6 | The no-agent action interface with `static_audio` | M |
| 7 | The agent's waiting screen and the app's wire types (`dial_activity` for a team, not one agent) | S–M |
| 8 | Answering-machine detection on Plivo and the `machine` outcome (OD2 amended) | M |
| 9 | Later: predictive with media workers (lifts PD5) | L, not planned |

### Phase 1: foundations, no change for callers

Stages 1 and 2, plus the three extension points (§4) with today's behaviour behind them: the
pacing engine asks a `PowerPacing` strategy for today's sum, the abandon clip runs as the
`static_audio` no-agent action, the carrier catalogue declares `machineDetection` (false for
every carrier until stage 8), and `agency_predictive_enabled` is registered, off, offering
nothing. Every power campaign dials exactly as before, proved by the existing suites unchanged.
Ends with the go/no-go of PD11: the simulator run on the measured figures of real campaigns,
written up in this file. Status: **done.** §8 says what was built, §9 is the go/no-go, §10 the
rulings it needed. Manas accepted PR1–PR15 and gave the **go** for phase 2 on 2026-12-06, on the
go/no-go's figures from staging's metrics (§9).

### Phase 2: the engine, behind the flag

Stages 3 (server side: data model, contracts, validation, audit, retry inheritance, the
conditions check), 4, 5 and 6, and the metrics and alerts they need. A predictive campaign can be
created through the API and dials predictively on a carrier that declares `cancelsRinging`
(Plivo and Twilio, PR2) in single-process mode; the floor harness
and the integration lanes cover ring-first binding, the brake, surplus cancelling and
`no_agent_available`. Status: **built and reviewed** (go given by Manas, 2026-12-06): §11 says
what was built and the deviations, §12 the rulings it needed (PR16–PR34, pending Manas).

### Phase 3: product and rollout

Stage 3's console side (New campaign's step 4 cards and the conflict handling of §3, Settings,
templates), stage 7 (the station and the app), stage 8 (answering-machine detection), an e2e spec
with a simulated carrier that can cancel ringing, docs, and a pilot on one tenant. Status: **built,
reviewed and verified** (2026-12-07), on branch `predictive/phase-3`: §13 says what is built and the
two proposals pending Manas, §14 the rulings (PR35–PR56, pending Manas); the pilot has not started,
and its runbook and checklist are in `docs/operations.md` ("Predictive: the pilot runbook").

## 7. What it changes elsewhere

- `intent-and-plan.md`: the invariants "an agent is reserved before the dial; the panel is on
  screen before audio" become power-campaign invariants (PD1).
- `AgencyAbandonReason` `no_agent_available` (declared, unreachable before phase 2) is reachable on
  predictive campaigns since phase 2 (§11).
- OD2 (no `machine` outcome) is amended at stage 8; CA3 gains PD4's rule; MC1–MC2's demand becomes
  the strategy's; CS1's step 4 and CS13's Advanced gain §3 and §5; a template section is added (CT).
- Reports and the rollup must accept an abandoned call with no agent.

## 8. Phase 1: what was built

Every power campaign dials exactly as before: the dialler's, pacing's and abandonment's suites
pass unchanged, and the pieces below are either not read by anything yet or carry today's
behaviour.

**The pacing strategy (§4).** `packages/domain/src/predictive/pacing-strategy.ts`: `PacingStrategy`
(`demand(inputs)`: the dials a campaign asks for before the account's split), `powerPacing`
(one per free agent) and `loneCampaignDials`, `MAX(0, MIN(limit − occupied, demand))`. The engine
asks `pacingStrategyFor(campaign)` (`apps/server/src/agency/pacing/pacing-strategy.ts`, power for
every campaign) in `planTick`, where it used to take `pickable.length`; the demand then goes
through the same bounds as before (MC5's cap, the dialable contacts, the dial scopes, the round's
split, MC1–MC2). The demand is clamped to `[0, pickable.length]` (PR4). A strategy that asks for
none while agents are pickable is its own hold, the idle reason `strategy_held`, never
`no_contacts` (PR15); power never asks for none with an agent pickable. A seeded property test
holds `powerPacing` equal to the old law over 5,000 cases.

**The no-agent action (§4, PD2, PD7).** `packages/domain/src/predictive/no-agent-action.ts`
declares the kinds (`static_audio` alone), what each needs (`clip`) and whether its outcome is
abandoned (yes). `apps/server/src/agency/no-agent-actions.ts` holds the runners:
`static_audio` is the abandon clip exactly as `abandonAnsweredCall` played it (the clip resolved
in the campaign's tenant and account, played then hung up `abandoned`, or a bare forced end), the
same awaits in the same order; the lookups are synchronous. The action sees two bridge members
through a `Pick<>`, so the `WebRtcBridgeManager` seam is unchanged. Skipping the action turns
existing abandonment suites red, unit and integration (the counts are in the PR).

**Carrier capabilities (PD3, PD6).** The carrier catalogue declares `machineDetection` beside
`cancelsRinging`: `machineDetection` false for VoiceLink, Plivo and Twilio until stage 8 (now true for Plivo and Twilio, §13). `carrierSupportsPredictive`
reads `cancelsRinging`, `carrierDetectsMachines` the new capability; nothing read either in phase 1 (phase 2 reads them,
§11). The conformance test pins every carrier's value and both helpers (PR2, PR3).

**The flag (PD1).** `agency_predictive_enabled`: off, on tenants and accounts only, no
environment default, never in a bulk rollout, a reason to turn it on, not sent to browsers (PR1; client-exposed since phase 3, §13).
Nothing read it in phase 1 (phase 2 does, §11).

**Measure (stage 1).** Per running campaign, every 15 s, over the last 10 minutes (PR12):
- `packages/domain/src/predictive/estimates.ts`, pure: `windowSamples` (the dial half: dials of
  the window older than 75 s, paced dials only, so a dial still ringing is neither an answer nor a
  non-answer; the handle half: every call dialled within the last hour whose agent was freed in the window, talk `ended_at − bridged_at` plus the
  measured wrap-up `wrapup_ended_at − wrapup_started_at`), `estimateCampaign` (answer probability,
  time to answer p50 and p90, handle time mean and p50, each null under 20 samples; busy agents, the
  expected number free within 15 s and the expected seconds to the first free one, from each busy
  agent's elapsed time `e`: an agent on a call draws the time left (talk + wrap-up − `e`) from the
  calls whose talk is longer than `e`, one in wrap-up from the wrap-ups longer than `e`), and `buildCampaignFigures` (a closed
  period's `CampaignFigures`, which the go/no-go reads).
- `apps/server/src/db/repositories/agency/predictive-window.repository.ts`: one statement for
  every running campaign (a `LEFT JOIN`, so a running campaign with no dial is still published),
  with each campaign's live session ids; its integration test holds it equal to `windowSamples`
  on the same rows, a window wider than the hour's lookback included (the lookback bounds the
  handle half only). `apps/server/src/agency/predictive-estimates-metrics.ts`: the refresher, that
  statement and one pipelined Redis read of the sessions' states, then the gauges, one refresh at a
  time; started and stopped by the agency runtime beside the live-concurrency refresh, its first
  refresh at once (boot), inside the same one-at-a-time guard as the interval's.
- **Its cost**, on 336,000 attempts (30 days of 10 campaigns, the last hour at 100 dials a minute
  for 6 running ones, 50 live sessions each): 26.5 ms warm (`EXPLAIN (ANALYZE, BUFFERS)`, every
  buffer in memory), a bitmap scan of `idx_agency_attempts_billing` over the last hour's dials
  fleet-wide; it grows with the last hour's dials, not the table. No migration or index.
- Eleven gauges, `tenant_id` and `campaign_id` only, running campaigns only, replaced whole on each
  refresh and stale after 90 s, a null absent (never 0): `agency_predictive_answer_probability`,
  `_time_to_answer_p50_seconds`, `_time_to_answer_p90_seconds`, `_handle_mean_seconds`,
  `_handle_p50_seconds`, `_busy_agents`, `_agents_free_within_15s`, `_next_free_seconds` and the
  sample counts `_resolved_dials`, `_answered_dials`, `_handled_calls`. A row on the overview
  dashboard, "Predictive: measured", reads them with `max by (campaign_id)`. Nothing in the server
  reads them.
- **Known gap (closed in phase 2, §11):** a Redis read that failed as a whole returned every agent
  as unknown, so that interval published 0 busy agents and 0 agents free within 15 s rather than
  nothing. `getMany` now marks a failed batch and the refresher publishes no busy, free-within or
  next-free figure for that interval.
- **Its cost on the process**: the estimates themselves run on the main process (which carries call
  audio when `MEDIA_WORKERS=0`), one campaign at a time with the event loop given back between
  them; the expected first-free time is one sorted sweep over the busy agents' residuals (about
  15 ms for 200 busy agents and 600 handled calls, residuals past the first agent's last one
  skipped; it was 7 s before the review). One refresh runs
  at a time: an interval that finds the last still running is skipped.

**The brake, predictive pacing and the simulator (stage 2).** Pure and seeded, in
`packages/domain/src/predictive/`, not wired into dialling:
- `brake.ts`: PD8 and PD9 as a state machine. `adjustBrake` every 15 s (the last minute's free
  agents and waiting customers), `checkBrake` every minute (the day's rate and the last minute's
  burst), `brakeRatio` what pacing reads on each tick. Counts it cannot read (NaN, negative)
  change nothing, so a failed read never releases a 1:1 hold. Defaults from §5; the judgement calls are
  PR6–PR10.
- `predictive-pacing.ts`: `PredictivePacing`, demand `max(0, floor(ratio × (idle − waiting)) −
  ringing)` (PR11). At ratio 1 with nothing ringing or waiting it is power's.
- `simulator.ts`: one campaign, seeded (`seeded-random.ts`, mulberry32), driven by
  `CampaignFigures` (`figures.ts`): dials answered with the measured probability, times to answer,
  unanswered durations, talk and wrap-up drawn from the measured samples, the 3 s grace, a 1 s
  tick and the brake on its cadence. `power` reserves an agent before each dial and holds it while
  it rings; `predictive` rings first and joins the longest-waiting free agent at the answer, the
  customer abandoned (static audio) when none is free within the grace. Both modes draw the same
  outcome for dial *k*, so a ceiling of 1.0 gives power's talk exactly. `compare` runs both. A
  non-finite setting reads as its default (non-finite `agents` as 0), as the brake's settings do.
- Property tests: the ratio never above the ceiling or below 1, 1:1 under the minimum agents, 1:1
  at the next check after the day's rate breaches the target with 50 answered, neither rule before
  50, determinism per seed, power never abandons.

**The go/no-go script (PD11).** `apps/server/scripts/predictive-go-no-go.ts` (§9).

## 9. Phase 1 results: the go/no-go (PD11)

### Method

The script builds a campaign's `CampaignFigures` and runs power and predictive through the
simulator on the same figures, the same seeds and the same dial draws, so the difference is the
mode alone. Each run is an 8-hour calling day with a fixed team; 20 seeds per team size; the
result is the talk-time gain (predictive's agent talk ÷ power's − 1) and predictive's abandoned
rate, pooled over the seeds (abandoned ÷ answered), with the worst single day beside it. Defaults
from §5: ceiling 2.0, target 2%, 10 agents at least, grace 3 s.

Two sources:

- **The attempts table** (`--database`): every dial of the period, built into figures by the live
  estimates' own `buildCampaignFigures`. Read-only and bounded: one grouped query lists the
  campaigns in scope with their dials (a campaign with fewer answered dials than `--min-answered`
  is skipped unread), then each campaign is read by its own short statements, so one campaign's
  rows are in memory at a time (its most recent `--max-dials-per-campaign`, default 200,000) and
  no snapshot is held across the run; every statement runs read-only under
  `--statement-timeout-ms` (default 60,000). The listing still scans the period's attempts once,
  so against production run it with `--campaign`, or off-peak. One sample
  per call: time to answer and the unanswered dial's length from paced dials only (an agent's own
  dial and a wrap-up redial are not paced), talk (`ended_at − bridged_at`) and the wrap-up taken
  (measured resolutions only) from every handled call. The team is the median, over
  the hours with a dial, of the agents who had a call reserved in that hour.
- **The dialler's Prometheus histograms** (`--histograms`), where the database is not reachable:
  `agency_attempt_hold_seconds` by outcome, `agency_answer_latency_seconds`,
  `agency_wrapup_seconds`, read as bucket counts (`figuresFromHistograms`, PR13). Talk is the
  connected hold less the median time to answer. The team is the median of
  `agency_live_attempts_current` over the minutes the tenant dialled: under power every live dial
  holds its agent, so it is a floor on the team.

This session could not reach a database with real campaigns. It could read staging's Prometheus,
so the results below are staging's real figures, bucketed. The exact run is Manas's to make, on
staging (read-only; from `apps/server`, with the staging `DATABASE_URL`):

```bash
pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --json go-no-go.json
pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --ceiling 3                # the headroom
pnpm tsx scripts/predictive-go-no-go.ts --database --days 30 --seeds 20 --hours 8 --campaign <uuid> --agents 10,15,20   # one campaign
```

Options are checked before anything runs: `--days`, `--seeds`, `--max-dials-per-campaign` and
`--statement-timeout-ms` take whole numbers of at least 1, `--min-answered` of at least 0 (0
skips only a campaign with nothing to draw from), `--ceiling` 1 to 3, `--campaign` a campaign id.
A histograms file is checked for its shape first; an outcome missing from `attempt_hold` (a
tenant with no busy dial, say) counts as none, and a tenant with nothing to draw from is skipped.

### Staging's figures (30 days to 6 Dec 2026)

The two staging tenants that dialled most (`predictive/staging-histograms-2026-12-06.json`,
aggregate counts only, the tenants named A and B):

| | Dials | Answered | Time to answer (median) | Unanswered dial (median) | Talk (mean) | Wrap-up (mean) | Team (median live dials) |
|---|---|---|---|---|---|---|---|
| A | 10,982 | 20.0% | 14.8 s | 24.2 s | 49.5 s | 26.6 s | 24 |
| B | 9,224 | 14.5% | 14.8 s | 33.5 s | 52.0 s | 31.3 s | 3 |

Power's simulated talk share (talk ÷ agent time) is 0.25 for A, which the arithmetic agrees with:
five dials per answer at about 25 s of ringing each, then 50 s of talk and 27 s of wrap-up.

| Tenant | Agents | Ceiling | Talk gain | Abandoned (pooled) | Worst day | Mean ratio |
|---|---|---|---|---|---|---|
| A | 10 | 2.0 | +45.5% | 0.1% | 0.1% | 1.99 |
| A | 24 (measured) | 2.0 | +45.5% | 0.0% | 0.0% | 2.00 |
| A | 50 | 2.0 | +45.1% | 0.0% | 0.0% | 2.00 |
| A | 10 | 3.0 | +70.2% | 0.6% | 1.1% | 2.90 |
| A | 24 (measured) | 3.0 | +71.5% | 0.0% | 0.0% | 2.99 |
| B | 3 (measured) | 2.0 | 0% (dials 1:1, PD9) | 0.0% | 0.0% | 1.00 |
| B | 10 | 2.0 | +55.5% | 0.0% | 0.1% | 2.00 |
| B | 30 | 2.0 | +55.2% | 0.0% | 0.0% | 2.00 |
| B | 10 | 3.0 | +91.4% | 0.1% | 0.2% | 2.98 |

### Rerun with the live behaviour (phase 3)

Phase 3's review found that the simulator let an answered customer wait up to the 3 s grace for an
agent, where the live system abandons at once (PR17). The simulator now picks at the answer by
default (`answerWaitMs`, 0; a wait is a what-if), its brake counting each customer abandoned at once
as one who waited (as the live brake's `takeNoAgentAnswers` does), and the script says which it
simulated (`--answer-wait-ms`, and `--machine-detection-ms` for the answering-machine check's
silence). The same histograms, seeds and settings (from `apps/server`):

```bash
pnpm tsx scripts/predictive-go-no-go.ts --histograms ../../docs/predictive/staging-histograms-2026-12-06.json --seeds 20 --hours 8 --ceiling 2   # and --ceiling 3
pnpm tsx scripts/predictive-go-no-go.ts … --answer-wait-ms 3000           # the table above, reproduced exactly
pnpm tsx scripts/predictive-go-no-go.ts … --machine-detection-ms 4000     # with 4 s of detection silence on every answer
```

Abandoned to two decimals (pooled, then the worst day); the talk gain is unchanged from the table
above in every row (with 4 s of detection silence it rises by under a point, as power's reserved agent
waits through the longer ring):

| Tenant | Agents | Ceiling | With the 3 s wait (above) | Live (PR17) | Live, 4 s detection silence |
|---|---|---|---|---|---|
| A | 10 | 2.0 | 0.06% / 0.14% | 0.10% / 0.19% | 0.12% / 0.25% |
| A | 24 (measured) | 2.0 | 0.00% / 0.00% | 0.00% / 0.00% | 0.00% / 0.00% |
| A | 50 | 2.0 | 0.00% / 0.00% | 0.00% / 0.00% | 0.00% / 0.00% |
| A | 10 | 3.0 | 0.60% / 1.12% | 0.80% / 1.23% | 1.12% / 1.54% |
| A | 24 (measured) | 3.0 | 0.01% / 0.05% | 0.01% / 0.05% | 0.02% / 0.05% |
| B | 3 (measured) | 2.0 | 0.00% / 0.00% (1:1, PD9) | 0.00% / 0.00% | 0.00% / 0.00% |
| B | 10 | 2.0 | 0.01% / 0.06% | 0.01% / 0.06% | 0.01% / 0.13% |
| B | 30 | 2.0 | 0.00% / 0.00% | 0.00% / 0.00% | 0.00% / 0.00% |
| B | 10 | 3.0 | 0.10% / 0.21% | 0.12% / 0.26% | 0.21% / 0.42% |

The wait made the abandoned figures look up to a third better, and only where it matters at all: 10
agents, most at ceiling 3.0. Every row stays far under the 2% target and the 3% pause limit, so the
recommendation below stands. Detection was modelled at its worst (every answer 4 s later); a person
hanging up in the silence, and machines no longer counting as answers, are not modelled.

### Seeded database (the exact path)

The database path was run on a seeded database (two campaigns, dials drawn per call, not real data)
to prove the read and to show the brake at a higher answer rate: at 22% answered (25 agents) +38%
talk and 0.0% abandoned; at 40% answered (12 agents) +22.5% talk and 1.1% abandoned (worst day 1.4%),
the ratio held near 1.9 by the brake; at 10 agents, 1.6% (worst day 1.9%).

### What it says, and what it does not

- **At our answer rates the gain is large and the abandoned rate tiny.** With one dial in five
  or six answered, two dials per free agent rarely bring two answers at once: at the default
  ceiling agents talk about 45–55% more and the brake almost never acts. The gain falls as the
  answer rate rises (+22.5% at 40% answered on the seeded database), and that is where the brake
  starts to hold the ratio down.
- **The predictive simulated is the brake's ratio alone** (PR14): dials per free agent, not yet
  dials for agents the forecast says will be free within the ring time. That is the cautious
  half: it leaves out the extra dials (and the extra gain, and the extra risk of an abandoned
  call) the forecast would add.
- **A team under 10 gets nothing (PD9).** B's median of 3 dialling agents would dial 1:1.
- **The simulated customer waits for an agent; the live one does not** (found in phase 3's
  review). The simulator lets an answered customer wait up to the 3 s grace for an agent to free
  up before abandoning; the live system (PR17) picks at once and plays the message at once when
  nobody is free. Every abandoned figure above assumes that wait, so it reads optimistic; the
  rerun with the live behaviour is below ("Rerun with the live behaviour (phase 3)").
- **What the simulator leaves out**, each of which makes the real figure worse than the simulated
  one: the media set-up after an answer (abandoned calls today come from it, `bridge_late`, and
  those would count the same under predictive); agents' breaks and arrivals (the team is fixed);
  a list running dry; answering machines (an answer is an answer, OD2); the time-of-day swing in
  answer rates (the day uses the 30-day mix). The surplus ringing calls the brake leaves when
  agents fill up are not cancelled in the simulation; on a carrier that can cancel (phase 2) they
  would be, which helps.
- **The histogram figures are bucketed**, and talk is estimated as the connected hold less the
  median ring; their wrap-ups are every wrap-up (`agency_wrapup_seconds` has every resolution),
  where the database path counts only the measured ones (PR12). The database run is exact and is the one to decide on; it reads a campaign's figures
  with the same `buildCampaignFigures` as the live estimates.

**Recommendation: go**, for campaigns with at least 10 agents and an answer rate under about 40%,
with the default ceiling of 2.0, after the database run on staging confirms the histogram figures.
Manas decides.

**Manas's word (2026-12-06): go for phase 2**, given on these figures from staging's metrics.

## 10. Rulings made in phase 1

Manas accepted every ruling below on 2026-12-06. PR2 amends PD3: any carrier that declares
`cancelsRinging` qualifies for predictive, Twilio included. PR14 stands for phase 2 too:
predictive dials by the brake's ratio alone; the soon-free forecast is measured but not dialled on.

| ID | Ruling | Status |
|---|---|---|
| PR1 | **The flag's shape.** `agency_predictive_enabled` is set per tenant or per account, never globally and never by an environment variable; it is not offered in a bulk rollout and turning it on needs a reason; it is not sent to browsers until the console reads it (phase 3) | **Decided** (Manas, 2026-12-06) |
| PR2 | **Twilio qualifies by its capabilities.** Twilio (#144, after PD3 was written) declares `cancelsRinging`, so `carrierSupportsPredictive` offers it predictive like Plivo; PD3 says Plivo only. Alternatives: hold Twilio back until predictive is tried on it on staging (a declared `predictive: false`), or require `machineDetection` too (PR3). Nothing reads it before phase 2 | **Decided** (Manas, 2026-12-06) |
| PR3 | **Predictive needs `cancelsRinging` only**; `machineDetection` gates only the answering-machine option. §4's "a new carrier gets predictive by declaring both" read as both capabilities for both features; requiring both would keep predictive off every carrier until stage 8 | **Decided** (Manas, 2026-12-06) |
| PR4 | **The strategy's demand is clamped** to `[0, idle agents]` in the engine, so a strategy can neither send a negative demand into the split nor ask for more agents than it can reserve; ring-first dialling (phase 2) lifts the upper clamp | **Decided** (Manas, 2026-12-06) |
| PR5 | **`static_audio` needs a clip** (`needs: ['clip']`) and its outcome is abandoned (PD7). The "could not be played" log line now carries the component `agency-no-agent-action`; no alert or panel reads it | **Decided** (Manas, 2026-12-06) |
| PR6 | **The brake's steps**: up 0.1 and down 0.2 every 15 s (1:1 to 2.0 in 2.5 minutes; down twice as fast since a waiting customer costs more than a waiting agent). Down whenever a customer waited on average over the last minute; up when nobody waited and at least one agent was free on average; otherwise hold. A wait stays in the minute's average for four adjustments, so one customer who waited even a moment takes the ratio down by up to 0.8 (2.0 to 1.2) within the minute. Moving down only when waiting customers outnumbered free agents almost never fired in simulation and let 20% be abandoned | **Decided** (Manas, 2026-12-06) |
| PR7 | **"Nothing is enforced before 50 answered calls" read literally**: neither the day's-rate rule nor the burst rule acts before 50 answered today; the 15 s comparison still moves the ratio within [1, ceiling] and PD9 still applies. The other reading (dial 1:1 until 50 answered) is one line in `checkBrake`; in simulation the literal reading let a single small hour reach 3.4% | **Decided** (Manas, 2026-12-06) |
| PR8 | **Recovery from the day's breach** is at the first minute check at or under the target, with no margin; the ratio then climbs from 1. At our answer rates (15–22%) the day's rule hardly ever fires. At 40–70% answered it does most of the braking, as a sawtooth round the target: in the review's runs (10–15 agents, 8-hour days) pooled days sat at about 2.0% and single days reached about 2.2%, under the 3% pause limit but not under the target. A small margin (recover at the target less 0.25 points) would bring them under; offered, not built | **Decided** (Manas, 2026-12-06) |
| PR9 | **The burst rule** halves the ratio (never below 1) when the last minute had at least 20 answers and more than half (strictly) were abandoned; it does not hold the ratio at 1 | **Decided** (Manas, 2026-12-06) |
| PR10 | **PD9 applies on every tick**, not at the next 15 s adjustment: a team falling under the minimum dials 1:1 at once and climbs from 1 when it is back | **Decided** (Manas, 2026-12-06) |
| PR11 | **Predictive demand** is `floor(ratio × (free agents − waiting customers)) − ringing calls`: a waiting customer takes a free agent before any new dial is counted, and calls in flight never exceed ratio × free agents | **Decided** (Manas, 2026-12-06) |
| PR12 | **The live estimates' window**: the last 10 minutes, dials counted by when they were dialled and only once older than 75 s (Plivo's default 45 s ring timeout and the bridge's 30 s margin; a carrier set to ring longer, up to 120 s, would count some late answers before their ring-outs and read the answer rate high: phase 2 should take the settle from the campaign's carrier), so answers, which resolve in seconds, do not outnumber the ring-outs still to come; handle times counted by when the agent was freed, from calls dialled in the last hour; at least 20 samples per estimate; nearest-rank quantiles; failed dials are non-answers; an agent's own dial and a wrap-up redial are out of the dial figures and in the handle samples. Talk is the agent's leg (`ended_at − bridged_at`) and wrap-up the time taken (`wrapup_ended_at − wrapup_started_at`, measured resolutions only, as the supervisor's average wrap-up), never `wrapup_seconds` (the wrap-up the campaign allowed). An agent on a call is conditioned on its talk being longer than its elapsed time (a call whose talk ended earlier would be in wrap-up). Busy is `on_call` and `wrapup` only; an agent on an inbound call is forecast from the outbound samples. With no sample longer than an agent's elapsed time, the time left is taken as exponential with the samples' mean (cautious: "free now" would over-dial) | **Decided** (Manas, 2026-12-06) |
| PR13 | **Figures from histograms** (the go/no-go where the database is out of reach): each bucket's calls spread evenly inside it, the `+Inf` bucket at 1.5× the last bound, talk as the connected hold less the median time to answer, wrap-ups paired by a fixed stride; the team as the median of live dials while dialling | **Decided** (Manas, 2026-12-06) |
| PR14 | **Phase 1's `PredictivePacing` is the brake's ratio alone.** §4 has the predictive strategy add a forecast (which agents will soon be free) to the brake. Phase 1 measures that forecast (`estimateCampaign`: agents free within 15 s, the first-free time, as gauges) but the demand and the simulator do not use it yet: PD8 defines the dialling by the ratio and the brake, and dialling for agents not yet free is more dialling than PD8 describes. Folding it in (e.g. counting the agents expected free within the median time to answer as free) is phase 2's, with its own simulation and Manas's word. The go/no-go is therefore for the ratio-only predictive | **Decided** (Manas, 2026-12-06) |
| PR15 | **A strategy that asks for no dial while agents are pickable is `strategy_held`**, an idle reason of its own on `agency_tick_idle_total`, not `no_contacts` (which reads as an empty roster). No migration and no wire change: the pacing history counts it as `idle_no_agents` ("No agents free"), since its agents are spoken for by the calls in flight, which is what power records in the same state (an agent reserved for a ringing dial is not available). Not `no_slots`, which `concurrency_limit_minutes` reads as the account's limit. The campaign leaves the account's split for that tick, as with `no_contacts` (it asked for none, so its share goes to the account's other campaigns), and the tick is not quiescent: the strategy's inputs move with time, not only with events. Power never asks for none with an agent pickable, so power's behaviour is unchanged | **Decided** (Manas, 2026-12-06) |

## 11. Phase 2: what was built

With `agency_predictive_enabled` on for a tenant or account, a campaign can be made predictive
through the API and dials ring first on a carrier that declares `cancelsRinging` (Plivo and
Twilio, PR2) while the server runs without media workers (PD5), the brake holding its abandoned
calls under the target. Power campaigns dial exactly as before: the dialler's, pacing's,
abandonment's, chaos and floor suites pass unchanged.

**Settings (stage 3, 0096).** `agency_campaigns` gains `dialling_mode` (`power` by default),
`predictive_ceiling`, `predictive_target_abandoned_pct`, `predictive_min_agents`,
`no_agent_action` (`static_audio`) and `machine_detection` (stored, off), with CHECKs; on a
predictive campaign the target sits under the pause limit and the assignment mode is `pool` (PD4's
backstop). The vocabulary is `packages/contracts/src/agency/predictive.ts`. Both
validators hold the bounds (`validatePredictiveSettings`: ceiling 1–3, the target above 0 and under
the campaign's pause limit on a predictive campaign, the minimum 1–1000 whole). The conditions check
is `apps/server/src/agency/predictive/conditions.ts` (pure), run by `predictiveConditionsRejected`
(`api/routes/agency-campaigns/guards.ts`) on a create and a retry create, and on a PATCH inside its
write under the campaign row's lock (`writeCampaignPatch`, PR33), after the shape 400s and the
existing carrier, announcement and assignment checks, in this order (PR24):
1. `predictive_not_enabled` (409): the flag is off and the request makes the campaign predictive;
2. `dialling_mode_locked` (409): the mode changes while the campaign is neither a draft nor paused;
3. PD4, both directions (409): `predictive_needs_shared_list` when the request makes a campaign
   predictive whose contacts are assigned to agents, `shared_list_needed_by_predictive` when it asks
   a non-shared assignment of a predictive campaign; neither setting is ever changed for the
   supervisor (a request that sets predictive and `pool` together is fine);
4. `predictive_carrier_not_capable` (409): the carrier does not declare `cancelsRinging`;
5. `predictive_needs_clip` (400): `static_audio` with no abandon clip, or the clip cleared;
6. `machine_detection_not_supported` (409): asked where the carrier does not declare it (every
   carrier today).

Each check fires on what the request changes (PR25): a predictive campaign whose flag was turned off,
or whose carrier stopped declaring `cancelsRinging`, can still be edited (it dials 1:1, PD10). A
mode change and any of the six settings are audited by `agency_campaign.config_changed` as every
campaign field is (AC3). A retry campaign inherits the mode and its settings (PD12,
`RETRY_INHERITED_CONFIG_KEYS`), also while the flag is off; an override that makes a power parent's
child predictive needs the flag (PR28). A template's `dialling` section holds the six fields, gated by
the flag as `assignment` is by its own: where the flag is off it fills in as Power with a
`section_flag_off` note (§3's "offered as Power … and says so"); it is checked as a campaign is (CT4)
for what a template can hold: bounds, the target under the `safety` section's limit (or the built-in
3%), PD4 when `assignment` is set, the carrier and machine detection when `numbers` is set (PR29). The
console carries the section hidden and names the six settings in Activity, and its health strip has
a minimal line for the stall `predictive_one_to_one` ("Dialling 1:1: …"); its screens are phase 3's.

**Ring first, pick the agent at the answer (stage 4).** `AgencyDialer.dialPooled`
(`apps/server/src/agency/agency-dialer.ts`, the contract in `agency/predictive/pooled-dialing.ts`):
pacing inserts the attempt with `reserved_agent_id` NULL (`createPooled`), the dialler builds an
agent-neutral panel at the dial (no `booked_by_me`; the caller ID from the pool, never an owner's
dedicated number) and places the leg unbound, as late binding does. Nobody is told anything while it
rings: no `reserved`, no per-agent `dial_activity` (a team-level meaning is phase 3). Until the
answer its command carries no session (`UNBOUND_POOLED_SESSION`, `isPooledUnbound`), and every
session-keyed path (the release, the frames, the lease, the station grace, the reconnect, inbound's
supersede) passes it over. At the carrier's answer `onPooledAnswered` asks pacing's candidate source
(the campaign's stations this process holds now, from the station registry, falling back to the
last tick's sessions; less the sessions a waiting inbound caller is sticky to, and with the number
of callers waiting, IQ2: `pooledPickCandidates` in `pacing/inbound-hold-back.ts`) and runs ONE Lua
script, `RESERVE_POOLED_SCRIPT` (`AgentStateMachine.reservePooled`). With callers waiting, the script
first passes over the `n` longest-idle candidates that are `available` as it reads them and whose
station can take inbound calls (IQ46), the inbound hold-back applied on the agents' state at the
answer, never on a tick's order (an agent who has left `available` since is not held in place of
one free now); this is `holdBackForInbound`'s rule exactly, pinned against it on real Redis. Then,
among the candidates left whose hash is `available` with none of the `available` guard's fields
(`manual`, `softphone`, `inbound`), the smallest `since` (ties on the session id), moved to
`reserved` for this attempt in the same step, so two answers racing for one agent cannot both take
them. With nobody waiting it is the one pass it always was, with no sort. Then, synchronously, `reserved` goes to
that agent's socket and `bindBorrowedBrowserLeg` binds it (late binding's order and re-entrancy);
`reserved_agent_id` is written after the bind, off the grace's path (`bindPooledAgent`, only while
NULL or already this agent, tried twice: every later action on the call finds it there); the answer
itself is issued to the row as the pick starts, not after it, so the row reads `answered` while the
pick is out, and from there the call is an ordinary late-bound one (on call, wrap-up, outcome). Nobody
free, or Redis failing: `no_agent_available` and the no-agent action. A picked agent whose station
fails at the bind is released at once (never left `reserved`), told `released` if the panel reached
them, and the customer gets the no-agent action, the reason `station_lost` or `bind_failed` (PR17).
No second pick is tried. The reaper's sweep never reaps a pooled attempt: it is in the dialler's
`activeAttemptIds()` from before the dial to its settle.

**Measured bind latency.** Answer → the picked agent's socket bound
(`agency_pooled_bind_latency_seconds`), on a warm process with real Postgres and Redis, 20 agents,
200 answers in bursts of 20 at once: p50 2–4 ms, p99 5–9 ms over five runs, against the late-binding
criterion of p99 under 150 ms. Measured from the fake carrier's answer, so a real carrier's webhook
transit is not in it; the production histogram includes it.

**The no-agent action (stage 6).** `noAgentActionKindOf` reads the campaign's `no_agent_action`
(an unknown kind runs `static_audio`, never an open line); `static_audio` plays the campaign's
abandon clip (`abandon_announcement_id`, PR16) on the pooled path exactly as on the power path. The
registry stays open for `ai_agent` and `reserve_phone`, not built.

**Predictive pacing (stage 5).** `apps/server/src/agency/predictive/runtime-conditions.ts` decides,
per tick, the path of a predictive campaign, and the health read uses the same rule:
- **1:1 by the power path** (an agent reserved before each dial) when predictive cannot run (PD10):
  `agency_predictive_enabled` off now (read per campaign, cached up to 10 s and refreshed by the
  supervise pass; a failed read is off), media workers (`MEDIA_WORKERS > 0`), or the carrier no
  longer declaring `cancelsRinging`; and (PD9) fewer agents than `predictive_min_agents` in
  `available`, `reserved`, `on_call` or `wrapup` (a break, offline or a lapsed lease does not
  count). In that order, the first reason is the stall `predictive_one_to_one` on the campaign's
  health (`agency/predictive/one-to-one-read.ts`, through the stats route) and the gauge
  `agency_predictive_one_to_one`. The campaign keeps its mode and is never paused or refused for
  it. Pooled calls placed before the fall back that still ring each keep a free agent for their
  answer (power reserves only the rest), and what rings above `FLOOR(1 × (free + 1))` is
  cancelled where the carrier can (PR31). The answer's candidates are the campaign's stations held
  now, so a paused campaign's ringing calls are still answered by its free agents.
- **Ring first otherwise**: the demand is `PredictivePacing(brakeRatio)` with the idle agents after
  the inbound hold-back, what is ringing from the dialler, and no waiting customers (nobody is
  queued; the brake gets them from the dialler instead). PR4's upper clamp is lifted for this path
  only; everything after is power's bounds (MC5, the dialable contacts, the dial scopes, the
  round's split, the pending-dial ledger). The contacts are claimed inside the account's claim lock,
  so MC4's one live call per number holds across a predictive and a power campaign.
  Ratio 1 (the brake's 1:1) still rings first: under power an agent is reserved while their dial
  rings, so the brake would never see a free agent and could never climb.
- **The brake runtime** (`pacing/predictive-pacing-state.ts`): per predictive campaign the process
  leads, in memory, from 1:1 (PR18). Every 15 s `adjustBrake` with the free agents, the answers that
  found nobody since the last adjustment (`takeNoAgentAnswers`) and the PD9 count; every 60 s
  `checkBrake` with today's and the last minute's answered and abandoned calls, one statement for
  all the process's predictive campaigns (`predictive-brake.repository.ts`, the guardrail's
  predicate; "today" is the campaign's own calendar day, PR19, in UTC for a campaign whose zone
  `Intl` or Postgres does not know, asked of Postgres once per zone and remembered,
  `predictive-brake-zones.test.ts`), a failed read changing nothing. The
  statement reads the asked campaigns' answers of the last 26 hours once, by an index range on
  `answered_at`, before joining them to the campaigns: its cost follows all campaigns' answered
  calls of the last 26 hours (the range is on `answered_at` alone, the campaigns a filter on it, as
  the 24-hour guardrail's read is), never a campaign's history (`predictive-brake-plan.test.ts`). A
  PD10 fallback holds the ratio at 1 (PR20).
- **Surplus cancel**: on a ring-first tick, what rings above `FLOOR(ratio × (free + 1))` for 2 s is
  hung up, newest first, only on a carrier that declares `cancelsRinging` (PR21). A dial still
  being placed counts towards the excess but is never hung up; the surplus clock keeps running
  until the rest is placed and cancelled (`surplusToCancel`'s `cancellable`). A cancelled dial
  ends `canceled`, its contact back at once, uncharged (`endCancelledRinging`: neither
  `attempt_count` nor the our-fault ledger moves, and the refusal breaker does not hear of it); a
  dial answered before the hangup lands is kept as a call.

**Observability.** Per predictive campaign: `agency_predictive_ratio`, `agency_predictive_one_to_one`
(by reason), `agency_predictive_day_abandoned_pct` and `agency_predictive_target_abandoned_pct`
(the leader's snapshot, every 15 s); `agency_predictive_surplus_dials_total` (`placed`: each call
in flight above the free agents counted once, by the tick that placed it; `cancelled`: each hangup
sent); `agency_pooled_reserve_total` (`reserved`, `none_free`, `error`, for answers still on the line);
`agency_bind_total` for a picked agent's bind (`bound`, `station_lost`, `bind_failed`, joining the
abandon reasons as late binding's does); the answer-to-agent wait
and the pooled bind latency histograms; `agency_abandoned_reason_total{reason="no_agent_available"}`.
The alert `agy-predictive-abandoned-near-target` warns when a campaign's day rate stays above 80% of
its target for 10 minutes (the day's gauge is published only from 50 answered calls, as the brake
gates its day rule), before the brake drops it to 1:1 or the guardrail pauses it
(`docs/operations.md`, "Alert runbooks"); the overview dashboard's **Predictive: engine** row shows
them all.

**Reads with no agent (§7).** Every read that joins `reserved_agent_id` was checked: campaign
figures (`/stats`, the 24-hour guardrail, the Insights rollup, the campaign report and exports)
count an answered call with no agent, per-agent figures never attribute it, and lists show it with
no agent (the report prints "Not reserved to an agent", unrated). One read changed: an agent's My
calls bounded its range by their first session in the account, which a pooled call bound after it
was placed could fall before; the bound allows an hour (PR22). Pinned by
`test/integration/agency/predictive-agentless-reads.test.ts`. The 0028/0030 triggers need no change.

**End to end on the floor harness.** `test/integration/load/floor-predictive.test.ts` runs the
engine through one real `AgencyRuntime` over real Postgres and Redis (`floor-harness.ts`, its
carrier now modelling a pooled dial: `answered` alone, then `bridged` from inside the bind, which
names the agent; the engine's clock passed in through `AgencyRuntimeOptions.pacingNow` so the
brake's 15 s and 60 s cadence is driven without waiting): ring first at scale (14 agents, the
ratio climbing to 2, every answer bound to exactly one agent, the day's rate under target); two
answers for one free agent; the station lost between the pick and the bind; surplus cancel when
agents fill up, and none on a carrier that cannot (that campaign dials 1:1 and holds its free
agents for the calls still ringing); the brake tripping to 1:1 after 50 answered and recovering;
PD9; each PD10 fallback mid-run (the flag, media workers, the carrier), never paused, the mode
kept; MC4 and the account's split with a predictive and a power campaign sharing numbers. Seeded;
run under several `LOAD_SEED`s (in the PR). At a staging-like answer rate (about 16%) with 14
agents at the default ceiling it abandoned no call; with every dial answered it reaches the 2%
target after about 50 answers and holds at 1:1, as §9's simulation said.

**Reviews.** Two independent reviews of the diff (runtime, concurrency and SQL; domain, API and
tests) found the fall back to 1:1 and a pause stranding the pooled calls still ringing (fixed,
PR31), the answer's pick with no deadline inside the grace (fixed, PR32), the brake's minute
counting only ended calls (fixed: a call answered and still talking counts), the carrier's name in
the refusals, and test gaps (closed). A final review by five more reviewers with fresh context found
and fixed: an agent bound during its own dial left on a dead call when the dial then failed; the
answer written after the pick; the brake's counts reading every answered attempt (now an index
range, with a plan test); a 1:1 spell shorter than the cadence not resetting the ratio; a new
campaign's first day check up to a minute late; a tick in flight reviving a relinquished campaign's
state; two PATCHes at once beating the conditions (PR33); vendor names in the refusals; the
near-target alert firing on a handful of answers. A second round of five reviewers with fresh
context found and fixed: a campaign switched to power while its pooled calls rang holding no agent
for them (PR31); the pause limit and the target of two PATCHes at once beating each other (a 500),
and the flag not read under the lock where a PATCH only became "makes it predictive" there (PR33);
the brake's counts still walking each campaign's whole history under a nested loop (now read once
before the join, its plan test forcing the loop's shape); the flag read inside a ring-first tick
coming after its lead check, so a lead given up meanwhile was partly brought back; a stale
assertion in the reaper's pooled test; a retry of the agent's write reading as another agent's;
the console's 1:1 line promising a return to predictive for a server setting or a carrier; tests
for the pooled bind's counters, its retry, a cancel that throws and the brake's `forget`. Left as
they are, stated here: a pause (the
guardrail's included) does not stop a ring-first batch already being placed, as it does not stop
power's, but the batch is ratio × free agents with no agent behind each call (one batch, a second
or so); a pick that finds Redis slow or failing is counted `no_agent_available` and slows the brake
like a customer who waited (PR32); a predictive campaign's per-agent dials and connect rate count
only the answered calls bound to the agent, so they read near 100% beside power's (what per-agent
dials mean on a predictive campaign is for phase 3's reports); a ring-first batch is sized at
plan time and does not re-check the free agents between its dials (bounded by ratio × free; the
surplus cancel and the brake answer an over-dial); PR12's note that the live estimates' 75 s settle
should come from the campaign's carrier is not done (nothing dials on the estimates, PR14; phase 3
or later); the inbound hold-back at the answer of a campaign
no longer ticked uses the account it was last ticked under, and none after the process restarts; a
pause or a stop cancels nothing still ringing (PR31), so answers beyond the free agents get the
no-agent action; a hangup sent as surplus that crosses an answer the carrier never reports is
settled `canceled`, as the carrier's own end says; the brake's minute read in flight at shutdown is
not waited for (it can only log when the pool closes); the near-target alert's threshold (PR34).

### Deviations from the plan, with reasons

- PD7's reason on the pooled path: the brief said "no agent free, or the bind fails →
  `no_agent_available`"; a failed bind keeps `station_lost` / `bind_failed` (PR17).
- The static-audio clip is the abandon clip, not a column of its own (PR16).
- The 1:1 of PD9 and PD10 dials by the power path, not ring first at ratio 1, so it is exactly
  power's behaviour (PD9's "dials as a power campaign"); the brake's own 1:1 rings first.

## 12. Rulings made in phase 2 (default, pending Manas)

| ID | Ruling | Status |
|---|---|---|
| PR16 | **The static-audio clip is the campaign's abandon clip** (`abandon_announcement_id`): `static_audio` plays it on the pooled path as it always has on the power path; there is no second clip column | Default, pending Manas |
| PR17 | **No waiting inside the grace, and one pick.** At a pooled call's answer the longest-waiting free agent is picked at once; with nobody free the no-agent action runs at once (the simulator lets a customer wait up to the grace for an agent to free up; the live system does not queue). A picked agent whose station fails at the bind is released and the customer gets the no-agent action, abandoned `station_lost` (the socket gone, the panel not sent) or `bind_failed` (the bridge refused), keeping those reasons' meaning (a workstation fact, not a pacing one); `no_agent_available` only when nobody was picked. No second pick is tried (another round trip inside the grace). The brake counts all three as a customer who waited | Default, pending Manas |
| PR18 | **The brake lives in the leader's memory**: a new leader, a restart, a pause, a stop, a switch to power or a lost lease starts it again at 1:1 | Default, pending Manas |
| PR19 | **"Today" for the brake's day rate** is the campaign's own calendar day, from midnight in its `default_timezone` (UTC when it has none or it is unusable: `Intl` refuses it, or Postgres's own zone database does not know it, for that campaign alone, so one zone cannot fail the statement for every campaign; a legacy name Postgres lacks is cut in its current name). The campaign figures cut "today" by their own rule (`AGENCY_RESOLVED_ZONE_JOIN_SQL`: Postgres's zone list, else UTC), so for a legacy name or an abbreviation such as `EST` the brake's day and the figures' day can differ; "the last minute" is answers in the last 60 s; answered as every attempt with `answered_at` (a call still in conversation included), abandoned by the guardrail's predicate (an ended call) | Default, pending Manas |
| PR20 | **A PD10 fallback holds the brake at 1** (as PR10 does for PD9): the ratio climbs from 1 when predictive can run again; the minute check keeps running, so a day-rate hold survives the fallback | Default, pending Manas |
| PR21 | **Surplus cancel**: only what rings above `FLOOR(ratio × (free agents + 1))` (one agent's slack over PR11's allowance, so a one-agent wobble cancels nothing), only once the excess has lasted 2 s, newest first, never a dial being placed or answered (a dial being placed counts towards the excess, as it does in pacing's sum, and the part of a lasted excess still being placed is cancelled at the first tick that finds it placed and still over, without a second 2 s), only on a carrier that declares `cancelsRinging`; on the ring-first path, and on a fall back to 1:1 at ratio 1 (PR31). A cancelled dial is `canceled`, its contact back at once and uncharged; it counts as a placed dial in the campaign's figures (dials, connect-rate denominators) and is never an agent's | Default, pending Manas |
| PR22 | **My calls includes a predictive call bound to the agent at the answer** even when it was placed before their first session in the account: the list's first-session bound allows an hour | Default, pending Manas |
| PR23 | **A no-agent abandon is charged to the customer's allowance** like any abandoned call (the existing `abandoned` retry policy). `contact-settlement.ts` already records this as open; it is now reachable on predictive campaigns. Not charging it is a one-clause change | Default, pending Manas |
| PR24 | **The conditions check's order**: the flag (only when making a campaign predictive), the mode lock, PD4, the carrier, the clip, machine detection; after the shape 400s and the existing carrier, announcement and assignment checks. The flag first: "pause it first" for a mode the account cannot have would mislead | Default, pending Manas |
| PR25 | **Each check fires on what the request changes** (PD10): a PATCH of a predictive campaign is not refused because the flag was turned off later or its carrier stopped declaring `cancelsRinging`; the carrier is checked on making it predictive or changing the carrier, the clip on making it predictive, changing the action or clearing the clip | Default, pending Manas |
| PR26 | **The target is held under the pause limit on a predictive campaign only**, as the CHECK is: a power campaign may keep a pause limit under 2%. The refusal names the target when the body sends it or the mode, else the pause limit | Default, pending Manas |
| PR27 | **Machine detection is judged whatever the mode** (it is the carrier's option, PD6), when the request sets it or changes the carrier; every carrier refuses it until stage 8. On a template it is refused while no carrier declares it, whether or not the template holds `numbers` (one that asked for it would make every campaign created from it refused) | Default, pending Manas |
| PR28 | **A retry campaign inherits predictive as is** with the flag off (PD12 with PD10); an override that makes a power parent's child predictive needs the flag; the child is judged as a draft | Default, pending Manas |
| PR29 | **The template section `dialling`** sits after `assignment`, gated by `agency_predictive_enabled`; where the flag is off it fills in as Power with a note. A template is not checked for the clip (no section holds `abandon_announcement_id`; the create checks it), nor PD4 against an `assignment` it leaves unset (the chain decides it; the create answers 409). Nor is the target judged against a `safety` section the template inherits from its organisation template (only its own, or the built-in 3%): a create from it answers the 400 | Default, pending Manas |
| PR30 | **The ceiling** accepts any finite value from 1 to 3 (no two-decimal limit; the brake keeps its ratio to two decimals) | Default, pending Manas |
| PR31 | **Pooled calls still ringing when ring-first stops.** On a fall back to 1:1 (PD9, PD10): one free agent is held for each call still ringing, so its answer finds somebody, and what rings above `FLOOR(1 × (free + 1))` is cancelled where the carrier can. On a switch to power while the campaign runs (a pause, the switch, a resume between two ticks): power holds one free agent for each that still rings, and cancels none. On a pause or a stop (or any campaign no longer led): nothing is held or cancelled, and the ringing calls are still answered by the campaign's free agents, the answer's candidates being the campaign's stations held now; answers beyond them get the no-agent action | Default, pending Manas |
| PR32 | **The pick at the answer has a deadline**: the attempt's grace less 500 ms (at least 250 ms). Past it the customer gets the no-agent action (`no_agent_available`, the pick counted `error`), and an agent a late reply reserved is handed back | Default, pending Manas |
| PR33 | **A PATCH's conditions judged under the campaign row's lock.** A PATCH naming a field the conditions read (the mode, the assignment mode, the carrier, the clip, the no-agent action, machine detection), the target or the pause limit is judged inside its write, on the row as locked: the conditions and the predictive bounds (the target under the pause limit, PR26), so two PATCHes at once cannot together make a predictive campaign with no clip, off the shared list or with its target at its pause limit, and answer the same 409 or 400 as alone, never a 500. The flag is read by the route, outside the lock, when the PATCH makes the campaign predictive on the row it read; under the lock only when it makes it predictive there alone (another PATCH switched it to power meanwhile) | Default, pending Manas |
| PR34 | **The near-target alert warns at 80% of the target for 10 minutes.** At our answer rates (15–22%) the day's rate seldom nears the target. At 40–70% answered the day rule settles into PR8's sawtooth round the target, so the warning can stay on for much of such a campaign's day while the brake does its normal work. Kept as the brief's early warning; the alternatives are to warn only above the target, or to build PR8's margin (recover at the target less 0.25 points), which would also bring those days under it | Default, pending Manas |

## 13. Phase 3: product and rollout

### Two proposals pending Manas

Both are open questions, not built: the server behaves as phase 2 left it until Manas decides.
The screens and reports show both figures apart, so they read true under either answer, and the
attempt carries what each needs (0097: `pooled`, `surplus_cancelled`).

| ID | Proposal | Today | Status |
|---|---|---|---|
| PR23-alt | **A "no agent free" abandon on a predictive campaign does not spend the customer's attempt.** It is our pacing's fault that nobody was free, not the customer's: settle it on the our-fault ledger (`agency_contacts.our_fault_attempts`, bounded by `OUR_FAULT_REDIAL_BOUND`) and redial later, as an `agent_disconnected` call is. A `station_lost` or `bind_failed` abandon on the pooled path would follow the same rule | PR23: charged to the customer's allowance like any abandoned call (`abandoned` retry policy) | **Proposed, pending Manas** |
| PR21-alt | **Rings cancelled as surplus are not dials.** A ring pacing hung up before any answer (`surplus_cancelled`) reached nobody and was our choice: leave it out of the campaign's dials and the connect rate's denominators, and show it apart as "Rings cancelled" | PR21: counted as a placed dial in the campaign's figures (dials, connect-rate denominators), never an agent's | **Proposed, pending Manas** |

How the screens hold under either answer: the campaign's predictive panel shows "No agent free"
abandons and "Rings cancelled" as figures of their own beside the dials, and says whether the
rings are counted in the dials (one line of copy changes if Manas takes PR21-alt). Per-agent
figures never count either: neither is an agent's call.


### What phase 3 built

Status: built (2026-12-07), reviewed; the pilot not started.

- **The attempt's markers (0097).** `pooled` (a dial placed ring first, its agent picked at the
  answer) and `surplus_cancelled` (a ring pacing hung up as surplus), written by `createPooled` and
  `endCancelledRinging`. Catalogue only, measured on two million attempts (`db-hygiene.md`).
- **What the console needs to offer the mode.** `GET /proxy/agency/carriers` says per carrier
  `supports_predictive` and `supports_machine_detection` (the catalogue's declarations), and
  `media_workers` for the server; `agency_predictive_enabled` is client-exposed (PR1).
- **The no-agent clip on a carrier whose stream follows the answer (PR35).** A fix of a phase 2
  defect the e2e spec found: the clip was never heard on Plivo or Twilio.
- **Monitoring.** The campaign stats' `predictive` block (`predictive-today.repository.ts`, one
  statement by an index range, about 11 ms warm), the health strip's 1:1 reasons with their numbers,
  Live floor's card, and the Health tab's "Predictive dialling" panel (`docs/insights.md`;
  PR36–PR41).
- **Per-agent figures (PR42).** A pooled call is a call the agent took, never a dial placed for
  them: Insights' Agents tab (IN15), the roster, the agent record and Compare agents (CP19), Team
  performance (TP21, no visible change), the reports (RP17), My day and the app's own figures.
- **The station and the app (stage 7, PR43, AS21).** The `team_dial_activity` frame and the
  waiting screen's copy for a predictive campaign, in the console and the Flutter app; an older app
  build ignores the frame.
- **Answering-machine detection (stage 8, PR44–PR46).** Synchronous detection on Plivo and Twilio,
  a machine hung up before the answer is anchored, the `machine` outcome (OD2 amended, PL17, 0098),
  the carriers' `machineDetection` declared true and pinned by the conformance test.
- **The no-agent message in the console (PR47–PR50).** `GET`/`POST /proxy/agency/abandon-clips` and
  its preview: the account's clips listed, uploaded through the inbound recording pipeline and
  played; `abandon_announcement_id` typed on the campaign.
- **Choosing the mode in the console (PR51–PR53, `docs/campaign-setup.md` CS27–CS38).** The "How to
  dial" block on Agents & timing in New campaign and Settings (the two cards, the reasons Predictive
  cannot be chosen, PD4's prompt both ways, the team-size fact, the Predictive settings fold with the
  message first, the mode lock), the template editor's `dialling` section, and the retry dialog's
  line for a predictive parent (CS37).

## 14. Rulings made in phase 3 (default, pending Manas)

| ID | Ruling | Status |
|---|---|---|
| PR35 | **The no-agent clip waits for the carrier's media**, up to 5 s (`CLIP_MEDIA_WAIT_MS`). Plivo and Twilio open their stream only after our answer XML, and a ring-first call (and a power call whose agent's station is gone at the answer, or whose late bind fails) decides there is nobody before the stream exists: it used to give up and hang up bare. A stream that never comes still ends in a hangup. On staging, 9 answer-time abandons in 30 days, none with a clip configured, so no customer lost a clip there; the fix is self-contained and can ship to main on its own **Amended (review, 2026-12-08):** it waits only for a carrier stream that has not opened yet; a carrier socket that was open and has closed gives up at once (no silence where no clip can play), and the time waited is logged (`waitedMs`). | Default, pending Manas |
| PR36 | **The health read's day is the brake's** (PR19): today's answered and abandoned are the brake's counts, and the rate is withheld ("Not judged yet") under the brake's 50 answered (PD8, PR7), as the near-target gauge is | Default, pending Manas |
| PR37 | **The ratio on screen comes only from the process that leads the campaign** (PR18), null where it does not and on a campaign not running; a 1:1 path reads 1 with its reason. The strip's agent count is the floor's tally, which can differ from the tick's Redis read for a moment | Default, pending Manas |
| PR38 | **Figures the open proposals touch are shown apart and say how they are counted.** Rings cancelled: "Counted in the campaign's dials and connect rate" (PR21 as it stands; one constant changes if Manas takes PR21-alt). No-agent abandons: "Counted as abandoned calls" (true under PR23 and PR23-alt). The 24-hour pause limit is never drawn on the meter of today's rate: it is a line of words naming its own window | Default, pending Manas |
| PR39 | **Dials are counted by when they were placed, answers by when the customer answered.** The answer-to-agent wait is the median and 90th percentile of `bridged_at − answered_at` over today's ring-first calls joined to an agent (a call joined after its grace included, though abandoned) | Default, pending Manas |
| PR40 | **Surplus dials placed are not shown on the console**: they live in Prometheus (`agency_predictive_surplus_dials_total`) and in the process's memory, which a restart resets; rings cancelled are shown instead, from the attempts | Default, pending Manas |
| PR41 | **Today's predictive figures are read per request**, not cached with the stats' other SQL, so they are never behind the live ratio they sit beside (one index range, about 11 ms warm) | Default, pending Manas |
| PR42 | **A pooled call is a call the agent took, never a dial placed for them, per call.** Per-agent dials and both connect-rate counts take non-pooled attempts only; "Calls taken" is shown beside them; a connect rate with no dial of the agent's own reads "—" ("rung for the team"), never near 100%; Compare withholds it (`rung_for_team`) so no finding fires on it; handled, talk and success figures keep every call the agent handled. Campaign figures are unchanged. Rows before 0097 read as dials (not backfilled). The Agents tab reads calls taken live, since the Insights rollup has no pooled measure; a rollup measure (a migration) is the exact fix, proposed for later **Amended (review, 2026-12-08):** the Agents tab reads calls taken in the Insights rollup's own snapshot, over the buckets it has folded in, so a lagging rollup never takes a pooled call out of an agent's own dials; a bucket marked again keeps its old pooled calls as dials until rebuilt. | Default, pending Manas |
| PR43 | **The team's dial activity is a new event, `team_dial_activity`, a yes or no**, not a new meaning of `dial_activity` (which an old build would read as "a dial is ringing for you"), not a count. Sent on a change, at most once a second per campaign, to the campaign's available agents only; an agent entering available is told the value; `ready` carries it only on a predictive campaign, which is how a client knows the mode. Nothing is added to the answer path (AS21) | Default, pending Manas |
| PR44 | **Answering-machine detection is synchronous, 4 s at most** (`MACHINE_DETECTION_MAX_SECONDS`): Plivo `machine_detection=true` with no callback URL, Twilio `MachineDetection=Enable` with no `AsyncAmd`. The carrier holds its answer until the verdict, so our answer, the pooled pick and the abandonment grace (AG2) all start after detection: a machine is never bound to an agent, and detection time never makes a person count as abandoned. The cost: a person may hear up to 4 s of silence after picking up (on Twilio usually about 1.2 s after a short greeting). Asynchronous detection is never used: it answers first and its verdict can come after an agent was joined | Default, pending Manas |
| PR45 | **A machine is neither answered nor abandoned.** It has no `answered_at`, so it is out of every answered denominator (the 24-hour guardrail, the brake, the live estimates, connect figures) and not a customer who waited; it is a placed dial. Outcome `machine`, an automatic outcome (OD2 amended), retried by default 120 minutes apart, 3 calls in all, on the customer's ledger. Only paced dials ask (an agent's own dial and a wrap-up redial never do); a verdict nobody asked for or after the answer is ignored; `unknown` is a person, a fax a machine; the agent of a power dial is told "No answer." | Default, pending Manas |
| PR46 | **Plivo's synchronous mode is taken from its older documents, not verified live**: that with no `machine_detection_url` Plivo holds `answer_url` until its verdict and sends `Machine` there. If Plivo answers first instead, the option is inert (people still reach agents). It is checked on staging before any campaign uses it (the pilot runbook keeps it off for the pilot's first week) | Default, pending Manas |
| PR47 | **The no-agent clip is chosen and uploaded in the console** (a gap found in phase 3: no route listed or created a campaign's abandon clip, so a predictive campaign could never be saved from the console). A campaign's clips are the account's active audio announcements: `GET`, `POST` and the preview `GET …/:id/audio` under `/proxy/agency/abandon-clips`; list and preview at `agency.campaigns.read` (whoever reads the settings can hear the clip), upload at `agency.campaigns.write`; behind `agency_dialer_enabled`, not the inbound flag; no agent reaches them. `abandon_announcement_id` is typed on the campaign | Default, pending Manas |
| PR48 | **One store of recordings.** An upload goes through the inbound recording pipeline (the same limits, decoder, codes and storage prefix), so an abandon clip also shows among the inbound route editor's recordings, which already refuses to delete a file an active announcement uses. A clip's name is free among all the account's recordings and active clips (else 409 `abandon_clip_name_taken`, nothing written) | Default, pending Manas |
| PR49 | **An unknown, inactive or other account's clip** answers 404 `announcement_not_found`, as the campaign create and PATCH do | Default, pending Manas |
| PR50 | **No delete, rename or deactivate of a clip yet**: clips accumulate; the list shows the newest 200. The upload shares the roster upload's known headerless-multipart hang (pinned `it.fails`, `docs/status.md`) | Default, pending Manas |
| PR51 | **Choosing the mode in the console** follows §3 as written, with the judgement calls in `docs/campaign-setup.md` CS27–CS44: the "How to dial" block on Agents & timing (flag off: not shown, nothing predictive sent); Predictive disabled with one line for the carrier, then media workers, each reason worded once (`PREDICTIVE_REASON_CLAUSE`, CS43) and used by the cards, the strip, Live floor and the panel; a predictive campaign that cannot dial predictively keeps its mode and says "Until that changes, this campaign dials 1:1." (PD10), unless its carrier was chosen in this edit (always so in New campaign), where the save would be refused (409 `predictive_carrier_not_capable`) and the line says so (CS42); the message chosen first under Predictive, and a predictive campaign without one a finding that holds Save and Start; the mode locked outside draft and paused ("Pause the campaign to change how it dials."), the other settings still editable; the template editor shows the section with no team-size fact and does not disable Predictive (the server's check judges the carrier on save) | Default, pending Manas |
| PR52 | **The answering-machine switch is offered under Predictive only, but a switch that is on is never hidden.** A power campaign with it on shows it and can only turn it off; choosing Power turns it off and says so ("The answering-machine check was turned off: it is offered with Predictive only.", CS40). PR27 judges machine detection whatever the mode and stage 8 ships it on Plivo and Twilio, so a power campaign could use it too (agents would stop hearing machines): offering it ON to power campaigns is a question for Manas | **Question for Manas** |
| PR53 | **The campaign's message (its abandon clip) is offered for every campaign** (CS39): first in the Predictive fold while Predictive is chosen, else in Agents & timing's Advanced beside the abandonment limit, the flag on or off; sent whenever it changed. Insights' "Fix" for a missing message links to `…/settings#abandon-message`, which opens whichever place the campaign shows. Before phase 3 no screen offered it at all | Default, pending Manas |
| PR54 | **Hidden predictive numbers neither hold nor fail a save**: the ceiling, the target and the fewest agents are judged only while Predictive is chosen; under Power they are sent only within the server's bounds (CS41) | Default, pending Manas |
| PR55 | **No surplus cancel on a campaign that detects answering machines.** With `machine_detection` on, pacing never surplus-cancels its ring-first dials, on the ring-first path (PR21) or the 1:1 fall back (PR31), and a dial placed with detection is never cancellable even after detection is turned off. Synchronous detection (PR44) holds the carrier's answer up to 4 s after a person picks up, so a dial that reads as ringing may already be a person: a cancel would hang up on them, counted nowhere (not answered, not abandoned, unseen by the brake and the guardrail). An over-dial answered with no agent free gets the no-agent action and counts as abandoned, which the brake sees. If a carrier's final callback says a call we cancelled was answered, it is logged at warn with its attempt id (`persistLateCarrierTerminal`). Amends PR21, PR31 and PR44 | Default, pending Manas |
| PR56 | **The team words are cleared on a switch to power.** The station's `campaign_state` frame carries `dialling_mode`; the resume's frame is the first word of a switch made while paused. `power` clears the clients' team words, and they take no `team_dial_activity` until a `ready` says predictive; `predictive` starts them, not ringing. The server forgets the campaign's team value at the first pacing tick that finds it not predictive and sends its agents no more team frames (no closing `false` for ring-first calls still ringing, PR31; none on entering available); before that tick an agent entering available can be sent the old value once, which the resume's frame then clears. The team words sit in the waiting card, out of the band's live region, on both clients (AS21). Amends PR43. *Amended 2026-12-09 (review):* forgetting a campaign whose team value was last sent as ringing (a pause, a stop, a lost lease, a switch to power) first sends a closing `false` to every station of the campaign, whatever its agent's state, and nothing more after; and a `campaign_state` naming `predictive` sets the clients' team value to not ringing outright, a held ringing included, so a paused campaign never resumes saying calls ring (AS21) | Default, pending Manas |
| PR57 | **The simulator picks at the answer, as the live system does** (PR17): an answered customer with nobody free is abandoned at once, and the brake counts them as customers who waited (`takeNoAgentAnswers`). A wait inside the grace is a what-if (`answerWaitMs`, the script's `--answer-wait-ms`), and the answering-machine check's silence another (`--machine-detection-ms`); the script prints which it simulated | Default, pending Manas |
| PR58 | **A predictive campaign can go back to Power with `agency_predictive_enabled` off.** Settings shows How to dial on a campaign stored as predictive whatever the flag: Predictive disabled with "Predictive dialling is not turned on for this account.", Power selectable while a draft or paused. A save sends `dialling_mode: 'power'` with the answering-machine check off (CS40: a power campaign never runs it unseen; the screen says so when it was on), nothing else; the server needs the flag only to make a campaign predictive. The retry dialog says draft or paused, and with the flag off that the retry dials 1:1 and can be switched to Power (CS45; amends PR51) | Default, pending Manas |
| PR59 | **The agent is told a predictive customer is already on the line**: for the call's first 6 seconds from the bridge, "The customer is already on the line. Greet them now.", on both clients, only on a predictive campaign (known from the team value, AS21; never on power), not a live region (AS22) | Default, pending Manas |
| PR60 | **"Rung for the team" only where the agent placed no dial of their own.** With a few dials of their own under the floor beside calls taken, the connect rate reads "Not enough of their own dials" (the app: "Not enough of your own dials"); on a predictive campaign the Agents tab's no-agent row is "Rung for the team" (CP19 amended). Amends PR42. *Amended 2026-12-09 (review):* Compare agents and the reports use the same test as the console: "rung for the team" only for an agent who took predictive calls and placed no dial of their own (`attempts` 0). With a few dials of their own under the floor beside calls taken, Compare reads `too_few` ("12 of 20 needed") and the reports read "Not enough calls to rate", so the numbers they dialled stay visible (CP19, RP17). The Insights Overview's Agents card counts dials and calls taken together, so a predictive campaign no longer reads "No agent dials in this range." (IN15) | Default, pending Manas |
| PR61 | **The brake's own hold is named.** The campaign stats' `predictive.hold_reason` reads the leader's brake: `day_over_target` while today's abandoned rate is over the target (held at 1:1 until it is back under, PD8), `burst` from a minute check that halved the ratio (shown until the next readable check), null otherwise, when not led (PR18) or not running. The Health panel says it under the ratio ("Holding at 1:1: today's abandoned rate is above the 2% target. It climbs again once the rate is back under." / "Holding back: more than half of the last minute's answers found nobody free."), Live floor's card after it, only while no 1:1 reason outside the brake (PD9, PD10) is said. The target meter's fill is amber over the target, never the pause limit's red. Not on the health strip: a brake at work is not a stall | Default, pending Manas |
| PR62 | **The team's "ringing" counts every ring-first dial the carrier has taken** (`placedRingingPooled`), cancellable or not, so a campaign that detects answering machines (PR55) rings for the team as any other; the team's value is forgotten when pacing stops leading the campaign (a stop, a completion, a deletion, a lost lease), as on a switch to power (PR56). Amends PR43 and PR56 | Default, pending Manas |

## 15. Decisions for Manas: a brief

About seventy rulings across phases 2 and 3 are "default, pending Manas". Most are mechanical (how a
figure is read, where a line sits) and can be accepted as a list. A few are real choices, with
options, their effect and a recommendation. The pilot's checklist (`docs/operations.md`) asks that all
are decided before day 1.

### Accept as defaults (one decision)

PR16–PR20, PR22, PR24–PR33 (phase 2's engine as built); PR35–PR51, PR53–PR62 (phase 3 as built);
CS27–CS48 (choosing the mode in the console), AS21, AS22, CP19, TP21, RP17, IN15, MV159, OD2 as amended,
PL17. Each says what it does and why; none changes behaviour beyond what this file and the linked
docs describe.

### Real choices

| # | Question | Options and effect | Recommendation |
|---|---|---|---|
| 1 | **A "no agent free" abandon and the customer's attempts** (PR23 / PR23-alt, §13) | Keep (PR23): charged like any abandoned call, so a customer abandoned twice may be retired after fewer real conversations. Change (PR23-alt): settled as our fault and redialled later | **Change, with a guard**: the redial of a no-agent abandon reserves an agent before the dial (the power path), so the same customer is never abandoned twice by predictive, and a customer hears the message at most once a day |
| 2 | **Rings cancelled as surplus in the figures** (PR21 / PR21-alt, §13) | Keep (PR21): counted as dials, so the campaign's connect rate falls as the ratio rises. Change (PR21-alt): shown apart, out of dials and the connect rate | **Change**: a cancelled ring reached nobody and was pacing's choice; counting it pushes down a figure supervisors judge lists by |
| 3 | **The answering-machine check on power campaigns** (PR52) | Predictive only (as built), or offered to every campaign on a carrier that declares it | **Offer to power only after the staging check of PR46** shows Plivo holds its answer for the verdict |
| 4 | **The brake's recovery margin and the near-target alert** (PR8, PR34) | As built: recovery at the target, and the warning can stay on through a normal day at high answer rates. Or recover at the target less 0.25 points, which also keeps days under the target | **Build the margin** (a small change in `checkBrake` with its simulation), so the alert means something |
| 5 | **Waiting inside the grace for an agent to free up** (PR17) | As built: nobody free means the no-agent action at once. Or let the customer wait up to the grace for an agent finishing a call | **Keep as built** for the pilot (no new silence); revisit with the pilot's no-agent figures |
| 6 | **A cap on the predictive target** (new) | Today the target need only sit under the campaign's pause limit, which may be set up to 100%. Or cap the target (say 5%) and warn when a predictive campaign's pause limit is over 5% | **Cap at 5%**: the defaults are safe, the bounds are not |
| 7 | **A fax treated as a machine** (new, PR45) | As built: `machine`, retried 3 times 120 minutes apart. Or settle a fax as `invalid` (no retry) | **Settle a fax as `invalid`**: a fax number never becomes a person |
| 8 | **Other hangups of a ringing call on a machine-detecting campaign** (new, PR55) | Pacing's surplus cancel is off there; an agent dismissing a ringing power dial, or an inbound call superseding one, can still hang up during the detection window (a customer who is answering us is rarely calling us at the same time) | **Accept for the pilot** (the check is off for its first week); a warn log names any such call (`persistLateCarrierTerminal`) |

### Before the pilot, not a ruling

The staging database go/no-go run (§9), with the live behaviour (the script's default since phase
3). §9's histogram figures were rerun with it ("Rerun with the live behaviour (phase 3)"): the
abandoned figures rise a little at 10 agents and stay far under the target.
