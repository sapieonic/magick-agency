# MagickVoice integration

<!-- Sections 1–5 and rulings MV1–MV19 come from the MagickVoice link's change (the brand rule, the
link table, config, the flag, the Settings page, the transports); the lead merges the two. This
file holds sections 6–9 and rulings MV20–MV39: the automation rules, their run log and outbox, the
worker that sends them, and what phase 2 adds. -->

## 6. Rules

A campaign's **automation rules** (`agency_campaigns.automation_rules`, `0079_campaign_automation_rules.sql`) say what
MagickVoice is asked to do when one of the campaign's calls ends a certain way, or when the campaign
itself pauses, stops or completes. One declaration of the model:
`packages/contracts/src/agency/automation-rules.ts` (types and `as const` lists). The shape check is
the server's (`apps/server/src/agency/integrations/automation-rules-schema.ts`, zod), the pure
evaluation and rendering the domain's (`packages/domain/src/automation-rules.ts`), the cross-field
check against the outcome list `validateAutomationRules` in `apps/server/src/agency/campaign-config.ts`.

A rule is `trigger` + `conditions` (all must hold) → `action`:

```jsonc
{
  "id": "thank_payers",                 // the client's, unique in the campaign (MV20)
  "name": "Thank payers",               // optional, at most 80 characters
  "enabled": true,                      // required (MV23)
  "call_types": ["campaign"],           // required, phase 1: campaign only (MV21)
  "trigger": { "kind": "call.dispositioned", "codes": ["will_pay", "no_disposition"] },
  "conditions": [                       // optional; an and-list (MV25)
    { "fact": "talk_seconds", "op": "gte", "value": 30 },
    { "fact": "contact_field", "field": "language", "op": "in", "value": ["hi", "en"] }
  ],
  "action": {                           // MV26
    "kind": "whatsapp_template",
    "connection_id": "conn_123", "template_name": "payment_thanks", "language": "en",
    "variables": {                      // MV27
      "1": { "source": "contact_field", "field": "name" },
      "2": { "source": "fact", "fact": "agent_name" },
      "3": { "source": "literal", "value": "Team Magick" }
    }
  }
}
```

**Triggers** (MV22): `call.dispositioned` with outcome codes (a code of the campaign's
`disposition_catalog`, or `no_disposition`); `call.unanswered` with outcomes from the unanswered set
(`AGENCY_AUTO_DISPOSITION_OUTCOMES`: `no_answer`, `busy`, `failed`, `invalid`, `abandoned`); and
`campaign.paused`, `campaign.stopped`, `campaign.completed`.

**Conditions** (MV25):

| `fact` | `op` | `value` |
|---|---|---|
| `attempt_number`, `talk_seconds` | `eq`, `neq`, `gte`, `lte` | a whole number, 0 or more |
| | `in` | a list of whole numbers |
| `contact_field` (with `field`, a roster column) | `eq`, `neq` | one text or number, compared as trimmed text, case kept |
| | `in` | a list of texts or numbers |
| | `gte`, `lte` | a number (or text that reads as one); both sides must read as numbers |
| | `exists` | none: the column holds a non-blank value |

**Variable sources** (MV27), a closed list: `contact_field` (a roster column), `literal` (a text),
and `fact`, one of:

| Fact | Value | Triggers |
|---|---|---|
| `campaign_name` | the campaign's name | all |
| `transition` | the status reached: `paused`, `stopped`, `completed` | campaign triggers |
| `outcome` | the call's outcome as the wire spells it | call triggers |
| `disposition_code` | the code chosen, else the automatic outcome of an unanswered call, else none | call triggers |
| `talk_seconds`, `attempt_number` | whole numbers as text | call triggers |
| `agent_name` | the agent whose call it was (display name, else email), else none | call triggers |
| `customer_number` | the number dialled, E.164 | call triggers |

**Limits** (MV28, `AGENCY_AUTOMATION_LIMITS`): 20 rules per campaign (also a CHECK on the column),
20 conditions per rule, 20 variables per action, 50 codes per trigger, 50 values in an `in`, a rule id
of 40 characters, a name of 80, a text value or column name of 500, a variable name of 64
(`[A-Za-z0-9_]`), a MagickVoice id of 128 (`[A-Za-z0-9_-]`), a template name of 512
(`[a-z0-9_]`), a language as `en`, `en_US` or `hi`.

**Where the rules are written.** The campaign create and its settings PATCH (any status, the list
replaced whole), through both validators and the PATCH's `agency_campaign.config_changed` audit
(the field named, its values never carried: it is JSON). A retry campaign inherits them, and may
override them in `config_overrides` (MV33). An account template's `automations` section holds them
(MV34, MV35). There is no rule editor in the console in phase 1.

### Rulings MV20–MV29

| ID | Topic | Rule |
|---|---|---|
| MV20 | Rule ids | The client names each rule: `[a-z0-9_-]`, 1–40 (a UUID fits), unique in the campaign's list (a repeat is refused on the second). The server never generates one: the id is half of every run's de-dup key, so the same rule saved again must keep it, and a template's comparison of a campaign's rules with its own must not see a fresh id as a change |
| MV21 | Call types | Every rule carries `call_types`, a non-empty list (decision 6), held at the rule rather than as a condition so no rule can be without one. Phase 1 accepts `campaign` only (a paced call of the rule's own campaign); the soft phone's and inbound calls are later members of `AGENCY_AUTOMATION_CALL_TYPES`. The run log carries the call type with a CHECK of the same list |
| MV22 | Triggers | The five kinds above, a closed list. `call.unanswered` names outcomes of the unanswered set the automatic outcomes use (OD2), each once; `call.dispositioned` names 1–50 codes, each once |
| MV23 | On or off | `enabled` is required. The template comparison reads a `false` key inside an object as absent (`sameTemplateValue`), so a rule must never be "on" by absence |
| MV24 | The automatic close | `no_disposition` is an accepted `call.dispositioned` code (decision 5): a rule fires on an outcome a person saved and on the automatic close of a lapsed wrap-up alike, both read from the call's `disposition_code`. It is not a catalog code, so the save never asks the catalog for it |
| MV25 | Conditions | An and-list of at most 20 over two call facts and the roster's columns, six ops (the table above). Kept small on purpose: anything more is a MagickVoice automation's job |
| MV26 | Actions | `whatsapp_template` (to the number the call dialled) and `run_automation` (its event name is the trigger's kind). A campaign trigger has no call and no customer: no conditions and no WhatsApp message, refused at the save |
| MV27 | Variables | The closed list of sources above, each fact on the triggers that have it (refused at the save otherwise). A variable whose source has no value for the event is never sent blank: the run is `skipped` (MV30) |
| MV28 | Where the model lives | Types, lists and limits in the contract (no runtime dependency; both web UIs import it); the zod schema in the server, reading those lists and limits; the evaluation in the domain. The brief asked for zod in the contract: the contract package has no dependencies and every dialer-contract file is plain declarations, so the schema sits beside its one consumer instead |
| MV29 | The save | Shape first (alone, if it fails), then every `call.dispositioned` code against the effective outcome list (the body over the stored campaign): rules naming a missing code are refused keyed `automation_rules[n].trigger.codes`, and an outcome-list edit that takes away a code a rule fires on is refused keyed on the rule (a rule switched off counts), as the automatic outcomes' OD6 refuses. The public layer holds no stored campaign and checks the codes only when the body carries both; a template that leaves its outcomes to the chain is checked for shape only (MV35). **Phase 1 behaviour:** no screen edits the rules, so a supervisor whose outcome-list edit is refused cannot fix it in the console; the refusal names each blocking rule (its name and id) and says that rules are changed through the API in this release. **Accepted race** (as AS19 R3 for the script): the check reads the stored campaign before the PATCH's write takes the row's lock, so two PATCHes at once, one taking away a code and one adding a rule on it, can each pass against the old row and leave a rule naming a code the list no longer has. Such a rule never fires (`ruleFires` matches codes against the call's), and the next save that sends the list or the rules is refused until it is fixed |

## 7. The run log and outbox

`agency_action_runs` (`0080_agency_action_runs.sql`) holds one row per time a rule fired: for one call
(`attempt_id`) or one transition of the campaign (`transition_at`). It is the run log (what was
asked, rendered, sent, refused) and the outbox the worker sends from.

| Column | |
|---|---|
| `id`, `tenant_id`, `account_id`, `campaign_id` (FK, cascades) | |
| `rule_id`, `rule` | the rule's id and a copy of it as it fired |
| `trigger`, `call_type`, `action_kind` | the rule's, copied; CHECKed against the contract's lists |
| `attempt_id` / `transition_at` | the subject: exactly one is set, by trigger (`ck_agency_action_runs_subject`) |
| `payload` | the action with every variable filled in: exactly what is sent (the port's `IntegrationSendRequest['action']`); `{}` on a skipped run |
| `status` | `pending`, `sending`, `sent`, `delivered`, `read`, `failed`, `skipped`, `cancelled` |
| `reason`, `detail` | the last failure's or skip's code, and a line for people (never a key or a body) |
| `tries`, `next_attempt_at`, `claimed_at` | sends begun (bumped at the claim), when it is next due, the claim's lease |
| `external_id` | MagickVoice's id for what it did |
| `idempotency_key` | `run_<id>`, a generated column, unique |
| `sent_at`, `finished_at`, `created_at`, `updated_at` | |

**The enqueue** (`apps/server/src/agency/integrations/action-run-enqueue.ts`), what phase 2 calls:

```ts
enqueueRunsForAttempt(attemptId: string, opts?: { client?: Queryable }): Promise<ActionRunEnqueueSummary>
enqueueRunsForTransition(
  input: { campaignId: string; status: 'paused' | 'stopped' | 'completed'; transitionAt: Date },
  opts?: { client?: Queryable },
): Promise<ActionRunEnqueueSummary>
// ActionRunEnqueueSummary = { pending: number; skipped: number; duplicates: number }
```

Each reads the campaign's rules from its row, judges every rule against the event (the domain's
`ruleFires`), renders the action of each that fires (`renderRuleAction`) and inserts one run per
firing rule, `ON CONFLICT DO NOTHING`. A call with an outcome code is a `call.dispositioned` event,
one that ended with an unanswered outcome a `call.unanswered` event. With `client`, the runs are
written on the caller's transaction, so a save site that writes the outcome and its runs together has
a true outbox.

### Rulings MV30–MV35

| ID | Topic | Rule |
|---|---|---|
| MV30 | Misses and skips | A rule whose trigger or conditions do not hold writes nothing: conditions are a filter, and a row per miss would be a row per call per rule. A rule that fires but cannot be rendered (a variable with no value) is written `skipped` with `variable_unavailable` and the variable named, because a send was asked for and the operator must see why none was made. A stored rule with an unknown action (a hand fix) writes nothing and is logged |
| MV31 | De-dup keys | `uq_agency_action_runs_attempt (rule_id, attempt_id)` and `uq_agency_action_runs_transition (campaign_id, rule_id, transition_at)`, each partial on its subject being set. One run per rule per call, however many times the save site calls (a second outcome on the same call does not fire the rule again); one per rule per transition instant, so the caller passes the transition's own timestamp as the campaign row records it (`paused_at`, `ended_at`, `completed_at`, read from the row, never `new Date()`). The instant is stored truncated to the millisecond (`date_trunc('milliseconds', …)`): the row holds microseconds and a JS `Date` milliseconds, so the row's text and the `Date` read from it are one key |
| MV32 | Idempotency | `idempotency_key` is `'run_' \|\| id`, generated, so it is the same on every try by construction, and the payload is rendered once at the enqueue and never again: a retry, or a re-claim after a crash, sends the same bytes under the same key, and MagickVoice acts once |
| MV33 | Retry campaigns and edits | A retry campaign inherits the rules (`RETRY_INHERITED_CONFIG_KEYS`) and may override them, checked against the catalog it inherits. A PATCH replaces the list at any status and reaches the calls that end from then on; runs already written keep the rule as it fired (`rule`) |
| MV34 | The template section | `automations` (`automation_rules`) is an account-only section, as `numbers` is (CT5, CT15): a rule names the account's MagickVoice connection or automation. An organisation template that sets it is refused (`campaign_template_scope_invalid`). The console has no editor for it in phase 1: the section is not shown, a copy never sets it, and a save of a template that holds it keeps it unchanged |
| MV35 | Codes across the chain | The section is won whole (CT2), but its rules name outcome codes and the outcomes may come from another level. A template's save checks its rules' codes against its own outcomes when it sets them, else checks shape only; the fill-in (`resolveTemplateSections`) leaves out each rule naming a code the filled-in catalog lacks and says so (`automation_codes_missing`, its `rules` the ids), so a create from it is never refused for a rule it did not write. The create path does the same against the body's FINAL outcome list: a create that sends its own outcomes and not the automations keeps only the template's rules those outcomes can fire, the rest left out and named in the same note (`create-fill.ts`, `withFireableTemplateRules`); rules a create sends are its own and are judged as sent |

## 8. The worker

`apps/server/src/agency/integrations/action-run-worker.ts`, started by `bootstrap/agency.ts` in the
primary process only (once per deployment), as the other sweeps are, and stopped with them. Every 5 s
a pass claims at most 25 due runs and sends them one by one through the `IntegrationTransport` port
(`integration-transport.ts`). The schedule and the failure classes are pure
(`action-run-backoff.ts`).

**Injection points** the lead wires at the merge (`configureAutomationWorker(deps)` in
`bootstrap/agency.ts`; unset, the worker is not started):

| Dependency | Wired to |
|---|---|
| `transport: IntegrationTransport` | the configured adapter: the fake (`fake-integration-transport.ts`) in phase 1 |
| `resolveApiKey(tenantId, accountId): Promise<string \| null>` | the MagickVoice link's sealed key, unsealed; null when none is linked |
| `isEnabled(tenantId): Promise<boolean>` | the `agency_automations_enabled` flag |

Metrics (`packages/observability/src/metrics/agency.ts`, bounded labels only):
`agency_action_runs_enqueued_total{trigger,result}` (`pending`, `skipped`, `duplicate`),
`agency_action_runs_claimed_total`, `agency_action_runs_sent_total{action}`,
`agency_action_runs_failed_total{action,reason}`, `agency_action_runs_retried_total{action,reason}`,
`agency_action_runs_cancelled_total{reason}` and the histogram
`agency_action_run_claim_lag_seconds` (due to claimed). `reason` is the failure class:
`client_error`, `rate_limited`, `server_error`, `network`, `timeout`, `unexpected`, `not_linked`,
`tries_exhausted`, `conflict`, `internal`. No alert rule or panel yet.

### Rulings MV36–MV39

| ID | Topic | Rule |
|---|---|---|
| MV36 | The claim | `WITH picked AS MATERIALIZED (… FOR UPDATE SKIP LOCKED LIMIT n)` over the due `pending` runs and the `sending` runs whose lease (2 min) has lapsed, oldest due first; the claim sets `sending`, `claimed_at` and bumps `tries`. Every later write is fenced on that `tries` (`WHERE status = 'sending' AND tries = $n`), so a pass that stalled past its lease and was re-claimed writes nothing. Two workers, or a second process by mistake, take disjoint rows. The lease is renewed (fenced) right before each send, so it covers that send, not the batch before it; a run claimed again meanwhile is not sent. Each send has a deadline (15 s, `sendTimeoutMs`), after which it is a retryable `timeout`. When the gate, the key or a write throws, the run is put back to `pending` after the backoff (class `internal`, reason `internal_error`), never left to its lease; a gate or key read that failed is asked again for the next run rather than answered from the pass's cache. `stop()` waits at most 10 s (`stopWaitMs`) for the pass in flight; a run it leaves `sending` lapses to its lease |
| MV37 | Backoff | At most 6 sends. After a retryable failure of send 1–5 the next waits 1, 3, 7, 15 or 30 minutes, ±20% at random (the sixth send about 56 minutes after the first); a `Retry-After` is honoured when longer, up to an hour. A run re-claimed past its sixth send (its sender died mid-send) is `failed` without a send |
| MV38 | What is final | The port's own `retryable` is the base (network errors, timeouts, 429 and 5xx try again; other 4xx are final: the request itself is wrong). Two codes are decided whatever the flag says: a 409 `conflict` tries again with the backoff (the same idempotent request is still in flight at MagickVoice), and `idempotency_key_reused` is final. An error that is not the port's tries again. The metric's class is by the status, else the code. The last try's failure is `failed` with its code as the reason |
| MV39 | Gate, key, statuses, retention | The tenant's automations off when a run comes up: `cancelled` (`automations_disabled`), never held, so switching them off stops the sends rather than queueing a backlog of stale messages for when they come back. No key linked: `failed` (`integration_not_linked`). Accepted: `sent`, with MagickVoice's id. `delivered` and `read` are phase 3's (MagickVoice's events). **Retention:** the daily retention purge (`maintenance/retention-purge.ts`) deletes runs that finished (sent, delivered, read, failed, skipped, cancelled) more than `AGENCY_ACTION_RUN_RETENTION_DAYS` days ago (default 90), in batches on `idx_agency_action_runs_finished`, whatever the call-data windows; a run still pending or sending is never deleted |

## 9. What phase 2 adds

- **The hooks.** `enqueueRunsForAttempt` at the outcome-save sites (a person's outcome on a call;
  the reaper's `no_disposition` close; the settle of an unanswered call, after its automatic
  outcome is stamped), ideally on their transactions; `enqueueRunsForTransition` in the campaign's
  `transitionStatus` (paused, stopped, completed), with the transition's recorded instant. Each
  gated on `agency_automations_enabled` as well, so nothing is enqueued while it is off.
- **The wiring** of section 8's three injections, and whether the `automations` template section is
  gated on the same flag (`AGENCY_CAMPAIGN_TEMPLATE_FLAG_GATED_SECTIONS`; phase 1 cannot name a
  flag it does not yet declare).
- **A rule editor** in campaign Settings, New campaign and the template editor (MV34), and the
  refusal keys (`automation_rules[n]…`) marked on its fields.
- **Reading the run log**: a campaign's runs (`idx_agency_action_runs_campaign`). (Retention is
  built: MV39.)
- **More call types** (MV21): the soft phone's tagged calls and inbound calls, each with its own
  enqueue entry point and a new member of `AGENCY_AUTOMATION_CALL_TYPES` and the run log's CHECK.
- **Phase 3**: MagickVoice's delivery events moving runs to `delivered` and `read`.
