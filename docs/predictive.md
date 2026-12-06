# Predictive dialling

A second way for a campaign to dial: ring more customers than there are free agents, from a
forecast of how many will answer and which agents will soon be free, held under an abandoned-call
target by a brake. Today every campaign is a power campaign: one call per free agent, with the
agent reserved before the dial (`architecture.md`, "Pacing"). Designed 2026-12-04; Manas's
decisions of 2026-12-06 are §1 and §2 and win over everything below. Being built in three phases (§6):
phase 1 is built; Manas accepted its rulings PR1–PR15 and gave the go for phase 2 on 2026-12-06,
and phase 2 is in progress.

## 1. Decisions (Manas, 2026-12-06)

| ID | Decision | Status |
|---|---|---|
| PD1 | **Two modes, chosen per campaign.** A campaign is either *Power* (today's behaviour, the default) or *Predictive*. The supervisor chooses when creating the campaign. The choice is offered only behind a governance feature flag (`agency_predictive_enabled`, proposed name), off by default. The founding rule "a reserved human must be there for every call that connects" (`intent-and-plan.md`) keeps holding for every power campaign; a predictive campaign opts out of it by its owner's explicit choice | **Decided** (Manas, 2026-12-06) |
| PD2 | **What happens when a customer answers and no agent is free is an action, chosen per campaign, from a list that will grow.** In scope now: *play a static audio* (the campaign's uploaded clip, as the abandon clip plays today). Planned, not in scope: *connect the customer to an AI agent through MagickVoice*; *dial a reserve agent on a phone number and bridge the call*. The action is built as an extension point (§4) so the later two add a kind, not a rewrite | **Decided** (Manas, 2026-12-06) |
| PD3 | **Plivo only for now, built to extend.** Predictive is offered on a campaign whose carrier declares the capabilities it needs (§4), never by testing a provider's name. Plivo is the only carrier that declares them today; VoiceLink cannot cancel a ringing call (`cancelsRinging: false`) and has no machine detection. Shared interfaces and classes to extend (§4) are part of the first build, not a later refactor. **Amended by PR2 (Manas, 2026-12-06):** any carrier that declares `cancelsRinging` qualifies, Twilio included; "Plivo only" no longer holds | **Decided** (Manas, 2026-12-06), amended by PR2 |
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
| Pause limit (exists) | `abandonment_ceiling_pct`, the 24-hour guardrail | 3% |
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
`no_agent_available`. Status: **in progress** (go given by Manas, 2026-12-06).

### Phase 3: product and rollout

Stage 3's console side (New campaign's step 4 cards and the conflict handling of §3, Settings,
templates), stage 7 (the station and the app), stage 8 (answering-machine detection), an e2e spec
with a simulated carrier that can cancel ringing, docs, and a pilot on one tenant. Status: not
started.

## 7. What it changes elsewhere

- `intent-and-plan.md`: the invariants "an agent is reserved before the dial; the panel is on
  screen before audio" become power-campaign invariants (PD1).
- `AgencyAbandonReason` `no_agent_available` (declared, unreachable today) becomes reachable on
  predictive campaigns only.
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
`cancelsRinging`: false for VoiceLink, Plivo and Twilio until stage 8. `carrierSupportsPredictive`
reads `cancelsRinging`, `carrierDetectsMachines` the new capability; nothing reads either before
phase 2. The conformance test pins every carrier's value and both helpers (PR2, PR3).

**The flag (PD1).** `agency_predictive_enabled`: off, on tenants and accounts only, no
environment default, never in a bulk rollout, a reason to turn it on, not sent to browsers (PR1).
Nothing reads it.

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
- **Known gap:** a Redis read that fails as a whole returns every agent as unknown, so that interval
  publishes 0 busy agents and 0 agents free within 15 s rather than nothing. Harmless while only a dashboard reads it; phase 2's
  forecast needs `getMany` to report the failure.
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
