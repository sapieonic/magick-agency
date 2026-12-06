# Predictive dialling

A second way for a campaign to dial: ring more customers than there are free agents, from a
forecast of how many will answer and which agents will soon be free, held under an abandoned-call
target by a brake. Today every campaign is a power campaign: one call per free agent, with the
agent reserved before the dial (`architecture.md`, "Pacing"). Designed 2026-12-04; Manas's
decisions of 2026-12-06 are §1 and win over everything below. **Nothing is built.**

## 1. Decisions (Manas, 2026-12-06)

| ID | Decision | Status |
|---|---|---|
| PD1 | **Two modes, chosen per campaign.** A campaign is either *Power* (today's behaviour, the default) or *Predictive*. The supervisor chooses when creating the campaign. The choice is offered only behind a governance feature flag (`agency_predictive_enabled`, proposed name), off by default. The founding rule "a reserved human must be there for every call that connects" (`intent-and-plan.md`) keeps holding for every power campaign; a predictive campaign opts out of it by its owner's explicit choice | **Decided** (Manas, 2026-12-06) |
| PD2 | **What happens when a customer answers and no agent is free is an action, chosen per campaign, from a list that will grow.** In scope now: *play a static audio* (the campaign's uploaded clip, as the abandon clip plays today). Planned, not in scope: *connect the customer to an AI agent through MagickVoice*; *dial a reserve agent on a phone number and bridge the call*. The action is built as an extension point (§4) so the later two add a kind, not a rewrite | **Decided** (Manas, 2026-12-06) |
| PD3 | **Plivo only for now, built to extend.** Predictive is offered on a campaign whose carrier declares the capabilities it needs (§4), never by testing a provider's name. Plivo is the only carrier that declares them today; VoiceLink cannot cancel a ringing call (`cancelsRinging: false`) and has no machine detection. Shared interfaces and classes to extend (§4) are part of the first build, not a later refactor | **Decided** (Manas, 2026-12-06) |
| PD4 | **Shared lists only.** A predictive campaign uses the `pool` assignment mode: an answered call goes to whichever agent is free, so a customer owned by one agent (`strict`, `preferred`, CA3) could reach another. The two cannot be combined. New campaign and Settings must handle the conflict with care (§3), never by silently changing one of the two settings | **Decided** (Manas, 2026-12-06) |
| PD5 | **Single process only, for now.** A predictive campaign dials only while the server runs without media workers (`MEDIA_WORKERS=0`). With media workers a carrier call and an agent's station can sit in different processes, and the call must be joined to whichever agent is free; inbound refuses the same case for the same reason (IB8, IQ13, `scaling.md`). This conflicts with the plan to scale to 500 calls through media workers; lifting it is later work (§6, stage 9) | **Decided** (Manas, 2026-12-06) |
| PD6 | **Answering-machine detection is a campaign option**, off by default, offered only where the carrier declares it (Plivo). No market-specific rules: no per-country abandoned-call limits, ring times or repeat-call rules in this release | **Decided** (Manas, 2026-12-06) |

S7 ("AI calling is out of scope") still stands. PD2's MagickVoice action, when it is taken up,
needs S7 amended first.

## 2. Defaults proposed with the decisions (pending Manas)

| ID | Default | Status |
|---|---|---|
| PD7 | **What counts as abandoned does not change.** An answered call not joined to one of our agents within the campaign's grace (1–5 s, AG2) is abandoned, whatever the no-agent action then does. A static audio does not reach an agent, so it is counted as abandoned, as the abandon clip is today. The later actions (an AI agent, a reserve agent's phone) will each need a ruling on whether a call they take still counts | default, pending Manas |
| PD8 | **The brake.** The ratio (calls per free agent) adjusts itself. Every 15 s it compares free agents with answered customers waiting, smoothed over the last minute, and moves the ratio up or down, never above the campaign's ceiling and never below 1. Every minute it counts the campaign's abandoned calls today over answered calls today: over the target, it drops straight to 1:1 until the rate recovers; if more than half the last minute's answers (with at least 20) were abandoned, it halves the ratio at once. Nothing is enforced before 50 answered calls in the day. The existing 24-hour guardrail (3% by default) stays as the last line of defence and still pauses the campaign | default, pending Manas |
| PD9 | **Too few agents means 1:1.** Below the campaign's minimum (default 10 agents on the campaign and not on a break), a predictive campaign dials as a power campaign | default, pending Manas |
| PD10 | **What a predictive campaign does where it cannot dial predictively** (the flag turned off after it started, media workers on, a carrier that stops declaring the capability): it dials 1:1, keeps its mode, and its health strip says why ("Dialling 1:1: predictive is off on this server"). It is never refused or paused for it | default, pending Manas |
| PD11 | **Measure before changing anything.** Stages 1 and 2 (§6) ship first: live answer-rate and handle-time estimates per campaign and a simulator, alongside power dialling, with no change for callers. Building the rest waits for a go/no-go on what they show for our campaigns | default, pending Manas |
| PD12 | **Retry campaigns inherit the mode** and the pacing settings, like the other inherited keys (`RETRY_INHERITED_CONFIG_KEYS`) | default, pending Manas |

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
  forecast and the brake. Both are pure rules in `packages/domain`, tested without a server, and
  both stay inside the account's headroom split (MC1–MC2).
- **No-agent action.** One interface, one implementation per kind, looked up by the campaign's
  chosen kind: `static_audio` now (over `abandon-clip.ts`); `magickvoice_ai_agent` and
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

| Stage | Work | Size | Status |
|---|---|---|---|
| 0 | Decisions | S | Done, 2026-12-06 (PD1–PD6); PD7–PD12 pending |
| 1 | Measure: per-campaign rolling answer probability, time to answer and handle time; forecast gauges. No behaviour change | M | Not started |
| 2 | Forecaster and simulator in `packages/domain` (a discrete-event simulator to tune the brake on our numbers). Go/no-go after this stage (PD11) | M–L | Not started |
| 3 | Settings, template section, flag, audit, the conditions check and the step 4 cards (§3) | M | Not started |
| 4 | Ring first, pick the agent at the answer: a dial with no agent, an agent-neutral panel, the longest-waiting free agent reserved at the answer inside the grace, `reserved_agent_id` written at the join | L | Not started |
| 5 | Predictive pacing and the brake; cancelling surplus ringing calls on a carrier that can | M–L | Not started |
| 6 | The no-agent action interface with `static_audio` | M | Not started |
| 7 | The agent's waiting screen and the app's wire types (`dial_activity` for a team, not one agent) | S–M | Not started |
| 8 | Answering-machine detection on Plivo and the `machine` outcome (OD2 amended) | M | Not started |
| 9 | Later: predictive with media workers (lifts PD5) | L | Not planned |

## 7. What it changes elsewhere

- `intent-and-plan.md`: the invariants "an agent is reserved before the dial; the panel is on
  screen before audio" become power-campaign invariants (PD1).
- `AgencyAbandonReason` `no_agent_available` (declared, unreachable today) becomes reachable on
  predictive campaigns only.
- OD2 (no `machine` outcome) is amended at stage 8; CA3 gains PD4's rule; MC1–MC2's demand becomes
  the strategy's; CS1's step 4 and CS13's Advanced gain §3 and §5; a template section is added (CT).
- Reports and the rollup must accept an abandoned call with no agent.
