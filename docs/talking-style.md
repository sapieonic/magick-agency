# Talking style coaching

Put two agents of one campaign side by side, say which of them is weaker on the result the
supervisor chose when chance and call mix cannot explain it, show how each of them talks on calls,
and give the weaker one a short list of pointers with their own calls as evidence and a coaching
plan. Designed 2026-12-01; Manas's decisions of 2026-12-02 are §0 and are folded into the rulings
(TS1–TS34, §2). Behind `agency_talking_style_enabled`, per tenant, off by default.

Where this file and another doc disagree about this feature, this file wins; where it reuses a
number another page serves (the cohort, the interval), that page's doc defines the number.

Sample data used throughout (invented, for the mock-ups): tenant **Sahyog Finserv**, account
**Pune collections**, campaign **Personal loan EMI – November** (a collections campaign, 14
agents), window **1 Nov to 28 Nov**, supervisor **Meenal Deshpande**, agents **Ananya Iyer** and
**Rohit Kulkarni**.

---

## 0. Decisions (Manas, 2026-12-02)

Locked. Each is folded into the rulings of §2 and the sections below.

| ID | Question | Decision | Effect |
|---|---|---|---|
| D1 | May agents see My coaching? | **Not in the first release** | The agent's view (S6, S7, the My day card, `/proxy/agency/my-coaching*`), excerpts for agents (TS19) and showing a plan to the agent (TS29) are deferred to a later release. Plans are the supervisor's in this release |
| D2 | Share a stronger agent's call with the other agent? | **Always allowed, no consent needed** | Applies when the agent's view ships (TS20). The other agent's name is still never shown |
| D3 | Flag scope | **Tenant only** | TS4 stands. The flag stands alone: it does not need `agency_compare_enabled` (TS5) |
| D4 | What is conversion? | **The supervisor always chooses** | No default result. The page asks for the result before it shows a verdict (TS6) |
| D5 | The word for the verdict | **"Weaker"** | The page says "Rohit is weaker than Ananya on promises" (TS11). "weak" leaves the banned-words list; the causal words stay |
| D6 | Two agents, or also one against the top quarter? | **Always two at a time** | One agent alone shows "Pick a second agent", no profile (TS1) |
| D7 | Which call types? | **All except inbound**: dialler and soft-phone calls | The style sample and the page's conversion both count dialler and soft-phone conversations; inbound calls are not counted anywhere on the page (TS13) |
| D8 | How many calls are read? | **Up to 200 a day per tenant** | `agency_talking_style_daily_cap` defaults to 200, spread through the day so the sample has no time-of-day bias; the 60% coverage floor goes (TS15, TS25) |
| D9 | The conduct flag | **Dropped for now** | No "Needs a listen", no `conduct_flag` column (TS30) |
| D10 | Hindi in example lines | **Both Latin letters and Devanagari; no Marathi in v1** | Each pointer has English, Hindi (Latin) and Hindi (Devanagari) lines (TS33) |
| D11 | Plan defaults | **As proposed**: review after 14 days, one active plan per agent and campaign, aims optional | TS28 stands |
| D12 | Telling agents | **The enablement checklist is enough** | A line in `docs/operations.md`; no notice in the console |
| D13 | Notifications | **None** | No push or email about coaching (TS32) |
| D14 | Plans after an agent leaves | **Kept until the default retention time** | A plan is deleted by the retention purge `AGENCY_RETENTION_DAYS` after it closed, or after its review date if it was never closed (TS28) |
| D15 | Recording a channel per leg | **A separate ticket** | Out of scope here; TS8 stands |

**This release** (from D1): the supervisor's side end to end. The flags, the checklist on the
analysis request, the per-call store, the Coaching page (S1, S2, the states), the call page's
Talking style panel (S3), "Not right?", coaching plans and their progress (S4, S5), Settings ›
Talking style, the entry points from Compare agents and Team performance. **Later:** the agent's
view (S6, S7), sharing an example with the agent, the weekly coaching review (S8) and the backfill.

---

## 1. What exists today, and what it means for this design

Verified in the repo on 2026-12-01.

| Fact | Where | What it means here |
|---|---|---|
| A transcript is `DialerTranscriptEntry[]`: `role` (`agent`, `customer`, `unknown`), `content`, optional `start_seconds`, `end_seconds`, `language`, `confidence` | `packages/db/src/models/agency-call.model.ts` | Speaker roles exist. Timings exist but are optional |
| The recording is one mixed track; the transcriber (Gemini by default, Sarvam as the alternative) works out who spoke and when. `channelRoles` (a channel per leg) is "forward-looking" and unused. `transcript_meta.diarization_failed` marks a transcript whose turns are all `unknown` | `apps/server/src/transcription/` | Turn timings are the model's estimate, good to about a second. Two people speaking at once cannot be seen. So **talk-over, interruptions and response delay under a second cannot be measured honestly** (TS8). `ConversationEntry.interrupted` belongs to the other transcript shape (`assistant`/`user`) and is never set on a human call |
| Every answered, recorded agency call with at least 10 s of talk is analysed when `agency_call_analysis` is on for the tenant or account. No sampling. Not recorded means not analysed ("recording implies opt-in") | `apps/server/src/analysis/bridge-analysis-hooks.ts` (the gate ladder), `DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS` | The transcript is already paid for. The new cost is only the extra model output. Unrecorded campaigns can never have a style reading |
| Dialler, soft-phone and inbound legs are all `webrtc_calls` rows with the same analysis columns | `agency-call.model.ts`, `docs/softphone.md`, `docs/inbound.md` | One per-call table can serve all three; v1 judges dialler conversations only (TS13) |
| The analysis result today: overall and per-turn sentiment, key topics, `conversation_quality` (two 0–10 scores and a boolean), a summary, the profile's custom dimensions | `apps/server/src/analysis/prompt-builder.ts` | Nothing about how the agent talked. The 0–10 scores are not auditable and are not used here (TS7) |
| The analysis worker: jobs in `dialer_analysis_jobs`, a profile snapshot per job, one model request per call through `src/ai/` (`openai_compatible`, `azure_openai`, `gemini`, `anthropic`), a rate-limit breaker, `_meta.prompt_tokens` and `completion_tokens` stored | `apps/server/src/core/dialer-analysis-runner.ts`, `analysis.service.ts` | The style rubric rides on the same request (TS22) |
| Transcripts are nulled after `AGENCY_TRANSCRIPT_RETENTION_DAYS` (default 30). `analysis_status = 'deleted'` is the data-subject erasure state | `apps/server/src/maintenance/retention-purge.ts` | Per-call style figures must be stored as numbers when the call is analysed; quotes cannot outlive the transcript (TS26) |
| Compare agents: up to three agents against the rest of the campaign; rates judged by a 95% Wilson interval against the rest's pooled rate; floors of 20; a cohort under 6 yields nothing; "Not clear yet"; no language model in findings (CP12); analysis metrics shown, never flagged (CP13); supervisors only (CP3); coaching now, appraisal later (CP4) | `docs/compare-agents.md`, `packages/domain/src/agent-compare/` | This feature extends those rules; it amends CP3 and CP13 inside its own page only (TS2, TS3) |
| A call's media (recording, transcript, analysis) is `agency.supervise`'s. An agent reading their own call gets `media: null`. `agency.calls.listen` is live listening only | `docs/softphone.md` §API, `docs/listening.md` LS3, `packages/contracts/src/rbac.ts` | An agent seeing lines from their own calls is new and needs a ruling (TS19) |
| The agent's own report is the `self` audience: no team benchmark, no sentiment, no recording column (RP5, "default, pending Manas") | `docs/reports.md` | The agent's coaching view follows the same spirit: own figures, the team as a range, never a name |
| Flags: declared in `packages/contracts/src/flags.ts`, registered in `apps/server/src/feature-flags/registry.ts`. Resolution is account → tenant → global → env → default. Most flags allow `['global','tenant','account']`; `agency_campaign_templates_enabled` allows `['global','tenant']`. Types `boolean` and `number` both have super-admin controls (`BooleanFlagCell`, `NumericFlagCell`). A `policy` can refuse bulk rollout and require a reason (`agency_live_listen_enabled`) | `flags.ts`, `feature-flag.service.ts`, `super-admin-feature-flags.routes.ts` (it refuses a write whose `scope_type` is not in the flag's `scopes`), `apps/super-admin/src/components/super-admin/TenantFeatureFlags.tsx` | "Per tenant only" is expressible today as `scopes: ['tenant']` with a no-bulk policy (TS4) |
| The next free migration number is `0090` | `packages/db/migrations/` | |
| No ruling prefix `TS` is in use | `docs/*.md` | |

---

## 2. Proposed rulings

Proposed 2026-12-01; decided with §0 on 2026-12-02. A ruling marked *Later* is decided but not built in this release.

| ID | Ruling |
|---|---|
| TS1 | **Always two agents, one campaign, one window** (D6). The page compares exactly two agents of one campaign over one window (at most 30 days or one calendar month, `reportWindowProblem`). With one agent picked it shows only "Pick a second agent". Never across campaigns (CP8) |
| TS2 | **It extends Compare's rules; it does not add a second method.** Same cohort, same floors, same Wilson interval (`wilsonInterval`), same six-agent guard, same "Not clear yet". One function is added: the interval for the difference between two rates, built from the two Wilson intervals (`rateDifferenceInterval`, §5.2). The rules live in `packages/domain/src/talking-style/` and import from `agent-compare/` |
| TS3 | **Style facets may be named here, under stricter guards.** CP13 stands on the Compare tab. On this page a facet can be named because each one is an observable event with a cited line, has a coverage guard (TS15) and a supervisor can mark a reading wrong (TS24) |
| TS4 | **Flag `agency_talking_style_enabled`: boolean, default off, `scopes: ['tenant']`, no `envVar`, client-exposed, policy `bulk_allowed: false` and `reason_required_to_enable: true`.** A super-admin turns it on for one tenant at a time with a reason. There is no global switch, no account override and no environment default (staging uses an override row like everyone else) |
| TS5 | **It needs `agency_call_analysis`.** No transcript, no style. With analysis off for an account, the page says so and offers nothing. It stands alone: it does not need `agency_compare_enabled` or `agency_reports_enabled` (D3) |
| TS6 | **The supervisor always chooses the result** (D4): Promises made (offered when the campaign's outcomes record a promise), Success (the `is_success` codes) or a higher-is-better outcome set (CP17). There is no default; until one is chosen the page shows the two agents' coverage and asks "Choose the result to compare on". The page always names it ("promises", "successes", the set's name), never "conversion" on its own and never "payments" |
| TS7 | **Facets are observable events, not scores.** Each is a yes/no, a count or a duration with the transcript line it was read from. No 0–10 marks, no "overall talking score", no single rank of agents by style |
| TS8 | **Cut from v1 because the data cannot support them:** interruptions and talk-over, response delay, tone of voice and energy, filler words, script adherence. Revisit the first three when recordings carry a channel per leg (`channelRoles`); script adherence comes through analysis profiles (phase 5) |
| TS9 | **Two kinds of facet.** *Judged*: can be named and can become a pointer. *Shown only*: drawn with coverage, never named (pace, long pauses, how the customer's mood moved). The supervisor-only conduct flag is dropped (D9) |
| TS10 | **The weaker agent is named only when chance and call mix cannot explain it** (§5): both pass the floor, the 95% interval of the difference in conversion lies wholly on one side of zero, the gap is at least 5 points, and the gap still holds after the two agents' calls are weighted to the same attempt mix. Otherwise **Not clear yet**, with the reason and "Check a longer window" |
| TS11 | **The verdict says "weaker"** (D5): "Rohit is weaker than Ananya on promises". Pointers are for the weaker agent; the other agent gets "What is working". The page never says "worse", "poor" or "bottom" |
| TS12 | **Style is linked to conversion by association, and the page says so.** A facet is "linked in this campaign" only by the interval rule over the whole campaign's calls, in the same direction for most agents (§6). The words are "calls where … ended in a promise more often". Never "because", "causes", "will increase", "you will get" |
| TS13 | **Fair comparison.** Same campaign and window; dialler and soft-phone conversations with at least 30 s of talk, **never inbound** (D7), for both the style sample and the result; same rubric version; call mix standardised (first dial, 2nd–3rd attempt, 4th or later, soft phone). The page shows "How alike their calls were" (call mix, hours of the day worked, average call length, share analysed). No list or shift filter (CP7) |
| TS14 | **Outcome-adjacent facets are never ranked by link.** "Asked for a date and amount" and "Confirmed the next step" follow from a customer agreeing as much as they lead to it. They are measured and can be pointers, ranked by the gap from the team only, and labelled "part of closing a call" |
| TS15 | **Coverage guards.** A facet is judged for an agent only with at least 40 scored calls, and only when each agent's analysed share of their eligible conversations is at least half the other's (the daily cap makes a fixed share floor meaningless, D8). *Eligible* is a conversation that could have been scored: one the gate gave a status other than `too_short` (scored with any checklist, capped, not sampled, unreadable or queued; `styleEligibleConversations`). A call under 30 s of talk, or one the analysis never took (no style row), is not eligible, so an agent with many short calls is not held back for them. Under either guard the facet is drawn with "Too few analysed calls to judge" |
| TS16 | **At most three pointers**, plus up to two "Also worth a look" lines and one or two strengths. Ranked by plausible lift (§7.2). Lifts are never added together and never shown as a forecast |
| TS17 | **Pointers are written by us, not by the model.** The server returns codes and numbers; the console and the app write the words from a pointer catalog (what good looks like, example lines in English and Hindi, a drill). The model only reads calls: it marks events and cites the line. It writes no advice (CP12 stands) |
| TS18 | **A cited line must exist.** A moment whose `turn_index` is out of range, or whose turn is not the speaker the rubric says, is dropped and counted (`agency_style_moments_dropped_total`). A facet with a dropped moment counts as not read for that call |
| TS19 | *Later* (D1). **An agent sees lines from their own calls only as short excerpts**: the cited turn and one turn either side, the customer's number masked, no recording, no full transcript, and only inside My coaching |
| TS20 | *Later* (D1, D2). **An agent never sees another agent's name, figures or calls.** The team appears as a range. A supervisor may share a contrast call from another agent, always, without that agent's consent; the agent sees it as "A call from your team", without the name |
| TS21 | **Supervisors see both agents, the evidence calls and a contrast call** (`agency.supervise`), with the recording and transcript under the rules the call page already has |
| TS22 | **The rubric rides on the analysis request.** When the flag is on for the call's tenant at enqueue, the job's snapshot carries `style_rubric_version`; the runner adds a `style` object to the JSON schema and the rubric to the system prompt, in the same request. One transcript sent once. The stored `call_analysis` keeps its shape; the style part goes to its own table |
| TS23 | **Timing facets are computed by us, not the model** (`measureTalk`, a pure function over the stored transcript): talk share, longest stretch, pace, long pauses. They are recomputable from any transcript still kept |
| TS24 | **A supervisor can say whether a reading is right.** Each checklist line on the call page has **Right** and **Not right?** (`looks_right`, or `did_happen` / `did_not_happen` / `wrong_line`). A facet whose "Not right?" answers pass 20% of at least 30 answers in a tenant and rubric version is demoted to shown only for that tenant until the rubric version changes. *As built:* the demotion is recorded when first crossed (`agency_style_facet_demotions`), so it stays when the answers go with their readings (§10.9 o) |
| TS25 | **Cost controls are two tenant-scoped number flags:** `agency_talking_style_sample_percent` (1–100, default 100; a call is in the sample by a hash of its id) and `agency_talking_style_daily_cap` (scored calls per tenant per day, **default 200**, D8). The cap is **spread through the day**: by any moment, the calls taken today may not exceed the cap times the share of the calling day (8:00 AM to 9:00 PM) gone so far, so the first hours cannot spend it. **One cap clock per tenant**: "today" and the calling day are in `STYLE_CAP_TIMEZONE`, whatever the zones of the campaigns that take the calls (the platform stores no tenant or account zone, so it is the agency's default zone, New campaign's: Asia/Kolkata); Settings' "used today" counts on the same clock. A call past its allowance is `capped`, counted in coverage, and the cap is alerted when the tenant took its whole day's cap three days running (`reason="full"`, §10.9 n) |
| TS26 | **Stored per call: numbers and pointers to lines, never text.** Quotes are read from the transcript while it is kept (30 days by default) and are gone when it is. The numbers live as long as the call row. A data-subject erasure deletes the call's style row with its transcript |
| TS27 | **Flag off keeps the data and hides it.** Every route answers `403 feature_disabled`, no new call is scored, plans freeze. Stored rows and plans stay and are found again when the flag comes back; the retention purge still runs on its schedule. A job already queued finishes with its style part (as a queued report run does) |
| TS28 | **A coaching plan is one to three focus facets for one agent on one campaign** (D11), with the figures at the start, a review date (default 14 days) and a note. One active plan per agent and campaign. Progress is the same facets read again per week, with the same guards. The plan keeps what was shown (codes and numbers), which is the record CP4 asked for before appraisal. **Kept until the default retention time** (D14): the retention purge deletes a plan `AGENCY_RETENTION_DAYS` after it closed, or after its review date if it was never closed |
| TS29 | *Later* (D1). **An agent sees a plan only after the supervisor shares it,** and can mark "I have read this". In this release plans are the supervisor's only |
| TS30 | **No conduct flag** (D9). Threatening or abusive words are not read in this release |
| TS31 | **The read runs in the primary with Compare's guards** (CP6): a 3 s budget, at most 2 reads per tenant, a 30 s snapshot cache, one parallel worker, cancel on a dropped client. An analytics child or a rollup table only on the measured trigger (§10.4) |
| TS32 | **No notifications about coaching** (D13), to agents or supervisors, in this release |
| TS33 | **Language.** The rubric reads calls in the language spoken (Hindi, English, Marathi and mixed). Pace is compared only between calls of the same detected language. Example lines in the pointer catalog are given in English, in Hindi written in Latin letters and in Hindi in Devanagari (D10); no Marathi lines in v1 |
| TS34 | **Rubric versions are never mixed.** Every scored call carries `rubric_version` and `measure_version`. A read uses the newest version that covers the window; calls of an older version are counted as "scored with an older checklist" and left out, and the page says how many |

---

## 3. The feature flag

### 3.1 Definition

In `packages/contracts/src/flags.ts` (`AGENCY_FLAGS`, `AGENCY_FLAG_KEYS`; the comment "The sixteen
agency flag keys" becomes nineteen), registered in `apps/server/src/feature-flags/registry.ts`
(`FLAGS`), held by `test/unit/feature-flags/registry-contracts.test.ts`.

```ts
agency_talking_style_enabled: {
  key: 'agency_talking_style_enabled',
  type: 'boolean',
  default: false,
  // No envVar, deliberately: there is no way to turn this on for every tenant at once.
  scopes: ['tenant'],
  clientExposed: true, // the console and the app show/hide Coaching and My coaching
  owner: 'voice',
  description: 'Agency talking style coaching: compare how two agents of a campaign talk on calls, '
    + 'against their conversion, with pointers and a coaching plan',
  policy: Object.freeze({
    warning: 'Talking style coaching reads this tenant\'s call transcripts to describe how each agent '
      + 'talks, and shows agents lines from their own calls. Turn it on only for a tenant that has call '
      + 'analysis on, records its calls, and has told its agents that calls are reviewed for coaching.',
    bulk_allowed: false,
    reason_required_to_enable: true,
  }),
},
agency_talking_style_sample_percent: { type: 'number', default: 100, scopes: ['tenant'], … },
agency_talking_style_daily_cap:      { type: 'number', default: 200, scopes: ['tenant'], … },
```

Why `['tenant']` and not Compare's `['global','tenant','account']`: Manas asked for per tenant
only. The write route already refuses a scope a flag does not list
(`super-admin-feature-flags.routes.ts`, `flag.scopes.includes(body.scope_type)`), and resolution
reads an account row only when the flag lists `account`. With no `global` scope, no `envVar` and
`bulk_allowed: false`, the only way to turn it on is one override row for one tenant. The two
number flags are not client-exposed; the server registers a `validate` for each (1–100; 0–100,000).

### 3.2 Where it gates

| Place | Behaviour when off |
|---|---|
| Enqueue (`bridge-analysis-hooks.ts`, after gate 2) | The job's snapshot carries no `style_rubric_version`; the analysis runs exactly as today. *As built: the gate runs after all of the analysis gates (§10.9 a)* |
| Runner (`dialer-analysis-runner.ts`) | Reads the snapshot only; it does not read the flag again (TS27: a queued job finishes) |
| Routes `/proxy/agency/coaching/*` and `/proxy/agency/my-coaching*` | `403 feature_disabled`, RBAC checked first (the Compare order) |
| The attempt, soft-phone and inbound call detail reads | No `style` block in the answer |
| Console | No Coaching tab on Reports; no "Compare talking style" on Compare or Team performance; no "Talking style" panel on call pages; no My coaching nav item or My day card |
| Mobile | No My coaching entry (the app reads `/api/v1/feature-flags`, as it does for the soft phone) |
| Reports | The `coaching_review` kind refuses new runs; a subscription's tick skips the tenant; a run already queued finishes |
| Backfill | Refused |
| Retention purge, erasure | **Not gated.** They always run |

A flag store that cannot be read: the routes answer `503` (the listening routes' rule), and the
enqueue gate treats it as off (fail closed: no cost without a clear yes). *As built: the 503's body
is `{ error, message }` with no code, as the contract's error union has none for it (§10.9 k).*

### 3.3 Stored data when it is turned off

Nothing is deleted. `agency_call_style` rows, plans and feedback stay, unseen. Plans keep their
status; their weekly figures stop growing because no new calls are scored, and when the flag
returns the page shows the gap honestly ("No calls were analysed for talking style from 3 Dec to
10 Dec"). A tenant that wants the data gone asks for it; the runbook gets a deletion statement by
tenant (`docs/operations.md`).

---

## 4. The facets

### 4.1 How a facet is read

Two sources, both stored per call in `agency_call_style` (§10.2):

- **Measured** (`measureTalk`, `packages/domain/src/talking-style/measure.ts`): a pure function
  over `DialerTranscriptEntry[]`. Uses `start_seconds`/`end_seconds`; a transcript where under 80%
  of spoken turns carry both gets `timing_ok = false` and its timing facets are null. A transcript
  with `diarization_failed`, or where one role has no turn, is not scored at all (`status =
  'no_speakers'`).
- **Read by the model** (the rubric, §10.3): for each item a yes/no/not-applicable or a count,
  plus up to two `moments` (`turn_index`, and whether the moment shows the behaviour done or
  missed). Validated by TS18 before it is stored.

The first 30 s and "the first two minutes" are counted from the first agent turn's
`start_seconds`; without timings, the first 3 and the first 10 agent turns.

### 4.2 The catalog

`TALKING_STYLE_FACETS` in `packages/contracts/src/api/agency/coaching.ts`: key, group, kind (TS9),
unit, which way is better, smallest gap, source.

| Group | Facet (key) | Definition, per call | Source | Per agent | Better | Smallest gap | Kind | Reliable enough? |
|---|---|---|---|---|---|---|---|---|
| Opening | Complete opening (`opening_complete`) | In the first 30 s the agent greets, gives their own name, names the company, and says why they are calling. All four | model: four booleans | share of scored calls | higher | 8 points | judged | Yes: four plain facts near the start of the transcript |
| Opening | Right person checked (`right_party`) | The agent confirms who they are speaking to before any account detail | model: yes/no/n.a. | share of applicable calls | higher | 8 points | judged | Yes |
| Balance | Agent's share of talk (`talk_share`) | Agent talk seconds ÷ (agent + customer talk seconds). Words as the fallback when timings are missing | measured | median, and the share of calls inside the band converting calls sit in (§6.2) | a band, not a direction | 15 points on "inside the band" | judged | Fair: timings are estimates, but shares over a whole call are stable |
| Balance | Longest stretch without the customer (`longest_stretch`) | The longest run of agent turns, in seconds, with no customer turn between | measured | median | lower, against 1.5 × the team median | 1.5 × median | judged | Fair, same caveat |
| Balance | Pace (`pace_wpm`) | Agent words ÷ agent talk minutes | measured | median, same-language calls only (TS33) | none | | shown only | No: word counts differ by language and by how the transcriber writes Hindi |
| Balance | Long pauses (`long_pauses`) | Gaps of over 5 s between one turn's end and the next turn's start | measured | per call, average | none | | shown only | No: a gap may be a hold, a lookup or a missed turn |
| Finding out | An open question early (`open_question_early`) | In the first two minutes the agent asks at least one question that cannot be answered yes or no ("What happened with this month's EMI?") | model: counts of open and closed questions, the first open one cited | share of scored calls | higher | 10 points | judged | Yes: a question is on the page |
| Listening | Acknowledged before answering (`acknowledged`) | After the customer's longest turn, the agent's next turn refers to what they said before moving on | model: yes/no, cited | share of scored calls | higher | 10 points | judged | Fair: needs a judgement; held by the disagree rule (TS24) |
| Listening | Empathy when the customer is in difficulty (`empathy_shown`) | The customer mentions a hardship (job loss, illness, a death, a delayed salary); the agent acknowledges it in words before returning to the ask | model: hardship yes/no; if yes, acknowledged yes/no, both cited | share of calls with a hardship | higher | 10 points | judged | Fair; applies to a minority of calls, so the floor bites often |
| Handling | Objections answered (`objections_answered`) | Each customer objection ("I already paid", "call later", "I cannot pay this month"): did the agent's reply deal with it, or repeat the ask | model: objections raised, objections answered; the first unanswered one cited | answered ÷ raised, pooled over the agent's calls | higher | 10 points | judged | Yes for raised; fair for answered |
| Handling | Spoke the customer's language (`language_match`) | The agent replies in the language the customer is using after the customer's second turn | model: yes/no | share of scored calls | higher | 8 points | judged | Yes |
| Closing | Asked for a date and an amount (`commitment_asked`) | The agent asks for a specific commitment: a date and, on a collections campaign, an amount; on others, a specific next step | model: yes/no, cited | share of scored calls | higher | 10 points | judged, outcome-adjacent (TS14) | Yes |
| Closing | Confirmed the next step (`next_step_confirmed`) | Before the call ends the agent says back what was agreed or what happens next | model: yes/no, cited | share of scored calls | higher | 10 points | judged, outcome-adjacent | Yes |
| Customer | How the customer's mood moved (`mood_shift`) | Mean sentiment of the customer's last third of turns minus the first third, from the `turn_sentiments` the analysis already stores | computed from stored analysis | share of calls ending calmer, the same, more upset | none | | shown only | No: it is a result, not something the agent does, and sentiment is soft |

Fourteen facets on screen: eleven judged (two of them outcome-adjacent), three shown only. The
conduct flag is dropped (D9).

### 4.3 What was cut, and why

| Idea | Why not in v1 |
|---|---|
| Interruptions, talk-over | One mixed audio track, turns written one after another: overlap is invisible. The model could guess from the audio (`POST_CALL_ANALYSIS_INPUT=audio`), but a guess is not a count |
| Response delay | Needs timings to a tenth of a second; ours are to about a second |
| Tone of voice, energy, warmth | Needs the audio and a judgement nobody can check against a line |
| Filler words | Transcribers tidy them away |
| Script or compliance adherence | A campaign-specific checklist. It belongs in the campaign's analysis profile as custom questions (Compare's phase 4), and can become facets later (phase 5) |
| The existing `effectiveness_score` and `coherence` | 0–10 marks with no line to point at (TS7) |
| An overall style score or a ranking by style | Hides which behaviour to change and invites misuse as appraisal (CP4) |

---

## 5. The result, and who is weaker

### 5.1 The number

The result is the supervisor's choice (TS6), read by the same statements as
`POST /proxy/agency/compare/query` (the roster's attempt statement, the promise columns, the
rollup codes), **with soft-phone calls and without inbound calls** on every result (D7). Promises
here count dialler and soft-phone calls only, so a campaign with inbound promises shows a lower
figure than Compare; success and outcome sets add the soft-phone conversations Compare (dialler
only) leaves out, so they can read differently from Compare too. The page says "Soft-phone calls are
counted here; inbound calls are not." The headline uses **all** the agent's dialler and soft-phone
conversations, not only the scored ones (§10.9 c).

### 5.2 The rule (`styleVerdict`, `packages/domain/src/talking-style/verdict.ts`)

For agents A and B with `k` conversions of `n` conversations each:

1. **Floor.** Both have `n ≥ 20` (`AGENCY_ROSTER_MIN_RATE_DENOMINATOR`), and the campaign's rated
   cohort is at least 6 agents (Compare's guard). Else `too_few`.
2. **The gap is real.** `d = pA − pB`. The 95% interval of `d` is built from each rate's Wilson
   interval `[l, u]` (the existing `wilsonInterval`):
   `lower = d − √((pA − lA)² + (uB − pB)²)`, `upper = d + √((uA − pA)² + (pB − lB)²)`.
   The interval must lie wholly above zero. This is the new function `rateDifferenceInterval`
   in `packages/domain/src/agent-compare/wilson.ts`.
3. **The gap matters.** `d ≥ 5 points` (the metric's smallest gap, from Compare's catalog).
4. **The gap is not their call mix.** Both agents' conversations are split by attempt number
   (first dial, 2nd–3rd, 4th or later) with soft-phone calls as a fourth band (a band where either agent has under 10 conversations is
   merged into its neighbour). Each agent's rate is recomputed with the bands weighted to the two
   agents' combined mix. The adjusted gap must keep its sign and stay at least 5 points, and its
   95% interval (the normal approximation over the bands) must stay above zero. Else
   `not_clear` with reason `mix_differs`.
5. **Verdict.** All four hold: `clear`, with `weaker_agent_id`. Step 2 fails with `d ≥ 5`:
   `not_clear` (`could_be_chance`). `d < 5`: `level` ("about level") only when the whole interval
   lies within 5 points either way; otherwise `not_clear`, with `could_be_chance` when the interval
   reaches zero and `under_min_gap` when it lies wholly above zero (more than chance, but under the
   gap worth naming, and it may still reach it; the page says so and never "could be chance" then:
   "Why this?" shows the chance step held).

Each agent's standing against the rest of the campaign is also returned, by Compare's own
`clear_gap` and `stands_out` rules, so the page can say "Rohit is also below the rest of the team"
or "Both are above the rest of the team" (the weaker of two strong agents is still a strong agent,
and the page says so).

### 5.3 Worked examples

**Clear.** Ananya 212 promises of 884 conversations (24.0%, likely 21.3% to 26.9%). Rohit 131 of
842 (15.6%, likely 13.3% to 18.2%). Gap 8.4 points, likely 4.7 to 12.1. First dials are 52% of
Ananya's conversations and 47% of Rohit's; weighted to the same mix the gap is 8.1 points, likely
4.3 to 11.9. Rohit is named. Against the rest of the team (1,986 of 9,640, 20.6%) Rohit's interval
lies wholly below and the gap is 5.0 points: also a clear gap there.

**Not clear yet.** Over one week: 19 of 96 (19.8%) against 14 of 88 (15.9%). Gap 3.9 points,
likely −7.4 to 14.9. Nobody is named; "about level" is not claimed either. The page shows both
profiles and offers "Check a longer window".

**Mix differs.** A raw gap of 7 points where one agent took 70% first dials and the other 30%,
adjusted gap 2 points: `not_clear`, `mix_differs`. The page says "Their calls were not alike
enough to compare: Sana took mostly first dials, Imran mostly follow-ups."

---

## 6. Linking style to conversion

### 6.1 The question each facet is asked

Over the campaign's scored dialler and soft-phone conversations in the window (all agents, the **style sample**):
do calls that show the behaviour end in the conversion more often than calls that do not?

`styleLink` (`packages/domain/src/talking-style/link.ts`), per judged facet:

| Step | Rule |
|---|---|
| Arms | Yes/no facets: calls with the behaviour against calls without. `talk_share`: calls inside the band against calls above it. `longest_stretch`: calls under the team median against calls over 1.5 × it. `objections_answered`: calls where every objection was answered against calls with one or more unanswered, among calls with an objection |
| Size | Each arm has at least 100 calls |
| Interval | The difference in conversion between the arms, by `rateDifferenceInterval`, lies wholly above zero and is at least 3 points |
| Same direction for most agents | Among agents with at least 30 calls in each arm, at least two in three show the same direction. This stops a facet that only separates strong agents from others (a pooled gap that no single agent shows) from being called linked |
| Call length | The arms are compared within talk-length bands (30–90 s, 90 s–4 min, over 4 min) and combined by the campaign's mix, because long calls both convert more and have more of everything |
| Result | `linked` (with the point difference and its interval), `not_linked`, `not_enough` |

Outcome-adjacent facets (TS14) get the same arithmetic for the table, but their status is
`adjacent` and they never enter the lift ranking.

### 6.2 The band for talk share

The band is the middle half (p25 to p75, `cohortPercentiles`) of `talk_share` on the campaign's
**converting** scored calls, widened to at least 10 points. In the sample campaign: 48% to 58%.
The page words it "On calls that ended in a promise, the agent usually spoke 48% to 58% of the
time."

### 6.3 What is controlled, and what is said about the rest

| Unfairness | How it is handled |
|---|---|
| Different campaigns, different debts | One campaign only (TS1, CP8) |
| Different days | One window for both |
| Lead mix, attempt number | Standardised in the verdict (§5.2 step 4); shown in "How alike their calls were" |
| Call type | Dialler and soft-phone conversations, in the style sample and the headline; never inbound (TS13, D7). Soft-phone calls are their own band in the mix check |
| Time of day | Shown, not adjusted: "Ananya 62% of calls before 2 PM, Rohit 44%". With a difference over 25 points the verdict carries the note "They worked different hours" |
| Short calls | Calls under 30 s of talk are not scored (wrong numbers, immediate hang-ups) |
| Which calls were analysed | Coverage guards (TS15); the sample is by a hash of the call id (TS25), never "the first N of the day" |
| Different rubric versions | Never mixed (TS34) |
| Not controlled | The list a contact came from, the customer's history, the agent's shift. The page says so in its footnote |

### 6.4 The words

Fixed sentence shapes, written by the console from codes (AS15):

- Linked: "In this campaign, calls with an open question in the first two minutes ended in a
  promise 26% of the time, against 16% without (8,630 analysed calls)."
- Not linked: "In this campaign, acknowledging the customer made no clear difference to promises
  (22% against 21%). It is still good practice."
- Adjacent: "Asking for a date and an amount is part of closing a call, so it goes with promises
  either way. Use it as a habit to check, not as a reason."
- Footnote on every page: "These figures show what goes together on this campaign's calls. They
  do not prove that one causes the other. The list, the customer and the time of day also play a
  part."

A console test holds the banned words (`because`, `causes`, `will increase`, `guarantee`, `worst`,
`poor`) out of every string in the coaching copy file.

---

## 7. Explaining the gap and ranking pointers

### 7.1 Facet findings (`styleFindings`, `findings.ts`)

For each judged facet, for each of the two agents, with the coverage guards of TS15:

| Code | Rule |
|---|---|
| `behind_team` | Compare's `clear_gap` on the facet: the agent's Wilson interval lies wholly on the worse side of the rest of the cohort's pooled rate, by at least the facet's smallest gap (`longest_stretch`: at least 1.5 × the cohort median; `talk_share`: the share of calls inside the band) |
| `behind_other` | The difference between the two agents (`rateDifferenceInterval`) lies wholly on the worse side by at least the smallest gap |
| `ahead` | Compare's `stands_out` on the facet |
| `not_clear` | A gap of at least the smallest gap that fails the interval |
| `too_few` | Under the coverage guards |

### 7.2 Pointers (`stylePointers`, `pointers.ts`)

A facet becomes a **pointer** for the weaker agent when it is `behind_team` (being behind the other
agent alone is not enough: the other agent may simply be exceptional). Ranking:

1. Facets `linked` in the campaign, by **plausible lift**: (the team's median share − the agent's
   share) × the campaign's link difference. For `open_question_early`: (58% − 34%) × 9.4 points
   ≈ 2.3. It is a sort key only; the page shows its two parts, never the product.
2. Then `adjacent` facets, by the gap from the team.
3. Then `not_linked` facets, by the gap from the team, shown under "Also worth a look".

At most three pointers and two "Also worth a look" (TS16). **What is working**: up to two facets
where the agent is `ahead`, or failing that, at or above the team median with no gap.

When the verdict is `not_clear` or `level`, pointers are still offered for either agent who is
`behind_team` on a facet, under the heading "Habits worth a look", with no claim about the gap.

When the verdict is `clear` but the weaker agent is `behind_team` on nothing, the page says so
plainly: "Rohit's promises are lower, but his calls do not sound different on anything we
measure. Look at the list he was given, the hours he worked and his call-backs." with links to
Compare for the same two agents.

### 7.3 The pointer catalog

`STYLE_POINTERS` in `apps/console/src/utils/coaching/pointers.ts` (console only in this release; it moves to `packages/web-ui` when a second app needs it, B23) (shared by both web UIs, B23) and
mirrored in the app (`apps/mobile`, a Dart map checked against `literals.json` keys). One entry
per judged facet. Words are fixed; numbers are filled in.

| Facet | Pointer title | What good looks like | Example lines (English · Hindi) | Drill |
|---|---|---|---|---|
| `opening_complete` | Open with who you are and why you are calling | Greeting, your name, the company, the reason, inside 30 seconds | "Good afternoon, this is Rohit from Sahyog Finserv. I am calling about your personal loan EMI for November." · "Namaste, main Rohit bol raha hoon Sahyog Finserv se. Aapke personal loan ki November EMI ke baare mein call kiya hai." | Say your opening aloud five times before the first call of the day |
| `right_party` | Check you have the right person first | The customer's name confirmed before any account detail | "Am I speaking with Mr Suresh Patil?" · "Kya meri baat Suresh Patil ji se ho rahi hai?" | Never mention the loan before the name is confirmed |
| `talk_share` | Let the customer speak | On calls that ended in a promise the agent usually spoke 48% to 58% of the time | "Please tell me, I am listening." · "Aap bataiye, main sun raha hoon." | After every question, count two seconds before speaking again |
| `longest_stretch` | Break up long explanations | No stretch over about 45 seconds without checking in | "Is that clear so far?" · "Yahan tak theek hai?" | After two sentences of explanation, ask a short check question |
| `open_question_early` | Ask one open question early | A question the customer cannot answer with yes or no, in the first two minutes | "What happened with this month's payment?" · "Is mahine ki payment mein kya dikkat aayi?" | Write three open questions on a card; use one on every call |
| `acknowledged` | Show you heard them before you answer | The reply starts from what the customer just said | "I understand, your salary came late this month." · "Samajh gaya, is mahine salary late aayi hai." | Repeat the customer's main point in five words before your reply |
| `empathy_shown` | When they tell you about a difficulty, acknowledge it | One sentence about their situation before returning to the EMI | "I am sorry to hear about your father's health. Let us see what can be managed." · "Aapke pitaji ki tabiyat ka sun kar dukh hua. Dekhte hain kya ho sakta hai." | Never follow a hardship with "but" |
| `objections_answered` | Answer the objection before you repeat the ask | The reply deals with what the customer raised, then asks again | Customer: "I already paid." "Thank you. Could you tell me the date and how you paid, so I can check?" · "Dhanyavaad. Kis tareekh ko aur kaise payment kiya, bata dijiye, main check kar leta hoon." | List this campaign's five common objections and write one answer for each |
| `language_match` | Speak the language the customer is using | Switch when the customer switches | (none) | If the customer answers in Marathi or Hindi twice, switch |
| `commitment_asked` | Ask for a date and an amount | A specific ask, not "please pay soon" | "Can you pay the full EMI by Friday, 5 December?" · "Kya aap poori EMI shukravaar, 5 December tak bhar sakte hain?" | End every call with a date in your question |
| `next_step_confirmed` | Say back what was agreed | The date, the amount and what happens next, repeated before goodbye | "So, the EMI by Friday the 5th, through UPI. I will call you on Saturday morning to confirm." · "To pakka, shukravaar 5 tareekh tak UPI se. Main shanivaar subah confirm karne ke liye call karunga." | Use the same three-part recap on every call: date, amount, next call |

Each entry also carries the Hindi line in Devanagari (D10), written by hand, never transliterated
by code. No ₹ appears in example lines: a promised amount carries no currency sign (PT5), and the examples
do not state one.

### 7.4 Evidence calls (`pickEvidence`, server, `apps/server/src/agency/coaching/evidence.ts`)

For each pointer:

- **Two or three of the agent's own calls**: scored calls in the window where the facet was
  missed, that did not convert, with at least 60 s of talk and a valid moment; the most recent
  first, at most one per local day so they are not all from one bad afternoon.
- **One contrast call** from the other agent (or, when the other agent has none, from an agent
  who is `ahead` on the facet): the facet done, the call converted, most recent. *As built: §10.9 g
  (the measured facets' moment, the transcript rule).*
- Each is a call id, a moment (`turn_index`, `start_seconds`) and the excerpt (the cited turn and
  one either side), read from the transcript at request time. A call whose transcript is gone is
  not offered.

Access: the supervisor's page needs `agency.supervise`, which already carries the call page, the
transcript and the recording. A viewer or operator cannot reach the page at all. The agent's view
follows TS19 and TS20. Opening an evidence call from the page goes to the existing call page with
`?moment=<turn_index>`; playing its recording is the call page's own action and is not changed.
Live listening (`agency.calls.listen`) is not involved.

---

## 8. The experience, screen by screen

Copy follows AS15: simple Indian English, British spelling, "1 Nov", "3:00 PM". Colours: the first
two categorical slots follow the person (Compare's rule): Ananya slot 1, Rohit slot 2. Charts are
SVG in the console, as Compare's are.

### 8.1 How it gets turned on (super-admin)

**Screen S0: Tenant › Feature flags** (`TenantFeatureFlags.tsx`, existing page, three new rows).

- Scope cards at the top: **Tenant** (selected) and **Account**.
- Row "Talking style coaching" (`agency_talking_style_enabled`), tri-state Inherit / On / Off,
  showing **Off (default)**. Under the name, the policy warning in an amber strip (the
  `FlagPolicyWarning` component): "Talking style coaching reads this tenant's call transcripts to
  describe how each agent talks, and shows agents lines from their own calls. Turn it on only for
  a tenant that has call analysis on, records its calls, and has told its agents that calls are
  reviewed for coaching."
- Choosing **On** opens the reason dialog (existing `OverrideReasonDialog`), reason required:
  "Pilot agreed with Sahyog ops head, 1 Dec".
- Rows "Talking style: share of calls read" (`…_sample_percent`): **100** with an edit pencil;
  "Talking style: calls read per day, at most" (`…_daily_cap`): **200**.
- With the **Account** scope card selected, the three rows are greyed with "Set for the whole
  tenant only".
- On the global Feature flags page the flag is listed with "Per tenant only. Cannot be rolled
  out in bulk." and no bulk action.
- A dependency hint under the row when `agency_call_analysis` resolves off for the tenant: "Call
  analysis is off for this tenant. Talking style needs it."

### 8.2 Supervisor entry points

| From | What the supervisor does |
|---|---|
| **Reports › Coaching** (new tab, beside Compare agents and Team performance; route `/agency/coaching`) | The home of the feature. Needs `agency.supervise` and the flag |
| **Compare agents**, with exactly two agents picked | A button under the chips: **Compare talking style**. Opens Coaching with the campaign, window and the two agents in the URL |
| **Team performance**, two rows ticked | Beside "Compare picked": **Compare talking style** |
| A Compare finding of a low promise or success rate | Its next step gains "See how they talk on calls" (a new `CompareNextStep` value), which opens Coaching with that agent and a blank second chip |
| A call page | The **Talking style** panel (§8.6) |

A separate tab rather than a Compare lens, because Compare's contract is "up to three agents, any
six metrics, no model, analysis never flagged" and this page is "exactly two, a fixed set of
facets, a verdict, pointers and a plan". It reuses Compare's filters row, agent chips, chart
primitives (`CompareCharts.tsx`) and read-error component.

### 8.3 Screen S1: Coaching, the two-agent page (desktop, 1280 wide)

**Region A: page header.** Breadcrumb "Reports". Title **Coaching**. Sub-line: "Compare how two
agents talk on calls, against their results, and agree what to try next." Tabs under it: Reports ·
Team performance · Compare agents · **Coaching** (active).

**Region B: filter row** (one line): Campaign **Personal loan EMI – November** ▾ · When **1 Nov
to 28 Nov** ▾ · Result **Promises made** ▾ (options: Promises made, Success, "An outcome set…") ·
on the right a quiet link **Plans (3)**. The Result menu has no default (TS6): until it is chosen,
Regions D to H are replaced by "Choose the result to compare on".

**Region C: pick two agents.** Label "Pick two agents". Chips for the campaign's 14 agents; two
selected and coloured: **● Ananya Iyer** (slot 1), **● Rohit Kulkarni** (slot 2). Greyed chips
carry a reason: "Farhan Shaikh · few calls", "Divya Menon · calls not recorded". A swap icon
between the two selected chips.

**Region D: the headline card** (full width).

- Left, large: **Rohit is weaker than Ananya on promises**
- Under it, two rows with a bar each on a shared 0–40% axis, a whisker for the likely range, and
  a dashed line for the rest of the team at 20.6%:
  - ● Ananya Iyer **24.0%** · 212 promises in 884 conversations · likely 21.3% to 26.9%
  - ● Rohit Kulkarni **15.6%** · 131 promises in 842 conversations · likely 13.3% to 18.2%
- Right, a stat block: **Gap 8.4 points** · "likely 4.7 to 12.1" · a chip **Clear** (green
  outline). Under it: "Holds when their calls are weighted to the same mix of first dials and
  follow-ups (8.1 points)." and "Rohit is also below the rest of the team (20.6%)."
- Link: **Why this?** opens a side sheet with the four steps of §5.2 and these numbers.

**Region E: How alike their calls were** (a thin strip of four small cells, each with two tiny
bars):

| Cell | Ananya | Rohit |
|---|---|---|
| First dials | 52% | 47% |
| Calls before 2:00 PM | 58% | 51% |
| Average call | 3 min 12 s | 3 min 40 s |
| Calls analysed for talking style | 702 of 884 (79%) | 655 of 842 (78%) |

Caption: "Close enough to compare."

**Region F: How they talk** (the facet chart, the centre of the page). One row per facet, grouped
with small group headings. Each row, left to right: the facet name with an ⓘ (its definition); a
horizontal track 0–100% with a grey band for the middle half of the team, a tick for the team
median, and two dots (slot 1, slot 2) with thin whiskers; the two values at the right; a status
chip; a chevron to expand.

| Group | Facet | Ananya | Rohit | Team median | Chip |
|---|---|---|---|---|---|
| Opening | Complete opening | 88% | 61% | 82% | **Rohit behind the team** |
| Opening | Right person checked | 93% | 90% | 91% | No clear gap |
| Balance | Agent's share of talk (calls in the 48–58% band) | 61% in band · median 54% | 22% in band · median 68% | 49% in band | **Rohit behind the team** |
| Balance | Longest stretch without the customer | 38 s | 74 s | 44 s | **Rohit behind the team** |
| Balance | Pace | 142 words a minute | 168 words a minute | 150 | Shown only |
| Balance | Long pauses | 0.5 a call | 0.4 a call | 0.5 | Shown only |
| Finding out | An open question early | 71% | 34% | 58% | **Rohit behind the team** · Ananya ahead |
| Listening | Acknowledged before answering | 66% | 49% | 61% | **Rohit behind the team** |
| Listening | Empathy when the customer is in difficulty | 63% of 240 calls | 41% of 212 calls | 55% | **Rohit behind the team** |
| Handling | Objections answered | 74% of 402 | 52% of 388 | 66% | **Rohit behind the team** · Ananya ahead |
| Handling | Spoke the customer's language | 97% | 96% | 96% | No clear gap |
| Closing | Asked for a date and an amount | 81% | 58% | 72% | **Rohit behind the team** · part of closing |
| Closing | Confirmed the next step | 69% | 44% | 60% | **Rohit behind the team** · part of closing |
| Customer | Customers who ended calmer than they started | 31% | 22% | 27% | Shown only |

Expanding a row (example, "Objections answered") shows: the definition; "Ananya answered 298 of
402 objections; Rohit 202 of 388. Gap 22 points, likely 15 to 29."; the link sentence (§6.4); and
"See calls" for each agent.

Above the chart, a legend: ● Ananya ● Rohit ▮ middle half of the team │ team median. A toggle
**Show only where they differ**.

**Region G: What explains the gap** (a card with a ranked list of three, each numbered). Heading
**What to work on with Rohit**. Sub-line: "The three habits where Rohit is behind the team and
that go with promises in this campaign. Biggest first."

1. **Answer the objection before you repeat the ask**
   - Rohit answered **52%** of objections · the team **66%** · Ananya 74%
   - "In this campaign, calls where every objection was answered ended in a promise 26% of the
     time, against 16% where one was left (5,200 calls with an objection)."
   - What good looks like and two example lines (from the catalog, §7.3).
   - **Rohit's calls** (three rows): "24 Nov, 11:42 AM · 4 min 05 s · No promise · at 1:18" with
     the excerpt:
     > Customer: Maine to pichhle hafte hi payment kar diya tha.
     > **Rohit: Sir, aapki EMI abhi bhi pending dikh rahi hai, aaj hi bhar dijiye.**
     > Customer: Arre, bola na kar diya hai…

     buttons **Open call** · **Not right?**; then "21 Nov, 3:07 PM · 2 min 50 s · Call back · at
     0:52" and "19 Nov, 10:15 AM · 5 min 31 s · Refused · at 2:40" (collapsed).
   - **A call that shows it** (one row, slot 1 colour): "Ananya Iyer · 22 Nov, 12:10 PM · 3 min
     48 s · Promise · at 1:05":
     > Customer: I already paid last week.
     > **Ananya: Thank you, sir. Could you tell me the date and how you paid, so I can check it right now?**

     buttons **Open call** · **Share with Rohit** (TS20; opens a confirm: "Rohit will see this
     excerpt as 'A call from your team', without Ananya's name.").
2. **Ask one open question early**: Rohit **34%** of calls · the team **58%** · Ananya 71% ·
   "…ended in a promise 26% of the time, against 16% without (8,630 analysed calls)." Evidence
   rows as above.
3. **Let the customer speak**: Rohit spoke for **68%** of the call (median) and his longest
   stretch was **74 s** · on calls that ended in a promise the agent usually spoke 48% to 58% ·
   "Calls in that band ended in a promise 24% of the time, against 16% where the agent spoke
   over 65%."

Under the list, **Also worth a look**: "Open with who you are and why you are calling (61%
against the team's 82%)" · "When they tell you about a difficulty, acknowledge it (41% against
55%)". And a line in grey: "Asking for a date and an amount, and confirming the next step, are
also lower for Rohit. They are part of closing a call, so they tend to follow from the habits
above."

**Region H: What is working** (two small cards side by side).

- **Rohit**: "Speaks the customer's language (96% of calls)" · "Checks he has the right person
  (90%)".
- **Ananya**: "Answers objections (74%, ahead of the team)" · "Asks an open question early
  (71%, ahead of the team)" · a button **Share a best call** (Compare's existing next step).

**Region I: action bar** (sticky at the bottom of the page): **Start a coaching plan for Rohit**
(primary) · **Export** (phase 4) · on the left, in grey: "As of 28 Nov, 6:40 PM · checklist
version 1 · 8,630 of 11,366 conversations analysed".

**Region J: footnote.** The sentence of §6.4.

(The "Needs a listen" strip of the first draft is dropped with the conduct flag, D9.)

### 8.4 Screen S2: the same page, "Not clear yet"

Same regions, a one-week window (22 Nov to 28 Nov), agents **Sana Qureshi** and **Imran Sheikh**.

- Region D title: **Not clear yet who is weaker on promises**. Rows: ● Sana Qureshi **19.8%** · 19
  promises in 96 conversations · likely 13.1% to 28.9%; ● Imran Sheikh **15.9%** · 14 in 88 ·
  likely 9.7% to 25.0%. Stat block: **Gap 3.9 points** · "could be anywhere from 7.4 points the
  other way to 14.9 points" · chip **Not clear yet** (grey). Button **Check a longer window**
  (sets the window to the last 28 days).
- Region F: most chips read "Too few analysed calls to judge (31; needs 40)".
- Region G heading: **Habits worth a look**, sub-line "Neither agent is clearly weaker, so nothing
  here explains a gap." One item, only where an agent is clearly behind the team.
- Region I: the plan button is still offered ("Start a coaching plan") for either agent.

### 8.5 Other states of the page

| State | What is shown |
|---|---|
| Flag off | The tab is not in the nav. A direct link shows the console's standard "This page is not available for your organisation." |
| Call analysis off for the account | Empty state with an illustration-free card: **Talking style needs call analysis**. "Calls are not being transcribed for this account, so there is nothing to read. Ask your administrator to turn on call analysis." |
| The campaign does not record calls | "Calls on this campaign are not recorded, so they cannot be analysed. Turn on recording in the campaign's Settings to start." with a link to Settings |
| First days after turning on | "Talking style started on 1 Dec. 212 calls analysed so far. Comparisons need at least 40 analysed calls for each agent." with a progress bar per picked agent (18 of 40, 27 of 40) |
| Fewer than 6 rated agents in the campaign | "This campaign has too few agents to compare against (4; needs 6)." The two profiles are drawn without the team band; no verdict, no pointers |
| One agent picked | "Pick a second agent to compare" and nothing else (TS1, D6) |
| Coverage too far apart | Region E's last cell in amber: "702 of 884 (79%)" against "210 of 842 (25%)"; caption "Too few of Rohit's calls were analysed to compare how they talk." Verdict still shown (it does not need the style sample); Region F chips "Too few analysed calls to judge" |
| The daily cap was hit in the window | A note in Region I: "On 3 days the daily limit was reached and 1,140 calls were not analysed." |
| Older checklist | "412 calls were analysed with an older checklist and are left out." |
| Read busy or timed out | Compare's `CompareReadError`: "Too many comparisons are running right now. Try again in a few seconds." / "This took too long. Try a shorter window." The last answer stays, marked as the last figures that loaded |
| Verdict "about level" | Region D title: **Ananya and Kavita are about level on promises** · "Gap 1.2 points". Region G: "Habits worth a look" |
| Clear gap, no style difference | The paragraph of §7.2 with a button **Open in Compare agents** |
| No result chosen | "Choose the result to compare on" with the Result menu open (TS6) |

### 8.6 Screen S3: call drill-down (the existing call page, a new panel)

`AgencyAttemptCallPage.tsx` (and the soft-phone and inbound call pages), for `agency.supervise`.
Opened with `?moment=7` it scrolls the transcript to turn 7 and pulses it once.

- **Left column (existing):** the recording player, the transcript. New: transcript turns that
  are moments carry a coloured left edge and a small tag: green **Done** or amber **Missed**,
  with the facet name ("Missed · Objection not answered"). Clicking a tag selects the facet on
  the right; clicking a turn seeks the player to its `start_seconds` (existing behaviour).
- **Right column, new panel "Talking style"** under the existing AI summary:
  - Header: "Read on 24 Nov, 11:50 AM · checklist version 1".
  - A two-colour bar: **Agent 68% · Customer 32%** of talk. Under it: "Longest stretch without
    the customer: 1 min 14 s (at 2:05)" · "Pace: 171 words a minute" · "Long pauses: 0".
  - A checklist, each line with ✓, ✕ or – (not applicable) and "at 0:06" links:
    - ✓ Greeting · ✓ Own name · ✓ Company · ✕ Reason for the call in the first 30 seconds
    - ✓ Right person checked (at 0:09)
    - ✕ An open question in the first two minutes (0 open, 6 closed)
    - ✕ Acknowledged before answering (at 1:02)
    - – Empathy (no difficulty mentioned)
    - Objections: 2 raised, 0 answered (at 1:18, at 2:44)
    - ✓ Spoke the customer's language (Hindi)
    - ✕ Asked for a date and an amount
    - ✕ Confirmed the next step
  - "Customer's mood: started neutral, ended upset."
  - Each line has **Right** and **Not right?** on hover (TS24); Not right? opens a small popover "What is wrong? ○ This did
    happen ○ This did not happen ○ Wrong line" and Send.
  - Footer: "This call: No promise."
- States: "Not analysed for talking style (the call was under 30 seconds)." · "…(the speakers
  could not be told apart)." · "…(the daily limit was reached)." · "The transcript is no longer
  kept, so the lines cannot be shown. The figures remain."

### 8.7 Screen S4: start a coaching plan (a side sheet from S1)

Title **Coaching plan for Rohit Kulkarni**. Sub-line "Personal loan EMI – November".

- **Focus (pick up to 3)**: checkboxes pre-ticked with the three pointers; the two "Also worth a
  look" unticked; each with its start figure: "☑ Answer the objection before you repeat the ask ·
  now 52% · team 66%".
- **Aim** (per ticked facet, optional, a stepper): "Reach **60%**". Helper text: "A step Rohit
  can reach in two weeks. The team's middle is 66%."
- **Review on**: **12 Dec** (date picker; default 14 days on).
- **Note to Rohit** (optional, 500 characters): "Rohit, you connect well and customers stay on
  the line with you. Let us work on these three for two weeks. I will sit with you on Monday."
- - **Calls to go through together**: the evidence calls, ticked; kept on the plan for the
  supervisor (shown to Rohit only when the agent's view ships, TS19).
- Footer: buttons **Cancel** · **Save plan**. (Sharing with Rohit and the shared example call
  come with the agent's view, D1.)

### 8.8 Screen S5: Plans list and a plan's progress (supervisor)

**Plans** (from the link in Region B, `/agency/coaching/plans`): a table.

| Agent | Campaign | Focus | Started | Review | Status |
|---|---|---|---|---|---|
| Rohit Kulkarni | Personal loan EMI – November | Objections · Open question · Let the customer speak | 28 Nov | 12 Dec | Week 2 · read by Rohit |
| Farhan Shaikh | Credit card dues – Q3 | Complete opening | 20 Nov | 4 Dec | **Review due** |
| Divya Menon | Personal loan EMI – November | Asked for a date and an amount | 10 Nov | 24 Nov | Completed |

**A plan** (`/agency/coaching/plans/:id`):

- Header: **Rohit Kulkarni** · Personal loan EMI – November · "Started 28 Nov by Meenal Deshpande
  · review on 12 Dec · read by Rohit on 29 Nov, 9:12 AM".
- **One small line chart per focus facet**, x axis by week (W-2, W-1, Start, W1, W2), the agent's
  line with a whisker per point, the team's middle half as a band, the aim as a dotted line:
  - Objections answered: 50% · 53% · **52%** (start) · 58% · 63% · aim 60% · chip **Moving up
    (not clear yet)** on W1, **Clear improvement** on W2 (the W2 interval lies wholly above the
    start rate).
  - An open question early: 33% · 35% · **34%** · 47% · 55% · chip **Clear improvement**.
  - Agent's share of talk (median): 69% · 67% · **68%** · 64% · 61% · band 48–58% · chip
    **Moving towards the band**.
  - A week with under 20 scored calls draws a hollow point and "Too few calls this week".
- **Promises** (context, never a target on the plan): 15.6% at start · 16.9% in W1 · 18.4% in W2 ·
  "Not clear yet (likely 14.1% to 23.6%)". Caption: "Promises move for many reasons. Judge the
  plan on the habits."
- **Calls since the plan started**: a short list of recent calls with the focus facets' ✓/✕,
  each opening S3.
- **Review** (when due): radio **Keep going for 2 more weeks** · **Mark as completed** · **Change
  focus**; a note box; **Save review**. A completed plan keeps its charts.

### 8.9 Screen S6: My coaching, the agent's view (console) — *later* (D1)

Nav: a new item **My coaching** under My performance (`/agency/my-coaching`), for an agent with
`agency.station.connect` when the flag is on. A dot on the nav item when there is an unread plan.

Layout (single column, 720 wide, calm):

- **Header:** **My coaching** · "Personal loan EMI – November" ▾ (the agent's campaigns) · "Last
  4 weeks".
- **Card 1, the plan** (when shared): "**From Meenal Deshpande, 28 Nov**" · the note in a quote
  block · "We will look at this together on **12 Dec**." · button **I have read this** (becomes
  "Read on 29 Nov").
- **Card 2, This fortnight's focus** (one block per focus facet, at most three):
  - **1. Answer the objection before you repeat the ask**
  - A single bar: "**You: 52%** of objections answered" with a shaded range under it "Most of
    the team: 58% to 72%" and a dotted mark "Aim: 60%".
  - "What good looks like: your reply deals with what the customer raised, then asks again."
  - "Try saying:" two lines (English and Hindi) from the catalog.
  - "Drill: list this campaign's five common objections and write one answer for each."
  - **From your calls** (only the calls the supervisor ticked, TS19): "24 Nov, 11:42 AM ·
    customer ****4821 · at 1:18" and the three-turn excerpt, the agent's line in bold. No Open
    call, no recording.
  - **A call from your team** (only if shared, TS20): the excerpt, no name, no time.
  - A small weekly line: "W1 58% · W2 63%" with "Up from 52% when you started."
- **Card 3, What is working**: "You speak the customer's language on 96% of calls." · "You check
  you have the right person on 90% of calls."
- **Card 4, How I talk on calls** (collapsed by default; the agent's own facet list, one dot per
  row against the team's middle-half band, no other agent, shown-only facets marked "for your
  information").
- **Footer:** "These figures come from an automatic reading of your recorded calls. If a line
  looks wrong, tell your supervisor." · "Only you and your supervisors can see this page."

What an agent never sees: another agent's name or figures, their own rank, the verdict of §5, the
conduct flag, any call that is not their own.

States: no plan and no clear gap → Card 2 is replaced by "No focus set. Here is how you talk on
calls." and Card 4 open; under the guards → "Not enough of your calls have been analysed yet (27;
needs 40)."; the flag off → no nav item.

**My day card** (the station's Ready screen, beside the three tiles): a slim card "**This
fortnight: answer the objection before you repeat the ask.** 58% this week, up from 52%." →
opens My coaching. Shown only with a shared active plan. Never shown during a call.

### 8.10 Screen S7: My coaching in the mobile agent app — *later* (D1)

Entry: a row **My coaching** on the My performance screen (with a dot when unread), and the same
slim card on Ready under the My day tiles.

One scrolling screen, 360 wide:

- App bar: **My coaching** · campaign picker as a bottom sheet.
- A banner card (tinted): "From Meenal Deshpande · 28 Nov" · the note, three lines then "more" ·
  full-width button **I have read this**.
- "This fortnight's focus": a horizontal pager of up to three cards, dots under it. Each card:
  the pointer title (two lines); a big figure "**52%**" with "Aim 60%" beside it; a thin bar with
  the team's range shaded; "Try saying:" one line with a chip toggle **English | Hindi**; a row
  **From your calls (2)** that opens a bottom sheet with the excerpts.
- "What is working": two rows with a tick icon.
- "How I talk on calls": a list row that pushes a second screen with the facet list (name, the
  agent's figure, a small range bar).
- Offline or a failed read: the last loaded copy with "Showing figures from 28 Nov, 6:40 PM."
- No notifications (TS32).

### 8.11 Screen S8: the weekly coaching review — *later*

A report kind `coaching_review` through the existing pipeline (`docs/reports.md`), subject a
campaign, weekly, to supervisors only, PDF.

- Page 1: campaign, week, "Checklist version 1 · 2,140 of 2,790 conversations analysed (77%)".
  A table of active plans: agent, focus, start, this week, change, status ("Clear improvement",
  "Not clear yet", "Review due").
- Page 2: "Habits that go with promises on this campaign this month" (the link table, §6.1) with
  the footnote of §6.4.
- Page 3: "Agents clearly behind the team on a linked habit, with no plan" (name, habit, figure,
  team), at most 10, each line ending "Open in Coaching".
- No agent-to-agent verdicts in the PDF: a verdict needs a supervisor to choose a pair.
- The report-ready email is the existing one: "Your weekly coaching review for Personal loan
  EMI – November is ready."

### 8.12 Settings (account admin)

**Settings › Talking style** (`/settings/talking-style`, `agency.supervise`; shown only with the
flag on): "Talking style coaching: **On** for Sahyog Finserv" (read-only; "Your administrator at
Magick Agency controls this.") · "Calls read: all recorded calls of 30 seconds or more" ·
"Limit: 200 calls a day, spread through the day · used today: 143" · a table of campaigns with "Recorded: Yes/No",
"Analysed this week: 77%" · phase 4: **Read the last 30 days** (the backfill) and per-campaign
example lines.

### 8.13 As built: the console and super-admin (2026-12-02)

Built as §8.1 to §8.8 and §8.12 say, except where this list says otherwise.

| Where | As built |
|---|---|
| Rates | Percentages follow the house rule (`pct`): one decimal with a trailing `.0` trimmed, so "24%" where the mock-up says "24.0%"; facet shares and their gaps in whole points |
| Flag off | The tab is not offered and a direct link shows the console's standard "Not available for your account" (`CapabilityUnavailable`) |
| Region B | The Result menu and the Plans link sit in Compare's filter row (`CompareFilters`' `extra`); "An outcome set…" opens a builder of the campaign's codes, higher is better |
| Region C | Chips mark "few calls" and "no longer active" as Compare's do; "calls not recorded" is a campaign's state (§8.5), not a chip's. Swap is a button under the chips |
| Region D | "Rohit is also below the rest of the team." carries no rate: the answer's pooled rate is the whole team's, not the rest's. The dashed line is the team's pooled rate, said under the chart |
| Region F | "See calls" opens the campaign's Call log filtered to the agent (there is no list of calls by facet) |
| Region H | No "Share a best call" (sharing comes with the agent's view, D1) |
| Region I | No Export (phase 4). With no clear verdict there is one plan button per agent |
| §7.3 | `language_match` has example lines too, so every judged facet has a line in all three languages. The lines say "your loan EMI for this month" and the organisation's own name rather than the sample campaign's, and the Hindi lines avoid a first-person verb that fixes the agent's gender ("mera naam … hai", "hum check kar lete hain") |
| S3 | The call page is one column: the panel sits under the summary, above the transcript. Right and Not right? are always shown (not on hover), and only on a line with a cited turn (feedback names one). A timed transcript turn has a "Play from 1:18" button and a click on it seeks the player, on the two pages with the panel only. With reduced motion the `?moment=` turn is highlighted, not pulsed |
| S5 | No "read by Rohit" (D1). On a plan, each evidence call's line links to its call page at its moment: a dialler call by its `attempt_id`, a soft-phone call by its `manual_call_id` (never by `call_id`, the media leg, which the soft-phone call page cannot load); a call kept before that id was recorded is said, not linked, and so is a recent call or a pointer's evidence call with none ("Open call" left out) |
| S0 | The row words come from the catalog's `scopes` and `policy` for any flag. The dependency hint reads `AGENCY_FLAG_REQUIRES` in `packages/contracts/src/flags.ts` (advisory: no write is refused for it) |

---

## 9. Sensitivity and fairness

| Concern | Design answer |
|---|---|
| An agent shamed by a comparison | Agents never see the comparison (TS20). The supervisor's page words the verdict as a fact about a number, and the agent's page starts with what to try and what is working |
| The tool used for appraisal | CP4 stands: coaching now. No score, no rank. The plan records what was shown so that appraisal, if it comes, can be built on a record rather than memory (TS28) |
| A wrong reading | Every reading has a line; a supervisor can mark it wrong; a facet that is often wrong is demoted (TS24). The agent's page says how to raise it |
| A gap that is really the list | The mix check and "How alike their calls were" (TS10, TS13); the plain "nothing we measure differs" outcome (§7.2) |
| Advice that is made up | The model writes no advice (TS17) and cannot cite a line that does not exist (TS18) |
| Customer privacy | Excerpts only, numbers masked for agents, no new recording access, transcript retention unchanged (TS19, TS26) |
| Language and accent | Facets are about what was done, not how it sounded. Tone and pace are not judged (TS8, TS9) |
| A strong agent named "weaker" | The page says where each stands against the team; two strong agents are "both above the rest of the team" |
| Agents not told | The flag's warning and enablement reason (TS4); a line in the runbook's enablement checklist: the tenant confirms agents have been told that calls are reviewed for coaching |

---

## 10. Build plan: data and server

### 10.1 Contract (`packages/contracts`)

New file `src/api/agency/coaching.ts` in the `AgencyApi` namespace; `src/flags.ts`; `src/errors.ts`.
The facet keys, finding codes, verdict codes and pointer keys are a mobile vocabulary, so
`literals.json` and the Dart wire types in `apps/mobile/packages/agency_wire` change in the same
commit (run its `dart test`).

Main types:

- `TALKING_STYLE_FACETS` (key, group, kind `judged | shown | supervisor_only`, `adjacent`, unit
  `share | seconds | per_call | wpm`, better `higher | lower | band | none`, smallest gap,
  source `measured | model | derived`), `STYLE_RUBRIC_VERSION = 1`, `STYLE_MEASURE_VERSION = 1`,
  `STYLE_MIN_TALK_SECONDS = 30`, `STYLE_MIN_SCORED_CALLS = 40`, `STYLE_MIN_COVERAGE_RATIO = 0.5` (each agent's analysed share at least half the other's), `STYLE_LINK_MIN_ARM = 100`, `STYLE_POINTERS_MAX = 3`.
- `AgencyCoachingQuery { campaign_id, agent_ids: [string, string] | [string], result:
  AgencyCompareMetricRef, from, to, timezone }`.
- `AgencyCoachingResponse { result_metric, agents: [{ user_id, name, conversion: { value,
  numerator, denominator, interval }, vs_team: 'below' | 'above' | 'no_clear_gap', coverage: {
  scored, eligible, capped, older_version }, facets: Record<FacetKey, { value, numerator,
  denominator, interval, reportable, withheld }>, strengths: FacetKey[] }],
  verdict: { code: 'clear' | 'not_clear' | 'level' | 'too_few', weaker_agent_id, gap, interval,
  adjusted_gap, adjusted_interval, reason: 'could_be_chance' | 'mix_differs' | 'under_min_gap' | null, notes:
  ('different_hours')[] }, alike: { first_dial_share, before_2pm_share, avg_call_seconds }[],
  cohort: { agents_rated, per_facet: Record<FacetKey, { p25, median, p75, pooled }>,
  band_talk_share: { low, high }, scored, eligible }, links: Record<FacetKey, { status: 'linked' |
  'not_linked' | 'not_enough' | 'adjacent', with: Rate, without: Rate, difference, interval }>,
  findings: StyleFinding[], pointers: [{ facet, rank, basis: 'linked' | 'adjacent' | 'practice',
  evidence: StyleEvidenceCall[], contrast: StyleEvidenceCall | null }], also: FacetKey[],
  rubric_version, as_of }`.
- `StyleEvidenceCall { call_id, call_kind, attempt_id, manual_call_id, started_at, talk_seconds, outcome_label,
  converted, moment: { turn_index, start_seconds, kind: 'done' | 'missed' }, excerpt: [{ role,
  content, cited }] | null, agent_user_id (supervisor answers only) }`.
- `AgencyCallStyle` (the call page's block): the measured figures, the checklist, the moments.
- `AgencyCoachingPlan`, `AgencyCreateCoachingPlanRequest`, `AgencyUpdateCoachingPlanRequest`,
  `AgencyCoachingPlanProgress { weeks: [{ start, facets, conversion }] }`.
- `AgencyMyCoaching` (the agent's answer): by type it has no `agent_user_id` other than the
  caller's, no `verdict`, no `links` intervals beyond the sentence's two rates, the team as
  `{ p25, p75 }` only.

Error codes (`AGENCY_COACHING_ERROR_CODES`, statuses beside them; bodies `{ error, code,
message }`): `coaching_campaign_required` 400, `coaching_campaign_not_found` 404,
`coaching_agents_invalid` 400 (not one or two, or the same agent twice), `coaching_agent_not_in_cohort`
404, `coaching_result_invalid` 400 (a lower-is-better or neutral set, or a code not in the
catalog), `coaching_window_invalid` 400, `coaching_timezone_invalid` 400, `coaching_analysis_off`
409, `coaching_busy` 429 (with `Retry-After`), `coaching_timed_out` 503, `coaching_plan_not_found`
404, `coaching_plan_invalid` 400, `coaching_plan_exists` 409 (one active plan per agent and
campaign), `coaching_call_not_found` 404, `coaching_moment_invalid` 400. Flag off:
`feature_disabled` 403.

### 10.2 Migrations (`packages/db/migrations`, new files only)

| File | What |
|---|---|
| `0090_call_style.sql` | `agency_call_style`: `call_id uuid PRIMARY KEY` (the `webrtc_calls` id; correlation only, no FK, as the call tables do), `tenant_id`, `account_id`, `campaign_id`, `agent_user_id`, `call_kind` (`campaign`, `manual`, `inbound`), `attempt_id`, `attempt_number`, `call_started_at`, `talk_seconds`, `status` (`scored`, `no_speakers`, `too_short`, `capped`, `not_sampled`, `failed`), `rubric_version smallint`, `measure_version smallint`, `timing_ok boolean`, `detected_language text`; measured: `agent_talk_seconds`, `customer_talk_seconds`, `agent_words`, `customer_words`, `longest_stretch_seconds`, `longest_stretch_at`, `long_pauses smallint`; model: `greeted`, `gave_name`, `gave_company`, `gave_reason` (boolean), `right_party` (smallint: 1 yes, 0 no, null n.a.), `open_questions`, `closed_questions`, `open_question_early`, `acknowledged`, `hardship`, `empathy_shown`, `objections_raised`, `objections_answered`, `language_match`, `commitment_asked`, `next_step_confirmed`; derived: `mood_shift real`; `moments jsonb` (an array of `{ facet, kind, turn_index, start_seconds }`, at most 16; **no text**); `prompt_tokens`, `completion_tokens`, `scored_at`. CHECKs on the enumerations. Indexes: `(tenant_id, campaign_id, call_started_at)` where `status = 'scored'`; `(tenant_id, agent_user_id, call_started_at)`; `(tenant_id, scored_at)` for the daily cap count (*as built*: `(tenant_id, created_at)` where taken, and `(call_started_at)` for the retention purge) |
| `0091_coaching_plans.sql` | `agency_coaching_plans`: `id`, `tenant_id`, `account_id`, `campaign_id`, `agent_user_id`, `created_by`, `status` (`active`, `completed`, `cancelled`), `focus_facets text[]` (1–3), `aims jsonb`, `baseline jsonb` (the window, each facet's figure and counts, the conversion, the rubric version), `shown jsonb` (the finding and pointer codes and numbers on screen when it was made, CP4), `note text` (≤ 500), `evidence jsonb` (the call ids and moments chosen to go through together), `review_on date`, `review_note`, `reviewed_at`, `closed_at`, timestamps. A unique partial index on `(tenant_id, campaign_id, agent_user_id) WHERE status = 'active'`. The agent's view adds `shared_at` and `acknowledged_at` in its own migration (D1) |
| `0093_call_style_erasure.sql` (*as built*, §10.9 h) | The trigger that deletes a call's style row and takes the call out of plans' evidence when the call is erased (`analysis_status` becomes `deleted`) |
| `0092_style_moment_feedback.sql` | `agency_style_moment_feedback`: `id`, `tenant_id`, `call_id`, `facet`, `turn_index`, `verdict` (`looks_right`, `did_happen`, `did_not_happen`, `wrong_line`), `rubric_version`, `created_by`, `created_at`; unique on `(call_id, facet, created_by)`. *As built*, with `agency_style_facet_demotions` (tenant, rubric version, facet, `demoted_at`): a demotion recorded when first crossed, so it outlives the answers (TS24) |

0090–0092 create new tables (0092 two), so no lock on a large table; 0093 adds a trigger on the hot `agency_calls` and waits at most 2 s for it (`db-hygiene.md`). Repositories:
`apps/server/src/db/repositories/agency/call-style.repository.ts`,
`coaching-plan.repository.ts`, `coaching-reads.ts`, from the `agency.repository.ts` barrel (B12).
Migration tests in `packages/db/test/integration/db/`.

### 10.3 The analysis change

Shared files touched deliberately, with their tests in the same commit: none of the seams change
(the hook's signature is the same).

- **Enqueue** (`apps/server/src/analysis/bridge-analysis-hooks.ts`): after gate 2, read
  `agency_talking_style_enabled` and the two number flags for the tenant; if on, the call is in
  the sample (`hash(call_id) % 100 < sample_percent`), the campaign leg is a conversation, and
  the tenant is under its cap, add `style_rubric_version: 1` to `profile_snapshot` (JSONB; no
  migration). Otherwise write an `agency_call_style` row with `not_sampled` or `capped` so
  coverage can be told apart from "not yet".
- **Prompt and schema** (`apps/server/src/analysis/prompt-builder.ts`): `buildAnalysisPrompt` and
  `buildJsonSchema` take `opts.styleRubricVersion`. With it, a section "## Talking style
  checklist" is appended (the definitions of §4.2 in plain rules; "answer only from the numbered
  turns; give `turn_index` for every yes or no you can point to; if you cannot point to a turn,
  answer null") and a third top-level object `style` joins `common` and `custom` in the strict
  schema. The rubric text is a constant keyed by version (`analysis/style-rubric.ts`); a change
  of wording is a new version, never an edit (TS34). The rule that the transcript is data, never
  instructions, and the delimiters around it (docs/security.md SEC90–SEC92) sit outside the
  rubric, in every analysis prompt with or without a checklist: they change no definition, so
  adding them was not a new rubric version, and the turns the model cites are numbered as before.
- **Roles in the prompt.** The runner maps a human call's roles to the analysis's
  (`toAnalysisEntries`: agent → `assistant`, customer and unknown → `user`, the roles
  `turn_sentiments` speaks), and `formatTranscript` prints them upper-cased, so the model reads
  `[n] ASSISTANT:` and `[n] USER:`. The rubric speaks the same labels and says who each is:
  "ASSISTANT is our human agent who placed the call; USER is the customer (a USER turn may
  occasionally be an unidentified speaker)", so the checklist cannot be read backwards. A unit test
  builds the real prompt from dialler entries and holds every label the rubric names to the
  transcript (§10.9 e).
- **Service** (`analysis.service.ts`): returns `style` beside the result; `call_analysis` is
  stored without it.
- **Runner** (`core/dialer-analysis-runner.ts`): after the analysis, inside the completion
  transaction: validate the moments (TS18), run `measureTalk` on the transcript, compute
  `mood_shift` from `turn_sentiments`, upsert `agency_call_style`. A style part that fails
  validation as a whole stores `status = 'failed'` and never fails the analysis job: the summary
  the supervisor already relies on is not held hostage by the new part.
- **Truncation.** `POST_CALL_ANALYSIS_MAX_TURNS` drops early turns of a very long call; a call
  whose first turns were dropped gets null opening facets (the opening was not shown to the
  model).
- **Coverage key.** Compare's "*n* analysed of *N* calls, keyed by profile version" is unchanged;
  style has its own version pair.

### 10.4 Cost and the worker

| Item | Estimate (to be measured in phase 1 from `_meta.prompt_tokens` / `completion_tokens`; these are planning figures, not measurements) |
|---|---|
| Transcription | No change: already paid |
| Extra prompt tokens per call | The rubric text, about 700–900 tokens, sent once per call in the same request |
| Extra output tokens per call | The `style` object with up to 16 moments, about 250–450 tokens |
| Extra latency | A fraction of a second to a few seconds on the same request; no extra request, so no extra rate-limit pressure |
| At 10,000 scored calls a day | About 8–9 million extra prompt tokens and 3–4.5 million extra output tokens a day |
| Controls | `agency_talking_style_sample_percent`, `agency_talking_style_daily_cap` (TS25); the existing rate-limit breaker and slot pool are unchanged |

Why not a second, separate request: it would send the transcript twice and double the requests
against the vendor's limit. Why not sample by default: the marginal cost is small beside the
transcription already paid, and thin samples are what make comparisons "Not clear yet".

**Backfill** (phase 4): `POST /proxy/agency/coaching/backfill` (`agency.supervise`, the flag)
queues style-only jobs for calls whose transcript is still kept and that have no style row, newest
first, inside the daily cap. A style-only job is a new job kind in `dialer_analysis_jobs`
(`kind = 'style_only'`, a new column in a later migration, after `0093`), transcript in, no recording
fetch, no transcription.

### 10.5 The read (`apps/server/src/agency/coaching/`: `read.ts`, `assemble.ts`, `validate.ts`, `evidence.ts`)

Composes, in one read transaction on one connection:

1. Compare's cohort snapshot for the campaign and window (the same functions as
   `agency/compare/read.ts`: the roster attempt statement, promises or rollup codes), for the
   conversion of every cohort agent. Shared through Compare's snapshot cache key, so a supervisor
   coming from Compare usually pays nothing.
2. One aggregate over `agency_call_style` joined to `agency_call_attempts` for the campaign and
   window: per agent, per facet, the counts; per facet and arm and talk-length band, conversions
   and calls (for the links); the converting calls' talk-share percentiles; coverage counts by
   status. On the index `(tenant_id, campaign_id, call_started_at)`.
3. For the two agents: the attempt-band split and the hour split.
4. Evidence calls: ids from `agency_call_style` (2), then the transcripts of at most 12 calls
   read by primary key for the excerpts.

Then the pure rules (`styleVerdict`, `styleLink`, `styleFindings`, `stylePointers`) in
`packages/domain/src/talking-style/`.

Guards, following Compare §7: `SET LOCAL statement_timeout` from a 3 s budget
(`COACHING_READ_TIMEOUT_MS`), lowered before each statement; at most 2 coaching reads per tenant
and a sixth of the pool in the process, counted **together with** Compare's reads (one limiter,
so the two pages cannot take 4 between them); `429 coaching_busy` with `Retry-After`;
`503 coaching_timed_out`; a 30 s snapshot cache keyed by tenant, account, campaign, window, zone,
result metric and rubric version (the two agents are picked from the snapshot, so swapping agents
sends no SQL except the evidence step); `max_parallel_workers_per_gather = 1`; the client going
away cancels through `withCancellableRead`. Without `X-Account-Id`: `400 account_scope_required`.

**Trigger for a rollup** (`agency_style_rollup` by agent, campaign, local day): the read's p95
over 1.5 s for a day. Conversion is joined at read time, not stored on the style row, because an
outcome can be overridden after the call.

### 10.6 Routes and RBAC

`apps/server/src/api/routes/proxy-agency-coaching.routes.ts` with its routes in
`routes/proxy-agency-coaching/` (the large-plugin rule), registered in `api/agency.plugin.ts`.
Every route: session, tenant context, RBAC, then the flag, then validation (ids as UUIDs at the
edge).

| Route | Permission | Answer |
|---|---|---|
| `POST /proxy/agency/coaching/query` | `agency.supervise` | `AgencyCoachingResponse` |
| `GET /proxy/agency/coaching/options` (`campaign_id, from, to, timezone`) | `agency.supervise` | the cohort with each agent's coverage, the result metrics on offer, whether the campaign records calls, when style started |
| `GET /proxy/agency/coaching/calls/:callId` | `agency.supervise` | `AgencyCallStyle` (also embedded as `style` in the three call detail reads) |
| `POST /proxy/agency/coaching/calls/:callId/feedback` | `agency.supervise` | 204; audited |
| `GET /proxy/agency/coaching/plans` (`campaign_id?, agent_user_id?, status?`) | `agency.supervise` | list |
| `POST /proxy/agency/coaching/plans` | `agency.supervise` | 201; audited `agency_coaching_plan.created` |
| `GET /proxy/agency/coaching/plans/:id` | `agency.supervise` | the plan with `AgencyCoachingPlanProgress` |
| `PATCH /proxy/agency/coaching/plans/:id` | `agency.supervise` | share, review, complete, cancel; audited |
| *Later (D1):* `POST /proxy/agency/coaching/plans/:id/share-example` | `agency.supervise` | attaches a contrast call's moment to the plan (TS20); audited with the source call |
| *Later (D1):* `GET /proxy/agency/my-coaching` (`campaign_id?`) | `agency.station.connect` | `AgencyMyCoaching`, the caller only |
| *Later (D1):* `POST /proxy/agency/my-coaching/plans/:id/acknowledge` | `agency.station.connect`, the plan's own agent | 204 |
| `GET /proxy/agency/coaching/settings` | `agency.supervise` | the settings page's read (today's count against the cap, per-campaign coverage) |

No new permission: the supervisor side is `agency.supervise` (floor `account_admin`), the agent
side reuses `agency.station.connect` as the `self` report does (RP5). The two agent routes are
added to the agent-reach guard (`test/unit/api/*-agent-reach.test.ts`); every other coaching route
must be refused to the `agent` role there. The route-table guards gain the family.

Audit (`audit/audit-logger.ts`): plan created, shared, reviewed, closed; an example shared; moment
feedback. Reading the page is not audited (Compare is not).

### 10.7 Config and observability

- `apps/server/src/config/blocks/analysis.ts`: `talkingStyle { minTalkSeconds (30),
  maxMoments (16) }` from `TALKING_STYLE_MIN_TALK_SECONDS`, `TALKING_STYLE_MAX_MOMENTS`
  (`docs/seams.md` §2 key table; the blocks-disjoint test).
- Metrics, `packages/observability/src/metrics/analysis.ts`:
  `agency_style_calls_total{status}`, `agency_style_tokens_total{kind="prompt|completion"}`,
  `agency_style_moments_dropped_total{reason}`, `agency_style_cap_reached_total`; in
  `metrics/agency.ts`: `agency_coaching_read_seconds` (histogram),
  `agency_coaching_reads_refused_total{reason}`, `agency_coaching_plans_total{event}`.
- `grafana/`: a dashboard row (scored per minute, share failed, dropped moments, tokens per
  call, read p95) and alerts: style failures over 10% for 30 minutes; dropped moments over 5%
  (the model is citing lines that are not there: the rubric needs a look); a tenant at its cap
  three days running. `pnpm test:grafana` holds them to the declarations.

### 10.8 Privacy, erasure and retention

| Data | Kept for | Notes |
|---|---|---|
| `agency_call_style` rows (numbers and line pointers) | As long as the call row (`AGENCY_RETENTION_DAYS`; deleted with it in `retention-purge.ts`) | No customer words, no phone number |
| Excerpts | Not stored. Read from `conversation_log` while it is kept (`AGENCY_TRANSCRIPT_RETENTION_DAYS`, default 30) | A plan older than that shows "The transcript is no longer kept" in place of its excerpts |
| Plans | Until the tenant asks, or the agent's membership and the account are deleted | Hold an agent's performance figures and a supervisor's note: personal data of the agent. The runbook gets an export and a delete by agent |
| Feedback | With the call row | |
| Data-subject erasure (`analysis_status = 'deleted'`) | The erasure path also deletes the call's `agency_call_style` row and removes the call from any plan's `evidence` | One transaction with the existing nulling |
| What leaves the server to the AI vendor | Nothing new: the same transcript in the same request | The uploaded recording, when `input=audio`, is deleted after the request as today |

### 10.9 As built (server, 2026-12-02; with the review's fix pass)

What the server does where this file left a choice open or the build differs from its text. Each
item names the code; the tests are listed in `docs/modules.md`.

| | As built |
|---|---|
| a | **The enqueue gate** (`apps/server/src/analysis/talking-style-gate.ts`) runs after ALL of the analysis gates, so a call the analysis skips (unanswered, under `DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS`, not recorded) gets no style row at all, and coverage counts it in `conversations` with no status. So does a call under `DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS` (unset by default): it is transcribed but never analysed, so the gate is not run for it and it takes no place from the cap. A job already enqueued with a `style_rubric_version` when the threshold is set or raised (the gate ran under the old value) is still skipped `ANALYSIS_TOO_SHORT` by the runner, which then gives the call's place back: `agencyCallStyleRepository.release` deletes its `queued` row, so the cap is not spent and coverage counts the call in `conversations` with no status, like any call under the threshold. The give-back is best effort: if it fails (logged, `Failed to give back the talking style place of a call whose analysis was skipped`) the row stays `queued`, holds its place for that day and later reads unreadable, as a call whose job never finished does. `too_short` rows are the analysed calls under `talkingStyle.minTalkSeconds` (30). The tenant's three flags come from one strict snapshot; a store that cannot be read is off. **The gate never costs a call its analysis**: anything it throws is "no style", logged (`Talking style gate failed`) and counted `agency_style_calls_total{status="gate_error"}`, and the plain analysis job is enqueued. The subject is read off the call tables: a dialler leg through its attempt and the session that took it, a soft-phone leg through its manual call; an inbound leg, or a leg of no campaign, gets nothing (D7). `call_started_at` is the leg's `created_at`, so the row ages out with its call on the same cutoff |
| b | **The sample bucket** is the first four bytes of the SHA-256 of the lower-cased call id, unsigned, modulo 100; in the sample when under `agency_talking_style_sample_percent`. **The cap's count and insert** run in one transaction under a transaction advisory lock on the tenant (`pg_advisory_xact_lock(hashtextextended('agency_call_style_cap:' \|\| tenant))`), counting rows created since local midnight **on the tenant's one cap clock** (`STYLE_CAP_TIMEZONE`, the agency's default zone, New campaign's Asia/Kolkata: the platform stores no tenant or account zone) with a taken status, on `idx_agency_call_style_taken`; the spread's calling day is on the same clock, whatever the zones of the campaigns that take the calls. A `queued` row the enqueued job does not carry is deleted again: no job, or a job that was already there without `style_rubric_version` (a duplicate finalisation after a crash between the job and the row). Every insert is `ON CONFLICT (call_id) DO NOTHING` (a duplicate finalisation keeps the first decision); the repository says whether it wrote the row, and the gate counts `agency_style_calls_total` and `agency_style_cap_reached_total` only when it did, so a repeated finalisation counts nothing again (a cap reason read at the second finalisation's moment would otherwise feed the three-day alert) |
| c | **The result** counts dialler AND soft-phone conversations on every result, never inbound (D7). Compare's figures over Compare's sources: the roster's attempt statement, `COMPARE_ROLLUP_CODES_SQL` for an outcome set, and Compare's promise statement composed without its inbound halves (`COACHING_PROMISES_SQL`), through Compare's `metricCounts` and `compareValue`; for success and an outcome set the cohort's soft-phone conversations on the campaign (Compare's soft-phone conversations, `softPhoneOutcomes`: by code, with those a success code of the campaign's catalog) are added to the roster's `connected` and `successes` and to the rollup's codes (`withSoftPhone`). So promises count the same calls as before, and this page's success and outcome-set figures can differ from Compare's (dialler only); the page says so under its figures ("Soft-phone calls are counted here; inbound calls are not."). Soft-phone calls are the mix's fourth band on every result. The call-mix bands and "How alike" are read from the attempts (`CONVERSATION_ATTEMPT_SQL`, by `dialed_at`) and the connected soft-phone calls ("How alike" carries `soft_phone_share`, and "Why this?" names soft-phone calls only when either agent took one). A promise recorded in the window on a call dialled before it counts in the headline and not in a band, as on Compare |
| d | **A style call's conversion** (the links, the evidence, a plan's calls and its weekly conversion) is its attempt's or its manual call's at read time on every result: a promise, a success code of the campaign's catalog (`successDispositionSql`), or a code of the set |
| e | **The checklist** (`analysis/style-rubric.ts`, version 1): every yes or no is `{ answer, turn_index }`, both null when it cannot be pointed to; the model reads the transcript as `[n] ASSISTANT:` (our agent) and `[n] USER:` (the customer, or a turn the transcriber could not place), so the checklist speaks those labels and says who each is (a unit test holds the labels it names to the real prompt built from dialler entries); every item cites an ASSISTANT turn (the agent's) except `hardship`, whose "yes" cites a USER turn: a `customer` or `unknown` one; a "no" cites the agent turn where it should have happened, except `hardship`'s: "none mentioned" has no turn, so the checklist asks for `turn_index` null and the reading takes an uncited `false` without dropping it (any turn given with it is ignored; on a transcript whose earlier turns were omitted it is null, not read). It is the only item of that shape: every other "no" is something the agent did not do, shown as a `missed` moment at its turn, and an objection count of 0 already needs no turn. Version 1's wording was corrected in place, as no call outside this branch was read with it. Objections are `{ raised, answered, turn_index }`, the turn the reply to the first unanswered objection. The model numbers turns from where the transcript it is shown starts; the reading adds that start back. When the earlier turns were omitted (`POST_CALL_ANALYSIS_MAX_TURNS`), the four opening booleans, `right_party`, the question counts and `open_question_early` are null. Moments are derived per facet: the opening's at the earliest of its four cited turns, `done` when all four are yes |
| f | **The reading** (`analysis/style-reading.ts`, `style-writer.ts`) is written inside `completeWithAnalysis` (a new `alongside` option of the `packages/db` repository) under a savepoint: a reading that cannot be built or stored becomes `failed`; if even that fails, the row stays `queued` and the analysis commits. Only a `queued` row moves. **It carries the job's checklist version** (`style_rubric_version` in its snapshot, the one the model was asked with), never the build's `STYLE_RUBRIC_VERSION`: a job enqueued before a version bump and read after it is validated by its own version's rules (`STYLE_READING_VERSIONS`; a version with no rules there is `failed`) and stored under that version, so the read counts it as an older checklist (TS34); the measure version is the build's, since `measureTalk` runs at write time (`talking-style-version-bump.test.ts`). `pace_wpm` and the talk share on the page are recomputed from the stored counts (agent words per minute of agent talk; seconds when timed, else words); pace is compared within the cohort's most common detected language. A `queued` row whose call's analysis ended `completed` (so the reading never came), `failed`, `skipped` or `expired` (or whose call is gone) is counted `unreadable` in coverage. Both failure paths of the savepoint have integration tests through the real worker (`talking-style-runner.test.ts`), mutation-checked |
| g | **Evidence**: one candidate statement (a branch per pointer, its own and its contrast, on `idx_agency_call_style_agent`), only calls whose transcript is still kept, then the chosen calls' transcripts read by primary key (at most twelve). `talk_share` and `longest_stretch` have no stored moment: their evidence is calls above the band / at 1.5 × the cohort median or more (own) and inside the band / under the median (contrast); the median is the COHORT's (its members' agents only, read before the links in the same snapshot), the one the findings judge against, so the arms and the findings agree, and the moment is the agent turn the longest stretch starts at, found in the transcript. "An agent who is `ahead`" is Compare's `stands_out` over the cohort's figures on that facet. **Excerpts follow the transcript's rule**: with the account's `analyze_calls` off (or unreadable) every excerpt is null and `excerpts_available` false (the page says lines are not shown for this account), read per request and never cached with the answer |
| h | **Erasure**: superseded 2026-12-19: "Erase this number" (docs/security.md SEC111, SEC112) is the erasure route; it marks each erased call `analysis_status = 'deleted'` before deleting it, which fires this trigger. `0093_call_style_erasure.sql` adds a trigger on `agency_calls` that, when `analysis_status` becomes `deleted`, deletes the call's style row (its feedback cascades) and removes the call from every plan's `evidence` in the tenant, in the erasure's own transaction |
| i | **Retention** (`maintenance/retention-purge.ts`): style rows on the `AGENCY_RETENTION_DAYS` cutoff by `call_started_at`, before the call rows; plans the window after `closed_at`, or after `review_on` (against the cutoff's UTC date) when never closed. Each is its own step; neither is gated by the flag; neither runs with the window unset; the readings step reads on `idx_agency_call_style_started` (`call_started_at`, 0090), never a scan of the table (its plan is pinned) |
| j | **The read's guards** are Compare's mechanics (`agency/budgeted-read.ts`) with the SAME limiter instance (`compareFamilyLimiter()`: 2 per tenant, a sixth of the pool per process, Compare and Coaching together). The snapshot is keyed by tenant, account, campaign, window, zone, result id and checklist version; the evidence of a pair by the snapshot's key and the pair, both 30 s. The options, a plan's progress and the settings' counts each run under a slot of the same limiter, uncached but for the options' cohort |
| k | **Routes**: exactly §10.6's, with these choices. `GET /coaching/plans` takes an optional `timezone` for `review_due` (UTC without one; the console sends the reader's). `GET /coaching/calls/:callId` and its feedback answer `coaching_call_not_found` when the account's `analyze_calls` is off, and the call detail reads leave `style` out (a reading is the call's analysis). A plan's `evidence` may only be the plan agent's own scored calls on the campaign or a contrast call shown for one of their pointers (`coaching_plan_invalid` otherwise). The options' `style_started_at` is the campaign's first scored call (one row of its scored index, in the options' budgeted read). Settings' `used_today` is the tenant's count on the cap's clock (`cap_timezone`), with `used_today_account` beside it, in the settings read's slot and budget. A malformed `:callId` or `:id` is the family's 404 (`coaching_call_not_found`, `coaching_plan_not_found`). Feedback must name a moment the call's reading cited (its facet and turn) or it is `coaching_moment_invalid`. A plan's agents must be two distinct UUIDs (`coaching_agents_invalid`); its `evidence` kind and `attempt_id` are the store's, never the body's. `PATCH` `keep_going` and `change_focus` need a `review_on` today or later in the plan's zone; `change_focus` without `aims` keeps the plan's aims for the habits still in focus and drops those taken off (sent, they replace them; `[]` clears them), and the console's review, which has no aim inputs, sends the kept habits' aims; aims are in [0, 1] for a share facet and 1–3,600 seconds for `longest_stretch`. Audit actions: `agency_call.style_feedback_given`, `agency_coaching_plan.created`, `.reviewed`, `.completed`, `.cancelled`; none carries `campaign_id`, so a campaign's History never shows who is being coached |
| l | **Contract additions** (agreed with the console): `AgencyCoachingPlanEvidence.attempt_id` (the dialler attempt, null for a soft-phone call or a plan saved before it), written by the server from the call's style row; `manual_call_id` on `AgencyStyleEvidenceCall`, `AgencyCoachingPlanEvidence` and `AgencyCoachingPlanCall` (the soft-phone call, the soft-phone call page's id, read off the call's leg; null for a dialler call), written onto a plan's evidence when it is saved, as `attempt_id` is; the create request takes `AgencyCoachingPlanEvidenceInput` (no kind, no attempt), and the plan page links a dialler evidence call to its attempt call page by it. `AgencyCoachingVerdict.checks` (`floor`, `chance`, `size`, `mix`: `pass`, `fail`, `not_reached`, set by `styleVerdict`; "Why this?" shows them). `AgencyCoachingResponse.excerpts_available`. `AgencyCoachingAlike.soft_phone_share`. `AgencyCoachingSettings.cap_timezone` and `used_today_account`. `AgencyCoachingPlanListQuery.timezone`. `STYLE_CAP_TIMEZONE` |
| m | **Plans' progress**: weeks of seven days from local midnight of the day the plan was made (in the zone it was made in), two before it to the current week (at most 26 after); a week's facet is `too_few` under `STYLE_PROGRESS_WEEK_MIN_CALLS`, `clear_improvement` when its Wilson interval lies wholly above the start figure, `moving_up` when better but not clear, else `not_moving`; `longest_stretch` (no interval) is never clear. The week's conversion counts the week's dialler and soft-phone conversations' conversions on every result (D7). A plan keeps the talk-share band it was made with (a stored field beside the baseline, not on the wire) |
| n | **Metrics beyond §10.7**: `agency_style_moments_stored_total` (the dropped share's denominator); `agency_style_cap_reached_total` carries `tenant_id` (the three-day alert is per tenant) and `reason` (`full`: the whole day's cap taken; `spread`; `before_day`; a cap of 0 is not counted): the three-day alert reads `full` only, since the spread caps a busy morning in every tenant; `agency_style_calls_total` has `gate_error`. The closed value lists (`STYLE_CALLS_STATUSES`, `STYLE_CAP_REASONS`) are held to the alert rules and the dashboard by `pnpm test:grafana`; `agency_coaching_read_seconds{read}` has `query`, `evidence`, `options`, `plan`, `settings` |
| o | **Demotion is sticky** (TS24): the feedback route records a facet the first time its answers cross the threshold (`agency_style_facet_demotions`, 0092: tenant, checklist version, facet, `demoted_at`; FK to tenants only), and the read takes the recorded demotions with any crossing now. The answers go with their readings (the purge, an erasure); the demotion stays until the checklist version changes |
| p | **Migrations amended in place** (this branch was never pushed): 0090 gains `idx_agency_call_style_started`; 0092 gains `agency_style_facet_demotions`; 0093 waits at most `2s` for its lock on the hot `agency_calls` (fail fast, retry the deploy; `db-hygiene.md`) |

---

## 11. Build plan: console, super-admin, mobile, reports

| Area | Files |
|---|---|
| Domain | `packages/domain/src/talking-style/{measure,verdict,link,findings,pointers,standardise,index}.ts`; `rateDifferenceInterval` in `packages/domain/src/agent-compare/wilson.ts`. Leaf modules, imports only contracts and `agent-compare` |
| Shared UI | `packages/web-ui/src/coaching/{pointers.ts,copy.ts}` (the pointer catalog and every sentence, one file per kind so the banned-words test can scan them) |
| Console | `apps/console/src/pages/agency/CoachingPage.tsx`, `CoachingPlansPage.tsx`, `CoachingPlanPage.tsx`, `MyCoachingPage.tsx`; `apps/console/src/components/agency/coaching/` (`CoachingHeadline`, `CoachingAlike`, `CoachingFacetChart`, `CoachingPointers`, `CoachingEvidence`, `CoachingPlanSheet`, `CoachingPlanProgress`, `CallStylePanel`, `MyCoachingFocus`); the URL state (`coachingStateToParams`); nav gates; the call pages' `?moment=`; Compare's and Team performance's entry buttons; the station's My day card |
| Super-admin | No new component: the catalog serves the three flags and the policy. `TenantFeatureFlags` already greys a flag whose scopes lack the selected one if it follows the catalog's `scopes`; verify, and add the "Set for the whole tenant only" words and the dependency hint if missing |
| Mobile | `apps/mobile/packages/agency_wire` (`coaching.dart`, fixtures `fixtures/agent/coaching.json`), the My coaching screen, the Ready card, the feature-flag read. Android and iOS |
| Reports | `coaching_review` in `REPORT_KINDS`, its dataset assembler in `apps/server/src/reports/datasets/`, its template in `apps/report-renderer`, a release-please check is not needed (no new package) |
| Docs | `docs/talking-style.md` (this file), a row in root `CLAUDE.md`'s doc table, `docs/README.md`, `docs/modules.md`, `docs/seams.md` §2 (the config key), `docs/operations.md` (enablement checklist, cost, deletion by tenant), `docs/compare-agents.md` (CP3 and CP13 notes pointing here), `docs/reports.md` |

---

## 12. Tests

- **Domain table tests** (`packages/domain/test/unit/talking-style/`), mutation-checked (commit,
  break, watch red, restore):
  - `measureTalk`: shares sum to one; the word fallback; `timing_ok` at the 80% line; the longest
    stretch across consecutive agent turns; a pause of exactly 5 s is not long; `unknown` roles.
  - `rateDifferenceInterval`: the worked examples of §5.3 to one decimal; symmetry; `n = 0`.
  - `styleVerdict`: each code and reason; the floor; the six-agent guard; the 5-point gap; the
    mix check flipping a raw gap; band merging under 10. Mutations: the point estimate instead of
    the interval, the wrong end, the mix step removed, the gap off by one.
  - `styleLink`: arm size, the interval, the two-in-three direction rule, length bands, adjacent
    facets never `linked`.
  - `styleFindings` and `stylePointers`: coverage guards (39 against 40 calls; an analysed share just under half the other agent's), `behind_other` alone never a pointer, the cap of three, adjacent
    facets ranked after linked ones, the "nothing differs" case.
- **Contract** (`packages/contracts/test/coaching.test.ts`): the catalog's kinds, directions and
  gaps; the error codes' snapshot; the flag's scopes are exactly `['tenant']`, no `envVar`,
  `bulk_allowed: false` (a test that fails if someone adds `global`).
- **Server unit**: the prompt and schema with and without the rubric (byte-for-byte unchanged
  without it: the guard that flag-off tenants get the old request); moment validation; the
  sampling hash is stable and even; the routes' order (RBAC before the flag) and bodies.
- **Server integration, real Postgres** (`INTEGRATION_LANE=rest`):
  `test/integration/agency/coaching-read.test.ts`: a seeded campaign of 8 agents where every
  figure on the response is held to the seed and the conversion to `POST /compare/query` for the
  same campaign and window (the oracle pattern); the `agent` role refused on every supervisor
  route; the flag off answers `403 feature_disabled` on every route and the
  enqueue adds no rubric; the flag off then on finds the old rows; another account's agent
  refused; the cap (the 201st call of a day is `capped`, and calls early in the day cannot spend the whole cap); `429` and `503`; the erasure path deletes the
  style row; the retention purge leaves the numbers and the excerpt comes back null; one active
  plan per agent and campaign under concurrent creates; the read's plan uses the
  `(tenant_id, campaign_id, call_started_at)` index.
- **Runner integration**: a job with the rubric stores both the analysis and the style row in one
  transaction; a bad `style` object stores `failed` and the analysis still completes; a moment
  citing turn 99 of a 40-turn call is dropped and counted.
- **Console**: every verdict code's words, every finding and link sentence, every refusal; the
  banned-words scan; the nav gates and the flag; an agent's page with a fixture that carries
  another agent's name must not render it; chart geometry; the URL state.
- **Mobile**: the Dart wire types against the fixtures; the literal extractor.
- **Guards**: route tables, agent-reach, blocks-disjoint, `registry-contracts.test.ts`,
  `pnpm test:grafana`, `pnpm test:tooling` if a test reads across packages.
- **Rubric quality, not a unit test:** before any tenant sees pointers, 200 calls of the pilot
  tenant are read by two supervisors against the checklist; a facet under 85% agreement with them
  ships as shown only (the phase 1 exit check, recorded in the PR, not in the docs).

---

## 13. Phases

| Phase | Scope | Status |
|---|---|---|
| 1 | The three flags; the contract; the domain rules; `0090`; the rubric in the prompt and schema; `measureTalk`; the runner's write; metrics and alerts; the cap (spread through the day) and the sample | **Built** (2026-12-02; §10.9), with the review's fix pass: the checklist in the transcript's own labels, the gate that never costs a call its analysis, one cap clock per tenant, the cap alert on full days only, the purge's index, `0093` at a 2 s lock timeout |
| 2 | The read and its guards; the routes; the Coaching tab (S1, S2, the states); the call page's Talking style panel (S3); "Not right?" (`0092`); the entries from Compare and Team performance; Settings › Talking style (read-only) | **Built**, server (§10.9) and console (§8.13); the routes are console paths in the route-table guard. Fix pass: soft-phone calls in every result (D7), "Why this?" from the verdict's `checks`, lines and readings follow the account's `analyze_calls`, sticky demotions, the cohort's stretch line |
| 3 | Plans (`0091`): S4, S5, for supervisors | **Built**, server and console. Fix pass: evidence only the agent's own scored calls or a shown contrast call, sent without kind or attempt; dialler evidence linked by its attempt |
| 4 | The agent's view: My coaching in the console (S6) and the app (S7), the My day card, excerpts for agents (TS19), sharing an example (TS20, D2) | Later (D1) |
| 5 | The weekly coaching review (S8); the backfill | Later |
| 6 | Only if asked: script points as facets through analysis profiles; facets that need a channel per leg (talk-over, response delay; ClickUp ticket, D15); across campaigns; the rollup or analytics child on its trigger; a record fit for appraisal (CP4) | Not planned |

**Before any tenant sees pointers:** a shadow run on the pilot tenant (rows written, the Coaching
tab not yet opened to it) and the 200-call agreement check of §12. A facet under 85% agreement
ships as shown only.

---

## 14. How this sits beside the existing rulings

| Existing ruling | Effect |
|---|---|
| CP1 (three agents on Compare) | Unchanged. This page takes two (TS1) |
| CP3 (no agent view) | Stands for Compare. My coaching is a new, narrower agent view: own figures, the team as a range (TS19, TS20, TS29). Needs Manas's yes |
| CP4 (coaching now, appraisal later) | Kept. The plan's `shown` record is the first step towards the record CP4 describes |
| CP6 (no worker process) | Kept: the read runs in the primary; the per-call work rides the existing analysis worker |
| CP8, CP9 | Kept: one campaign; conversion is Compare's number, read by Compare's statements |
| CP11 | Extended by one function for two named agents (TS2) |
| CP12 (no language model in findings) | Kept: the model reads calls; the rules and the words are ours (TS17) |
| CP13 (analysis metrics never flagged) | Stands on Compare. Amended on this page only, with the guards of TS3, TS15, TS18, TS24 |
| CP15 | Followed: the weekly review is a report kind |
| RP5 | The agent's view follows its spirit; RP5 is itself "default, pending Manas" |
| LS3 and the media rule | Unchanged. One narrow addition: excerpts of an agent's own calls in My coaching (TS19) |
| AS15 | All copy |

---

## 15. Risks

| Risk | Mitigation |
|---|---|
| Speaker roles swapped by the transcriber on some calls (agent and customer reversed) | `no_speakers` when a role is missing; the opening check doubles as a sanity check (a "customer" who gives the company's name in the first turn marks the call `failed`, reason `roles_suspect`); dual-channel recording is the real fix |
| Estimated timings drift on long calls | Shares and medians, not exact seconds; `timing_ok`; timing facets are the least weighted in the catalog's reliability column |
| The rubric reads Hindi, Marathi and mixed speech less well than English | The agreement check per language in phase 1; a facet can be demoted per tenant (TS24) |
| Supervisors read "linked" as "causes" | Fixed sentences, the footnote, the banned-words test, no forecast (TS12, TS16) |
| Agents game the checklist (saying the words without meaning them) | Facets are habits that are good in themselves; promises stay on the plan page as context; the supervisor listens to calls |
| Cost surprises | The cap, the sample, the token metrics and the three-day alert |
| A heavy read on a busy campaign | Compare's guards and the shared limiter; the rollup on its trigger |

---

## 16. Open questions

None. Manas answered the sixteen of the draft on 2026-12-02 (§0).
