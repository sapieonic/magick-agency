# Modules

An inventory of every module in the repo: what each directory holds and which test files cover
it, grouped by package. Read it to find where something lives, or to see how a module is tested
before you change it. Generated from the tree on 2026-10-09.

**Counts.** Unit counts are the per-file numbers Vitest printed on 2026-10-09. Integration counts
(marked `~`) are static counts of `it(` / `test(` calls in the file, where an `it.each` table or a
loop counts as one, so they undercount; an unmarked integration count is the number Vitest printed
for that file. The authoritative integration totals are in [`status.md`](status.md). Tests are listed
under the source directory they mirror; tests that span several modules are listed at the end of
each package. The console's soft-phone test files (added 2026-10-30) are static counts too, exact
where the file has no `it.each` and marked `~` where it has one; the two existing console files the
soft phone added a case to (`HoldToConfirmButton`, `DncPage`) show the printed count plus that case.
The files the mobile app's presence work added or changed (2026-11-01) show the counts Vitest printed
that day, and so do the contracts files and `station-mobile-liveness` after the mobile soft phone
(2026-11-01). The files the wrap-up redial added or changed (2026-11-03) were counted statically,
expanded to exact (unmarked) numbers: a plain `it(` / `test(` is one case, an `it.each` table one
per row and a loop that generates cases one per pass; where a changed file's old count was already
stale, the new one corrects it. The Dart files keep the mobile section's `~` rule. The files contact
assignment added or changed (2026-11-03) were counted the same way as the wrap-up redial's. The
files the abandonment ceiling added or changed (2026-11-05) show the counts Vitest printed that day. The
files the tenant/account URL scope (B26, 2026-11-05) added or changed show the counts Vitest printed
that day, and so do the server, db and console files the dedicated caller ID (DN1–DN10, 2026-11-06)
and its review fixes added or changed. The files Plivo steps 3 and 4 (2026-11-07) added are counted
statically and marked `~` (an `it.each` table or a loop counts as one, so they undercount); a file
they changed shows its earlier count plus the cases the change added or removed, marked `~` too.
The files the reports feature (RP1–RP16, 2026-11-08) added or changed show the counts Vitest
printed that day for unit files and for the integration files of the final run. The files the
shared campaign stats read (2026-11-14) and its review fixes (the cache-invalidation channel,
`markStale`, Home's read past the shared read) added or changed show the counts Vitest printed that
day; where a changed file's old count was already stale (`left-session-guards.test.ts`), the new one
corrects it. The server, contracts, domain, db and console files Compare agents (CP1–CP18, 2026-11-21)
and its final review fixes added or changed show the counts Vitest printed that day, unit files and the
integration files of the final run (the server's in its two CI lanes). The contracts, db, domain, server and
console files campaign templates (CT1–CT23, 2026-11-22) added are counted statically and marked `~`
(an `it.each` table counts as one, so a file with one undercounts); the printed counts are in the PR.
The files Twilio (TW1–TW33, 2026-12-03) and its two reviews added show `—`: their printed counts are
in the PR; a unit file they changed shows the count Vitest printed on 2026-12-03, and an integration
file they changed keeps its earlier count. The files predictive dialling's phase 1 (2026-12-06) added
show `—` too (their printed counts are in the PR); a unit file it changed shows the count Vitest
printed that day, which also corrects an older stale count. So do the files its phase 2 added
(2026-12-06, the counts in the PR); a file it changed keeps its earlier count. The files tenant
access phase 1 (TA1–TA51, 2026-12-13) added show `—` (their printed counts are in the PR); a file it
changed keeps its earlier count. The files the palettes (B29, 2026-12-19) and Live floor's Call
coming (LF42) added show the counts printed that day by Vitest, `node --test` and `flutter test`
(Dart files too, unmarked); a TypeScript or tooling file they changed shows the count printed that
day, which also corrects an older stale count, and a Dart file they changed keeps its earlier
count, but for `station_contrast_test.dart`, re-counted as printed.

For how the pieces fit together, read [`architecture.md`](architecture.md); for boundaries,
[`seams.md`](seams.md).

## `apps/server`

### `apps/server/src/`

Composition: `instrumentation.ts` (the OpenTelemetry SDK, imported first; exports over OTLP only when `OTEL_ENABLED`, the endpoint and `OTEL_SERVICE_NAME` are all set), `index.ts` (process start, signal handling, shutdown order, the OTel flush last), `app.ts` (`buildApp`: app-wide limiter, error handler and 5xx mask, probes, WebSocket plugin, the four area plugins), `app-context.ts` (what plugins and bootstraps receive), `db-tls.ts` (the Postgres TLS decision shared by the server, migrations and the super-admin CLI), `db-session.ts` (each process's Postgres `application_name` and the server pools' `DB_*_TIMEOUT_MS` session timeouts), `migrate.ts` (the pre-boot migration step, bundled to `dist/migrate.js` and run by `docker/entrypoint.sh`).

Files: `app-context.ts`, `app.ts`, `db-session.ts`, `db-tls.ts`, `index.ts`, `instrumentation.ts`, `migrate.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/app/audit-flush-on-stop.test.ts` | ~2 |
| `apps/server/test/integration/app/concurrency-seam-wiring.test.ts` | ~2 |
| `apps/server/test/integration/app/error-mask-app-wide.test.ts` | ~3 |
| `apps/server/test/integration/app/feature-flag-boot-wiring.test.ts` | ~2 |
| `apps/server/test/integration/app/readyz.test.ts` | 5 |
| `apps/server/test/integration/app/trust-proxy.test.ts` | ~4 |
| `apps/server/test/unit/app/max-param-length.test.ts` | 2 |
| `apps/server/test/unit/app/request-id.test.ts` | 2 |
| `apps/server/test/unit/app/websocket-max-payload.test.ts` | 5 |
| `apps/server/test/unit/deploy/migrate.test.ts` (TLS as the server's; its own connection named and the three timeouts reset before node-pg-migrate runs on it; ended on failure) | 11 |

### `apps/server/src/agency/`

The dialer runtime and campaign management: `AgencyRuntime` (`runtime.ts`), the agent state machine and leases, pacing engine and leader lease, dial dispatcher and dialer, pre-dial gates, station registry, socket, tokens and upgrade query (`station-upgrade.ts`: `client=` / `media=` / `caps=`, and `stationHas` / `stationCaps`: a console has every capability, a phone only those it declared, IQ46; the registry keeps them per socket as `caps` and drops each capability's frames for a station without it; the registry probes a mobile station with protocol pings and holds each station to its client kind's heartbeat grace), the reserved-agent leaf (`reserved-agent.ts`: the `reserving` marker every pre-attempt reservation holds, and the one return of a reserved agent that was not dialled, to a queued break or the pool, shared by the pacing tick, its media-worker twin and the agent's own dial), wrap-up (and wrap-up redial: `wrapup-redial.ts` places a redial of the customer from wrap-up through the normal dial path, `wrapup-redial-rules.ts` holds its pure rules; the rest of it is the dialer's `hasRedialInFlight` / `releaseOwingOutcome`, the WrapupManager's redial set-up mark and the stats' `CONVERSATION_ATTEMPT_SQL` in `db/repositories/agency/sql-fragments.ts`), breaks, reaper, abandonment clip, guardrail and metrics, live-concurrency metrics, DNC registry and mark, outcome classification, dispositions, retry policy, calling hours, campaign config, health, series and completion notice; the insights rollup job (`insights-rollup-job.ts`: every `agency.insightsRollup.intervalMs` a pass recomputes the dirty 15-minute buckets migration 0012's triggers mark, `batchSize` at a time, publishes the backlog and stops with agency; started by `bootstrap/agency.ts`, the main process only, `docs/insights.md`); what a campaign PATCH changed, for its `agency_campaign.config_changed` audit row (`campaign-config-audit.ts`, IN8: the internal PATCH handler computes it from the row before and after the write and hands it to the public route on a private response header; a carrier-account change carries each side's label as it was then, so the Activity trail never prints a credential id); and the campaign-management layer: CSV ingest and its jobs (and their activity rows, `agency-ingest-audit.ts`, IN8: a committed upload started, how it ended, a roster clear), staffing, activity trail, agent identity, the spine, campaign wire shapes, stats enrichment; and for contact assignment (decisions CA1–CA15, the operations in `assignment/`): `campaign-assignment-gate.ts` (CA9: a campaign create, PATCH or retry asking for an assignment setting or an outcome override other than its default and other than what the campaign already stores is refused while `agency_contact_assignment_enabled` is off; it never gates the runtime), `contact-overrides.ts` (the pure rules of outcome-granted overrides and of why an agent may dial one of their contacts now, CA7, CA8; DNC is never overridable) and `my-contact-call.ts` (the agent's dial of one of their own contacts on the campaign's normal path, CA7), and `agent-caller-id-audit.ts` (the dedicated caller ID audit rows, DN10: one envelope for the set, the supervisor's release and the release on unstaff); and `auto-disposition.ts` (automatic outcomes for unanswered calls, OD1–OD8: `resolveAutoDisposition`, the code a campaign's `outcome_dispositions` stamps on an attempt that ended `no_answer`, `busy`, `unreachable`, `failed`, `invalid`, `abandoned` or `machine`, re-checked against the catalog with the shared `autoDispositionRefusal` (`packages/domain/src/auto-disposition.ts`); the write-time rule is `validateOutcomeDispositions` in `campaign-config.ts`, shared with the public layer's `agency-campaign-config.ts`; tested by `test/unit/agency/auto-disposition.test.ts`, and on a real database by `test/integration/agency/auto-disposition-settle.test.ts` (the stamp on settle) and `campaign-outcome-dispositions-setting.test.ts` (create, PATCH, retry)); and `promise-to-pay.ts` (promise to pay, PT1–PT14: the entry's follow-up instant, `promiseFollowUpAt`, the start of the promised day plus `promise_follow_up_days` in the customer's zone, which the three outcome paths hand to the callback arm; `contactPromiseWrite`, the contact's copy with the day's bounds; the field rules are `validatePromiseFields` in `packages/domain/src/promise-to-pay.ts`, called from `validateDispositionFields`; the catalogue rule `dispositionPromiseIssues` in `campaign-config.ts`, shared with the public layer; tested by `test/unit/agency/promise-to-pay.test.ts`, and through the real app on a real database by `test/integration/api/promise-to-pay-routes.test.ts` (the station, the Contacts list, filter and CSVs), `softphone-routes.test.ts` and `inbound-calls-routes.test.ts` ("promise to pay")). Which carrier account a campaign dials on (decisions B18–B22): `pacing/dial-scopes.ts` bounds each tick by the scopes beyond the account cap (an account's carrier share in `provider_breakdown` mode, a carrier account's own cap; docs/carriers.md CR15): their cached limits, the guards' live counters read through `ConcurrencyControl` (`getProviderCount`, `getCredentialCounts`), and the per-process scope ledger each grant is charged to as the split makes it (tests: `test/unit/agency/pacing-dial-scopes.test.ts`, `pacing-round.test.ts`, `test/integration/load/concurrency-cap.test.ts`). `campaign-carrier.ts` checks a campaign's carrier, its pinned tenant credential and its caller IDs at create, PATCH and retry (404 `telephony_credential_not_found`, 409 `telephony_credential_not_active`; on the same carrier account only the caller IDs a write adds); by account mode, never by name (docs/carriers.md CR8, CR9): a null credential needs a carrier with a service account, a set one a carrier taking tenant accounts, a move between the two on one carrier is a carrier-account change, and a service-account campaign takes no caller ID that is a number pinned to a credential (`findPinnedAmong`; judged again in the write's own transaction with the numbers held `FOR SHARE`, `servicePinnedRefusalLocked` and `phone-number.repository.ts`'s `lockPinnedAmong`; a retry judges its whole inherited pool, `serviceCallerIdsJudged`); `campaign-dialability.ts`'s `dialableCallerIds` drops pinned numbers from a service-account campaign at the dial too (CR9; tests: `test/integration/agency/service-campaign-pinned-caller-ids.test.ts`), `campaign-dialability.ts` narrows a pinned campaign's caller IDs at the dial to those still active on its credential (PL13, cached, cleared by a sync, retire, delete or unassign) and refuses start and resume (`campaignDialBlockers`, in this order) while its tenant-account carrier cannot dial from this server (409 `carrier_not_ready`, PL12), with none left (409 `campaign_caller_ids_unavailable`) or with no concurrency allocated to the carrier on an account split by carrier (409 `carrier_capacity_unallocated`, PL14), and `carrier-account-pause.ts` pauses a running campaign whose dial was refused because its carrier account cannot dial (`carrier_auth` on a carrier 401, `carrier_account_unavailable` on a credential no longer `active`, `carrier_refusing_calls` when `carrier-refusal-breaker.ts` counts five carrier refusals in a row, PL11, or, for our own SIP edge, `trunk-trouble-breaker.ts` counts the people, or the dials, its trunk did not take (docs/gossip.md §5), docs/gossip.md §5), audited `agency_campaign.auto_paused` with the reason; `carrier-account-pause-reasons.ts` tells those reasons apart for Insights.

Mode B (2026-11-12, docs/inbound.md §6.1): `away-ring.ts` (`AwayRingService`, `runtime.awayRing`) is the `away_ring` break whose phone rings for inbound callers: the ring rule in one place (IQ78: `ringBlocks` and `canRing` over the session and its station's device, with the flags' `ringAllowed`), read by the refusals in order (`refusalFor`), the inbound search (`ringableSessions`, which reads nothing for an account `mayHaveAway` says has nobody away: an in-memory set per account, rebuilt by every reconcile pass), the ring as it starts (`ringableDevice`) and the reconcile; entering it, a queued one applied by the release with or without a socket (`applyQueued`, through `AgencyDialer.registerAwayRing`), the connector's return to it after an unanswered ring (`releaseInbound`, which settles an away pause queued behind the ring: a queued `device_away` ends the absence), the app's `device_away` during a ring (`declineRingForDeviceAway`, IQ83, through the connector's ring, `InboundConnector.rings`), its ends (`end`, `endOnReturn`, `endOnTakeOver`, `endForDevice`, `endOrCancelRing`: `device_away`, then `offline` with no socket; the `ring_off` push; audited `agency_session.away_ring_ended`), the pushes it sends (`send`, recording a failure on the device row unless the sender scoped it to the whole service) and the reconcile at boot and every 60 s (`reconcile`, keyed on `away_ring_since`, N1). Its Redis side is in `agent-state-machine.ts` (`enterAwayRing`, `releaseInboundToAwayRing`, `reseedAwayRing`, `endAwayRing`, `setOfflineUnlessAway`; the `ring` and `push` fields, the break's `reason` that the entry from `break` requires to be `device_away`, `reserveForInbound`'s `break` arm); `heartbeatLeaseMs` never renews it (N2); the runtime's station close and rehydrate keep it and end it on the agent's return.

Agent station (`docs/agent-station.md`): `customer-facts.ts` (BE-6: `customerFacts`, the panel's `facts` built in `buildPanel` from the contact's row and the campaign's `context_display`: the name and place by the domain's one rule (`customerNameFrom` / `customerPlaceFrom`, `packages/domain/src/customer-name.ts`, AS19 S1, S2), the hero tiles minus those two plus the amount-due and due-date role columns, money and dates read by `packages/domain/src/context-facts.ts`, raw always kept, a hidden column never; AS20: `more`, More details by the domain's `moreDetailTiles`, after `order` in the imports' column order the dial reads (`AgencyDialer.columnOrderOf`, `AgencyIngestJobRepository.contextColumnOrder` for the lineage: the latest upload's columns in its order, then older uploads' other columns, as Settings saves `order`; cached a minute per campaign, a failed read costing only the order; the old card's tiles never read it); `moreHiddenIssues`, `context_display.more_hidden` a list of at most `MORE_HIDDEN_MAX` (500) names of 1 to 200 characters, not checked against the roster; with AS19's `context_display.facts`, the tiles are those facts, labelled and keyed, by the domain's `chosenFactTiles` (S6); `contextDisplayIssues`, the write's rules for `roles`, `types` (six) and `facts` (at most 4, names, keys, one highlight, never a role's column), a phone-typed name or place refused (S3(e)), fact columns stored in the roster's spelling, run by both campaign-config validators, and by the internal PATCH against the campaign's imported columns (`contextColumnsRejected` in `api/routes/agency-campaigns/guards.ts`, `AgencyIngestJobRepository.knownContextColumns`, the lineage root's for a retry; a retry's `config_overrides` too, AS19 R4)) and `agent-script.ts` (BE-8: `agentScriptIssues`, the script's shape, bounds and placeholders at the write, both validators, the keys per campaign against the resulting display both ways and as a pair (AS19), a case or space typo of a key told how to write it (S13), `lostKeyIssues` for a card that drops a key the stored script uses; `normalizeAgentScript`, stored trimmed; `agentScriptForBootstrap`, the bootstrap's `script`, absent when the campaign has none). The Collections starter set New campaign offers (AS4) is the contract's `AGENCY_COLLECTIONS_STARTER_CATALOG`; `test/unit/agency/collections-starter-catalog.test.ts` holds it to both validators. Stream S2's campaign settings: `station-tiles.ts` (BE-13: `tileIconIssues`, an outcome's or break reason's `icon` from `AGENCY_TILE_ICONS` or refused with the entry named, and `dispositionsWithKnownIcons`, the bootstrap's catalog with a stray stored icon dropped (the break menu's `resolveBreakReasons` drops one too); AS9: `phoneDisplayIssues` and `phoneDisplayOf`, `phone_display` `full` or `masked`, on create, PATCH (audited by value) and the bootstrap; AS24: `callTonesIssues` and `callTonesOf`, `call_tones` a boolean (`null` refused), on create, PATCH (audited by value), a retry's copy and the bootstrap, always sent; both campaign-config validators call `stationTileIssues`). Stream S1 (BE-1 to BE-5): `my-day.ts` (BE-1 to BE-3, AS6 to AS8: `parseMyDayQuery`; `myDayWindow`, the campaign's day by the server's clock, its local midnight to the next (`localDayStart` / `localDayEnd` in `calling-hours.ts`), UTC for an unreadable zone; `campaignRecordsPromises`, `will_pay` null when no outcome records a pay date; `myDayTarget`; `callLaterRouting`, `comes_to_me` on `strict` / `preferred` only and `left_today_goes_to` `waits_for_me` only with `callback_fallback = 'wait'`; `callLaterCustomerName`, the domain's `customerNameFrom` (the `name` role, else the guess, AS19 S1), never the number; `buildMyDay`) and `call-later.ts` (BE-3, BE-4: `callbackBookerOf`, the disposition's booker, the agent's own call-later or promise follow-up only, never a supervisor's on-behalf save; `attemptCallbackOf`, the panel's `callback` from the claimed contact: `inbound` for an inbound callback, `outcome` / `promise` by the catalog entry, `booked_by_me` against `DialCommand.agentUserId`, none on a wrap-up redial). A pool campaign's shared queue (BE-5) is `readPoolQueueState` in `pacing/agent-queue.ts`, sent by the pacing engine (`startPoolQueueFrames`, one probe per campaign per cache TTL, read in the background so the tick claims without waiting for it) and read by the bootstrap and `ready`.

Files: `caller-ids-held.ts` (whether every caller ID of a campaign waits for a line, docs/gossip.md §5), `campaign-recording.ts` (whether a campaign's calls are recorded: its setting, unless its carrier records none here, docs/gossip.md GS11), `abandon-clip.ts`, `abandonment-guardrail.ts`, `abandonment-metrics.ts`, `account-hold-pause.ts` (tenant access TA7: the hold hook's auto-pause, `pauseCampaignsForAccountHold`, and the pacing reconciler's `pauseCampaignForAccountHold`, whose UPDATE requires the tenant's `tenant_access` row in the same statement, docs/tenant-access.md §7.2), `agency-activity-actions.ts`, `agency-activity.service.ts`, `agency-activity.ts`, `agency-actor.ts`, `agency-agent-identity.ts`, `agency-campaign-config.ts`, `agency-campaign-wire.ts`, `agency-column-analysis.ts`, `agency-csv-ingest.ts`, `agency-csv.ts`, `agency-dialer.ts`, `agency-ingest-audit.ts`, `agency-ingest-job.repository.ts`, `agency-ingest-keys.ts`, `agency-ingest-screen.ts` (the import's per-batch screen, IM1–IM5: the Do Not Call list with its scope and the rows the campaign already holds, asked before any row claims its key), `agency-ingest.service.ts`, `agency-rejected-csv.ts`, `agency-roster.client.ts`, `agency-xlsx.ts` (IM8: an Excel customer list read at upload into the CSV every later step reads: `detectUploadFormat` by the bytes then the name, `openXlsxWorkbook` choosing the first visible worksheet in tab order, reading its strings and number formats, a first pass for rows, width and merges that stops at a limit, and `toCsv`, the CSV streamed under the byte limit; the caps on work and live objects, each a named constant), `agency-xlsx-numfmt.ts` (IM8: a number cell as the sheet shows it: `classifyNumberFormat` (date, time, padding or a number format), `compileFormat` once per `numFmtId`, linear, capped, its slots precomputed (`formatsCompiled` counts it for the test), `renderFormattedNumber` per cell (the text section, red negatives, zero is zero), `builtInStyle` with the en-IN built-ins, `plainNumber`, the General rule), `phone-header.ts` (`looksLikePhoneHeader`: the one header rule the column analysis's suggestion and the Excel conversion's phone columns share), `agency-xlsx-zip.ts` (the workbook's zip held in memory: its central directory, zip64 included, at most 10,000 parts, and each part as a bounded inflate stream), `agency-xlsx-runner.ts` (`convertXlsxInWorker`: the conversion in a child process with its own 1 GiB heap and `oom_score_adj` 1000, a 5 minute deadline that reaches the S3 upload (`XlsxStorageTimeoutError` once only the upload is left), killed when the client goes or the server closes (`abortXlsxConversions`, the upload route's `preClose` hook), one at a time (`XlsxBusyError`), the slot freed when the child exits whatever the CSV's reader does, the CSV back through the child's stdout; `xlsxWorkerEntry`, the built entry or tsx from source, never tsx in a bundle), `agency-xlsx-worker.ts`, `agency-xlsx-refusals.ts`, `agency-xlsx-start-cap.ts` (that child's entry: the workbook on stdin, the CSV on stdout, what it found over IPC, exits when the server's channel closes; built as `dist/xlsx-worker.js`), `agency-upload-gate.ts` (SEC88: customer-file uploads in flight, two per tenant and six on the server), `agency-spine.ts`, `agency-stats-enrichment.ts`, `agent-caller-id-audit.ts`, `agent-record.ts`, `agent-script.ts`, `agent-state-machine.ts`, `auto-disposition.ts`, `budgeted-read.ts` (the read Compare agents and Team performance share, each with its own limits, budget, codes and metrics: `TenantReadLimiter`, the per-tenant and process-wide slots, non-blocking; `BudgetedReads`, one read-only REPEATABLE READ snapshot through `withCancellableRead` under the whole read's deadline, 57014 or the deadline the area's timed-out refusal, the client gone its aborted error, each read that ran timed; `SharedReads`, an answer cached on success, an identical read in flight joined, its one slot given back once it has settled, aborted when its last request leaves), `call-later.ts`, `calling-hours.ts`, `callbacks-list.ts`, `campaign-assignment-gate.ts`, `campaign-behavioral-settings.ts`, `call-lists.ts` (the account's All calls and the agent's My calls, docs/call-log.md §7: the Call log's query parsed once for every scope, `toMyCallRow` and `myCallPhone`, which mask a number its campaign hides from agents and carry no media, the labels and the callbacks' merge), `campaign-call-log.ts` (the campaign call log, SR6 and CL11, docs/call-log.md: what the call export drains and the console's Call log reads. A `dialler` row is the attempt row, a `soft_phone` row the tagged soft-phone call under the attempt row's names, NULL where the soft phone has none, an `inbound` row an ended inbound call filed under the campaign with what only it has under `inbound` (docs/call-log.md §4); `CAMPAIGN_CALL_SOURCES` and the `to_follow_up` source filter; `splitCallLogOutcomes` (What happened's two vocabularies); the chips' counts; `toCallLogWireRow` and `toInboundWireRow`, the public JSON routes' projection to the contract's rows on `type`; `nameCallLogAssignees`; `inboundJourney`, the caller's path for the inbound Call page), `campaign-carrier.ts`, `campaign-completion-notice.ts`, `campaign-dialability.ts`, `campaign-concurrency.ts`, `campaign-config-audit.ts`, `campaign-config.ts`, `campaign-health.ts`, `campaign-series.ts`, `campaign-stats-reads.ts` (the stats route's campaign reads, shared between requests: dropped by `campaign_changed` and by the cache-invalidation channel (a force-available, a completed roster upload), marked stale by `contacts_changed` so a burst never overlaps two scans; a `fresh` read of the caller's own for Home, and the `scanned`/`shared` answer header), `campaign-stored-values.ts` (the values a campaign write normalises as it stores them, campaign templates' CT19; the automations' names on its rules, MV174), `campaign-thresholds.ts`, `carrier-account-pause.ts`, `carrier-account-pause-reasons.ts`, `carrier-refusal-breaker.ts`, `contact-overrides.ts`, `customer-facts.ts`, `dial-dispatcher.ts`, `dial-lock.ts` (SEC7–SEC9: `DialLocks`, one dial at a time per number per account, Redis `SET NX PX` with renewal and compare-and-delete release, fail open; tests `test/unit/agency/dial-lock.test.ts`, `test/integration/agency/dial-lock.test.ts`), `disposition-policy.ts`, `disposition.ts`, `dnc-availability.ts`, `dnc-mark.ts`, `dnc-registry.ts`, `floor.ts` (the Live floor's rules, B28b: `parseFloorFrom`, `parsePromisesWindow`, `floorBreak` (a break's label and limit, the catalog resolved once), `floorTotals`), `floor-alerts.ts` (the supervisors' alerts, agent station AS16: `buildFloorAlerts`, the `break_over` and `disconnected` rules, the ids), `floor-assist.ts` (floor assist, LF4, LF5: `FloorAssistService`, Need help's transitions with their frames, audit rows and metrics, exactly once, the expiry sweep, supervisor messages; `normaliseMessageText`, `openHelpOfSession`, the refusals' sentences), `idle-session-sweep.ts` (OS9: a session forgotten offline ended as Leave ends it, by OS7's idle rule, after 2 h), `session-end.ts` (what ending a session shares: the runtime it reads, OS7's `nothingInFlight`, the cleanup `afterSessionLeft`; Leave, OS7 and OS9), `home-board.ts` (Home's board, B28a, and B28b's `status_changed`, who paused or stopped a campaign and when: the active campaigns of an account with what the Overview's attention rules read (the fields of `/stats` Home reads, the allocation's staffing and attention figures, today's carrier failures and recording, the settings); a still campaign's stats reused for a minute while its floor holds, kept only from a read that began after the floor read (a read the stats route handed over is read once more past the shared read), the allocation and today's figures for a minute), `insights-rollup-job.ts`, `live-concurrency-metrics.ts`, `my-contact-call.ts`, `my-day.ts`, `outcome-classifier.ts`, `pacing-engine.ts`, `pre-dial-gates.ts`, `promise-to-pay.ts`, `reaper.ts`, `reserved-agent.ts`, `retry-policy.ts`, `runtime.ts`, `spine-filters.ts`, `station-detach-times.ts` (BE-11: when each station went, in memory, with its tenant and account; forgotten on reattach and when the session ends), `trunk-trouble-breaker.ts` (docs/gossip.md §5), `working-state.ts` (BE-11: `workingState`, who counts as working when their station goes, the soft phone's live call included), `station-tiles.ts` (BE-13, AS9, AS24), `station-registry.ts`, `station-seat-guard.ts` (a removed agent's station ends once no call is in flight, docs/security.md SEC29, and so does one signed out of all devices, `signed_out`, SEC34), `station-socket.ts`, `station-token.ts`, `station-upgrade.ts`, `wrapup-manager.ts`, `wrapup-redial-rules.ts`, `wrapup-redial.ts`, `away-ring.ts`, `zone.ts` (a request's zone: `isRequestZone`, the cheap rules a route checks first; `postgresZoneName` / `postgresKnowsZone`, the one `pg_timezone_names` lookup, matched as `AT TIME ZONE` matches, found zones cached in lower case, a legacy name Postgres lacks cut in its current one by the domain's `currentZoneName`; reports and Compare agents)

| Test file | Cases |
|---|---|
| `apps/server/test/integration/agency/abandonment-invariants.test.ts` | 5 |
| `apps/server/test/integration/agency/agency-activity-service.test.ts` (with a listen row's `detail.agent_name`, LS19) | 7 |
| `apps/server/test/integration/agency/agency-agent-cas.test.ts` | ~6 |
| `apps/server/test/integration/agency/agency-agent-identity.test.ts` | ~4 |
| `apps/server/test/integration/agency/agency-agent-queue.test.ts` | 9 |
| `apps/server/test/integration/agency/agency-agent-redial-cas.test.ts` | 8 |
| `apps/server/test/integration/agency/agency-agent-state-cycle.test.ts` (and a `wrapup` lease nothing in the process holds rehydrated as `break`) | 2 |
| `apps/server/test/integration/agency/agency-agent-state-get-many.test.ts` | ~1 |
| `apps/server/test/integration/agency/agency-analysis-profile-reference-check.test.ts` | ~9 |
| `apps/server/test/integration/agency/agency-callback-fallback.test.ts` | 10 |
| `apps/server/test/integration/agency/agency-campaign-create.test.ts` | ~3 |
| `apps/server/test/integration/agency/agency-campaign-stats.routes.test.ts` | ~10 |
| `apps/server/test/integration/agency/agency-campaign-stats.test.ts` | ~18 |
| `apps/server/test/integration/agency/agency-campaign-stats-concurrency.test.ts` | ~4 |
| `apps/server/test/integration/agency/agency-campaign-stats-sharing.test.ts` | 9 |
| `apps/server/test/integration/agency/agency-campaign-summaries.routes.test.ts` | ~9 |
| `apps/server/test/integration/agency/agency-campaign-archive.routes.test.ts` (AR1–AR7: archive a draft or stopped campaign and who did it, every other status refused, archived twice refused, restore, Start refused on an archived draft by the route and by `transitionStatus`, Stop, Pause and Resume refused as before archiving, an archive landing between Start's read and write named, the archive losing to a Start, the list's `archived` filter and its 400, another account's campaign) | 16 |
| `apps/server/test/integration/agency/agency-campaign-update.test.ts` | 4 |
| `apps/server/test/integration/agency/agency-contact-claim-limit.test.ts` | 2 |
| `apps/server/test/integration/agency/agency-contact-claim-one-per-number.test.ts` | ~11 |
| `apps/server/test/integration/agency/agency-contact-claim-owner.test.ts` | 16 |
| `apps/server/test/integration/agency/agency-contact-unclaim-many.test.ts` | ~1 |
| `apps/server/test/integration/agency/agency-context-ordering.test.ts` | ~9 |
| `apps/server/test/integration/agency/agency-conversion-counting.test.ts` | ~13 |
| `apps/server/test/integration/agency/agency-crash-recovery.test.ts` | ~6 |
| `apps/server/test/integration/agency/agency-disposition-contact-write.test.ts` | 9 |
| `apps/server/test/integration/agency/agency-dnc-campaign-scope.test.ts` | ~10 |
| `apps/server/test/integration/agency/agency-dnc-mark-route.test.ts` (a failed write discards its connection) | 5 |
| `apps/server/test/integration/agency/agency-dnc-resurrection.test.ts` | ~12 |
| `apps/server/test/integration/agency/agency-dnc-runtime-wiring.test.ts` | ~1 |
| `apps/server/test/integration/agency/agency-double-reservation.test.ts` | ~9 |
| `apps/server/test/integration/agency/agency-duplicate-dial.test.ts` | ~11 |
| `apps/server/test/integration/agency/agency-gate-skip-logging.test.ts` | ~2 |
| `apps/server/test/integration/agency/agency-ingest-chunk-fate.test.ts` | 4 |
| `apps/server/test/integration/agency/agency-ingest-concurrent-total.test.ts` | 1 |
| `apps/server/test/integration/agency/agency-ingest-idempotency.test.ts` | ~13 |
| `apps/server/test/integration/agency/agency-ingest-job-repository-sql.test.ts` (AS20: `contextColumnOrder`, newest import first, dry runs ignored, a lineage) | ~17 |
| `apps/server/test/integration/agency/agency-ingest-roundtrip.test.ts` | 13 |
| `apps/server/test/integration/agency/agency-ingest-reimport.test.ts` (check then import then fix and re-import, IM1–IM4, IM7: a check writes nothing and reports what its import does; re-imports skip and never duplicate or change a contact; a Do Not Call row claims no key; a file over one batch; key-parts paging; one live import per campaign, one import per check; a missing upload; a NUL past the encoding probe dropped from a data cell and refused in a header, IM6) | 16 |
| `apps/server/test/integration/agency/agency-ingest-route-seam.test.ts` | ~7 |
| `apps/server/test/integration/agency/agency-join-rehydrate-db.test.ts` | ~13 |
| `apps/server/test/integration/agency/agency-lease-ring-duration.test.ts` | ~4 |
| `apps/server/test/integration/agency/agency-migration.test.ts` | ~13 |
| `apps/server/test/integration/agency/agency-reaper-sql.test.ts` | 27 |
| `apps/server/test/integration/agency/agency-retry-idempotency.test.ts` | ~9 |
| `apps/server/test/integration/agency/agency-retry-seeding.test.ts` | ~21 |
| `apps/server/test/integration/agency/agency-roster-handoff.test.ts` | ~19 |
| `apps/server/test/integration/agency/agency-session-tenant-unique.test.ts` | ~5 |
| `apps/server/test/integration/agency/agency-drilldown-filters.test.ts` | 23 |
| `apps/server/test/integration/agency/agency-spine-read.test.ts` | 22 |
| `apps/server/test/integration/agency/agency-stats-enrichment.test.ts` | ~16 |
| `apps/server/test/integration/agency/agent-grouped-read.test.ts` | ~14 |
| `apps/server/test/integration/agency/agent-multi-session.test.ts` | ~7 |
| `apps/server/test/integration/agency/agent-caller-id-pacing.test.ts` | 6 |
| `apps/server/test/integration/agency/agent-caller-id-repository.test.ts` | 19 |
| `apps/server/test/integration/agency/agent-retry-repository.test.ts` | 19 |
| `apps/server/test/integration/agency/agent-session-client-kind.test.ts` | 5 |
| `apps/server/test/integration/agency/agent-occupancy-carried-bound.test.ts` | 2 |
| `apps/server/test/integration/agency/agent-occupancy-window.test.ts` | ~8 |
| `apps/server/test/integration/agency/agent-record-tenant-isolation.test.ts` | ~7 |
| `apps/server/test/integration/agency/agent-stats-timezone-buckets.test.ts` | ~13 |
| `apps/server/test/integration/agency/agent-transition-ordering.test.ts` | ~11 |
| `apps/server/test/integration/agency/agent-window-boundaries.test.ts` | ~11 |
| `apps/server/test/integration/agency/assignment-repository.test.ts` | 21 |
| `apps/server/test/integration/agency/assignment-sql.test.ts` | 19 |
| `apps/server/test/integration/agency/campaign-assignment-settings.test.ts` | 18 |
| `apps/server/test/integration/agency/campaign-behavioral-settings.test.ts` | ~4 |
| `apps/server/test/integration/agency/campaign-carrier-pinning.test.ts` | 45 |
| `apps/server/test/unit/agency/campaign-carrier-modes.test.ts` (CR8, CR9 per account mode, over `test/helpers/carrier-catalog-double.ts`) | 10 |
| `apps/server/test/integration/agency/campaign-carrier-modes.test.ts` (a carrier with both modes, hand-pinned numbers, CR7) | 9 |
| `apps/server/test/integration/api/super-admin-phone-numbers.routes.test.ts` (numbers added by hand and pinned to a credential, and a service number moved onto one, CR6, CR7; the providers' capability fields) | see the file |
| `apps/server/test/integration/agency/campaign-stats-equivalence.test.ts` | 4 |
| `apps/server/test/integration/agency/campaign-stats-redials.test.ts` | 4 |
| `apps/server/test/integration/agency/campaign-stats-series.test.ts` | ~16 |
| `apps/server/test/integration/agency/campaign-wrapup-redial-setting.test.ts` | 8 |
| `apps/server/test/integration/agency/campaign-outcome-dispositions-setting.test.ts` | 23 |
| `apps/server/test/integration/agency/auto-disposition-settle.test.ts` | 20 |
| `apps/server/test/integration/agency/chaos/abandonment-counter-vs-table.test.ts` | 9 |
| `apps/server/test/integration/agency/chaos/abandonment-predicate-agreement.test.ts` | 4 |
| `apps/server/test/integration/agency/chaos/attempt-number-collision.test.ts` | ~6 |
| `apps/server/test/integration/agency/chaos/dnc-self-heal-loop.test.ts` | ~2 |
| `apps/server/test/integration/agency/chaos/lease-renewer-killed.test.ts` | ~5 |
| `apps/server/test/integration/agency/chaos/network-drop-during-ring.test.ts` | ~7 |
| `apps/server/test/integration/agency/chaos/redis-expired-wholesale.test.ts` | ~8 |
| `apps/server/test/integration/agency/chaos/restart-mid-bridge.test.ts` | ~2 |
| `apps/server/test/integration/agency/chaos/roster-exactly-once.test.ts` | ~8 |
| `apps/server/test/integration/agency/chaos/settle-write-failure.test.ts` | ~3 |
| `apps/server/test/integration/agency/contact-overrides-write.test.ts` | 12 |
| `apps/server/test/integration/agency/contact-park-for-write-up.test.ts` | 5 |
| `apps/server/test/integration/agency/dnc-registry.test.ts` | ~17 |
| `apps/server/test/integration/agency/insights-range-reads.test.ts` | 6 |
| `apps/server/test/integration/agency/insights-rollup-job.test.ts` | 7 |
| `apps/server/test/integration/agency/insights-rollup-oracle.test.ts` (and an `inbound_call` attempt: a placed `canceled` dial, never an outcome or an override's grant) | 8 |
| `apps/server/test/integration/agency/my-contact-call-e2e.test.ts` | 3 |
| `apps/server/test/integration/agency/my-contact-call-refused-insert.test.ts` | 1 |
| `apps/server/test/integration/agency/repository-sql-coverage.test.ts` | 12 |
| `apps/server/test/integration/agency/runtime-boot-order.test.ts` | ~3 |
| `apps/server/test/integration/agency/runtime-e2e.test.ts` | ~1 |
| `apps/server/test/integration/agency/sign-out-everywhere-station.test.ts` (SEC34, real Postgres: an admin's sign out of all devices ends the agent's station once the live call is over, closed 4404 `signed_out`; a session joined after it kept; the audit row in the revocation's transaction; the listen check's sign-out read) | 5 |
| `apps/server/test/integration/agency/softphone-contact-settlement.test.ts` | ~42 |
| `apps/server/test/integration/agency/softphone-manual-call-repository.test.ts` | 34 |
| `apps/server/test/integration/agency/softphone-mixed-data-reads.test.ts` | 5 |
| `apps/server/test/integration/agency/softphone-session-join.test.ts` | 10 |
| `apps/server/test/integration/agency/softphone-session-route.test.ts` | 1 |
| `apps/server/test/integration/agency/softphone-settings-repository.test.ts` | ~7 |
| `apps/server/test/integration/agency/pool-queue.test.ts` (BE-5, real Postgres: a pool campaign's shared queue, one case per reason, owners ignored, other campaigns never) | 7 |
| `apps/server/test/integration/agency/callback-booker.test.ts` (BE-3, real Postgres: stamped by the agent's own call-later, never on behalf, kept by an on-behalf replay at the same time and cleared when moved, none on a closed or DNC contact; cleared by the next placed call and a soft-phone call, kept by an unclaim and an our-fault redial; fix stream: (h)–(k) the soft phone's and an inbound call's own call-later stamps the agent, never on behalf or a closed contact, and their replays) | 11 |
| `apps/server/test/integration/agency/station-script-facts-e2e.test.ts` (BE-6, BE-8: the join's `script`, absent with none; the paced call's `facts`; AS19: the chosen facts' tiles, labelled and keyed, the highlight first; AS20: `facts.more` on both cards, the role columns typed as on the card) | 3 |
| `apps/server/test/integration/agency/wrapup-redial-e2e.test.ts` | 4 |
| `apps/server/test/integration/agency/wrapup-redial-repository.test.ts` | 5 |
| `apps/server/test/unit/agency/abandon-clip-cache-roundtrip.test.ts` | 5 |
| `apps/server/test/unit/agency/abandon-clip.test.ts` | 11 |
| `apps/server/test/unit/agency/abandon-reason-telemetry.test.ts` (also `agency_answer_to_bridge_seconds`: observed once per bridged call from the predicate's two instants, the bounded `provider`, nothing for a call never bridged, every grace a campaign may hold a bucket boundary; `bridge_late` judged by the attempt's own grace, AG3) | 54 |
| `apps/server/test/unit/agency/abandoned-call-path.test.ts` | 16 |
| `apps/server/test/unit/agency/abandonment-guardrail.test.ts` | 29 |
| `apps/server/test/unit/agency/abandonment-metrics.test.ts` | 9 |
| `apps/server/test/unit/agency/abandonment-otlp-export.test.ts` | 11 |
| `apps/server/test/unit/agency/abandonment-window.test.ts` | 21 |
| `apps/server/test/unit/agency/agency-activity-actions.test.ts` | 8 |
| `apps/server/test/unit/agency/agent-script.test.ts` (BE-8: the write's rules, the trimmed store, the bootstrap's reading, the audit; AS19: the keys per campaign against the resulting display, both ways and as a pair, a case or space typo told how to write it (S13)) | 18 |
| `apps/server/test/unit/agency/station-tiles.test.ts` (BE-13, AS9: every listed icon accepted on an outcome and a break reason, anything else (an unknown key, `null`, a number, another case) refused with the entry named; both campaign-config validators refuse alike; `phone_display` `full` or `masked` only; the bootstrap's catalog drops an unknown icon; a display not read reads as `full` and an unknown one, `null` included, as `masked` (AV16, the contract's `agencyPhoneDisplayOf`); AS24: `call_tones` a boolean only, refused alike by both validators, an unknown value read as on) | 9 |
| `apps/server/test/unit/agency/collections-starter-catalog.test.ts` (AS4: both validators pass it; each outcome does what it says) | 4 |
| `apps/server/test/unit/agency/customer-facts.test.ts` (BE-6: the panel's facts, `buildPanel`, the write's roles and types; AS19: the chosen facts' tiles and the golden sample, the write's `facts` rules, a phone-typed name or place refused (S3(e)), fact columns canonicalised to the roster's spelling, the name and place by the domain's rule (S1, S2), customer history and the own-contacts list under `facts`, phone-typed heroes masked there (S3(d)); `AGENCY_FACT_FIELDS_MAX === MAX_HERO_FIELDS` (S13); AS20: `more` on both paths and on the panel, `more_hidden` out of More details only, `order` first, a phone-looking value sent as a phone, `[]` when none, the write's `more_hidden` shape, the imports' column order moving More details only, never the old card's hero guess) | 54 |
| `apps/server/test/unit/agency/listen/listen-metric-vocabulary.test.ts` (the `agency_listen_*` metric labels against the contract's end reasons and refusal codes; type-level and runtime) | 1 |
| `apps/server/test/unit/agency/agent-caller-ids-route.test.ts` | 6 |
| `apps/server/test/unit/agency/agency-activity.test.ts` | 57 |
| `apps/server/test/unit/agency/agency-ingest-audit.test.ts` | 5 |
| `apps/server/test/unit/agency/agency-actor.test.ts` | 6 |
| `apps/server/test/unit/agency/agency-agent-identity.test.ts` | 9 |
| `apps/server/test/unit/agency/agency-call-read-routes.test.ts` | 34 |
| `apps/server/test/unit/agency/agency-campaign-config.test.ts` | 92 |
| `apps/server/test/unit/agency/agency-column-analysis.test.ts` (and the header rule shared with the Excel conversion) | 17 |
| `apps/server/test/unit/agency/agency-csv-ingest.isolation.test.ts` | 4 |
| `apps/server/test/unit/agency/agency-csv-ingest.streaming.test.ts` | 2 |
| `apps/server/test/unit/agency/agency-csv-ingest.test.ts` (C17, C17b: a row's number is the row a spreadsheet shows, blank lines counted and a multiline record one row, IM8) | 78 |
| `apps/server/test/unit/agency/agency-xlsx.test.ts` (IM8 rule by rule: detection, which sheet, cell values, numbers, dates in both systems, merges, shape and row numbers through the real ingest, raw text, the limits; and each cap on work and live objects against the small hostile workbook that showed it was needed, refused quickly: format codes, cell references, merges, the zip directory, XML depth, the column limit as text arrives, cell length, shared strings, decompression ratio, the cell budget, sheet names; workbooks built by hand from their XML parts as Excel lays them out, and by exceljs; helpers in `test/helpers/xlsx-fixtures.ts`) | 77 |
| `apps/server/test/unit/agency/agency-xlsx-numfmt.test.ts` (IM8's numbers as shown: sections and signs, conditions and the lakh format, literals, tags and placeholders, Indian grouping, percent and scaling, Excel's rounding, the built-in ids, what falls back to the value; a styles.xml written by hand as an Indian Excel writes it and formats set by exceljs, through the converter and the import; the rendered amounts through the agent station's fact rules; phone columns by value under any format, the shared header rule; the review of 2026-11-25: red negatives, the text section, zero is zero, the integer before the format's own point, scaling caps and non-finite values, padding only for a lone zeros section, extremes, whole-character escapes, malformed conditions, one compilation per format, adversarial codes in linear time) | 36 |
| `apps/server/test/unit/agency/agency-xlsx-runner.test.ts` (IM8's containment, the real child forked from source: the same CSV as in-process, little unread while nobody reads, one at a time, refusals and limits passed through, a limit after the first pass through `failure()`, the deadline, the heap cap under any NODE_OPTIONS heap flag, the caller's abort, the event loop free while it converts; the review of the runner: a CSV nobody reads ended by the deadline with the slot freed, `dispose()` by a reader that gave up, a storage timeout once only the upload is left, shutdown before and after it opens, a fork that cannot start, a SIGKILL it did not send, `oom_score_adj`, an aborted signal as a rejection, the child exiting with the server) | 22 |
| `apps/server/test/unit/agency/agency-xlsx-worker-build.test.ts` (the runner and the child bundled with the build's settings: `scripts/build.mjs` names the entry, the bundled runner forks the bundled child and converts a workbook, and a bundle without the child says so and never falls back to tsx) | 3 |
| `apps/server/test/unit/agency/proxy-agency-campaigns.upload-xlsx-close.test.ts` (closing a listening server while an Excel upload converts, while its CSV is still being stored, and while its body is still arriving: the upload answers 503 `server_restarting` at once, the child is killed, `close()` finishes in seconds; the client going away kills the child and frees the slot) | 4 |
| `apps/server/test/unit/agency/proxy-agency-campaigns.upload-xlsx-limits.test.ts` (the per-user cap on Excel conversions, 429 `upload_rate_limited` before the body is read and after detection for a renamed workbook, a busy refusal costing nothing; 413 `file_too_large` for a CSV and a workbook) | 5 |
| `apps/server/test/unit/agency/agency-xlsx-start-cap.test.ts` (the cap's sliding window per user, forgetting idle users) | 4 |
| `apps/server/test/unit/agency/agency-upload-gate.test.ts` (uploads in flight, SEC88: per tenant before server-wide, a release given back once) | 3 |
| `apps/server/test/unit/agency/proxy-agency-campaigns.upload-csv-stream.test.ts` (SEC87, SEC88 over a real connection: a CSV reaches S3 while its body still arrives, a file shorter than the format check, past the size limit while streaming a 413 never stored; 429 `uploads_busy`, 503 `server_busy`, slots given back) | 6 |
| `apps/server/test/unit/agency/agency-csv-record-cap.test.ts` (SEC89: an unclosed quote fails the import and the analysis in words naming its row, having read little past the cap; the widest legitimate row still read) | 5 |
| `apps/server/test/unit/agency/agency-csv-ingest.screen.test.ts` (the per-batch screen, IM1–IM4: a Do Not Call row claims no key, rows already in the campaign skipped first, one ask per batch, the key as the roster is read, the caller's error unchanged, `combineKeyParts`) | 8 |
| `apps/server/test/unit/agency/agency-dialer-lineage.test.ts` (the panel's history keyed on the chain head, a failed read costing only the history; AS20: More details in the lineage's import column order, read once a minute per campaign, a failed read costing only the order) | 8 |
| `apps/server/test/unit/agency/agency-dialer.test.ts` | 47 |
| `apps/server/test/unit/agency/agency-ingest-job.repository.test.ts` | 36 |
| `apps/server/test/unit/agency/agency-ingest-keys.test.ts` | 10 |
| `apps/server/test/unit/agency/agency-ingest-restart-contract.test.ts` (row numbers: the spreadsheet's row, stable across runs and batch sizes, IM8) | 9 |
| `apps/server/test/unit/agency/agency-ingest.service.test.ts` (a Do Not Call row claims no key, IM4; rows already in the campaign skipped and downloadable, IM3; the Do Not Call scope in words, IM5; a completed roster drops the shared stats read once, after its last chunk) | 57 |
| `apps/server/test/unit/agency/agency-internal-ingest-ownership.test.ts` | 16 |
| `apps/server/test/unit/agency/agency-join-result.test.ts` | 7 |
| `apps/server/test/unit/agency/agency-proxy-path-traversal.test.ts` | 83 |
| `apps/server/test/unit/agency/agency-rejected-csv.test.ts` (and the spreadsheet-formula guard on every cell, no reason led by a formula character, a guarded download read back by the import as the values it had, IM6) | 9 |
| `apps/server/test/unit/agency/agency-repository.test.ts` | 44 |
| `apps/server/test/unit/agency/agent-attempts-repository.test.ts` | 9 |
| `apps/server/test/unit/agency/agent-grouped-repository.test.ts` | 62 |
| `apps/server/test/unit/agency/agent-queue-pool-mode.test.ts` | 3 |
| `apps/server/test/unit/agency/agent-record-routes.test.ts` | 56 |
| `apps/server/test/unit/agency/agent-record.test.ts` | 97 |
| `apps/server/test/unit/agency/agent-roster-repository.test.ts` | 56 |
| `apps/server/test/unit/agency/agent-session-events.test.ts` | 20 |
| `apps/server/test/unit/agency/agent-state-machine.test.ts` | 17 |
| `apps/server/test/unit/agency/agent-stats-repository.test.ts` | 38 |
| `apps/server/test/unit/agency/assigned-to-filter.test.ts` | 7 |
| `apps/server/test/unit/agency/call-later.test.ts` (BE-3, BE-4: the booker a disposition writes, never on behalf; the panel's `callback` by source, `booked_by_me`, none on a redial; `buildPanel`) | 13 |
| `apps/server/test/unit/agency/calling-hours.test.ts` | 31 |
| `apps/server/test/unit/agency/campaign-abandon-config-route.test.ts` | 8 |
| `apps/server/test/unit/agency/campaign-analysis-profile-route.test.ts` | 13 |
| `apps/server/test/unit/agency/campaign-behavioral-settings.test.ts` | 52 |
| `apps/server/test/unit/agency/campaign-completion-notice.test.ts` | 6 |
| `apps/server/test/unit/agency/campaign-concurrency.test.ts` | ~8 |
| `apps/server/test/unit/agency/campaign-config-audit.test.ts` | 8 |
| `apps/server/test/unit/agency/caller-id-resolver.test.ts` | 13 |
| `apps/server/test/unit/agency/campaign-config-route.test.ts` | 103 |
| `apps/server/test/unit/agency/campaign-list-route.test.ts` | 7 |
| `apps/server/test/unit/agency/campaign-archive-route-helpers.test.ts` (who archived it: a session user's UUID and trimmed name, else unattributed, AR5) | 4 |
| `apps/server/test/unit/agency/campaign-conversion-stats.test.ts` | 9 |
| `apps/server/test/unit/agency/auto-disposition.test.ts` | 18 |
| `apps/server/test/unit/agency/my-day.test.ts` (BE-1 to BE-3: the query, the campaign's day for Asia/Kolkata, a zone behind UTC and a clock change, `will_pay` null, the target, `comes_to_me` and `left_today_goes_to` per routing, the row's name; fix stream: the day across midnight jumps (America/Santiago skipping midnight, start ≤ now < end every 15 minutes across 2026's clock changes); the name never from a hidden column, by role or guess; the domain's one name rule, a blank `name` role naming none (AS19 S1, S16)) | 26 |
| `apps/server/test/unit/agency/campaign-health.test.ts` | 19 |
| `apps/server/test/unit/agency/campaign-insert-param-types.test.ts` | 3 |
| `apps/server/test/unit/agency/campaign-lifecycle-route.test.ts` | 10 |
| `apps/server/test/unit/agency/campaign-lifecycle-timestamps.test.ts` | 20 |
| `apps/server/test/unit/agency/campaign-retry-repository.test.ts` | 23 |
| `apps/server/test/unit/agency/campaign-retry-route.test.ts` (with AS19 R4, S13: a `context_display` override that drops a key the parent's script uses is refused) | 63 |
| `apps/server/test/unit/agency/campaign-series-parse.test.ts` | 13 |
| `apps/server/test/unit/agency/campaign-stats-reads.test.ts` (the hard drops, `contacts_changed`'s join-but-not-kept and a burst never running two scans, the `fresh` read) | 17 |
| `apps/server/test/unit/agency/campaign-stats-route-sharing.test.ts` (and the `x-mgkvc-stats-read` answer, the `x-mgkvc-stats-fresh` read behind the guard) | 6 |
| `apps/server/test/unit/agency/floor.test.ts` (the Live floor's rules, B28b: the floor's `from` (an instant with its offset, at most 36 h back, 5 min of skew), the promises window (from before to, 31 days at most), a break's label and limit (reserved, the catalog's, the default catalog's), the totals) | 11 |
| `apps/server/test/unit/agency/floor-alerts.test.ts` (AS16, `agency/floor-alerts.ts`: `help` with its state; `break_over` only past the limit (not at it), the campaign's catalog, never with no limit, an unknown code, a reserved break or the soft phone; `disconnected` from 20 s (not a millisecond short), only while liveness says gone (not held, not unknown), only for a working agent (a row written `offline` by the state it left; never a drop on a break), with its state, app and call; ids the same from poll to poll and new for a new break or drop; oldest first; the in-memory detach times; fix stream: a soft-phone agent on a live soft-phone call is working (`workingState`); the detach times' scope (the account's own only, in memory) and their forget on a session's end) | 16 |
| `apps/server/test/unit/agency/station-settings-copy.test.ts` (AS15: every station-settings refusal the redesign added, the daily target, the number display, the call tones (AS24), tile pictures, the script and the customer facts' roles and types, AS19's chosen facts and script keys, is a sentence for a supervisor with no field name or wire code; the daily target with Indian grouping) | 37 |
| `apps/server/test/unit/agency/floor-assist.test.ts` (floor assist's service, LF4, LF5: a raise once and again (idempotent, no audit), a request past its expiry expired by the raise's statement; a cancel, an answer or the session ending that found it past the expiry audited as expired; each clearing path's frames, one audit row and one metric (cancel, a listen's and a message's answer, the session ending, the sweep and its timer), a listen's answerer name read and cut as a message's sender's, nothing for a transition that returned no row, side effects that throw never failing it; a message with no station (nothing stored), delivered (stored, sent, marked, answering an open request) and refused by the socket (left undelivered, `agent_not_live`); a mark that fails once retried, twice counted and still delivered, the mark and the answer run together (no second name read), with the metric, audit row and answer each attempted; `openHelp` on the repository's rule; the text's trim and 1–500 code points, control characters refused, the sender's name cut, the refusals' sentences; BE-9: the state at the raise passed to the statement, the metric and the audit row, served as `state_at_raise`, absent on a request raised before 0059) | 29 |
| `apps/server/test/unit/agency/home-board.test.ts` (Home's board: the active campaigns and the fields Home reads, the minute-long reuse of a still campaign's stats under its floor's signature and of the allocation and today's figures, a still campaign's read handed over by the stats route read once more past it before it is kept, a moving one sharing it, Home publishing no invalidation; who paused or stopped a campaign, when (a stop's from the row's `stopping_at`), and the recorded name when the lookup fails, B28b) | 44 |
| `apps/server/test/unit/agency/campaign-sip-removal-route.test.ts` | 4 |
| `apps/server/test/unit/agency/campaign-start-roster-route.test.ts` | 16 |
| `apps/server/test/unit/agency/campaign-stats-concurrency-guard-route.test.ts` | 2 |
| `apps/server/test/unit/agency/campaign-stats-contract.test.ts` | 13 |
| `apps/server/test/unit/agency/campaign-stats-series-route.test.ts` | 15 |
| `apps/server/test/unit/agency/campaign-stats-series.test.ts` | 22 |
| `apps/server/test/unit/agency/canceled-outcome-ledger.test.ts` | 11 |
| `apps/server/test/unit/agency/contact-overrides.test.ts` | 15 |
| `apps/server/test/unit/agency/dial-dispatcher.test.ts` | 7 |
| `apps/server/test/unit/agency/dialer-carrier-refusals.test.ts` | 22 |
| `apps/server/test/unit/agency/campaign-recording.test.ts` (as set, except on a carrier that records none) | see the file |
| `apps/server/test/unit/agency/carrier-refusal-breaker.test.ts` | 20 |
| `apps/server/test/unit/agency/disposition-policy.test.ts` | 90 |
| `apps/server/test/unit/agency/disposition-route.test.ts` | 43 |
| `apps/server/test/unit/agency/disposition.test.ts` | 21 |
| `apps/server/test/unit/agency/dnc-availability.test.ts` | 6 |
| `apps/server/test/unit/agency/dnc-mark-route.test.ts` (with the `dnc_entry.created` row in the mark's transaction, SEC104) | 38 |
| `apps/server/test/unit/agency/dnc-mark.test.ts` (with `auditCreated`: the row on the caller's client, a new entry only, a failure rethrown, SEC104) | 22 |
| `apps/server/test/unit/agency/dnc-registry.test.ts` | 9 |
| `apps/server/test/unit/agency/dnc-resurrection.test.ts` | 12 |
| `apps/server/test/unit/agency/exhaustion-completion.test.ts` | 21 |
| `apps/server/test/unit/agency/forward-query-strictness.test.ts` | 16 |
| `apps/server/test/unit/agency/hangup-route.test.ts` | 10 |
| `apps/server/test/unit/agency/late-binding.test.ts` (with the hidden dial's `dial_activity`) | 47 |
| `apps/server/test/unit/agency/left-session-guards.test.ts` | 62 |
| `apps/server/test/unit/agency/end-idle-session-elsewhere.test.ts` (OS7; Mode B: a parked phone told `left`) | 15 |
| `apps/server/test/unit/agency/idle-session-sweep.test.ts` (OS9: the end's order, each thing that keeps a session, a row that came back, a step failing after the end, a failing session or read, one pass at a time, the timer; `session-end.ts`'s `afterSessionLeft`) | 17 |
| `apps/server/test/unit/agency/live-concurrency-metrics.test.ts` | 21 |
| `apps/server/test/unit/agency/live-concurrency-repository.test.ts` | 8 |
| `apps/server/test/unit/agency/my-contacts-summary-caller-id.test.ts` | 2 |
| `apps/server/test/unit/agency/my-contacts-summary-queue.test.ts` (the summary's `queue`: on pool a failed campaign probe answers from the tally with a warning; on strict and preferred it is rethrown) | 3 |
| `apps/server/test/unit/agency/insights-rollup-job.test.ts` | 4 |
| `apps/server/test/unit/agency/occupancy-ctes.test.ts` | 6 |
| `apps/server/test/unit/agency/our-fault-redial.test.ts` | 20 |
| `apps/server/test/unit/agency/outcome-classifier.test.ts` | 49 |
| `apps/server/test/unit/agency/pacing-engine-assignment.test.ts` | 30 |
| `apps/server/test/unit/agency/pacing-engine-gates.test.ts` | 22 |
| `apps/server/test/unit/agency/pacing-engine.test.ts` | 90 |
| `apps/server/test/unit/agency/pacing-round.test.ts` | ~31 |
| `apps/server/test/unit/agency/pacing-skip.test.ts` (a drained campaign held open as an inbound route's default (CL8) is skipped and woken by `contacts_changed`; with `inbound_waiting` holding agents back for waiting inbound callers, only stations that can take them: an older phone never held back, preferred or not, nor one with no capability known) | 61 |
| `apps/server/test/unit/agency/pre-dial-gates-hours-override.test.ts` | 13 |
| `apps/server/test/unit/agency/pre-dial-gates.test.ts` | 20 |
| `apps/server/test/unit/agency/presence-resilience.test.ts` | 14 |
| `apps/server/test/unit/agency/profile-in-use-reference-check.test.ts` | 25 |
| `apps/server/test/unit/agency/proxy-agency-agent-actions.test.ts` | 68 |
| `apps/server/test/unit/agency/proxy-agency-agent-audit.test.ts` (and force-available's `agency_inbound_call.closed` row) | 13 |
| `apps/server/test/unit/agency/proxy-agency-call-log.routes.test.ts` (the Call log's public JSON route, CL11: `type` to the internal `source`, the rows as the contract's union, the counts passed through, unknown keys and types refused; an inbound row's facts on the wire row and its assignee named, a call back's link, `type=inbound` and `to_follow_up`, What happened split into its two vocabularies, the caller's path) | 15 |
| `apps/server/test/unit/agency/proxy-agency-calls.routes.test.ts` (the inbound call of a campaign, docs/call-log.md §4: the `agency.supervise` floor, the wire row and names, the media strip, the recording's gate and its refusals as JSON, an unrecognised envelope withheld; SEC81 a pointer to the carrier refused 502; SEC83 the recording-played audit row, none on a refusal) | 103 |
| `apps/server/test/unit/agency/proxy-agency-campaign-activity.routes.test.ts` | 41 |
| `apps/server/test/unit/agency/proxy-agency-campaign-assignment-settings.routes.test.ts` | 36 |
| `apps/server/test/unit/agency/proxy-agency-campaign-behavioral-capabilities.routes.test.ts` | 32 |
| `apps/server/test/unit/agency/proxy-agency-campaign-config-audit.routes.test.ts` | 5 |
| `apps/server/test/unit/agency/proxy-agency-campaign-lifecycle-rbac.routes.test.ts` | 10 |
| `apps/server/test/unit/agency/proxy-agency-campaign-retry-rbac.routes.test.ts` | 11 |
| `apps/server/test/unit/agency/proxy-agency-campaign-retry.routes.test.ts` | 41 |
| `apps/server/test/unit/agency/proxy-agency-campaign-series.routes.test.ts` | 41 |
| `apps/server/test/unit/agency/proxy-agency-campaign-stats-enrichment.routes.test.ts` | 26 |
| `apps/server/test/unit/agency/proxy-agency-campaign-archive.routes.test.ts` (archive and restore through the proxy: the actor from the session, never the body; the audit row only on success; refusals relayed, AR1–AR7) | 8 |
| `apps/server/test/unit/agency/proxy-agency-campaign-transition-actor.routes.test.ts` | 30 |
| `apps/server/test/unit/agency/proxy-agency-campaigns.routes.test.ts` | 172 |
| `apps/server/test/unit/agency/proxy-agency-grouped-stats.routes.test.ts` | 111 |
| `apps/server/test/unit/agency/proxy-agency-my-surfaces.routes.test.ts` | 78 |
| `apps/server/test/unit/agency/proxy-agency-roster.routes.test.ts` | 69 |
| `apps/server/test/unit/agency/proxy-agency-route-table.test.ts` | 30 |
| `apps/server/test/unit/agency/promise-to-pay.test.ts` | 21 |
| `apps/server/test/unit/agency/proxy-agency-spine.routes.test.ts` (the call export's inbound rows and its three trailing columns) | 52 |
| `apps/server/test/unit/agency/proxy-agency-staffing.routes.test.ts` | 81 |
| `apps/server/test/unit/agency/proxy-agency-station.routes.test.ts` | 23 |
| `apps/server/test/unit/agency/reaper.test.ts` | 45 |
| `apps/server/test/unit/agency/retry-policy.test.ts` | 24 |
| `apps/server/test/unit/agency/retry-selector-parse.test.ts` | 34 |
| `apps/server/test/unit/agency/roster-row-identity.test.ts` | 3 |
| `apps/server/test/unit/agency/runtime-collapses.test.ts` (with the predictive estimates' refresher started after the live-concurrency one and stopped with it) | 8 |
| `apps/server/test/unit/agency/session-join-conflict-route.test.ts` | 48 |
| `apps/server/test/unit/agency/spine-filters.test.ts` | 34 |
| `apps/server/test/unit/agency/spine-drilldown-routes.test.ts` | 25 |
| `apps/server/test/unit/agency/spine-read-routes.test.ts` (the call log's inbound-only happenings passed beside the attempt outcomes, to list and count) | 33 |
| `apps/server/test/unit/agency/station-heartbeat-grace.test.ts` | 19 |
| `apps/server/test/unit/agency/station-heartbeat-lease.test.ts` (what the heartbeat renews: `available`, `break`, a vouched `wrapup`) | 5 |
| `apps/server/test/unit/agency/station-mobile-liveness.test.ts` | 22 |
| `apps/server/test/unit/agency/station-socket-media.test.ts` | 6 |
| `apps/server/test/unit/agency/station-reconnect-frame.test.ts` (with the open Need help on `ready` as the repository reads it after the socket is registered (none when it finds none, a failed read omitted; a clear landing before `ready` sends its `help_cleared` first), never read for a phone that cannot receive the floor assist frames, LF12, LF15; fix stream: AS18: a pool campaign's `ready.queue` only to a station that declared `queue_pool`) | 25 |
| `apps/server/test/unit/agency/station-registry.test.ts` (with the inbound events sent only to a station that can take inbound calls: a console, a phone with `caps=inbound`, never an older phone; the capability per socket across a reattach, and each detach reporting its own; and the floor assist events (LF16) only to a console or a phone that declared them, `canReceiveFloorAssist`; BE-11: a detach records when the station went, a reattach forgets it, a superseded socket's close records nothing; fix stream: BE-11: a detach recorded with its tenant and account, `sessionEnded` forgetting it and telling the listeners, the time to reconnect observed by app) | 35 |
| `apps/server/test/unit/agency/station-supersede-stomp.test.ts` | 12 |
| `apps/server/test/unit/agency/station-token.test.ts` | 6 |
| `apps/server/test/unit/agency/station-upgrade.test.ts` (`client=`, `media=`, `caps=` and `stationHas` for `inbound` and `floor_assist`: a phone with `caps=floor_assist`, alone or beside `inbound`, never an older build, LF16; `stationCaps`; fix stream: `queue_pool` (AS18) only when declared, by a console too) | 35 |
| `apps/server/test/unit/agency/supervisor-stats.test.ts` | 26 |
| `apps/server/test/unit/agency/wrapup-manager.redial.test.ts` | 14 |
| `apps/server/test/unit/agency/wrapup-manager.test.ts` | 34 |
| `apps/server/test/unit/agency/wrapup-redial-flow.test.ts` | 17 |
| `apps/server/test/unit/agency/wrapup-redial-rules.test.ts` | 13 |
| `apps/server/test/integration/agency/away-ring-state.test.ts` (Mode B on real Postgres and Redis: the Lua scripts, `ring` cleared by every other write, the mirror and `away_ring_since`, the take-over, the close decision and its race with a ring, the release applying a queued `away_ring` (from `offline` and over no key too), the renew that never touches `away_ring`, an end the reconcile half-saw, the reconcile; the one ring rule read alike by the entry, the search and the ring, the refusal and the reconcile's end at the maximum misses; the break's `reason` in Redis and the switch refused from any other break; the return whose end does not happen; a service-held push not recorded on the device; a reason-less `offline` keeping the absence and the slot reap leaving it alone; the search's per-account shortcut and its rebuild) | 58 |

Export with fields (docs/call-log.md §10, CL43–CL52): `call-export-fields.ts` (a leaf: `fields` parsed and checked against the contract's names, prefixes and key pattern, 400 `export_fields_invalid`; which items need the analytics grant, the analysis lookup or the call-details lookup, and which lower the ceiling to 20,000; the added header cells; a row's added cells from its `export_extras`, CL49), the repository's `callExportFieldsForCampaign` (the field list over the call log's own WHERE builders: the calls, the analysed count, each analysis field's coverage, the dimensions from the jobs' `profile_snapshot` and the stored results, CL45, and the soft-phone call details with the soft phone's current labels), `callExportDimensionDescriptions` (the preamble's descriptions, from the same CTEs), `callExportLegAnalyses` and `callExportCallFields` (one lookup per page, scoped to the tenant and the campaign's account; the leg's result projected by the field list's own SQL, `common.*` / `custom.*` first and the legacy flat shape after), the internal `GET /agency-campaigns/:id/call-log?include=`, `/call-log/export-fields` and `/call-log/export-fields/descriptions`, and the public `GET /proxy/agency/campaigns/:id/call-log/export-fields` and `attempts.csv?fields=` (`proxy-agency-campaigns/spine.ts`; the grant from `api/routes/helpers/account-media-grants.ts` over `resolveBehavioralSettings`, which the soft phone's `accountMediaGrants` now uses too). A JSON number in an added cell is written unguarded through `agency-csv.ts`'s `csvNumberCell`. Tests: `test/unit/agency/call-export-fields.test.ts`, `test/unit/agency/agency-csv.test.ts`, `test/unit/agency/proxy-agency-call-export-fields.routes.test.ts`, `test/unit/agency/spine-read-routes.test.ts`, `test/integration/api/agency-call-export-fields.test.ts`.

### Numbers per account (`apps/server/src/agency/`, the AN2 report)

Which accounts may call from each of the organisation's numbers (docs/decisions.md AN1–AN15,
docs/carriers.md CR16). `service-caller-ids.ts`: the caller-ID rule for a campaign on the
service's own carrier account in one account, shared by the write (`campaign-carrier.ts`), the
dial (`campaign-dialability.ts`, its cache and batch read keyed per account and carrier) and the
standing read (`callerIdStanding`, AN7): a number dedicated to other accounts never (AN5), and
with `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` on (`serviceCallerIdInventoryCheckOn`, off unless
the config says true) a number that is not the organisation's on the service's account of the
campaign's carrier (AN2). `organisation-numbers.ts`: Settings › Phone numbers' list, the impact
read before a save (AN10) and the edit (AN4, AN8, AN11) in one transaction, its locks in one
order, the inbound route detached or moved with the admin as `detached_by`; routes in
`api/routes/phone-number.routes.ts` (`/phone-numbers/organisation…`). A retry leaves out an
inherited number its account may no longer dial (`api/routes/agency-campaigns/retry.ts`, AN6).
`scripts/report-service-campaign-caller-ids.ts`: the read-only AN2 report (one `READ ONLY`
transaction), `docs/operations.md`. The CR9 clean-up's repository
(`db/repositories/agency/service-pinned-caller-ids.repository.ts`) matches by digits (AN15).

| Test file | Cases |
|---|---|
| `apps/server/test/integration/agency/service-caller-ids.test.ts` (AN5 always, AN2 behind the switch and per carrier, digits, CR9 standing, `retired` and `not_in_inventory` on a tenant's account, a twin on another carrier account judged by the campaign's own carrier account's rows, the retry's inherited pool) | 32 |
| `apps/server/test/integration/api/organisation-numbers.e2e.test.ts` (the real middleware: list, edit, defaults, impact by digits, upper-case ids, the inbound route refused, detached with `detached_by` or moved, races, audit, who may) | 23 |
| `apps/server/test/integration/scripts/report-service-campaign-caller-ids.test.ts` (what it lists and why, per carrier, as the dial reads, digits, its read-only transaction) | 7 |
| `apps/server/test/integration/scripts/cleanup-service-campaign-pinned-caller-ids.test.ts` (the CR9 clean-up, formatting variants included) | 6 |
| `apps/server/test/unit/agency/campaign-dialable-batch.test.ts` (the batch read per account and carrier, with the real rule over a fake standing read) | 8 |
| `apps/server/test/unit/config/service-caller-id-inventory-check-config.test.ts` (the switch's env read and a partial config) | 5 |

### `apps/server/src/agency/agent-record/`

The three agent-record reads, re-exported from `agency/agent-record.ts` (import from that path): `stats.ts` (the agent's own record: bucket vocabulary, query parsing, bucket SQL, occupancy fold), `roster.ts` (the supervisor's roster: vocabulary, parsing, percentiles, sort), `grouped.ts` (the grouped read: dimensions, zone rule, parsing). Tested through `agent-record.test.ts` and the agent-record route and repository suites above.

Files: `grouped.ts`, `roster.ts`, `stats.ts`

### `apps/server/src/agency/dialer/`

The dialer's internals, split out of `agency-dialer.ts`: `live-attempt.ts` (the `LiveAttempt` record, `isUnannounced`, the panel builder) and `contact-settlement.ts` (`settleContact`: the our-fault / retry-policy routing of an ended attempt's contact, and on the charged path the campaign's automatic outcome stamped on the attempt, OD5; `holdOutcomeUnknownContact`: the 15-minute hold of an outcome-unknown dial's contact, charged to the our-fault ledger). Tested through the `AgencyDialer` suites above (`agency-dialer`, `late-binding`, `canceled-outcome-ledger`, `our-fault-redial`, the chaos suites).

Files: `contact-settlement.ts`, `live-attempt.ts`

### `apps/server/src/agency/softphone/`

The soft phone's runtime (docs/softphone.md §4, §5): `softphone-service.ts` (`SoftphoneService`, `AgencyRuntime.softphone`: place, hang up, details, outcome, DNC, switch and return, reads; typed refusals, no HTTP), `manual-dialer.ts` (`ManualDialer`: dials a committed row agent-first through the bridge with a `manual` correlation, applies lifecycle events in order, settles unanswered calls, re-attaches on reconnect, takes the sweeps' closed rows), `manual-predial.ts` (number, caller ID, roster match, calling window, DNC, overrides), `manual-disposition.ts` (catalog, outcome and roster decision, and the retry-policy decision for a call closed with no outcome), `manual-settlement.ts` (that decision read and written for the dialer and the reaper), `softphone-audit.ts` (the one writer of `agency_session.softphone_started` / `.softphone_ended`; and, in the call's or the mark's transaction, a placed call's override rows and a mark's `dnc_entry.created`, SEC104), `call-fields.ts` (call-field values against the set in force), `session-guard.ts` (`setAvailableGuarded`: the `available` write and its `manual_call_live` refusal; `onSoftphoneBreak`, the one "on the soft phone" rule), `types.ts` (the refusal union and actor).

Files: `call-fields.ts`, `manual-dialer.ts`, `manual-disposition.ts`, `manual-predial.ts`, `manual-settlement.ts`, `session-guard.ts`, `softphone-audit.ts`, `softphone-service.ts`, `taggable-campaign.ts`, `types.ts`, `untagged-outcomes.ts` (CT11, under `apps/server/src/agency/campaign-templates/`)

| Test file | Cases |
|---|---|
| `apps/server/test/integration/agency/chaos/softphone-restart-mid-call.test.ts` | 3 |
| `apps/server/test/integration/agency/softphone-agent-claim.test.ts` | 8 |
| `apps/server/test/integration/agency/softphone-manual-dialer.test.ts` | 18 |
| `apps/server/test/integration/agency/softphone-runtime-e2e.test.ts` | ~15 |
| `apps/server/test/unit/agency/softphone/manual-dialer-rules.test.ts` | 11 |
| `apps/server/test/unit/agency/softphone/manual-disposition.test.ts` | 21 |
| `apps/server/test/unit/agency/softphone/manual-predial.test.ts` (with the account's `allow_recording` as the recording ceiling) | 52 |
| `apps/server/test/unit/agency/softphone/softphone-audit.test.ts` (the override rows and a mark's `dnc_entry.created` as the route wrote them, on the transaction given; a failed write rejects, SEC104) | 4 |

### `apps/server/src/agency/pacing/`

The pacing engine's parts, split out of `pacing-engine.ts`: `leader-lease.ts` (the per-campaign Redis leader lease), `campaign-announcer.ts` (the `campaign_state` broadcasts and their `flagGated` / `reportedStuck` latches), `caller-id-pool.ts` (usable caller IDs and the round-robin pick; with dedicated caller IDs, DN2–DN3, `resolveCallerId`, the one rule every dial path applies: the contact owner's dedicated number while the campaign still has it, else the rotation, the usable numbers minus the dedicated ones or all of them when every one is dedicated; every path hands it the campaign's DIALABLE caller IDs, `dialableCallerIds` (PL13), so on a tenant's own carrier account a retired dedicated number falls back to the rotation: `pacing-engine.test.ts` and `dedicated-caller-ids.test.ts` "over the dialable pool"; `caller-id-resolver.test.ts`, and `agent-caller-id-pacing.test.ts` through the real engine on real Postgres), `in-flight.ts` (tracking in-flight ticks, owner sweeps, pool queue reads and completion notices so `stop()` can wait for them), `round.ts` (one round's per-account reads, and the split of each account's headroom between its running campaigns, fewest live calls first, one open split per account, run after a 1 s wait, left open for late reporters and closed at a deadline the engine enforces: MC1–MC2; the pending-dial ledger and the claim-shortfall cap are the engine's, `pacing-engine.ts`), `read-cache.ts` (the generation-guarded TTL cache of campaign rows, account limits and dedicated caller-ID maps, and its 2 s TTL), `dedicated-caller-ids.ts` (`DedicatedCallerIdCache`, DN4: every dial path's read of a campaign's dedicated caller IDs, cached per campaign while the runtime's pacing engine listens to the bus and invalidated by `dedications_changed`, which the PUT, the DELETE and every unstaff publish; read through otherwise, always in a media worker; pacing reads it once per dialling batch BEFORE it reserves an agent or claims a contact, a failed read dialling nothing with the idle reason `dedications_unavailable`, and applies `resolveCallerId` per contact; the agent's own call and the wrap-up redial use its `callerIdForContact`, the soft phone feeds its pure `selectCallerId` from `read`; `dedicated-caller-ids.test.ts`, the engine's use in `pacing-skip.test.ts` and `pacing-engine-assignment.test.ts`, the writes' invalidation through the real routes in `agency-agent-caller-id-cache.test.ts`), `invalidation-bus.ts` (`PacingInvalidationBus`: the JSON events that wake a skipped campaign and drop cached reads, and the in-process implementation), `limit-invalidation.ts` (wraps the `ConcurrencyControl` seam so a limit invalidation also publishes `account_limit_changed`), `agent-queue.ts` (an agent's own queue on a `strict` or `preferred` campaign, CA3: whether something is due for them now and, when not, why; the one reading shared by pacing, the session bootstrap, the station's `ready` frame and the My contacts summary), `callback-fallback.ts` (the owner sweeps, CA5 and CA6, run in the background by the campaign's pacing leader), `pacing-history.ts` (the pacing history, IN2: `PacingHistoryAccumulator`, which the engine counts into next to every idle-reason and gate metric, every running tick and every paced dial, flushed as one additive upsert every 15 s, when a campaign is given up and on halt, best effort with a 10,000-minute cap; `recordPacingEvent`, the single-row write for events outside the tick; `countOurFaultRetirement`, the counter and the history together for every our-fault producer), `pacing-history-fields.ts` (a leaf: the history's counter columns, the engine's idle reasons `TICK_IDLE_REASONS` and the idle reason → column map; `dedications_unavailable` is the metric's own and counts as `idle_no_reservations`). Tested through the `PacingEngine` suites above; `pacing-round.test.ts` covers `round.ts` on its own (`splitHeadroom`'s fewest-live-first allocation, max-min fair and never above the headroom, and its rotation; the account barrier: waiting for every member, contending or not, the 1 s wait armed by the account's first report that splits among the reporters and leaves the split open, late reports while open sharing the leftover first come first served and never past the headroom, 0 after the close, withdrawal (the last pending member's closing it), a split opened at the first join and closed once, `close()` for the deadline, a campaign that never joined, accounts split independently); `pacing-skip.test.ts` covers rounds through the engine, the skip, the bus, the caches and the split between an account's campaigns (a sibling slower than the wait served from the leftover into the ledger while the split is open, the pending-dial ledger across overlapping rounds, its release on a throw or a suppressed pair and a hold with no progress for 60 s no longer counting, no tick started for an account while its split is open, the 5 s deadline and a stuck member then reporting late, the claim-shortfall cap and when it lifts, a paused sibling joining without contending, the slot gauges clearing); `agency-agent-queue`, `agent-queue-pool-mode`, `pacing-engine-assignment` and `agency-callback-fallback` cover the queue and the sweep; `pacing-history.test.ts` covers the accumulator (rollover, failed flush, cap, shutdown flush) and `pacing-history-pin.test.ts` holds each idle reason and gate's metric and history count equal through the real engine.

Files: `agent-queue.ts`, `callback-fallback.ts`, `caller-id-pool.ts`, `campaign-announcer.ts`, `dedicated-caller-ids.ts`, `in-flight.ts`, `invalidation-bus.ts`, `leader-lease.ts`, `limit-invalidation.ts`, `pacing-history-fields.ts`, `pacing-history.ts`, `read-cache.ts`, `round.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/agency/agent-reopen-flag.test.ts` | 6 |
| `apps/server/test/unit/agency/dedicated-caller-ids.test.ts` | 14 |
| `apps/server/test/unit/agency/pacing-history-pin.test.ts` | 23 |
| `apps/server/test/unit/agency/pacing-history.test.ts` | 10 |


Predictive dialling, phase 1 (`docs/predictive.md` §8): `pacing/pacing-strategy.ts` (`pacingStrategyFor`, the engine's lookup of a campaign's strategy: power for every campaign; an engine option, `strategyFor`, for tests), `no-agent-actions.ts` (the no-agent action runners, `static_audio` over `abandon-clip.ts`, each only what it does (the kind's spec is the domain's), and the synchronous lookups `noAgentActionFor`, `noAgentActionKindOf`), `predictive-estimates-metrics.ts` (the refresher of the `agency_predictive_*` gauges, every 15 s, its SQL `db/repositories/agency/predictive-window.repository.ts`, which reads `sql-fragments.ts`'s `PACED_ATTEMPT_SQL` (a dial pacing placed, also the go/no-go's) and its talk and wrap-up filters; `WRAPUP_MEASURED_RESOLUTIONS_SQL` is built from the domain's `MEASURED_WRAPUP_RESOLUTIONS`), and the go/no-go `scripts/predictive-go-no-go.ts` (PD11, opt-in, never run by CI).

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/pacing-engine-strategy.test.ts` (the engine asks the strategy, a smaller demand dials less, a larger one is clamped in the plan, none with agents free is `strategy_held` and never `no_contacts`; mutation-checked) | — |
| `apps/server/test/unit/agency/no-agent-actions.test.ts` (`static_audio`: played, play failed, each no-clip reason, the campaign's scope, the outcome; mutation-checked) | — |
| `apps/server/test/unit/agency/predictive-estimates-metrics.test.ts` (publishes, null absent, running only, each campaign's agents, errors logged, the boot refresh inside the one-at-a-time guard; mutation-checked) | — |
| `apps/server/test/unit/scripts/predictive-go-no-go.test.ts` | — |
| `apps/server/test/integration/agency/predictive-window.test.ts` (the window's SQL equal to `windowSamples` on the same rows, a window wider than the handle lookback included, running campaigns only; mutation-checked) | — |

Predictive dialling, phase 2 (`docs/predictive.md` §11): `predictive/pooled-dialing.ts` (the contract between the ring-first dialer and pacing: `PooledDialCommand`, `PooledDialer`, `PooledCandidateSource`), `predictive/conditions.ts` (the conditions check on a create, a PATCH, a retry and a template: the flag, the mode lock, PD4 both ways, the carrier, the clip, machine detection; PR24–PR29; run by `api/routes/agency-campaigns/guards.ts` `predictiveConditionsRejected` on a create and a retry, and under the campaign row's lock by `crud.ts` `writeCampaignPatch` on a PATCH), `predictive/runtime-conditions.ts` (the tick's path rule, ring first or 1:1 by the power path, and the 1:1 reason, PD9 and PD10, shared with the health read), `predictive/one-to-one-read.ts` (the stall `predictive_one_to_one` for the stats route), `predictive/flag.ts` (`predictiveFlagOn`: the one read of `agency_predictive_enabled`), `predictive/team-dial-activity.ts` (`TeamDialActivity`, AS21: the `team_dial_activity` frame to a predictive campaign's waiting agents, on a change at most once a second, and the value `ready` carries; told by the dialer's `registerPooledRinging`, wired by the runtime), `pacing/predictive-pacing-state.ts` (the brake per led predictive campaign: the 15 s adjustment, the 60 s check, the snapshot for the `agency_predictive_*` engine gauges, `surplusToCancel`, `surplusPlaced`), `db/repositories/agency/predictive-brake.repository.ts` (today's and the last minute's answered and abandoned calls of the process's predictive campaigns, one statement, the guardrail's predicate). Phase 3's health read (`docs/insights.md` "Predictive dialling"): `predictive/predictive-stats.ts` (the stats' `predictive` block), `db/repositories/agency/predictive-today.repository.ts` (one campaign's figures today in the brake's day), `PredictivePacingState.ratioNow`; in the console, `utils/agency/predictive.ts` and `pages/agency/campaign-detail/insights/PredictiveSection.tsx`. In `agency-dialer.ts`: `dialPooled`, `onPooledAnswered`, `cancelRingingPooled`, `takeNoAgentAnswers`; in `agent-state-machine.ts`: `RESERVE_POOLED_SCRIPT` (`reservePooled`) and `getMany`'s failed batch (`batchReadFailed`); in `pacing-engine.ts`: `ringFirstContext`, `dialPooledUpTo`, `pooledCandidates`; in the attempt repository: `createPooled`, `bindPooledAgent`, `endCancelledRinging`.

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/predictive-conditions.test.ts` (each refusal, its order, what a request changes; mutation-checked) | — |
| `apps/server/test/integration/api/agency-campaign-predictive.test.ts` (create and PATCH through the routes, every refusal both ways, bounds, the mode lock, audit, retry inheritance, the template section; mutation-checked) | — |
| `apps/server/test/unit/agency/predictive/team-dial-activity.test.ts` (AS21 on fake timers: when it checks, the once-a-second coalescing, available agents only, the value on entering available, a failed state read, stop; mutation-checked) | — |
| `apps/server/test/integration/agency/pooled-dialing.test.ts` (ring first with no per-agent frame to anyone, the pick, the bind, wrap-up; two answers for one agent; the socket lost between answer and bind; no agent free; the guard fields; the inbound hold-back at the answer on the agents' state then; surplus cancel uncharged; the reaper; the bind latency, p99 under 150 ms; the team's dial activity (AS21): ring start and end to the campaign's available agents only, never a power campaign's, coalesced, the value told on coming back to available; a machine answer: nobody picked, `machine`, not answered or abandoned; mutation-checked) | — |
| `apps/server/test/integration/agency/agency-agent-pooled-reserve.test.ts` (the Lua pick on real Redis: the state, each guard field, the order, one winner under concurrency; the inbound hold-back on the state the script reads, equal to `holdBackForInbound` over random floors; mutation-checked) | — |
| `apps/server/test/unit/agency/pacing-engine-predictive.test.ts` (the path, the lifted clamp, the split with a power campaign, the brake's trip, burst and recovery, PD9, each PD10 fallback, surplus cancel and its guard, no owner's caller ID; mutation-checked) | — |
| `apps/server/test/unit/agency/predictive-runtime-conditions.test.ts` (each reason and their order; mutation-checked) | — |
| `apps/server/test/unit/agency/predictive-pacing-state.test.ts` | — |
| `apps/server/test/unit/agency/agent-state-get-many-failure.test.ts` (a failed batch told apart from agents all gone; mutation-checked) | — |
| `apps/server/test/integration/agency/predictive-pacing.test.ts` (the brake's counts statement, today in the campaign's zone, MC4 across a predictive and a power campaign, a failed state read; mutation-checked) | — |
| `apps/server/test/integration/agency/predictive-health-stall.test.ts` (the stall through the stats route) | — |
| `apps/server/test/integration/agency/predictive-brake-plan.test.ts` (the brake's counts read the last day by an index range on `idx_agency_attempts_answered`, never every answered attempt; mutation-checked) | — |
| `apps/server/test/integration/agency/predictive-brake-zones.test.ts` (a zone `Intl` accepts and Postgres does not know is cut in UTC for its campaign alone, the statement still reads every other; Postgres asked once per zone; PR19; mutation-checked) | — |
| `apps/server/test/integration/agency/predictive-agentless-reads.test.ts` (campaign figures count an answered call with no agent, per-agent figures never attribute it, lists show it; My calls' bound, PR22; mutation-checked) | — |
| `apps/server/test/integration/agency/predictive-per-agent-figures.test.ts` (per-agent figures on predictive work, CP19, TP21, RP17, IN15: a pooled call the agent took is a call taken, not a dial; the record, the roster, the grouped read, My day, the agent report's reads and the Agents tab's rows; `insightsCallsTaken`'s plan), `test/unit/agency/insights-calls-taken.test.ts` | — |
| `packages/db/test/integration/db/predictive-settings-migration.test.ts` (0096: the defaults, every CHECK, PD4's backstop, the target under the limit on a predictive campaign only, down then up; mutation-checked) | — |
| `packages/domain/test/unit/predictive/contract-vocabularies.test.ts` (the leaves' kinds and modes held to the contract's) | — |
| `apps/server/test/unit/agency/pooled-pick-deadline.test.ts` (the pick's deadline, a late pick handed back, PR32) | — |
| `apps/server/test/integration/agency/predictive-campaign-stats.test.ts` (the stats' `predictive` block through the route: each of today's figures, equal to the brake's counts, the day in the campaign's zone, a power campaign null, nulls not zeros, the ratio from a real brake or null, the stall's agents; mutation-checked) | — |
| `apps/server/test/integration/agency/predictive-today-plan.test.ts` (today's figures read one campaign's day by an index range on `idx_agency_attempts_keyset`, never its history; mutation-checked) | — |
| `apps/server/test/unit/agency/predictive-stats.test.ts` (the block from the columns, the brake and the floor; null for power) | — |
| `apps/console/src/__tests__/utils/agencyPredictive.test.ts`, `apps/console/src/__tests__/components/PredictiveSection.test.tsx` (the 1:1 words, Live floor's card line, the Health tab's Predictive dialling panel) | — |
| `apps/server/test/integration/load/floor-predictive.test.ts` (through one real runtime: ring first at scale, two answers for one agent, the station lost at the bind, surplus cancel and none on a carrier that cannot, the brake's trip and recovery, PD9, each PD10 fallback, MC4 and the split with a power campaign; seeded; mutation-checked) | — |

### `apps/server/src/agency/assignment/`

Contact assignment's operations (decisions CA1–CA15): `operation.ts` (a leaf: the operation validator, its canonical form, the preview token and the rebalance arithmetic; `db/repositories/agency/assignment.repository.ts` plans, previews and commits from it) and `unstaff.ts` (CA6 on every unstaff path: an unstaffed agent's `pending` contacts go back to the pool on a `return_to_pool` campaign, one audit row per campaign where they held contacts; it never throws; contacts live at that moment are returned later by the pacing leader's owner sweep, `pacing/callback-fallback.ts` `sweepUnstaffedOwners`; the same statement releases the agent's dedicated caller ID on each of those campaigns whatever `on_unstaff` says, unless the agent has been staffed there again by then, DN7, audited `agency_campaign.agent_caller_id_cleared` only for a number effective on the staffing that closed; before that statement, and whether it succeeds or not, it publishes `dedications_changed` for every campaign whose staffing closed, so the dial paths' cached map drops the dedication, `unstaff-dedications-invalidation.test.ts`). `unstaff.ts` is tested through `agency-contact-assignment.test.ts` and `agency-agent-caller-ids.test.ts` (`apps/server/test/integration/api/`).

The late-callbacks hand-off (LF7, LF21) is one more kind in `operation.ts` (`late_callbacks_to_live_agents`: no agents named, `historyReasonOf` records its moves as `reassign`, `lateCallbackQuotas` deals fewest callbacks due first); `assignment-sql.ts`'s `lateCallbackSql` selects (CA5's `fallBackOverdueCallbacks` reads it too, with its grace) and `lateCallbackCtes` plans it, the route refuses it on `pool` (`proxy-agency-assignment/supervisor.ts`).

Files: `operation.ts`, `unstaff.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/assignment-operation.test.ts` | 36 |
| `apps/server/test/integration/agency/late-callbacks-handoff.test.ts` (LF7, LF21, real Postgres: `late_callbacks_to_live_agents` moves only overdue callbacks of away owners (never one not yet due, not a callback, in the pool, DNC, on a call, or a present owner's, on a break included), only to staffed agents present on the campaign and not on a break (lunch, tea, `device_away`, `away_ring` receive nothing; only agents on a break is nobody), fewest callbacks due first, one number together; strict and preferred; history `reassign` by the supervisor under one batch; a second press and a double press move nothing twice; the CA5 sweep first, the hand-off first, and both at once never move one callback twice (when they meet mid-way, the sweep takes what the hand-off had not locked, the hand-off is stale, the next pass the rest; pinned with held locks)) | 16 |
| `apps/server/test/unit/agency/unstaff-dedications-invalidation.test.ts` | 3 |

### `apps/server/src/agency/insights/`

The campaign insights page's reads (docs/insights.md "API", "API (range reads)"), assembled from `db/repositories/agency/insights-reads.repository.ts`, the insights rollup and the pacing history, and served by `api/routes/proxy-agency-insights.routes.ts`. Over a range: `range.ts` (the range query: zoned ISO instants, rounded out to the rollup's 15-minute buckets, the lifetime default, the bucket default and limits, the 400 reasons, the cache suffix), `activity.ts` (calls, outcomes, callbacks, overrides, no-outcome, DNC marks and the per-agent table: the rollup's one-snapshot activity read joined to agent state time, callback timing, the pacing history's refused redials, soft-phone calls and the allocation's open callbacks through the cache), `trends.ts` (the zero-filled series with the online peak, best hours), `health.ts` (the guardrail's 24 h window and its auto-pauses, not the carrier-account pause's, the pacing history's pre-dial blocks, stalls and concurrency minutes, caller IDs, carrier failures, recording). As of now: `summary.ts` (header, settings, the status headline, the roster; the running headline reads the stats strip through `api/routes/helpers/live-stats.ts`, the internal handler hop the summary route and the campaign report share), `roster.ts` (the roster block and its three reconciliations), `readiness.ts` (the draft checklist, pure checks over gathered facts), `allocation.ts` (the per-agent table: the grouped contact counts, the progress read's presence and absence rule, the dial counters from the rollup by the dialling agent, imbalance, at risk, the assignment history), `uploads.ts` (the committed upload history), `transitions.ts` (lifecycle transitions out of the merged activity trail), `settings.ts` (the settings block, the calling-hours default of decision IN7, `max_attempts`), `cache.ts` (the single-flight cache in front of every cached section, keyed by the campaign's status and `updated_at`, and for a range read by the served range and bucket), `shared.ts` (success and override codes, user references, the reconciliation entry; the users' names come from `agentNamesOrNone` in `agency/agency-agent-identity.ts`).

Files: `activity.ts`, `allocation.ts`, `cache.ts`, `health.ts`, `range.ts`, `readiness.ts`, `roster.ts`, `settings.ts`, `shared.ts`, `summary.ts`, `transitions.ts`, `trends.ts`, `uploads.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/insights.test.ts` | ~12 |
| `apps/server/test/unit/agency/insights-range-query.test.ts` | 15 |
| `apps/server/test/unit/agency/insights-health.test.ts` | 6 |
| `apps/server/test/integration/agency/insights-reads.test.ts` | 14 |
| `apps/server/test/integration/api/agency-insights.test.ts` | 12 |
| `apps/server/test/integration/api/analysis-retry.test.ts` (retrying a call's summary, docs/call-log.md §11: every role, every gate and refusal in order, the dialler flag, a lost race, the requeued row, the audit rows, the campaign filter, another tenant's campaign, the bulk routes' account scope, a bulk retry claimed after a live job; mutation-checked) | 26 |
| `apps/server/test/integration/api/agency-insights-drilldowns.test.ts` | 57 |
| `apps/server/test/integration/api/agency-connect-rate.test.ts` | 2 |

### `apps/server/src/agency/visibility/`

What agents can see (docs/decisions.md AV1–AV24): `policy.ts`, the one resolver (`resolveAgentVisibility(campaign, viewer)`: a campaign's `agent_visibility` (0104) and `phone_display` → `AgentVisibilityPolicy`, every missing key its default and every unknown value its strictest choice, AV16; the reading and the strictest choices are the contract's, `readAgencyAgentVisibility` and `AGENCY_AGENT_VISIBILITY_STRICTEST` in `packages/contracts/src/agency/agent-visibility.ts`, shared with the console's form; recordings off where the campaign does not record; the `viewer` is where a later override goes), the rules each reader applies (`callHistoryLimit`, `maySeeOutcomeOf`, `mayPlayRecording`, `numberSearchAllows`, `allowedOutcomeCodes`, and `masksNumbersFor`, the one question My calls (`call-lists.ts`), `my-attempts` (`withPhoneDisplays`, the narrowed partial-number refusal over `AgencyCampaignRepository.agentCampaignPhoneDisplays`) and the station's Mark DNC answer ask) and the write's rule (`agentVisibilityIssues`, both campaign-config validators; an outcome filter with no outcome refused, AV23); `strip.ts`, pure, what an agent is sent: `agentReservedAttempt` (the panel, in `AgencyDialer.panelFor`), `agentPriorAttempts` (the lineage's earlier calls with who took each and each one's own campaign's setting, read by `findPriorForContactLineage`; judged per call, AV21), `agentInboundMatch` (per frame, `agentMatchOf` in `inbound/inbound-call-wire.ts`), `agentSoftphoneContact` (`softphone/manual-call-wire.ts`, the one soft-phone wire builder: `ManualDialer.wireFor` and the session routes' `409 manual_call_live` (`session-guard.ts`) both use it; whole for a supervisor's detail), `agentMyContact` (My customers; the hero cut by `myContactHeroColumns`, `q` by `myContactQColumns` and `maskedDigitSearch`, AV14), `agentCustomerView`, `agentPhone` and `maskedPhone` (the one mask every list, answer and the agent's report copy use). Customer history applies it per call by its campaign (`agentPolicyFor`, `campaignHiddenFrom`, `rowHiddenFrom` (a campaign not read hides from an agent, AV16) in `customer-history/visibility.ts`; `agentCallView` and `visibleSourceRows` (the page is cut from the rows shown, AV17) in `assemble.ts`; `agentSummaryRows` and the read-on page loop in `service.ts`). My customers' `last_by_me` is the agent on the call whose outcome is the contact's latest, of any kind (`AgencyAssignmentReadRepository.myContacts`, AV20). The station's Mark DNC (`proxy-agency-agent.routes.ts`, `agentOwnAttempt`, AV18) refuses an agent another agent's attempt and masks its answer. The agent's own report copy masks by AV3's rule (`maskAgentCopyPhone`, `reports/datasets/agent.ts`, AV22). The agent's recording route is `api/routes/proxy-agency-call-lists/my-recordings.ts` (every gate, the audit row, streamed on every carrier: AV19 as amended by docs/security.md SEC81), its read `db/repositories/agency/agent-recording.repository.ts`; My customers' outcome filter and counts are `my-contacts.ts` (`myOutcomeFilter`) over `AgencyAssignmentReadRepository.myOutcomeCounts`. My calls applies it per row by each call's own campaign (AV24, `docs/call-log.md` §12): its outcome filter by AV8's rule (`myCallsOutcomeFilter`, `myCallsOutcomeIssue`), the play hint (`myCallCanPlay`), an open Missed row's outcome strip and a number-like name masked (`toMyCallRow`, `agentCustomerName` in `strip.ts`), and its customer filter's scope (`AgencyCallListRepository.myContact`); tested in `apps/server/test/integration/api/my-calls-agent-filters.test.ts` and `test/unit/agency/call-lists.test.ts`.

| Test | Tests |
|---|---|
| `apps/server/test/unit/agency/visibility-policy.test.ts` (every setting and default, the readers' rules, the write) | 16 |
| `apps/server/test/unit/agency/visibility-strip.test.ts` (every strip; old builds' keys kept; the review's tile, hero, q, fail-closed inbound, on-behalf and contact-field cases) | 21 |
| `apps/server/test/integration/api/agent-visibility.test.ts` (the setting's PATCH and refusals; My customers; customer history per campaign; the soft phone's detail; every gate of the recording route, mutation-checked, and its audit row, a tenant's own VoiceLink call streamed (SEC81); the review's filter-option, code-filter, call-later, contact-field, phone and q probe and latest-outcome cases; a supervisor's play audited, a refusal not, SEC83) | 34 |
| `apps/server/test/integration/agency/agent-visibility-frames.test.ts` (the reserved panel and an inbound match, serialised, against real Postgres; the soft phone's 409 `manual_call_live`) | 10 |
| `packages/db/test/integration/db/campaign-agent-visibility-migration.test.ts` (0104) | 3 |
| `apps/console/src/__tests__/utils/agentVisibility.test.ts`, `__tests__/components/LastCallsCard.test.tsx`, `__tests__/api/myRecordings.test.ts`, `__tests__/components/CustomerCallLink.test.tsx` (an agent's Play by call kind, another account's call, `agent_play` false or absent), and the What agents can see cases of `AgencyCampaignSettingsPage.station.test.tsx` and `MyContactsPanel.test.tsx` | counts in the PR |

The console's side: `apps/console/src/pages/campaigns/agency/setup/AgentVisibilityCard.tsx` (campaign Settings › Customers › What agents can see: each choice as a sentence, the recording notes, the outcome filter's chips and its finding held on its row, the pointer to Agents & timing for the number), `apps/console/src/utils/agency/agentVisibility.ts` (the form, read by the contract's `readAgencyAgentVisibility` as the server reads it, AV16; what a save sends, `outcomeFilterError`, `callHistoryHint`: the line under Call history, AV4), `stationSettings.ts`'s `stationErrors` (holds Save on that finding, `AGENT_VISIBILITY_FILTER_FIELD`), `components/agency/MyContactsPanel.tsx` with `utils/agencyMyContactsCopy.ts` (`MY_CONTACTS_SEARCH_COPY`, `myContactsRefusedField`, `hasDigit`: the summary's `phone_display`, the whole-number and no-digits asks, a stale outcome cleared), `api/myRecordings.ts` (the agent's player and each refusal in words), `components/agency/station/StationCustomer.tsx` (`PlayRecording`, Last calls) and `components/agency/customers/CustomerCallLink.tsx` (Play in customer history).

### `apps/server/src/agency/customer-history/`

Customer history (docs/customer-history.md, CH1–CH14): one number searched across every campaign and the soft phone in the accounts the caller can see. `visibility.ts` (the visible accounts from every active membership, tenant-level first; the caller's role per account, and the highest; CH8's notes, call-page and DNC rules), `requests.ts` (the zod schemas of the three request bodies, the filter caps from the contract included; `toTimelineFilter`, the filters as the SQL applies them; `pageLimit`; the number itself is read by `parseSearchNumber` in `api/routes/proxy-agency-customers/search.ts`, the refusal bodies are `proxy-agency-customers/shared.ts`'s), `cursor.ts` (the opaque `{ at, key }` keyset cursor at microsecond precision), `assemble.ts` (pure: where each source resumes after the cursor (`sourceBound`), the merge and cut of the sources' heads (`cutPage`), the page's entries (`buildTimeline`), the summary from roster rows and aggregates (`buildSummary`), callback status, recording state, the retry-chain grouping, hero fields through `packages/domain/src/context-hero.ts`, the inferred upload file), `csv.ts` (the export's columns, formula-guarded cells), `search-store.ts` (the `chs_` search id in Redis bound to the tenant and the user, an in-memory map without a context), `service.ts` (`resolveViewer`, the caller's visible accounts and roles from their memberships; `loadCustomerSummary`, the summary and the audit's `result_count`, read once at search time; `countCustomerEntries`, that count alone, for the export's audit row, from the same `callStats` and DNC reads; `loadTimelinePage`, one keyset statement per source, merged, cut and enriched by primary key; the export is one such page as large as its cap). The reads are `db/repositories/agency/customer-history.repository.ts` (`CUSTOMER_HISTORY_SQL`, each statement bound to the visible accounts, a campaign DNC mark through its campaign's account); the routes `api/routes/proxy-agency-customers.routes.ts` with `proxy-agency-customers/` (search, timeline, export, options; audit and the per-user `chs:` cap). The opt-in measurement at the spec's scale is `apps/server/scripts/bench-customer-history.ts` (docs/customer-history.md §4; its own database, `magick_agency_test_bench`, never run by CI). Since call log P6 (docs/call-log.md §8, CL39–CL42) the timeline has a sixth source, the calls the number made to us: `pageInboundCalls` and the inbound arms of `callStats`, `liveCalls` and `pageCallbacks` (ended, served calls from the number in the visible accounts, filed under a campaign or under none; the Call log's own inbound row through `INBOUND_LOG_SELECT_SQL` and `projectInboundLogRow`; `idx_agency_inbound_calls_from`, 0073), assembled as `inbound_call` entries under CH8 (notes to `agency.campaigns.read` or the agent who answered, the Call page to `agency.supervise` and only for a call filed under a campaign, no media link to anyone) and counted apart from the calls placed (`totals.inbound`).

Files: `assemble.ts`, `csv.ts`, `cursor.ts`, `requests.ts`, `search-store.ts`, `service.ts`, `visibility.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/customer-history/assemble.test.ts` (since call log P6 also the inbound entry: its facts, CH8 on it, the merge with a sixth source, the summary's calls received, the CSV line) | 28 |
| `apps/server/test/unit/agency/customer-history/cursor-and-requests.test.ts` | 8 |
| `apps/server/test/unit/agency/customer-history/search-number-agreement.test.ts` (since call log P6 also how an inbound arrival stores its caller: found when the carrier sent it in full, and today's arrival pinned for national format, a trunk 0 and text) | 32 + 1 expected fail (the ingest keeps a bracketed trunk `(0)`, CH12 e) |
| `apps/server/test/integration/api/agent-station-campaign-settings.test.ts` (BE-6, BE-8, AS4, AS19 through the real app: script, roles, types and facts against the import's columns, the script's keys against the campaign's facts both ways and as a pair, a phone-typed name or place refused, a fact column stored in the roster's spelling, a retry's override checked, the starter set) | 22 |
| `apps/server/test/integration/api/agent-station-daily-target.test.ts` (BE-2 through the real app: the target's PATCH, audit from and to, null clears, bounds; create stores target, number display and script; a retry copies all three) | 14 |
| `apps/server/test/integration/api/agent-station-my-day.test.ts` (BE-1 to BE-3 through the real app as an agent: the gate, the counts by the conversation rule, `will_pay` null, the call-laters per routing, the cap; the plan on `idx_agency_contacts_my_callbacks` and `idx_agency_contacts_assignee`; fix stream: on strict, a call-later handed to another agent or returned to the pool leaves the booker's list and the new owner sees it; `will_pay` counts the soft phone's and inbound promises; the counts read's plan on seeded call tables; PR review: the call-later read is one scan (the assigned ones on strict and preferred, the booked ones on pool), and on preferred a call-later the agent booked and still holds is listed and counted once; a customer named by a number masked where the campaign hides numbers, AV24) | 20 |
| `apps/server/test/integration/api/agent-station-tiles-settings.test.ts` (BE-13, AS9 through the real app: `phone_display` `full` by default, PATCH stores `masked` (audited `{ from, to }`), a create sets it, anything else a 400 naming the field at the public layer and the internal handler; icons stored and served, an unknown one or `null` a 400 naming the entry; the bootstrap's `phone_display` and only listed icons, a stray stored one dropped from an outcome and a break reason) | 7 |
| `apps/server/test/integration/api/agent-station-call-tones.test.ts` (AS24 through the real app: `call_tones` `true` by default, PATCH turns it off and on on a running campaign (audited `{ from, to }`), a create sets it, anything but a boolean a 400 naming the field at the public layer and the internal handler and on a create; a retry copies its parent's; the bootstrap always carries it) | 6 |
| `apps/server/test/integration/api/customer-history.test.ts` | 53 |
| `apps/server/test/integration/api/customer-history-inbound.test.ts` (inbound calls in customer history, docs/call-log.md §8, CL39–CL42, real Postgres through the real app: which calls from the number are rows and which never are, the number typed five ways, the row's facts, what a supervisor, the agent who answered and another agent are sent, no recording or voicemail link in any body, one order and keyset pages with ties across kinds, every filter, the calls received beside the calls placed, a callback booked on an inbound call, the audit's count, the export, inbound's flag and the dialler's, every inbound statement planned on 0073's index; a live call in another account and that account's dialler off; the summary's open callback naming who booked it on an inbound call) | 26 |

### `apps/server/src/agency/reports/`

Reports (docs/reports.md, RP1–RP16), the foundation's pure parts. `schedule.ts` (the local-date windows and the subscription schedule in a named zone: `localDayBounds` (a local inclusive date window → the `[start, end)` instants a run reads), `periodFor` (daily the previous local day, weekly the seven days ending the day before, monthly the previous calendar month), `nextRunAt` / `previousRunAt` (sends at `send_local_time` on the cadence's day; the clock-change rule: a time in a gap runs as far past it as it was into it, a time that happens twice runs at the first), `localInstant`, `localDateOf`; reads the wall clock with `calling-hours.ts`'s `localParts`) and `report-keys.ts` (every S3 key of a run, `report-datasets/…` and `reports/…`, from the run row's UUIDs only, `isReportOutputKey` for the render callback). The rows are `db/repositories/agency/report-run.repository.ts` and `report-subscription.repository.ts`; the config `agency.reports` (`config/blocks/agency.ts`); the S3 helpers `uploadStream`, `uploadJson` and `getPresignedUrl`'s file name in `storage/s3.ts`.

Files: `report-keys.ts`, `schedule.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/reports/schedule.test.ts` | 30 |
| `apps/server/test/unit/agency/reports/report-keys.test.ts` | 6 |
| `apps/server/test/integration/agency/report-run-repository.test.ts` | 24 |
| `apps/server/test/integration/agency/report-agent-dnc-marked.test.ts` (the agent report's DNC count: this account's entries and its campaigns', tenant-wide, never another account's campaign marks) | 3 |
| `apps/server/test/integration/agency/report-subscription-repository.test.ts` | 15 |

The report pipeline (docs/reports.md "Pipeline"): `assembler.ts` (the loop every `assemblerIntervalMs`, one run at a time, no overlapping passes: claim, the claim ceiling (`claim_generation` past `maxAttempts` fails `assembly_failed`), the kind's builder from `datasets/`, each detail source streamed as gzipped NDJSON through `uploadStream` and cut at `maxDetailRows` with the iterator's `return()` called (`streamDetailFile`), `dataset.json`, all three under one deadline (`REPORT_BUILD_TIMEOUT_MS`), an `AbortSignal` the builder, the cursor and the uploads honour, `markAssembled` then `markSent` fenced on the claim, the dispatch; `ReportSubjectUnavailableError` → `subject_unavailable` (a subscription disabled only when `probeSubscriptionSubject` agrees the subject is gone), `ReportZoneChangedError` → `subject_changed`, anything else `assembly_failed`; the first pass after start reclaims runs orphaned by a restart, and `stop()` waits at most 20 s), `dispatch.ts` (`ReportRenderDispatcher`; `buildRenderMessage`; the SQS dispatcher (`@aws-sdk/client-sqs` `SendMessage`, callback `${callbackBaseUrl}/webhooks/reports/rendered`); the inline dispatcher: the renderer package loaded by a non-literal dynamic `import()` behind the local `ReportRendererModule` type (`loadReportRenderer`, injectable), an S3-backed `ReportRendererIO`, one render at a time, a renderer that cannot load or throws becoming a failed `render_failed` callback; `checkInlineRenderer`, the boot-time load under `inline`), `apply.ts` (`applyRenderOutcome`, the ONE path every render result takes: the callback names the run and attempt, every file key is the run's own output key (`isReportOutputKey`), a rendered result carries every format, then the fenced `applyRenderResult`; `agency_reports_runs_total` and `_render_seconds` on applied), `callback-signature.ts` (`signReportCallback`, `verifyReportCallback`: hex HMAC-SHA256 over `reportSignaturePayload`, ±300 s, constant-time; during a rotation it also accepts `AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS` and says which secret matched), `tick.ts` (every `tickIntervalMs`: subscriptions → runs through `claimDue` (a period skipped while `agency_reports_enabled` is off for the account; a campaign's zone by `campaignZone`) with catch-up to the latest missed period (`dueSendAt`), the unsent and timed-out reconcile (S3 HEAD of the expected keys first), notify once (`markNotified` first; no email while the flag is off), `expireDue`, the pending gauges; per-item and per-step isolation), `pipeline.ts` (`createReportDispatcher` from config, `startReportPipeline`: the dispatcher, the assembler and the tick, started by `bootstrap/agency.ts`; `headReportObject`), `access.ts` (a person's role on an account from their active memberships; `usersWithPermissionOnAccount`, `isMemberOfAccountEver`), `run-view.ts` (`AgencyReportRun` / `AgencyReportSubscription` on the wire with names resolved, degrading to null).

Also `failure-messages.ts` (one British-English sentence per `ReportFailureCode`: the run view and the run repository's failing writes read it, never the renderer's or assembler's own text), `subscription-subject.ts` (`probeSubscriptionSubject`: the tick's check that a subscription's subject is still reportable under the builders' own rule, and the campaign's current zone), the zone lookup is `agency/zone.ts` (`postgresZoneName`, which the dataset builders resolve the run's zone with; `postgresKnowsZone`, a request's zone must exist there).

Files: `access.ts`, `apply.ts`, `assembler.ts`, `callback-signature.ts`, `dispatch.ts`, `failure-messages.ts`, `pipeline.ts`, `run-view.ts`, `subscription-subject.ts`, `tick.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/reports/assembler.test.ts` | 29 |
| `apps/server/test/unit/agency/reports/tick.test.ts` | 23 |
| `apps/server/test/unit/agency/reports/dispatch.test.ts` | 13 |
| `apps/server/test/unit/agency/reports/report-rendered-webhook.test.ts` | 18 |
| `apps/server/test/integration/api/agency-reports.test.ts` | 3 |
| `apps/server/test/integration/api/agency-reports-routes.test.ts` (the per-user rate under a burst of requests, `X-Account-Id` in upper case, re-enabling a subscription) | 6 |
| `apps/server/test/integration/api/agency-reports-e2e.test.ts` (the real pipeline from config: routes, assembler, real builders, the inline renderer, download and email; and SQS mode, the renderer as the Lambda runs it and the signed callback) | 8 |
| `apps/server/test/integration/agency/report-subscription-subject.test.ts` (`probeSubscriptionSubject` on Postgres) | 3 |
| `apps/server/test/integration/agency/report-zone.test.ts` (`postgresKnowsZone` and `postgresZoneName` against `pg_timezone_names`; legacy names in `zone-aliases.test.ts`) | 4 |
| `apps/server/test/integration/agency/report-assembler-deadline.test.ts` (the deadline over the real cursor: a stalled upload and a long statement end `assembly_failed` with the cursor's transaction ended, also with every `processID` a pooler's number (the cancel names `pg_backend_pid()`); a real builder stops at its next stage) | 6 |
| `apps/server/test/integration/agency/report-cursor-session-timeouts.test.ts` (the report cursor replaces the pool's idle-in-transaction and statement timeouts for its own transaction only, with a bound: the report deadline or `timeoutMs`, never 0, and a lower database value kept; a consumer that stalls past the bound has its transaction ended by Postgres) | 7 |

### `apps/server/src/agency/reports/datasets/`

The report dataset builders (docs/reports.md "Datasets", RP1): `index.ts` (`REPORT_DATASET_BUILDERS`, one per kind), `types.ts` (the seam with the assembler: `ReportBuildContext`, `ReportDetailSource`, `BuiltReport`, `ReportSubjectUnavailableError`, `ReportZoneChangedError`), `agent.ts` (`buildAgentReview`: the agent record and roster reads, presence, days, timeline, outcomes, follow-through, sentiment for supervisors; the `self` audience's stripped blocks and masked calls sheet), `campaign.ts` (`buildCampaignReport`: the Insights `compute*` reads verbatim and agent names; the attempts sheet shared with the account), `account.ts` (`buildAccountReport`: per-campaign Insights figures, totals summed with the rate recomputed, the roster, the rollup re-bucketed into the report's zone), `agent-presence.ts` (pure: state intervals into local days, sum-preserving rounding, the timeline), `definitions.ts` (each kind's definitions page), `shared.ts` (the window as `ReportRange` and local days, tenancy, `readAccountRoster` (the roster screen's chain), `insightsRangeFor` (the Insights routes' parser), `resolveReportZone`, labels (outcomes in the console's words, `attemptOutcomeLabel`), the shared notes (`commonNotes`), `withAgentNames` (the detail sheets' agent names, seeded with the builder's and batched per 500 rows), `maskPhone` (RP7), `roundPreservingSum`). Their own SQL is `db/repositories/agency/report-dataset-reads.ts` (from the barrel: the agent's intervals, attempt days, outcomes, callback classes, Do Not Call marks, soft-phone calls, sentiment, the account's covered campaigns, the detail statements, and `reportCursorRows`, the server-side cursor every detail source streams through and releases in `finally`).

Files: `account.ts`, `agent-presence.ts`, `agent.ts`, `campaign.ts`, `definitions.ts`, `index.ts`, `shared.ts`, `types.ts`; `db/repositories/agency/report-dataset-reads.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/report-datasets.test.ts` | 28 |
| `apps/server/test/integration/api/report-datasets-oracle.test.ts` | 27 |
| `apps/server/test/integration/load/report-datasets-scale.test.ts` | 1 (opt-in, `REPORT_DATASETS_SCALE=1`) |

### `apps/server/src/agency/campaign-templates/`

Campaign templates on the server (`docs/campaign-templates.md`, CT1–CT23), behind `agency_campaign_templates_enabled`. `resolve-effective.ts` (the default chain, `resolveTemplateChain` and `followedTemplate`; the account's capabilities and flags, `templateCapabilities`; `fillTemplateSections` and `effectiveOfChain`, the domain's `resolveTemplateSections` with the server's notes on numbers, carrier and summary profile (a malformed stored profile id is unavailable, D9); the one function behind the effective read, the create, apply and the soft phone, `softphoneTemplateOutcomes`), `create-fill.ts` (a create filled in from a template, CT8, CT18: `fillCreateFromTemplate`, omitted sections from the template, a sent section's absent fields built-in (`filledCreateBody`); `withoutTemplateKeys`, a client's `template_id` and `template_source` taken out), `template-source.ts` (CT9's record: `templateSourceFor` against the versions it names, the notes kept; `templateSourceRecompute` for a settings PATCH that names a section field (`patchNamesSectionField`), best effort, pure under the row lock, D1; `templateSourceApplied` for an apply, in the PATCH's own transaction, and `templateApplyRefsOf`, the `x-mgkvc-template-apply` header read back, D5; `templateSourceIssue`, the record's shape check). Its neighbours: `agency/campaign-stored-values.ts` (`storedSettingValues` and `trimCallerIds`: the values a campaign write normalises as it stores them, one definition for the internal create and PATCH, a retry's overrides and the templates, CT19); `agency/softphone/untagged-outcomes.ts` (CT11, CT21: the outcomes untagged soft-phone calls are saved against, the soft phone's own list else the default chain's read live at each call, passed through the soft phone's catalog rules; `untaggedCatalog`, `untaggedOutcomesTemplate` and `followedOutcomesTemplate`, read by the bootstrap, the settlement and the settings answer, so they cannot disagree); `utils/name-key.ts` (`nameKey`: the "already taken" rule of account names, AA2, and template names, CT13). The SQL is `db/repositories/agency/campaign-template.repository.ts` (`AgencyCampaignTemplateRepository`, 0067 and 0068: each write in one transaction under a transaction advisory lock on the scope, then the row `FOR UPDATE` and its based-on `FOR SHARE`; the version row with every save and `expected_version` (CT6); names by `nameKey` under the lock (CT13); one default per scope; archive refused while live account templates of accounts not marked `deleted` follow it (CT14, L17); at most `AGENCY_CAMPAIGN_TEMPLATE_LIVE_MAX` live templates per scope; the list with the archive predicate written out, so the planner proves the partial index, D8; the history a page at a time with each version's section keys from SQL, D4; a write's `changed` flag, so a write sent twice is audited once). The routes are `api/routes/proxy-agency-campaign-templates.routes.ts` (the twelve `/proxy/agency/campaign-templates*` routes; the session, tenant context and `Cache-Control: no-store` hooks) with `proxy-agency-campaign-templates/`: `read.ts` (the list, one template, the versions page and one version, `effective`, which needs `X-Account-Id`), `write.ts` (create, replace, default, archive, restore, CT3–CT6, CT10, CT13, CT14), `apply.ts` (CT16: drafts of the request's account through the campaign PATCH path, `numbers` refused up front when the template sets none (D2), one transaction per campaign with its record, a throw a `campaign_rejected` result, the audit row always written (D5)), `shared.ts` (`templateGuards`: RBAC then the flag, before any body is read; `organisationWriteRefused`, CT3; the wire shapes; `auditTemplate`) and `validate.ts` (the zod bodies and queries; each section checked as a campaign create checks it, CT4, `null` only on a nullable field and the size cap, CT19; the account's own checks, the summary profile and the carrier). Their helpers: `api/routes/helpers/campaign-patch.ts` (`patchCampaignConfig`, the campaign settings PATCH as one function that answers, shared by `PATCH /proxy/agency/campaigns/:id` and apply, its `templateApply` passed to `callCore`), `helpers/campaign-template-refusal.ts` (`sendTemplateRefusal` and `CAMPAIGN_TEMPLATE_MESSAGES`, the template refusal body, also sent by the campaign create when its `template_id` cannot be used) and `helpers/tenant-wide-seat.ts` (`tenantWideSeatRefused`, AA1's organisation-wide seat check, shared with `POST /accounts`).

Files: `create-fill.ts`, `resolve-effective.ts`, `template-source.ts`; `agency/campaign-stored-values.ts`, `agency/softphone/untagged-outcomes.ts`, `utils/name-key.ts`; `db/repositories/agency/campaign-template.repository.ts`; `api/routes/proxy-agency-campaign-templates.routes.ts`, `api/routes/proxy-agency-campaign-templates/apply.ts`, `api/routes/proxy-agency-campaign-templates/read.ts`, `api/routes/proxy-agency-campaign-templates/shared.ts`, `api/routes/proxy-agency-campaign-templates/validate.ts`, `api/routes/proxy-agency-campaign-templates/write.ts`, `api/routes/helpers/campaign-patch.ts`, `api/routes/helpers/campaign-template-refusal.ts`, `api/routes/helpers/tenant-wide-seat.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/campaign-templates-server.test.ts` (`filledCreateBody`, CT8: an omitted section whole, a sent one kept with its absent fields built-in, never mutated; `withoutTemplateKeys`; `templateSourceIssue`; the routes' body checks, CT4; `applyPatchBody`; `templateSourceFor`, CT9 as amended; the apply header round-tripped and which PATCH bodies name a section field, D1, D5) | 21 |
| `apps/server/test/unit/agency/campaign-templates-runtime-reach.test.ts` (CT1, held structurally: only the template modules, each listed with why, name the template tables, the template repository or a template module, comments and type-only imports aside; each entry must still name something) | ~1 |
| `apps/server/test/integration/agency/campaign-template-repository.test.ts` (versions and the stale save, CT6, under a race too; the history a page at a time with section keys only and the live cap, D4; names, CT13, two creates at once; one default per scope; based-on and archive, CT10, CT14, a follower in an account marked `deleted` not counted (L17), archive and a create naming it serialised; tenant and account scope; the list's order; the campaign side: `template_source` stored, the column defaults pinned to the DEFAULTs, the built-in settings) | ~24 |
| `apps/server/test/integration/agency/campaign-template-list-index.test.ts` (the repository's own list statement planned on 0067's live index and 0068's archived index, D8) | ~1 |
| `apps/server/test/integration/api/campaign-templates-routes.test.ts` (the flag off, CT17; who may read and write, CT3: the RBAC 403, the `tenant_admin` floor on an organisation-wide seat, `tenant_wide_membership_required`, the uniform 404; checked as a campaign, CT4, and the scope, CT5; a malformed profile id, D9; CTS4, CTS5, CTS6, CTS9 and the size cap alone, CT19; versions, the stale save and the history's pages, D4; names; the live cap, D4; defaults; archive and restore, CT14, audited once, CTS12; `effective` and its notes; the audit rows) | ~37 |
| `apps/server/test/integration/api/campaign-templates-create.test.ts` (the flag off, CT17; filled in from a template, CT8, CT9: `template_id` null, absent or named, the sent section won whole, the create's checks on the filled-in body, a client's record never stored; CT1 against edits, archive, the run-time reads and a later create, and a campaign PATCH leaving its template unchanged (L14); CT7; the record through PATCHes, best effort and pure under the lock, D1; overrides without contact assignment, CTS1; hours without a time zone, D6; `break_reasons` on a create) | ~24 |
| `apps/server/test/integration/api/campaign-templates-apply.test.ts` (CT16: the chosen sections through the PATCH path with the record, the record re-labelled against the template applied, the audit under the request's account (CTS7), refusals per campaign, the PATCH path's own refusal, one transaction for settings and record and a throw as its own result with the audit row written (D5), numbers refused up front (D2), overrides without contact assignment (CT20), a stale version or an archived template refused before any campaign, who, the body and a duplicate in two cases (CTS13)) | ~11 |
| `apps/server/test/integration/api/campaign-templates-softphone.test.ts` (CT11, CT21: the account's default, the organisation's read live, none, the soft phone's own list winning while `outcomes_template` still says what Follow gives, the followed catalog the soft phone would accept (CTS8), the flag off, a save answered and audited when the read after it fails (D3), a tagged call unchanged) | ~8 |

### `apps/server/src/agency/coaching/`

Talking style coaching's server side (docs/talking-style.md §5–§8, §10.5, §10.6, §10.9; D1: the supervisor's side only). `validate.ts`: the request rules in the contract's order (`coachingAgentIds`: exactly two distinct UUIDs; `checkCoachingResult`: `coachingResultProblem`, then Compare's `resolveCompareMetric` against the campaign's current catalog; `checkCoachingWindow`: Compare's `checkReportWindow` with the coaching codes; `checkFeedback`, `checkFocus`, `checkNote`, `checkReviewOn`, `checkEvidenceShape` for "Not right?" and plans), the schemas (the generic 400) and the English fallback copy per code. `assemble.ts`: pure, `planCoaching` from the snapshot for the two picked agents: the result through Compare's own `metricCounts`, `impossibleFigure`, `compareValue` and `compareCohortMetric`, the standing (`styleStanding`) and the verdict (`styleVerdict`, the mix bands from the attempts), every facet's figure (`facetFigure`, `facetValue` with `styleFacetStatus` and `styleCoverageApart`), the cohort's bands (`cohortFacet`), the links (`styleLink` over the arms summed by talk-length band and by agent), `styleFindings`, `stylePointers`, and who is `ahead` on each facet (Compare's `judgeRateAgainstRest`) for the contrast's fallback. `evidence.ts`: pure, the candidate requests per pointer, one call per local day, the measured facets' moment (the turn the longest stretch starts at), the excerpt (the cited turn and one either side), the outcome's label. `read.ts`: `CoachingReads`, on `agency/budgeted-read.ts` with Compare's statement budget and Compare's ONE limiter (`compareFamilyLimiter`, counted together, TS31): the snapshot in one read-only REPEATABLE READ transaction under 3 s (the roster's `rosterAttemptTotals`, Compare's promises without inbound or its rollup codes, the style aggregate, the links' arms after the band and the stretch median, the coverage, the mix, the tenant's "Not right?" counts for `demotedFacets`), cached 30 s by `coachingSnapshotKey` (never the two agents); the evidence step (one candidate statement, then the chosen transcripts by primary key) cached on the snapshot and the pair; the options' cohort, a plan's weeks and recent calls, the settings' counts, each under a slot; `coaching_busy`, `coaching_timed_out`, a client gone cancels; metrics `agency_coaching_read_seconds`, `agency_coaching_reads_refused_total`. `plans.ts`: pure, a plan's record from the server's own read (`planRecord`: the baseline with the talk-share band kept beside it, what was shown), the wire (`planToWire`), the weeks and their progress codes (`planWeeks`, `progressCode`), a recent call's ticks (`planCall`). `call-style.ts`: a stored row on the wire (`AgencyCallStyle`). `call-detail-style.ts`: `style` on the attempt and soft-phone call detail reads (absent with the flag off or on a failed read). Its SQL is `db/repositories/agency/call-style.repository.ts` (`AgencyCallStyleRepository`: the subject of a leg, the enqueue's decisions with the spread cap's count and insert under a per-tenant advisory lock, the runner's reading moving only a `queued` row, a place given back, the call page's row, feedback and its demotion counts), `db/repositories/agency/coaching-reads.ts` (`AgencyCoachingReadRepository`: the style aggregate, the links' arms per agent and talk band, the coverage on both partial indexes, the mix, a plan's weeks and conversions, recent calls, the evidence candidates, the transcripts, the settings' campaigns, a plan's evidence kinds) and `db/repositories/agency/coaching-plan.repository.ts` (`AgencyCoachingPlanRepository`: one active plan per agent and campaign by 0091's unique index, `exists` with the winner; only an active plan changes). The routes are `api/routes/proxy-agency-coaching.routes.ts` with `proxy-agency-coaching/read.ts` (query, options), `calls.ts` (a call's style, feedback), `plans.ts`, `settings.ts` and `shared.ts` (deps, `coachingGuards`: RBAC then the flag, 503 on an unreadable flag store; the campaign and window resolvers; refusals through `sendRefusal` with `Retry-After` on `coaching_busy` and the reviewed 503).

Files: `assemble.ts`, `call-detail-style.ts`, `call-style.ts`, `evidence.ts`, `plans.ts`, `read.ts`, `validate.ts`; `db/repositories/agency/call-style.repository.ts`, `db/repositories/agency/coaching-plan.repository.ts`, `db/repositories/agency/coaching-reads.ts`; `api/routes/proxy-agency-coaching.routes.ts`, `api/routes/proxy-agency-coaching/calls.ts`, `api/routes/proxy-agency-coaching/plans.ts`, `api/routes/proxy-agency-coaching/read.ts`, `api/routes/proxy-agency-coaching/settings.ts`, `api/routes/proxy-agency-coaching/shared.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/coaching/coaching-coverage.test.ts` (TS15 through `planCoaching`: the analysed share is of eligible conversations, so calls under 30 s never make two agents `coverage_apart`; mutation-checked) | — |
| `apps/server/test/unit/agency/coaching/coaching-rules.test.ts` (the agents, the result, feedback, a plan's focus, aims, note, review date and evidence; the demotion's line and a recorded demotion kept; the snapshot's key never the agents; one evidence call per local day, the excerpt, the measured facets' moment; a week's progress codes; `style` on the call detail reads absent when off or failing) | — |
| `apps/server/test/integration/api/coaching.test.ts` (the oracle through the real app: eight agents over three days, every figure equal to the seed (conversion without the inbound promise, coverage by status, facets, the band, the link, the verdict, the pointer, its evidence one per day with excerpts read now and a contrast); success and an outcome set equal to `POST /compare/query`'s dialler figure plus each agent's soft-phone conversations (a seeded soft-phone success, D7) and exactly Compare's with none, promises one promise and one conversation under it (the inbound call); "How alike"'s soft-phone share; the longest-stretch arms at the cohort's median with non-member agents' readings beside it; the account's `analyze_calls` off: excerpts null and `excerpts_available` false, `style` absent on the attempt and soft-phone details, the reading and its feedback 404; every refusal in order; another account; the agent role; a call's style, "Not right?" one per supervisor and audited, `style` on the attempt's call detail, the transcript gone and the figures kept; options (the campaign's first scored call) and settings (the cap's clock, the tenant's count and this account's, another account's none); plans from the server's own read, one active under concurrent creates, the evidence's kind and `attempt_id` from the store, evidence only the agent's own scored calls or a shown contrast call, progress, completion, audits; the flag off 403 on every route and the old rows found when it is on again; analysis off 409; Compare's and Coaching's reads counted together (429 `coaching_busy`), 503 past the budget; a queued row whose analysis completed counted unreadable; thirty answers demote a facet and it stays demoted with the answers gone; mutation-checked) | — |
| `apps/server/test/integration/agency/talking-style-store.test.ts` (the spread cap under 40 concurrent enqueues, the allowance at 9:00 AM, only calls taken since local midnight counted, one clock per tenant for campaigns in two zones (and Settings' count on it), a duplicate decision kept and reported as not written, a second finalisation through the real gate counting no status and no cap reached (mutation-checked), a place given back; the reading moving only a `queued` row; feedback one per supervisor and the demotion count; one active plan under concurrent creates, only an active plan changes; the aggregate, links, coverage, weeks, evidence, the cap's count, Settings' count and the campaign's first scored call planned on the style table's indexes; mutation-checked) | — |
| `apps/server/test/integration/maintenance/agency-retention-purge.test.ts` (with talking style: a reading with its call, plans the window after they closed or their review date, the readings step's delete and count planned on `idx_agency_call_style_started`; mutation-checked) | — |
| `packages/db/test/integration/db/talking-style-migrations.test.ts` (`0090`–`0092`: columns, every CHECK both ways, the indexes and their plans (the purge's `idx_agency_call_style_started` included), one active plan under concurrent creates, the cascades, the demotions table outliving the answers, down then up) | — |
| `packages/db/test/integration/db/call-style-erasure-migration.test.ts` (`0093`: Up and Down at a 2 s lock timeout; an erasure deletes the reading and its answers and takes the call out of plans' evidence, in its own transaction; nothing else fires it; another tenant's plan untouched; down then up; mutation-checked) | — |

### `apps/server/src/agency/integrations/`

The MagickVoice integration's automation rules, run log and outbox (`docs/integrations.md` §6–§9, MV20–MV55; the port itself, `integration-transport.ts`, and its transports are the MagickVoice link's). `automation-rules-schema.ts` (the rules' shape as zod over the contract's lists and limits, keyed by the campaign's field paths, `automationRulesShapeIssues`; called by `validateAutomationRules` in `campaign-config.ts`, which adds the codes against the effective outcome list and refuses an outcome-list edit that orphans a rule's codes, MV29, shared with the public layer's `agency-campaign-config.ts` and the template checks), `action-run-enqueue.ts` (`enqueueRunsForAttempt`, `enqueueRunsForTransition`: the campaign's rules judged by the domain's `ruleFires`, each firing rule rendered by `renderRuleAction` and inserted `ON CONFLICT DO NOTHING`, a miss writing nothing and an unrenderable firing `skipped`, MV30, MV31; on the caller's transaction with `client`; each pending call run judged by the safety checks first, MV49), `outcome-hook.ts` (the save sites' hook, MV42–MV47: `readAutomationGate`, the flag failing open, and `enqueueOutcomeRuns`, the enqueue behind a savepoint on the site's transaction), `transition-hook.ts` (the campaign triggers' hook, MV130–MV135: `campaignTransitionHook`, registered at boot in `campaign.repository.ts`'s slot (`setCampaignTransitionHook`, `bootstrap/agency.ts`), its gate `transitionGateFor` and `enqueueTransitionRuns`, the enqueue behind a savepoint on the status change's transaction, keyed on the row's instant, with the pause's reason; asked by `moveStatus`, behind its one read of the campaign's rules), `gate.ts` (`automationsEnabled`, the one flag read the worker and the hook share), `action-run-safety.ts` (`judgeActionRun`, MV49–MV55: the campaign stopped, a suppress outcome, DNC, the per-contact cap, quiet hours and the pace, one definition for the enqueue and the send; the limits from the agency block's `automations` keys), `action-run-send-safety.ts` (`createActionRunSendSafety`, the worker's `safety`: the run's facts read just before the send, judged), `action-run-backoff.ts` (MV37, MV38: `ACTION_RUN_MAX_TRIES`, the delays, `retryDelayMs` with its jitter, `Retry-After` and the worker's `maxTries`, `classifySendError`, final or retryable as the SDK marks the code), `action-run-worker.ts` (`ActionRunWorker`, MV36, MV39, MV41: one pass at a time, the claim, the tenant's gate, the account's key or why there is none, the safety checks (skipped, cancelled, deferred with the try given back, or the DNC list unreadable retried), the payload sent as a message (`messageRequestOf`, `sendMessage`), or a `run_automation` run's started (`runAutomation`, MV117), under the run's idempotency key, the answer kept on the run (MV69, MV70), each write fenced on the claim's `tries`; started by `bootstrap/agency.ts`'s `startAutomationWorker` in the primary once `configureAutomationWorker` has its injections), `action-run-status.ts` (pure, MV70–MV73: a message's status as the run's, `message_<code>`, `movesForward`, `nextCheckAt` and the 48-hour ceiling), `action-run-status-check.ts` (`ActionRunStatusCheck`, MV74: the bounded, backed-off poll of `getMessage`, started beside the worker; from A2 a fallback under the events, MV126: the thinned schedule while events flow, `nextLookAt` with its bound of seven looks and the 48-hour hard stop, and a started automation's look through `getAutomationRun`, MV127), `integration-event-sweep.ts` (`IntegrationEventSweep`, MV120–MV124: each live link's MagickVoice events read with `listEvents` after its cursor, page by page, each applied by the receiver's `applyLinkEvent`, the cursor moved only past a page whose events were all applied, fenced on the pass's claim; a cursor MagickVoice no longer has dropped and counted; started beside the worker), `integration-catalog.ts` (`IntegrationCatalog`, MV77–MV80: the rule editor's live reads of the linked account, a minute's bounded cache, the refusals; MV140–MV143: the automations and one by id, `toWireAutomation`, `sampleVariableKeys`). The rendering's values are the domain's leaf `automation-values.ts` (MV64). The SQL is `db/repositories/agency/action-run.repository.ts` (`ActionRunRepository`, 0080: the insert, the MATERIALIZED SKIP LOCKED claim over due runs and lapsed leases, the fenced writes, the enqueue's reads of an attempt's facts and a campaign's rules; the safety checks' reads: the cap's count and the pace's recent sends (0082), a run's send facts, `defer` and `markSkipped`; MV98's limit on an unclear send after a Stop, in `renewLease` and the worker's sweep `cancelUnclearAfterStop` on 0085's index; the Stop's cancel is the leaf `action-run-cancel-sql.ts`, shared with `campaign.repository.ts`'s status changes (`moveStatus`), MV48).

Reading the run log (docs/integrations.md §7 "Reading the run log", MV56–MV63): `automation-run-log.ts` (pure: the query's filters and refusals, `parseAutomationRunsQuery`; the wire row built field by field, `toAutomationRunRow`, the contact named by the card rule, never the payload, the rule's conditions or variables, or the idempotency key), over `db/repositories/agency/action-run-log.repository.ts` (`actionRunLogStatement`: one keyset newest first, the page cut on the campaign's index or, for one call, on 0081's, then joined to its call and contact; payload and rule never selected whole), served by `api/routes/proxy-agency-automation-runs.routes.ts`.

Automations that say what they do (docs/integrations.md §14, MV160–MV175, MV184): `automation-summary.ts` (pure: what an automation does, line by line, what is wrong with it, what it needs, and where a rule no longer fits it; `summarizeAutomation`, `checkRule`), `automation-channel-words.ts` (the words per channel and per detail, and a MagickVoice name cut to one line), served by `integration-catalog.ts` (`refresh`, `checkRules`); `automation-run-line.ts` (pure: a started automation's steps as they are kept, and the run log's one line on them); `db/repositories/agency/automation-turn-sql.ts` (a contact's turn taken and given back, MV162, MV163, shared with the run log's purge); `automation-steps-sql.ts` beside it (what a run's kept steps say in SQL: that it did nothing, what it came to and the Status filter value it is listed under, MV163, MV184); the wait's looks and the one later look in `action-run-status.ts` and `action-run-status-check.ts` (MV170), and the early look at an automation known to wait (`hasWait` and `learnWait` in `integration-catalog.ts`, MV172).

Files: `automation-summary.ts`, `automation-channel-words.ts`, `automation-run-line.ts`, `automation-rules-schema.ts`, `action-run-enqueue.ts`, `action-run-backoff.ts`, `action-run-worker.ts`, `action-run-status.ts`, `action-run-status-check.ts`, `integration-event-sweep.ts`, `integration-catalog.ts`, `outcome-hook.ts`, `transition-hook.ts`, `gate.ts`, `action-run-safety.ts`, `action-run-send-safety.ts`, `automation-run-log.ts`; `packages/domain/src/automation-values.ts`; `db/repositories/agency/action-run.repository.ts`, `db/repositories/agency/action-run-cancel-sql.ts`, `db/repositories/agency/action-run-log.repository.ts`; `api/routes/proxy-agency-automation-runs.routes.ts`

The files the automation rules (MV20–MV39, 2026-11-28) added are counted statically and marked `~` (an `it.each` table counts as one, so a file with one undercounts); the printed counts are in the PR.

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/integrations/automation-rules-validation.test.ts` (the contract and the server agree on `no_disposition` and the triggers; the model's shape, each refusal keyed by its path, call types `campaign` only (MV21), what a campaign trigger may hold (MV26, MV27), the list's limit and unique ids; the codes against the outcome list in both validators, the orphaning catalog edit refused keyed on the rule, a disabled rule too (MV29)) | ~13 |
| `apps/server/test/unit/agency/integrations/action-run-worker.test.ts` (the backoff schedule, its jitter and `Retry-After` (MV37); what is final by the status (MV38); one run: sent under its key, a 4xx final, 5xx / 429 / network / timeout retried, the last try failed, re-claimed past the last try, the gate cancelling, no link failed at once, a failed link or an unreadable key retried then failed with its own reason and a retried run sent once the link is back (MV41), the fence, a pass that never throws, a metric that throws costing no run (MV36), one pass at a time; the bootstrap's start without and with its injections) | ~28 |
| `apps/server/test/integration/agency/action-runs.test.ts` (real Postgres: the enqueue rendered from the call, contact and agent; misses write nothing, unrenderable firings skipped (MV30); `no_disposition` and an unanswered call; the de-dup keys under concurrent enqueues of a call and of a transition (MV31); the caller's transaction; the claim's SKIP LOCKED under two claimers, one holding its claim open; disjoint concurrent claims within their batches; only due runs and lapsed leases; the lease's re-claim and the fence; the batch bound on the re-running plan; the worker end to end: a 5xx retried then sent under one key, a 4xx final, every try used, the gate and the key, a link whose re-check failed holding its run back until it is re-checked to connected, on the real link service (MV41)) | ~17 |
| `apps/server/test/integration/api/automation-runs-routes.test.ts` (the run log through the real app: the gates, tenant and account isolation, paging and ties, every filter and refusal, each row's fields, the number as the Call log shows a supervisor, no payload variable, condition, variable map or idempotency key, the plans on the campaign index and 0081; mutation-checked) | — |
| `apps/server/test/unit/agency/integrations/automation-run-log.test.ts` (the query's filters and refusals; the row field by field) | — |
| `apps/server/test/unit/agency/integrations/action-run-status.test.ts` (MV70–MV74: the status mapping, never backwards, the schedule and ceiling, the status check over doubles) | — |
| `apps/server/test/unit/agency/integrations/automation-summary.test.ts` (an automation's lines, waits and branches; each problem code's words and which messages stop; an older MagickVoice and an unknown code; the inputs; a rule that no longer fits its automation; MV166–MV168; mutation-checked) | — |
| `apps/server/test/unit/agency/integrations/automation-run-line.test.ts` (every line of what a started automation did, MV169; mutation-checked) | — |
| `apps/server/test/integration/agency/automation-turns.test.ts` (real Postgres: once per contact and once in some hours, two calls ending together, a turn given back and kept, the purge, an erased contact; MV162, MV163; mutation-checked) | — |
| `packages/db/test/integration/db/action-runs-call-finished-migration.test.ts`, `automation-turns-migration.test.ts`, `action-runs-steps-migration.test.ts` (`0123`–`0127`: CHECKs, keys, index, the lock timeout, down then up) | — |
| `apps/server/test/integration/agency/action-run-sends.test.ts` (real Postgres through the fake: the send under the run's key, its answer kept, a 422 final, a 5xx and a 402 retried under the same key, `run_automation` skipped; the status check's moves, its SQL guard, fence, ceiling and per-account bound; MV68–MV76) | — |
| `apps/server/test/unit/agency/integrations/integration-catalog.test.ts` and `apps/server/test/integration/api/integration-catalog-routes.test.ts` (the rule editor's reads: bounds, cache, refusals; the routes' gates, shapes, isolation; MV77–MV80) | — |
| `apps/server/test/integration/api/integration-automations-routes.test.ts` (the automation picker's routes: gates, shapes, refusals, cache, isolation; MV140–MV143) | — |
| `packages/domain/test/unit/agency/automation-values.test.ts` (the house-style values, MV64) | — |
| `packages/db/test/integration/db/action-run-sends-migration.test.ts` (`0083`: columns, CHECKs, the due index and its plan, down then up) | — |
| `packages/db/test/integration/db/action-runs-attempt-index-migration.test.ts` (`0081`: the definition, the invalid-index refusal, down then up) | — |
| `apps/server/test/unit/agency/integrations/action-run-safety.test.ts` (`judgeActionRun` over doubles: the order of the checks, each stage's verdict, the lines, the pace's next slot, a campaign trigger meeting the pace only; MV49–MV55) | — |
| `apps/server/test/integration/agency/action-run-safety.test.ts` (real Postgres, each check at the enqueue and before the send: DNC listed and unreadable, a suppress outcome, quiet hours in the contact's zone and not a try, the cap across calls and within one enqueue, configurable, its window; the pace at the send only; the campaign stopped; mutation-checked) | — |
| `apps/server/test/integration/agency/automation-hooks.test.ts` (real Postgres: the reaper's close and the unanswered settle enqueuing on their transactions with the flag on and not off, a redial's own end firing nothing, the savepoint, the flag failing open; Stop cancelling the waiting runs and nothing else, pause and a refused transition none; MV44–MV48; mutation-checked) | — |
| `apps/server/test/integration/agency/automation-transition-hooks.test.ts` (real Postgres: every pause (a supervisor's, the guardrail's, the carrier account's), the leader's `stopped` and `completed` enqueuing once on the status change's transaction, keyed on the row's instant, the pause's reason rendered; a refused change none; a retried one a duplicate; pause → resume → pause two runs; the Stop press none; a stopped campaign's own run left by the cancel and clear at the send; the gate with no rule (no flag read), the flag off, failing open, the savepoint, a COMMIT failure; MV130–MV135; mutation-checked) | — |
| `apps/server/test/unit/agency/integrations/transition-hook.test.ts` (the enqueue half over doubles: a row with no instant writes nothing and is counted on its site, the pause's reason passed; MV131) | — |
| `apps/server/test/unit/agency/integrations/transition-hook-slot.test.ts` (the repository's hook slot: a gate that throws never refuses the change, a failed rules read handed to the gate, a gate's no and a status that fires nothing leave one statement, an unset slot reads nothing; MV130 amended; mutation-checked) | — |
| `apps/server/test/integration/api/automation-hooks-routes.test.ts` (through the real app: the agent's outcome, a suppress outcome, a supervisor on behalf, an outcome with a DNC mark judged after the mark, a mark alone, an enqueue that throws keeping the outcome; MV42, MV43, MV47; mutation-checked) | — |
| `apps/server/test/integration/api/agency-campaign-automation-rules.test.ts` (through the real app: create and serve, each refusal naming its field and writing nothing; the outcome-list PATCH that orphans a rule's code refused and nothing written, the rules' PATCH audited by name; a retry inheriting the rules (MV33); the template round trip: an account template's rules in the effective config and the create, a template's own codes checked, an organisation template refused, rules the filled-in outcomes cannot fire left out with the note (MV34, MV35)) | ~10 |

### `apps/server/src/agency/compare/`

Compare agents' server side (docs/compare-agents.md §7, §8, CP1–CP18). `validate.ts`: the request rules in the contract's order (`checkCompareMetrics`: agents, metrics, then each ref through `resolveCompareMetrics` against the campaign's current catalog; `checkCompareWindow`: `checkReportWindow` with Compare's codes (every Reports tab's one check, Team performance's too: the zone (`isRequestZone`, then the name Postgres found for it), then the reports' window rule); `checkCompareView`: a saved view's name, lens, refs, trend and default), the body schemas (the generic 400) and the English fallback copy per code. `assemble.ts`: pure, each metric's numerator and denominator from the cohort's sources (`metricCounts`, the table in its header), `metricSources` (which sources a metric needs), the day split (`daySplitOf`), the trend (`trendOf`: a day counts when the agent was online on the campaign or the count is not zero), and `assembleCompareResponse` through the domain's `compareValue` (with `withheld`; `counts_disagree` set here), `compareCohortMetric` and `compareFindings`. `read.ts`: `CompareReads`, one per route registration, on `agency/budgeted-read.ts` with Compare's limits and budget (`COMPARE_STATEMENT_BUDGET`, which Team performance shares): the read in one read-only REPEATABLE READ snapshot under a 3 s budget through `withCancellableRead` (`packages/db`: `statement_timeout` set to what is left of it less a margin, lowered again before a later statement, `max_parallel_workers_per_gather` 1, the backend's own pid for a cancel; 57014 → `compare_timed_out`; the cancel on a connection of its own by that pid when the client goes away or the deadline passes), `TenantReadLimiter` (`COMPARE_TENANT_CONCURRENT_READS` per tenant and a share of the pool per process, non-blocking, `compare_busy`), a query snapshot shared by requests with its key (`SharedReads`), the 30 s `TtlCache` of snapshots keyed by what the SQL reads (`compareSnapshotKey`: the sources, the trend, and the picks only when their occupancy is read for them alone), each request answered from the snapshot for its own picks and metrics (`compareAnswer`), the cohort (`cohortMembers`: the roster's `rosterAttemptTotals` scoped to the campaign, membership-filtered with departed agents kept by `cohortMembership`, which Team performance uses too), the sources the metrics need, and the options' cohort list; metrics `agency_compare_read_seconds`, `agency_compare_reads_refused_total`. Its SQL is `db/repositories/agency/compare-reads.ts` (`AgencyCompareReadRepository`: one statement per source for the whole cohort: rollup codes and their days, promises on the three call tables and their days, IN4 call-back classes, breaks over their limit on 0066's index, the local days each agent's campaign sessions were online, from their offline boundaries on 0065's index (`OFFLINE_BOUNDARY_EVENT_SQL`); each exported as `COMPARE_*_SQL` from that file) and the roster's own two statements, which take the read's client (`agent-roster-stats.ts`; `rosterAttemptTotals` also counts the measured wrap-ups). The saved views are `db/repositories/agency/compare-view.repository.ts` (`AgencyCompareViewRepository`, 0064: the per-owner limit and the one-default switch, each in one transaction under an advisory lock; owner-only update and delete; an edit that does not send the default keeps the row's value as read under its lock). The routes are `api/routes/proxy-agency-compare.routes.ts` with `proxy-agency-compare/read.ts` (query, options: the default view read after the cohort's snapshot), `views.ts` and `shared.ts` (deps, `compareGuards`: RBAC then the flag as each route's preHandlers, the campaign probe, refusals through `sendRefusal` with `Retry-After` on `compare_busy` and the reviewed 503, the view's wire shape).

Files: `assemble.ts`, `read.ts`, `validate.ts`; `db/repositories/agency/compare-reads.ts`, `db/repositories/agency/compare-view.repository.ts`; `api/routes/proxy-agency-compare.routes.ts`, `api/routes/proxy-agency-compare/read.ts`, `api/routes/proxy-agency-compare/shared.ts`, `api/routes/proxy-agency-compare/views.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/compare/compare-validate.test.ts` (the body schema, the refusal order, each `compare_metric_invalid` cause, the zone and window, a view's content with and without a campaign, the fallback copy) | 37 |
| `apps/server/test/unit/agency/compare/compare-assemble.test.ts` (each built-in's and an outcome set's two counts, a missing source an error, the day split's rounding, the trend's nulls and median (a day with a count and no session counts), the response around them) | 27 |
| `apps/server/test/unit/agency/compare/compare-read-guards.test.ts` (the per-tenant limiter, the snapshot's key: what is read, never the picks' or metrics' order; the picks only without calls per hour; mutation-checked) | 6 |
| `apps/server/test/unit/agency/compare/compare-read-cache.test.ts` (the snapshot cache: a pick change with calls per hour on screen, a reorder of picks or metrics, another metric of the same sources send no SQL and take no slot, each answered for its own picks and metrics; a pick outside the cached cohort refused from it; a new source or a new pick without calls per hour a new snapshot; mutation-checked) | 3 |
| `apps/server/test/unit/agency/compare/compare-read-cancel.test.ts` (on a fake connection: the whole-read deadline, the budgeted `statement_timeout` and its lowering, the server's timeout winning with the connection reused, the cancel by `pg_backend_pid()` never `processID`, sent and awaited before the connection is given up, also when the statement ends first, a cancelled connection destroyed, the abandon after the grace, a cancel not sent holding the slot until the statement's own bound, a throwing cancel, the slot held until the statement ends, a shared read's joiner and last waiter, the process-wide limit, an already-gone socket; mutation-checked) | 18 |
| `apps/server/test/unit/agency/compare/compare-read-zone.test.ts` (the day statements get Postgres's name for a legacy zone, the answer the request's; repository stubbed; mutation-checked) | 2 |
| `apps/server/test/unit/api/routes/proxy-agency-compare.routes.test.ts` (the options route reads the default view only after the cohort's snapshot; a zone looked up in Postgres only after the cheap rules; `compare_busy` and `compare_timed_out` byte for byte, `Retry-After` on the first, the error mask's opt-out on the second only; a PATCH that does not send the default asks to keep the row's; mutation-checked) | 8 |
| `apps/server/test/unit/agency/zone-aliases.test.ts` (legacy zone names a browser reports, resolved to their current name when Postgres lacks them, with the lookup injected: the shared helper, the report builders' zone; `isRequestZone`'s cheap rules; the table itself is the domain's) | 5 |
| `apps/server/test/integration/api/compare-agents.test.ts` (the oracle through the real app: eight agents over three days, every figure equal to the seed and to `GET /agents/stats?campaign_id=` where both serve it, outcome sets, promises on three call types, call-backs, breaks, `withheld` on a figure under the floor, trend nulls on a day off and on another campaign's day, findings for seeded gaps and none for the thin agent beyond `too_few_calls`, every refusal, the agent role, the flag, another tenant and another account, 429 under a held lock, 503 past the timeout with the connection reused, a dropped client's cancel by its backend's pid with `processID` a pooler's number, a promise on a day with no session, the cache (a pick change with calls per hour on screen answered from the cached snapshot), saved views; mutation-checked) | 27 |
| `apps/server/test/integration/agency/compare-view-repository.test.ts` (owner-only edit and delete in the repository, the default switch also under concurrent creates, the per-owner limit under concurrent creates, the list's order and scope, a rename keeping another supervisor's new default; mutation-checked) | 9 |
| `apps/server/test/integration/agency/compare-offline-index.test.ts` (the trend days' statement, with `OFFLINE_BOUNDARY_EVENT_SQL`, planned on 0065's index; mutation-checked) | 1 |
| `apps/server/test/integration/agency/compare-break-overrun-index.test.ts` (`COMPARE_BREAK_OVERRUNS_SQL` planned on 0066's index; mutation-checked) | 1 |

### `apps/server/src/agency/team-performance/`

Team performance's server side (docs/team-performance.md §3, §4, TP1–TP20): Compare agents' sources for the whole cohort, team-level, on one campaign or across the account. `validate.ts`: the query's shape (`teamPerformanceQuerySchema`; a missing zone is `team_timezone_invalid`, a malformed `campaign_id` the generic 400), `checkTeamWindow` (Compare's `checkReportWindow` with the team codes: the zone, then the reports' window rule) and the English fallback copy per code. `assemble.ts`: pure, through the domain's `compareValue`, `compareFindings` and `cohortPercentiles`: `mainOutcomeFor` (TP8, over the campaigns worked in the window, `workedCampaigns`; `mixed`), `teamAgentRow`, `teamTotals` (sums over the rows only, TP14), `teamMedians`, `wrapupAllowed`, `outcomeBars` and `mainBarConversations` (TP13: the bars' conversations on each campaign's own main codes, before the merge), `teamTrendRange` and `teamTrend` (working days, TP12; the whole team's in scope), `teamFindings` (TP15, only when comparable, no cap in all), `rollupAsOf` (the newest of the campaigns with calls) and `assembleTeamPerformance`. `read.ts`: `TeamPerformanceReads`, on `agency/budgeted-read.ts` as Compare's read is: the read in one read-only REPEATABLE READ snapshot under its 8 s budget through `withCancellableRead`, its own `TenantReadLimiter` (2 per tenant, Compare's process-wide share), a 30 s cache keyed by tenant, account, scope, window and zone, an identical read joined; metrics `agency_team_performance_read_seconds`, `agency_team_performance_reads_refused_total`. Its SQL is `db/repositories/agency/team-performance-reads.ts` (the scope's campaigns, the rollup by code and by day, the campaigns with promises in the window, the promises and their days, the call-backs; the campaign predicate two SQL strings, every statement scoped by tenant and account) beside the roster's own two statements. The route is `api/routes/proxy-agency-team-performance.routes.ts` (RBAC, the flag, the account, the campaign probe (`agencyCampaignRepository.existsInAccount`: one primary-key probe, no row read, before the cache), the zone and window, a slot; `Retry-After` on `team_busy`, the reviewed 503 `team_timed_out`).

Files: `assemble.ts`, `read.ts`, `validate.ts`; `db/repositories/agency/team-performance-reads.ts`; `api/routes/proxy-agency-team-performance.routes.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/team-performance/assemble.test.ts` (the main outcome's rule over the campaigns worked, `mixed`, `rollup_as_of`, `bar_conversations` per campaign, rows and sums through Compare's rules, the bars' order and labels, the trend's working days and span, findings only when comparable and uncapped for a team of 30; mutation-checked) | — |
| `apps/server/test/unit/agency/team-performance/read-guards.test.ts` (the cache key; the statements in the doc's order, the promises only for a promise scope, the campaigns with promises only across the account; a departed member kept; a cached or joined read taking no slot; `team_busy` per tenant; `team_timed_out` giving its slot back; a client gone before the answer cached nothing) | — |
| `apps/server/test/unit/api/routes/proxy-agency-team-performance.routes.test.ts` (the guards in order, each refusal's body, `team_busy` and `team_timed_out` byte for byte, `Retry-After` on the first only) | — |
| `apps/server/test/integration/api/team-performance.test.ts` (the oracle through the real app: every figure equal to `GET /agents/stats` and `POST /compare/query`; All campaigns; a departed agent; 23:50 and 00:10 outside UTC; the trend's day off and look-back; an agent with no row out of the tiles and in the chart (TP14); tenant and account isolation, the per-day chart's included, and the route's campaign probe; the main outcome decided by the campaigns worked, `mixed`; `rollup_as_of` over the chart's range only; a legacy zone echoed; RBAC and the flag; the cache; 503 past the budget; the promises statement on its 0050 indexes; with `RECORD_TEAM_ANSWERS` it writes the console's `teamRouteRecorded.ts`; mutation-checked) | — |

### `apps/server/src/agency/integrations/`

The account's link to MagickVoice (docs/integrations.md, MV1–MV19; the automation rules and their outbox are MV20–MV41). `integration-transport.ts`: the port every call to MagickVoice goes through (`me`, `send`; `IntegrationTransportError` with the closed code list, re-exported from the wire contract). `magickvoice-fetch-transport.ts`: the one file that calls MagickVoice (`GET {baseUrl}/integrations/v1/me`, one try, a timeout over the body read, the v1 envelope, request ids, `Retry-After` and network failures read as the SDK reads them, the key cut from an error body first; `send` refuses in phase 1; since 2026-12-24 through `@magick-comms/sdk`, imported here only, with `maxRetries: 0` and a `fetch` that caps each body, MV171). `fake-integration-transport.ts`: the in-process transport for tests and the e2e stack (identities and failures per key or next call, calls recorded by key prefix). `integration-link-service.ts`: connect, re-check, replace key (same integration and account only), disconnect and `openKey`, the key's shape checked first and checked with MagickVoice before it is stored, sealed with the credential sealer under (tenant, link id, `magickvoice`, key version). `integration-messages.ts`: the operator's words per code, held to what MagickVoice means by each. Names MagickVoice sends are kept cut to 200 characters (`displayName`). `index.ts`: the configured transport and the service (`setIntegrationTransportForTests`, `setIntegrationSealerForTests`).

Phase 3 (docs/integrations.md §10, MV105–MV119): the port's automations and events and `verifyWebhook` (over the SDK's signature check since 2026-12-24, MV171, with `parseIntegrationEvent`, the envelope's one reader) in `magickvoice-fetch-transport.ts`; the fake's automations, runs, recorded events and `signedDelivery`; the link's signing secret (`setSigningSecret`, `clearSigningSecret`, `openSigningSecrets`: sealed under its own context, a replaced one accepted for 24 hours) in `integration-link-service.ts`; `integration-event-receiver.ts` (`receiveIntegrationEvent`: the link, the secret, the signature, the account, the de-dup, the move; its `applyLinkEvent`, the account check, the de-dup and the move, is the events sweep's too, MV123), served by `api/routes/webhooks/integration-events.ts`; the events sweep's cursor, claim and health on the link (`claimEventSweeps`, `moveEventsCursor`, `finishEventSweep`, `eventsFlowing`, 0088 and 0089, MV120–MV125, MV157) in `integration-link.repository.ts`; `db/repositories/agency/integration-event.repository.ts` (0087's de-dup rows).

Files: `fake-integration-transport.ts`, `index.ts`, `integration-link-service.ts`, `integration-messages.ts`, `integration-transport.ts`, `magickvoice-fetch-transport.ts`; `db/repositories/agency/integration-link.repository.ts`; `api/routes/proxy-agency-integrations.routes.ts`; `integration-event-receiver.ts`; `db/repositories/agency/integration-event.repository.ts`; `api/routes/webhooks/integration-events.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/integrations/magickvoice-fetch-transport.test.ts` (against a local `node:http` server: the request and identity, every envelope code against the SDK's own code table, the envelope read as the SDK reads it, the key cut from an error body, `Retry-After` by the SDK's rules on every error answer, the header's request id first, non-envelope bodies, unknown codes, a bad 200, name and other bounds, timeouts, a refused connection, no retries, `send` refusing; mutation-checked) | — |
| `apps/server/test/unit/agency/integrations/integration-messages.test.ts` (the words per code, held to what MagickVoice means: a 401 also a disabled or deleted integration, `permission_denied` the account and settings, `not_found` generic; `conflict` a passing failure; mutation-checked) | — |
| `apps/server/test/unit/agency/integrations/fake-integration-transport.test.ts` (the fake's identities, failures and record; each code raised with the SDK's status and `retryable`; the catalogue's dotted capability keys) | — |
| `apps/server/test/unit/agency/integrations/integration-link-service.test.ts` (what a check counts and logs; long names cut to 200 characters; `openKey`'s four answers, MV41) | — |
| `apps/e2e/test/integrations-sim.test.ts` (the e2e simulator's MagickVoice v1 API read through the server's fetch transport: an identity, each scripted refusal, an unknown key, another path) | — |
| `apps/server/test/integration/agency/integration-link-repository.test.ts` (one live link per account, racing inserts, tenant and account in every statement, version-guarded checks and replaces, Disconnect erasing the key; mutation-checked) | — |
| `apps/server/test/integration/api/integration-link-routes.test.ts` (the gates in order, the shape check, MagickVoice's refusals and their words, the key never answered, stored or audited, re-check's outcomes, Replace key's same-integration rule, Disconnect, tenant isolation; mutation-checked) | — |
| `apps/server/test/unit/config/magickvoice-config.test.ts` (the `agency.magickvoice` keys) | — |

### `apps/server/src/agency/inbound/`

Inbound calls (docs/inbound.md, IB1–IB8). `route-config.ts`: the route body as zod schemas (`inboundRouteCreateSchema`, `inboundRouteUpdateSchema`), `parseInboundRouteCreate` (defaults from `AGENCY_INBOUND_ROUTE_DEFAULTS`) and `parseInboundRouteUpdate` (the patch merged onto the stored route and judged whole, so the cross-field rules hold; the changed fields for the audit), refusals as `{ path, message }`; times, dates and the zone judged by the domain's schedule rule, the outcome catalog by the campaign catalog's rules without overrides. The rows are `db/repositories/agency/inbound-route.repository.ts` and `inbound-call.repository.ts`; the token `telephony/plivo/inbound-token.ts`.

P1's answering half (docs/inbound.md §3, §7, §10, §12). `inbound-call-router.ts`: `AgencyInboundCallRouter`, the agency side of the inbound seam (`seams/inbound-call-router.ts`, docs/seams.md §3.5): the answer (the number rung on the credential, refused as `rejected` when not linked, active and the tenant's; the route and account by §8.3; the caller identified; DNC flagged; the plan `closed` or `overflow` from the credential's status and the route's hours; admission under the route's `max_concurrent` counted under a per-route advisory lock in the transaction that writes the spine and leg; a `CallUUID` another tenant or credential holds refused with nothing written; a caller who will only hear a message the route has no recording for answered `spoken` by the carrier (the standard recording's words) and ended at once with its follow-up; the bridge's `acceptInboundCall`, a call its shared scopes turn away un-admitted (`refuseAdmission`); our stream; an answer past its budget (the seam's abort signal) placing nothing more and ending `failed` with no follow-up), the clip sequence in the background and the call's settlement from how it ended (`outcomeAfterPlayback`), the hangup (`ended`: only the row's own tenant and credential; the play loop owns a live call, else it is settled `abandoned_in_queue`, or `failed` with no follow-up when the fallback answered it; a hangup that finds no row yet is remembered 30 s for the answer still writing it, which ends that row at once as the caller who left), every follow-up (the Missed row, and the matched contact's inbound callback booked in the transaction that ends the spine, due at the route's next opening, re-checked against DNC failing closed), and the sweep (`failed` for a caller nobody took). `start.ts`: `startInboundCalls`, the inbound background work (the router and connector wired, startup sweep, then the seam registered, then the periodic sweep on `COALESCE(bridged_at, arrived_at)` past the longest parked budget plus the max duration, the outcome-lapse sweep every 5 s, the shutdown drain; called by `bootstrap/agency.ts`). `identify-caller.ts`: `identifyInboundCaller` and the pure `rankInboundCaller` (§4.1: the match, ranked candidates with their signal; reusable for P2's sticky routing). `inbound-clips.ts`: a route's clip slots to clip-cache hashes, tenant and account scoped as the abandon clip; a part asked for with a standard recording plays ours when the slot is unset or its recording cannot be played, a bare slot plays the route's or nothing. The reads are `db/repositories/agency/inbound-answer.repository.ts`; the contact's callback is `contact.repository.ts`'s `bookInboundCallback`.

P2's connecting half (docs/inbound.md §2, §5, §6 "The server"). The router plans `queue` (flag on for the call's account, one process, the call admitted) and takes the stream connectable (`parkedSecondsFor`), then hands the call to `inbound-connector.ts`: `InboundConnector` (`runtime.inbound`), which plays the preamble and the hold (`playInboundHold`'s `onPreambleDone` queues the caller), queues (`inbound-queue.ts`: per-route FIFO, a requeued caller at the head, `max_waiting`, the maximum and the sticky waits, `inbound_waiting`'s summary, the tile snapshot), searches (`eligibility.ts`: pure, §4.3, the sticky phase, longest idle, the release hook's choice), reserves by CAS, offers (`inbound_call` after `agent_state: reserved`, no await between), binds at `connects_at`, connects, ends (an answered call owes its outcome), cancels an offer whose station was lost (head of the queue), takes an agent at their release (`takeOnRelease`, `AgencyDialer.registerInboundTake`), and leaves a caller nobody took to the router's exits (`settleCall`, `overflow`). Review fixes: a caller nobody in the pool could take (`eligibility.ts`'s `couldTakeLater` / `anyoneCouldTake`) is overflowed at once, at every search; membership is read with the agents' states at every search (`InboundConnectorDeps.members`); a hang-up of an offered call is a decline (`hangUp`, the caller requeued, never offered to that session again: `InboundCallerView.declinedSessionIds`); a bind refused for a reason other than the call ending (`isCallEnding`) cancels the offer; `whenLeft` is the per-call completion promise the hang-up awaits; `routeAgents` is the tile's count by each waiting caller's account. Round 2: `couldAnyoneTake` is the same question the router asks before the greeting (a caller nobody could take gets the overflow action, never queued); a station closed less than `INBOUND_STATION_REJOIN_GRACE_MS` ago is a `rejoining` view (counted by `couldTakeLater`, never offered; `rejoinState`), from the registry's detach (`StationRegistry.onDetached` now hands its listeners the station), and the account is searched again when the grace ends; an offer cancelled past the maximum wait queues the exit on the call's chain after its agent is returned. `inbound-handover.ts`: `InboundHandovers`, the in-flight clash's hand-over (§5.4: the promises, their timers, the release hook's take, a session held through the preamble and let go) behind `HandoverHost`. `inbound-call-wire.ts`: `AgencyInboundCall` (the panel context read once, the row built with no await) and the catalog choice (IQ10). `inbound-disposition.ts`: `InboundCallService` (`runtime.inboundCalls`): the finish routes' runtime (read, notes, hang up, the outcome with the soft phone's validation and decision, DNC, Mark DNC), the supervisor's queue tiles, the outcome-lapse sweep and a supervisor's force-available closing an owed outcome (`closeOwedForSupervisor`); a settled call returns its agent only from the state it holds them in (`returnsToPool`: never off a break or out of `offline`). `inbound-wrapup.ts`: the inbound wrap-up's auto-return rule (the matched campaign's `wrapup_seconds` / `wrapup_auto_return`, else the unmatched default `INBOUND_DEFAULT_WRAPUP`, 120 s with auto-return, never past the 30-minute backstop), read by the panel's `outcome_due_at` and mirrored in `lapseUnsettled`'s SQL. `inbound-settlement.ts`: the outcome → the matched contact's settlement (SP6, never charged), and `INBOUND_LAPSE_SETTLEMENT`, what the lapse and a supervisor's close settle the contact with, in their closing transaction (the booked inbound callback cleared; a contact it reopened back to exhausted, 0029's `callback_reopened`). The pacing consumer is `pacing/inbound-hold-back.ts`.

P2's last pieces (docs/inbound.md §5.4, §7). The in-flight clash: the router's `supersedeRingingDial` (a `queue` caller only) asks the dialer for a paced dial still ringing the caller's number on the account (`AgencyDialer.findRingingAttemptTo`: placed, unanswered, not a redial; `cancelsRinging` from the campaign's carrier, IQ7), promises the call to its session (`InboundConnector.expectHandover`: no other agent is offered it; 15 s backstop) and supersedes the dial (`supersedeForInbound`: marked and `forceEndWithOutcome(…, 'canceled')` with no await between). The dialer's `ended` arm settles it as the clash (`agencyAttemptRepository.endSupersededByInbound`: `canceled`, the system code `inbound_call`, the contact back uncharged in one transaction; released `inbound_call`) and releases the agent through the hook, which offers the call at once or, during the caller's preamble, HOLDS the agent for it (reserved with the `inbound` field, the lease renewed) and offers it when it queues; a dial the carrier answered first is kept (`keepSupersededDial`) and the hand-over dropped. A caller past their maximum wait is marked `leaving` synchronously and never reserved for, so no account lock waits behind an exit (review M4). Voicemail: `inbound-voicemail.ts` (`takeVoicemail`: the bridge's `recordInboundAudio` after the prompt and the beep, 120 s; kept when `callerSpoke`; a 16 kHz WAV via `tts-file-cache.ts`'s `createWavBuffer` into the bucket at `voicemailKey`); the router takes it after hours or for an open route's caller nobody takes (`takesVoicemail`), from the queue through `overflow` (which answers an `InboundCallEnd` carrying the recording, threaded to the spine's `end`), the Missed reason the case's (`missedReasonFor`). Playback: `GET /proxy/agency/inbound/missed/:id/voicemail` (`api/routes/proxy-agency-inbound/missed.ts`, streamed with the `Range` passed to `storage/s3.ts`'s `getFileStream`); retention: `maintenance/retention-purge.ts`'s voicemail step. Route warnings: `inboundRouteWarnings` (contracts) on every route read and write (`api/routes/agency/inbound.ts`) and in the console's editor.

What callers hear (the final review's fix pass, docs/inbound.md §3.4, §8.4). `inbound-standard-clips.ts`: our standard recordings (please hold, recording notice, closed, busy, call-back, voicemail prompt; the WAVs in `apps/server/assets/inbound/`, located by `inbound-standard-clip-files.ts`, regenerated by `scripts/generate-inbound-clips.ts`) put into the clip cache lazily through `hashAudioFileContent` and `writeTtsFile`, single-flighted, written again after eviction (`standardClipHash`, never throws). The router plays them wherever a slot is unset on our stream (`overflow`, `clips` for the connector's preamble, the voicemail prompt `voicemailPrompt`, the busy message on full scopes) and never promises a callback to a withheld or DNC caller (`mayPromiseCallback`, `messageSlotFor`); the carrier's `<Speak>` says the same words (`AGENCY_INBOUND_STANDARD_WORDS`, `plivo-inbound.webhook.ts`). `inbound-recordings.ts`: an upload checked and decoded before anything is stored (`prepareInboundRecording`: type, name, size, `decodeToPcm16`; cached at 8 kHz), its key of the tenant and account (`inboundRecordingKey`, `isInboundRecordingKey`).

Mode B's ring (docs/inbound.md §6.1, IQ58–IQ83, N1–N5): `eligibility.ts` reads ringable agents (`InboundAgentView.ringable`, `ringIneligibility`, `ringWindowLeft`) and tags each candidate `station` or `push` in IQ63's order (`candidatesFor`, `searchOrder`), and `couldTakeLater` counts a ringable agent (IQ68). `inbound-ring.ts`: `RingOffers`, the ring itself behind `RingHost` (the connector's calls, chains, queue and the offer's shared steps, as `inbound-handover.ts`'s `HandoverHost`): it owns the ring state, the offer token and the tokens of the last unanswered and the bound ring, the ring and accept timers, the pause after a push service failure (`INBOUND_PUSH_RETRY_MS`) and the `ring` and `ring_cancel` pushes; it rings one (`offer`, the push outside the lock), takes `answering`, `decline` and `accept` (`answering`, `decline`, `peek`, `accept`), accepts on an attach (`acceptOnAttach`, N5), marks a bound ring answered (`onBound`), handles a failed push in `sendRing` (never a miss: an unregistered token revokes and ends the absence; a device's own hold moves the caller on; the service's trouble keeps the agent ringable and pauses every push candidate), lets a freed station agent take a caller mid-ring (`takeOver`, IQ73, N3; falling back to the station offer when the ring ended mid-search), cancels a ring when its away break ends (`cancelForAwayRingEnd`, N1), declines a ring not yet answered when the app asks `device_away` (`declineForDeviceAway`, IQ83: the absence then ends as `device_away`) and ends every unanswered ring, the caller's hang-up included, through one `end` (`releaseRungAgent`: Mode A's return with an open station unless the end also ends the absence; `noteMiss`: only `expired` and `accept_lapsed` are misses, and every end that returns the agent to `away_ring` sends an owed `ring_missed` end). `inbound-connector.ts` keeps the queue, the search, the serial per-call chain and the account lock, asks the module at its branch points (`isPushOffer`, `preemptible`, `ringingCallers`, `paused`), binds an accepted ring on the attach (`bindAcceptedRing`), and delegates the ring routes' public methods (`ringAnswering`, `ringDecline`, `ringPeek`, `ringAccept`, `cancelRingForAwayRingEnd`, `declineRingForDeviceAway`; `ringTenancy` is its own); a station that cannot take inbound calls attaching mid-ring ends the ring `cancelled` and the absence as `device_away` (`onStationCannotTakeInbound`); `holdsPushOffer` is the synchronous answer the station close and the reconcile read. `inbound-call-wire.ts` writes `offer_channel`, `ring_expires_at` and `accepted_at` (`connects_at` null on a push offer).

Files: `eligibility.ts`, `identify-caller.ts`, `inbound-call-router.ts`, `inbound-call-wire.ts`, `inbound-clips.ts`, `inbound-connector.ts`, `inbound-disposition.ts`, `inbound-handover.ts`, `inbound-queue.ts`, `inbound-recordings.ts`, `inbound-ring.ts`, `inbound-settlement.ts`, `inbound-standard-clip-files.ts`, `inbound-standard-clips.ts`, `inbound-voicemail.ts`, `inbound-wrapup.ts`, `route-config.ts`, `start.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/inbound/route-config.test.ts` | 11 |
| `apps/server/test/unit/agency/inbound/identify-caller.test.ts` | 10 |
| `apps/server/test/unit/agency/inbound/inbound-outcome.test.ts` (and voicemail: the reason of the case, `takesVoicemail`, the wait metric) | 7 |
| `apps/server/test/unit/agency/inbound/inbound-voicemail.test.ts` (`callerSpoke`, the WAV and its key, the maximum ending the call, none when the caller left before speaking, lost media, a failed store) | 5 |
| `apps/server/test/unit/agency/inbound/inbound-standard-clips.test.ts` (the committed WAVs: one per recording, 8 kHz mono PCM16, plain header, length, headroom, the README; into the cache under the content hash, once however many ask, again after eviction, null for an unreadable one) | 8 |
| `apps/server/test/unit/agency/inbound/inbound-clips.test.ts` (a bare slot or ours, the fallback for an unplayable recording, order, the scoped lookup) | 6 |
| `apps/server/test/unit/agency/inbound/inbound-messages.test.ts` (no callback promise to a withheld or DNC caller; the voicemail prompt) | 6 |
| `apps/server/test/unit/agency/inbound/inbound-recordings.test.ts` (an upload decoded for real: a WAV, a stereo 44.1 kHz one, refusals before and after decoding, the type, name, key and slug) | 9 |
| `apps/server/test/unit/telephony/plivo/plivo-inbound-spoken-words.test.ts` (the carrier's spoken messages say the standard recordings' words) | 2 |
| `apps/server/test/unit/agency/agency-dialer-inbound-clash.test.ts` (the clash, the dialer's half: the ringing dial found by digits and carrier, never an answered one or a redial; the clash's settle and release through the hook; a queued break; the bridged-first race kept as a call; no call to cancel; one supersede) | 7 |
| `apps/server/test/integration/agency/inbound-route-repository.test.ts` | 17 |
| `apps/server/test/integration/agency/inbound-call-repository.test.ts` | 19 |
| `apps/server/test/integration/agency/inbound-follow-up.test.ts` (the callback against the real claims, CA5, the clears, the live count of admitted calls, the identification reads; `callback_reopened` written by the booking (0029)) | 18 |
| `apps/server/test/integration/agency/inbound-call-router.test.ts` (the router with a fake bridge: a `CallUUID` another tenant or credential holds refused on both paths, unrecorded messages spoken, the bridge's refusal un-admitting with our busy, an answer past its budget; our standard recordings on the queue's exit, the voicemail prompt and the preamble, DNC callers never promised a callback; round 2: the busy words (never closed) for a withheld or DNC caller in opening hours, their neutral voicemail prompt on every path, the carrier's duration recorded from the hangup) | 24 |
| `apps/server/test/integration/agency/inbound-kill-switch.test.ts` (the router with `agency_inbound_enabled` off: the closed message spoken by the carrier, no stream, a Missed row; on, as before; a failed flag read is not off; the switch over `max_concurrent` (closed, not busy) and over a voicemail action, open or out of hours) | 5 |
| `apps/server/test/integration/agency/inbound-connect-repository.test.ts` (P2's agent side: offer / requeue / connect guarded on the session and racing, settlement at the end, the outcome and its replay, the lapse and the startup sweep, the busy probe's inbound arm and its plan, `settleFromInbound` per state, `unclaimUncharged`, `endSupersededByInbound`, the floor's marker and its inbound wrap-up, the campaign's `inbound_sticky_enabled`) | 37 |
| `apps/server/test/integration/agency/inbound-agent-claim.test.ts` (real Lua: `reserveForInbound` from each state and every refusal, `available` refused `-3`, no attempt reserved onto a held session, `releaseInbound` by its own id, the rehydrate, an inbound offer racing a pacing reservation, 64 calls racing for one agent) | 10 |
| `apps/server/test/unit/agency/pacing-inbound-waiting-event.test.ts` (the `inbound_waiting` bus event: round trip, bounds, clamps, malformed input) | 20 |
| `apps/server/test/integration/telephony/plivo-inbound-e2e.test.ts` (mock Plivo rings a linked number: open, closed, unknown, withheld, DNC, terminal, exhausted, disabled credential, unlinked, tenant default, a message with no recording spoken by the carrier, bad signature, replay, over `max_concurrent`, caller hangs up mid-message, restart sweep) | 18 |
| `apps/server/test/unit/agency/inbound-eligibility.test.ts` (every §4.3 row, the sticky status and phase, loose / strict / off, the order, the search order, the release hook's choice; membership, a declined offer, and whether anyone could take the caller at all; the rejoin grace: a station closed moments ago counted, never offered, and `rejoinState`; a phone with `caps=inbound` judged as a console, one without `no_inbound_capability`, IQ46) | 49 |
| `apps/server/test/unit/agency/inbound/inbound-handover.test.ts` (the hand-over over a scripted host: what is promised and refused, the backstop, the release hook's take (offered when queued, held through the preamble, nothing on a lost CAS or a leaving caller), a held session let go, forget and the stop) | 15 |
| `apps/server/test/unit/agency/inbound-queue.test.ts` (FIFO and the head, `max_waiting`, the maximum and sticky waits, the `inbound_waiting` summary, the snapshot) | 6 |
| `apps/server/test/unit/agency/inbound-hold-back.test.ts` (pacing's hold-back helper; a station that cannot take inbound calls never held back nor counted toward `n`, IQ46; the candidates and hold of a pooled call's pick, `pooledPickCandidates`) | 13 |
| `apps/server/test/unit/agency/inbound-settlement.test.ts` (the settlement table, the catalog choice, how an unconnected call ends, the panel row; fix stream: BE-13: the inbound call's catalog drops an icon the contract does not list) | 15 |
| `apps/server/test/integration/agency/inbound-connector-races.test.ts` (real Redis and Postgres, the bridge and stations faked: two callers for one agent, pacing and inbound for one agent, two connectors, the caller hanging up on offer and against the bind, the station lost before the bind, the lease lost, the search never taking a wrap-up (a stale view too), the release hook and the queued break, the lapse, a graceful shutdown (IQ18); the clash's hand-over: held through the preamble, kept from the team while queued, let go on a hangup or a dropped station, dropped, one per call; a caller past their maximum wait never reserved for (M4); no hand-over to a phone without `caps=inbound`, a closed station or the soft phone; `inbound_waiting` holding no team agent for a strict caller, and the team taking them once their agent is away; never preferring a sticky agent's station that cannot take inbound calls (IQ46); `onStationCannotTakeInbound` settling once the agent is returned, also when the bind's timer fired first or the search gives back after its lock; an offer refused to a station that cannot take inbound calls (`station_incapable`) returning the agent with no read of the call records; a failed `connected` write still ending `answered`) | 30 |
| `apps/server/test/integration/agency/inbound-connector-review-fixes.test.ts` (real Redis and Postgres, the bridge and stations faked in `inbound-connector-fakes.ts`: a caller nobody in the pool could take overflowed at once, when queued, at a break (the republish) and at the last station's close, while busy agents keep them waiting; an agent removed or deactivated while the caller waits never offered them; a hang-up of an offered call is a decline (requeued, never re-offered to that agent, nothing abandoned; overflowed when nobody else could take them); a refused bind (cancelled and requeued, left to the call's end when it is ending, the agent not returned when the socket closed); the hang-up of a call the stale sweep ended, and its wait on the connector's end; the tile counted by each caller's account, and `no_agents_available`; round 2: the rejoin grace (a blip does not overflow, a close that outlasts it does, by its own timer; a break never counted), a decline or refused bind past the maximum wait releasing the agent before the exit, and the router deciding at the answer (nobody could take them: the call-back message or the voicemail at once, no queue)) | 23 |
| `apps/server/test/integration/telephony/inbound-connect-e2e.test.ts` (end to end on mock Plivo and the station fleet: auto-connect with the panel before media; loose sticky taken from wrap-up, the sticky wait lapsing, strict; the queue's order, limits and pacing yielding; the caller hanging up on offer; the station dropped during the offer and after the bind; restart; recording; concurrency, a turned-away caller never recorded; the inbound stop settling its calls before it returns) | 14 |
| `apps/server/test/integration/telephony/inbound-wrapup-lease.test.ts` (wall-clock lane: a campaign wrap-up past the old 15 s lease and an inbound one past a cut lease both still `wrapup` at their end and taken for the waiting caller with no `available` instant; `/break` during an inbound wrap-up queued and applied by the save; an unvouched `wrapup` lease lapsing) | 4 |
| `apps/server/test/integration/telephony/inbound-mobile-e2e.test.ts` (IQ46 end to end on mock Plivo and the station fleet: a phone with `caps=inbound` offered, bridged to A-law binary frames both ways; an older phone never offered nor sent the frames, the tile's `no_agents_available`, nor taken for its agent's sticky caller (strict: the team takes them); a phone lost during an offer (the sweep, an older build's reattach, whose `ready` is never `reserved`) requeued; an older build reattaching during an inbound wrap-up (back in `wrapup`, no inbound frame, the saved outcome returning the agent); silent mid-call, terminated and resumed inside 8 s; device-away during an offer, a hand-over held through the caller's greeting, a call and an inbound wrap-up queued behind it, the release hook taking no caller; a capable phone reconnecting inside the offer window, the offer kept standing; two strict-sticky callers, a release, then an older-build takeover, nobody lost; the 3 s let-go bound) | 13 |
| `apps/server/test/integration/telephony/inbound-mobile-wall-clock.test.ts` (wall-clock lane, IQ46: a phone lost on an inbound call past the 8 s deferred hangup, the call `answered` and owed, back on `break` with it; an older build reattaching mid-call never re-adopted, the call ended by the deferred hangup, owed in `wrapup`; a console handing a connected call to a capable phone, re-adopted as A-law; an older build silent past its grace on a bound call, terminated, the call `answered`) | 4 |
| `apps/server/test/integration/telephony/inbound-clash-voicemail-e2e.test.ts` (end to end on mock Plivo, the bucket in memory: the clash (the ringing dial cancelled by its request id, `canceled` / `inbound_call`, the contact uncharged, the same agent held through the greeting and put through, never `available`, no redial while they talk); the bridged-first race; voicemail after hours (the WAV, the Missed row `closed`, played back through the route whole and by range), from the queue (`overflow`), and none when the caller leaves at the beep; the voicemail budget, and a voicemail whose row cannot be written discarded) | 6 |
| `apps/server/test/integration/agency/chaos/inbound-floor.test.ts` (callers and agents at random under `LOAD_SEED` / `LOAD_SCALE`: the five invariants) | 1 |
| `apps/server/test/integration/api/inbound-calls-routes.test.ts` (the finish routes and the queue tiles through the public layer: who may act, the outcome's refusals and replay, DNC scopes, not flag-gated, the audit rows; a promise replay's date rule and moved follow-up) | 7 |
| `apps/server/test/unit/agency/inbound/inbound-wrapup.test.ts` (the wrap-up's auto-return window: a campaign's, auto-return off, no timer, the backstop, the account default; the panel's `outcome_due_at`; `returnsToPool` by state and claim; the unmatched default 120 s, a matched campaign's own) | 9 |
| `apps/server/test/integration/agency/inbound-agent-return.test.ts` (real Redis and Postgres: a settle never lifts a break or `offline` (the lapse, the outcome saved), the control from wrap-up, the `session_busy` give-back on break also on a failed read; each call lapsing at its own window, the default pinned to the column defaults, the panel's due time; the supervisor's close, a live call refused, an outcome saved first; SWE-F2: a lapsed or supervisor-closed outcome settles the booked inbound callback, a reopened contact back to exhausted, in the closing transaction) | 17 |
| `apps/server/test/integration/agency/inbound-call-router-hangup.test.ts` (the hangup webhook: another tenant's or credential's `CallUUID` ignored (QA-F1); a hangup before the answer ends the new row as the caller who left, a closed route's reason kept, another credential's hangup or an expired one ignored, a hangup during the stream's taking (QA-F4)) | 7 |
| `apps/server/test/integration/agency/inbound-stale-sweep.test.ts` (the periodic sweep's cutoff past the parked budget and the max duration, `COALESCE(bridged_at, arrived_at)`, a long-parked caller still talking left alone, `failed` for the ones nobody took) | 3 |
| `apps/server/test/integration/telephony/inbound-hangup-before-answer.test.ts` (end to end on mock Plivo: the hangup posted before the answer; `<Hangup/>` at once, `abandoned_in_queue` with its Missed row and callback, nothing held) | 1 |
| `apps/server/test/integration/telephony/plivo-inbound-connect-bridge.test.ts` (P2's bridge half on mock Plivo: a connectable call held, the agent's real station socket bound with no hold frame after it, audio both ways, the Record API at the bind and its callback on the leg, talk time from the bind; a caller who hangs up on hold; a voicemail recorded with nobody bound and ended by the wall clock over a silence) | 3 |
| `apps/server/test/integration/agency/inbound-ring.test.ts` (Mode B with fakes, the connector and `inbound-ring.ts` together: ring → answering → accept → attach → bind, an attach before the accept or mid-ring, a socket drop in the grace, decline before and after accept, expiry, the lapse, two misses, an agent at the maximum misses never rung and a ring that slipped in ending the owed absence (declined, or its caller hanging up), the caller leaving, a failed push that is no miss, a push outage that pauses ringing, an unregistered push, a requeue that throws, IQ69, the sticky phone first, two callers and one phone, IQ68, IQ73 both orders and a take-over whose ring ended mid-search, a crash mid-ring and the reconcile during a ring, the take-over, an opt-out mid-ring (`PATCH ring_enabled=false`, the Me toggle), an attach without `caps=inbound` mid-ring ending the absence as `device_away`) | 42 |
| `apps/server/test/integration/telephony/inbound-ring-e2e.test.ts` (Mode B end to end on mock Plivo, the mock push carrier and a real station socket: answered with audio both ways, declined, expired on the real 20 s window; wall-clock lane) | ~3 |

### `apps/server/src/agency/listen/`

Live call listening's server side (docs/listening.md §4 "As built (phase 3)", LS16). `listen-registry.ts`: `ListenRegistry` (`runtime.listen`, one per process): the per-call, per-process and per-supervisor caps over open sessions and reservations, supersede, `endSessions`, `revokeUser` (fails closed, bumps the supervisor's revocation generation) and the periodic `recheck` (every `AGENCY_LISTEN_RECHECK_MS`, armed by `AgencyRuntime.start` / `startShard`; fails open up to the 2 × staleness cap, then `access_unverified`, LS21; a tick in flight not stacked on), the upgrade's `verify`, `shutdown` (`server_shutdown`). `listen-access.ts`: the re-check's question, from the database (the membership the tenant context would pick, `rbac/select-membership.ts`, at `agency.calls.listen`, both flags from one strict snapshot, `readListenFlags`, LS4; a failed read unchecked). `listen-rows.ts`: `ListenRowKeeper` (`runtime.listenRows`): the session rows' opens, live stamps (`markLive`, LS22 c) and closes, a failed close retried on the re-check tick, this process's lost rows swept with the held ids read at the sweep (LS16 o, LS22 k). `listen-token.ts`: `ListenTokenStore` (`runtime.listenTokens`), the socket's single-use grant token (`<token>|<grant JSON>`, a Lua GET-compare-DEL, fail closed both ways, a store outage rejecting) and `parseListenGrantPayload`. `listen-socket.ts`: `handleListenSocket` (the message rate, then the upgrade's fail-closed order: token, caps at the revocation generation, the database's answer, row, tap, admission; a refusal sends no `ended`) and the session, which is both the registry's handle and the bridge's `ListenSink` (control frames, protocol pings and pongs, the idle bound, the one end: frame, close code then terminate, row, audit, metrics); `parseListenClientFrame`. `listen-revocation.ts`: `supersedeTargets` (a worker's supersede of the supervisor's older listens past the cap, its own and other processes' ranked together by the registry's `supersededBy`, LS22 v). The routes are `api/routes/proxy-agency-live-calls.routes.ts`, `proxy-agency-listen.routes.ts` and `agency/live-calls.ts`; the live list's SQL `db/repositories/agency/live-call.repository.ts`.

Files: `listen-access.ts`, `listen-registry.ts`, `listen-revocation.ts`, `listen-rows.ts`, `listen-socket.ts`, `listen-token.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/agency/listen/listen-registry.test.ts` (the caps and reservations, a supervisor's own listen not counted, supersede (LS22 v: with `maxPerUser` 2 the same call's listen ends and its re-grant is not refused; `supersededBy`), `endSessions`, `revokeUser` scoped, re-checked and failing closed (`access_unverified` for what it could not read), a seat added leaving an unreadable check to the pass (LS22 w), the periodic pass failing open up to the 2 × staleness cap (`access_unverified`) and a hung pass, a tick in flight not stacked on, the periodic re-check on fake timers, the rows' upkeep on the tick with its held ids read when asked, a stopping process `listen_unavailable`, the revocation generation between grant, reservation and admission, shutdown; `listenAccessCheck`'s floor, flag and LS4, a failed read unchecked, one read per supervisor and account, every read started before any is awaited, the pick shared with `selectMembership`) | 38 |
| `apps/server/test/unit/agency/listen/listen-socket.test.ts` (the frame parser; the upgrade's order and each refusal's close, with no `ended` frame; `ready`, the live stamp and the started audit; pong; every end's frame, close code, row and audit, `access_unverified`'s 4503; the tap's own ends; close then terminate; the client's close; the idle bound and protocol pongs keeping it off; the message rate; a tap ended under the attach or throwing; a token store outage; the fault budget through the seam; ends once; a throwing row close or audit; supersede) | 39 |
| `apps/server/test/unit/agency/listen/listen-token.test.ts` (with a Redis outage at the upgrade rejecting, not answering null; in-process, a wrong token leaving the grant) | 8 |
| `apps/server/test/unit/agency/listen/listen-revocation.test.ts` (the cross-worker supersede, older rows only; LS22 v: this process's rows and the others' ranked together, the same call's, a listen ended under the read ranking nothing) | 7 |
| `apps/server/test/unit/agency/listen/listen-client-helper.test.ts` (the integration suites' listener, `test/helpers/listen-client.ts`: `openListener`, `countLeg`, `listenRow` / `closedRow` shared by the live-listen e2e, cluster, Plivo and load suites; its leg count) | 1 |
| `apps/server/test/unit/agency/listen/listen-rows.test.ts` (a failed close retried with its reason, the sweep's keep set and age floor, the held ids read after a slow retry, `markLive`, the queue bound) | 9 |
| `apps/server/test/integration/agency/live-listen-e2e.test.ts` (end to end on VoiceLink: both legs mid-call, the call's end, a drop, stop, the cap, supersede, a role change and a removal through the real routes with the periodic re-check held off, a demotion between a grant and its upgrade, LS4, the own call, another account and tenant, roles, the flag, the number, both call details, a soft-phone call, a wrap-up redial, HTTP closing, the boot sweep, a replayed or foreign token, the agent's own hangup with nothing of theirs after `ended`, a grant whose call ended before its upgrade not "Listened to by", the agent's own soft-phone read without `listen_sessions`, a super-admin's session refused) | 17 |
| `apps/server/test/integration/telephony/live-listen-plivo-e2e.test.ts` (Plivo outbound; an inbound caller parked, then connected) | 2 |
| `apps/server/test/integration/cluster/live-listen.test.ts` (`MEDIA_WORKERS=2`: the grant and the socket on the owning worker, supersede across workers, revocation over IPC with the periodic re-check held off, a demotion between a grant and its upgrade, a worker killed mid-listen: its row reaped `server_restarted`, the other worker's open) | 4 |

### `apps/server/src/ai/`

The AI client layer every AI request goes through: `createAiClient` (a builder per provider, typed over `AiProvider`) and the clients for `openai_compatible` and `azure_openai` (one Chat Completions mapping, `openai-chat.ts`), `gemini` (native SDK, Files API, per-family thinking and sampling) and `anthropic` (Anthropic's SDK, text only; no temperature, thinking off unless configured, refusals and cut-off answers thrown as `refused` and `output_truncated`). `anthropic-schema.ts` rewrites a JSON schema to fit Anthropic's structured output limits without changing what it accepts.

Files: `anthropic-schema.ts`, `anthropic.client.ts`, `azure-openai.client.ts`, `factory.ts`, `gemini.client.ts`, `index.ts`, `openai-chat.ts`, `openai-compatible.client.ts`, `types.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/ai/anthropic-schema.test.ts` (the real analysis schema with and without the talking style checklist and custom dimensions, the adapted one probed to accept exactly the same values; mutation-checked) | 13 |
| `apps/server/test/unit/ai/anthropic-sdk-environment.test.ts` (the real SDK, `fetch` stubbed: `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` and `ANTHROPIC_LOG` change nothing on the wire or in the logs (no SDK log line at all, so removing the client's fixed `logLevel` goes red); the ignored headers named once per process; mutation-checked) | 2 |
| `apps/server/test/unit/ai/anthropic.client.test.ts` (SDK mocked: the SDK client built on the first request, once; request shape, thinking blocks, usage, refusal, cut-off answers, error mapping; mutation-checked) | 24 |
| `apps/server/test/unit/ai/factory.test.ts` | 6 |
| `apps/server/test/unit/ai/gemini.client.test.ts` | 15 |
| `apps/server/test/unit/ai/gemini-request-body.test.ts` (the body on the wire through the real SDK: unchanged with nothing configured, the thinking level and the service tier where the API reads them) | 2 |
| `apps/server/test/unit/ai/openai-clients.test.ts` | 12 |

### `apps/server/src/analysis/`

LLM call analysis: the analysis service (on an `ai/` client) and prompt builder, dimension presets, the campaign preflight for analysis profiles, and the bridge analysis hooks implementation. Talking style (docs/talking-style.md §10.3, §10.9): `talking-style-gate.ts` (the enqueue's gate after the analysis gates: the tenant's flags, the subject, too short, the sample bucket, the spread daily cap; a taken call's snapshot carries `style_rubric_version`, the flag off leaves the enqueue as it was), `style-rubric.ts` (the checklist's prompt section and strict `style` schema per version; `buildAnalysisPrompt` and `buildJsonSchema` take `styleRubricVersion`, and `transcriptWindowStart` is where the model's numbering starts), `analysis.service.ts`'s `analyzeCall` (the analysis and the style part beside it), `style-reading.ts` (the reading: by the job's checklist version's rules, cited turns checked, truncated openings nulled, `measureTalk`, the mood shift) and `style-writer.ts` (written in the completion transaction under a savepoint, under the job's checklist version; metrics once it committed).

Files: `analysis.service.ts`, `bridge-analysis-hooks.ts`, `dimension-presets.ts`, `index.ts`, `profile-preflight.ts`, `prompt-builder.ts`, `style-reading.ts`, `style-rubric.ts`, `style-writer.ts`, `talking-style-gate.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/analysis/pipeline.test.ts` (with identical truncated audio rescued by its second transcription, an unchanged truncated recording transcribed twice and then failed with attempts left, TR1, TR2; an MP3 holding the call analysed though its speech ends early, an unchanged short MP3 never transcribed, re-fetched within the attempt, requeued once and failed on the next attempt's first fetch) | ~13 |
| `apps/server/test/integration/analysis/worker-pool.test.ts` | ~2 |
| `apps/server/test/unit/analysis/analysis.service.test.ts` (with the fallback provider: asked after a refusal or three failed requests, never after a failed heartbeat (also one that fails just before the fallback) or a rate limit; when both fail, the more retryable outcome naming both, a rate-limited fallback leaving the primary's outcome alone; a log line per billed request with its outcome; `_meta.fallback_used` and `primary`; mutation-checked) | 49 |
| `apps/server/test/unit/analysis/bootstrap-analysis.test.ts` | 17 |
| `apps/server/test/unit/analysis/bridge-analysis-hooks.test.ts` (the gate ladder; the talking style gate: a throw costs the call nothing and is counted `gate_error`, a taken place the job does not carry given back, not run under the analysis talk-time threshold) | 38 |
| `apps/server/test/unit/analysis/dimension-presets.test.ts` | 10 |
| `apps/server/test/unit/analysis/index.test.ts` | 19 |
| `apps/server/test/unit/analysis/profile-preflight.test.ts` | 6 |
| `apps/server/test/unit/analysis/prompt-builder.test.ts` | 33 |
| `apps/server/test/unit/analysis/style-rubric.test.ts` (without a checklist the prompt and the schema hash as at the base commit, the flag-off guard; with it: appended, the roles stated in the transcript's own labels, exactly the labels the real prompt built from dialler entries shows (ASSISTANT, USER), no conduct item, the strict `style` object; `transcriptWindowStart`; mutation-checked) | — |
| `apps/server/test/unit/analysis/style-reading.test.ts` (TS18: out of range, wrong speaker (a customer item on a `customer` or `unknown` turn, an agent item on the agent's only), uncited, inconsistent counts dropped and counted; a "no hardship" taken uncited and never dropped (mutation-checked), null on a truncated transcript; truncated openings; no speakers; failed; at most `maxMoments`; the mood shift; validated by the job's checklist version, a version without rules `failed`) | — |
| `apps/server/test/unit/analysis/talking-style-gate.test.ts` (the flag off and unreadable, not a subject, too short, the sample, the cap's terms on the tenant's one clock whatever the campaign, a capped call counted by reason (`full`, `spread`, `before_day`, none for a cap of 0); a repeated finalisation (the row already there) counting nothing; the hash stable and even; mutation-checked) | — |
| `apps/server/test/integration/analysis/talking-style-runner.test.ts` (through the real worker: analysed with the checklist, the analysis and the reading in one completion, the stored analysis unchanged in shape; a cited turn 99 of 40 dropped and counted; an unusable style part `failed` and the analysis complete; the reading's write failing inside the completion transaction (row `failed`, the analysis committed) and even the `failed` write failing (row `queued`, the analysis committed), mutation-checked against the savepoint; an erased call never written back; no checklist, no reading) | — |
| `apps/server/test/integration/analysis/talking-style-version-bump.test.ts` (TS34: a job enqueued with checklist version 1 and read after the build moved to 2 is asked, validated and stored as version 1, never the build's; mutation-checked against `recordReading` writing the build's version) | — |

### `apps/server/src/analytics/`

PostHog client, product events and LLM observability events (off unless `POSTHOG_ENABLED`).

Files: `client.ts`, `llm-observability.ts`, `posthog.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/analytics/dialer-events.test.ts` | 8 |
| `apps/server/test/unit/analytics/posthog.test.ts` | 10 |
| `apps/server/test/unit/analytics/webrtc-analytics.test.ts` | 16 |

### `apps/server/src/api/`

The HTTP surface: the four area plugins (`platform`, `agency`, `voice`, `analysis`), `callCore` and `forwardCore` (`core-dispatch.ts`; `forwardCore` answers the public request with the internal handler's status and body; `callCoreStream`, the same call with the answer's body as a stream, for recordings, docs/security.md SEC84) and the internal handler instance (`core-handlers.ts`), which process each internal agency route runs in (`core-owners.ts`: every route classified, an unclassified one refused at boot; with media workers a session-owned one is forwarded to its worker, B16 amended), the id guard for agency routes, and profile-route auth.

Files: `agency-id-guard.ts`, `agency.plugin.ts`, `analysis.plugin.ts`, `core-dispatch.ts`, `core-handlers.ts`, `core-owners.ts`, `platform.plugin.ts`, `profile-route-auth.ts`, `voice.plugin.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/api/agency-id-guard.test.ts` (`rejectMalformedIdParams` with `onlyUnder`, one hook per path family: each family's answer, other routes untouched) | 2 |
| `apps/server/test/integration/api/account-create.e2e.test.ts` | 6 |
| `apps/server/test/integration/api/account.routes.test.ts` | 15 |
| `apps/server/test/integration/api/agency-agent-caller-id-cache.test.ts` | 5 |
| `apps/server/test/integration/api/agency-agent-caller-ids.test.ts` | 17 |
| `apps/server/test/integration/api/agency-contact-assignment.test.ts` (with AS19 S3(d): a phone-typed hero masked on a masked campaign by the server, `q` still on the stored value) | 17 |
| `apps/server/test/integration/api/agency-ingest-job-owner.test.ts` | ~3 |
| `apps/server/test/integration/api/agency-ingest-check-import.test.ts` (`POST /ingest/jobs/:id/import` and `GET …/skipped.csv` through the real app, IM2, IM3, IM7: the checked file and mapping imported once, a failed or cancelled import lets its check go and Import starts another, a check held in another account refused `check_imported_elsewhere` without its id, a schema without 0042 refused `check_import_unavailable`, refusals by code, a sibling account's check a 404 everywhere, an agent refused, an expired download 410) | 16 |
| `apps/server/test/integration/api/agency-ingest-xlsx.test.ts` (an Excel customer list through the real routes, IM8: the first visible sheet stored as CSV with the sheet named in the 201, the analysis, check, import and both downloads with row N the sheet's row N, a re-import skipped, a CSV upload's `format`, a workbook renamed `.csv`; the refusals in words with nothing stored, the row and column limits as the ingest words them, the size limit as the upload's own 413 even when S3's abort fails, a second Excel upload while one converts a 429 with `Retry-After` (a CSV not held up; a workbook refused before its body is read), the deadline a 422 in words, S3 failing before it reads the CSV an error for that upload only with the slot free for the next, a `#,##0` mobile column imported with its amounts as shown) | 20 |
| `apps/server/test/integration/api/agency-my-campaigns.routes.test.ts` | ~27 |
| `apps/server/test/integration/api/agency-my-contact-actions.test.ts` | 8 |
| `apps/server/test/integration/api/agency-offboarding-staffing.test.ts` | ~17 |
| `apps/server/test/integration/api/agency-performance-access.test.ts` | ~16 |
| `apps/server/test/integration/api/agency-performance-forwarding.test.ts` | ~23 |
| `apps/server/test/integration/api/agency-campaign-attribution.test.ts` | 5 |
| `apps/server/test/integration/api/agency-campaign-abandonment-ceiling.test.ts` | 21 |
| `apps/server/test/integration/api/agency-campaign-abandonment-grace.test.ts` (AG2–AG4: create and PATCH through the real app, the 400s, the audit row, a retry inheriting it, each attempt insert stamping the campaign's grace and a later change leaving the stamp) | 25 |
| `apps/server/test/integration/api/agency-campaign-several-running.test.ts` | 3 |
| `apps/server/test/integration/api/agency-join-staffing.test.ts` | ~4 |
| `apps/server/test/integration/api/agency-runtime-routes.test.ts` | 38 |
| `apps/server/test/integration/api/agency-mobile-presence.test.ts` | 11 |
| `apps/server/test/integration/api/agency-session-conflict-forward.test.ts` | ~13 |
| `apps/server/test/integration/api/agency-spine-export.e2e.test.ts` | ~4 |
| `apps/server/test/integration/api/agency-staffing.routes.test.ts` | ~51 |
| `apps/server/test/integration/api/agency-tenant-isolation.test.ts` | ~12 |
| `apps/server/test/integration/api/auth.routes.test.ts` | ~19 |
| `apps/server/test/integration/api/invite-every-role.test.ts` | 12 |
| `apps/server/test/integration/api/invite-security-audit.test.ts` (with the claim judging the strongest seat, and again under its lock, AX13) | 56 |
| `apps/server/test/integration/api/notification.routes.test.ts` | 6 |
| `apps/server/test/integration/api/phone-number.routes.test.ts` | ~4 |
| `apps/server/test/integration/api/platform-onboarding.e2e.test.ts` | ~2 |
| `apps/server/test/integration/api/super-admin.routes.test.ts` (with a removal that leaves no seat revoking the sign-ins, SEC33) | 54 |
| `apps/server/test/integration/api/tenant.routes.test.ts` | ~17 |
| `apps/server/test/integration/api/user.routes.test.ts` | ~15 |
| `apps/server/test/integration/api/account-access.e2e.test.ts` (rename, the multi-seat list, a member's account access and the multi-account invite through the real middleware, AX1–AX15: the version check, the staffing close by agent reach, the leftover invitation on a revived seat, the user-row lock, the strongest seat issuing a several-account invitation, a revoked seat's invitation moved to a remaining seat and claimed, or revoked; a save that leaves no seat revoking the sign-ins, SEC33) | 40 |
| `apps/server/test/unit/rbac/account-access.test.ts` (who may change whose account access, AX4–AX8, and the panel's `version`) | 28 |
| `apps/server/test/integration/api/voice-routes.test.ts` | ~7 |
| `apps/server/test/integration/api/webrtc-recordings.routes.test.ts` (with a Plivo recording on a regional media host, `aps1.media.plivo.com`, and the Plivo refusals: PL6 as amended 2026-11-18) | 17 |
| `apps/server/test/unit/api/agency-agent-reach.test.ts` | 4 |
| `apps/server/test/unit/api/agency-route-table.test.ts` | 9 |
| `apps/server/test/unit/api/agency-station-route.test.ts` | 2 |
| `apps/server/test/unit/api/listen-route.test.ts` (the listener socket's route: once, its `wsOwner` and handoff label `listen`, the refusals before the token (a token given twice among them), the station rate-limit bucket, the token redacted in spans and in the handoff's own log line) | 5 |
| `apps/server/test/unit/api/core-dispatch.test.ts` | 14 |
| `apps/server/test/unit/api/core-dispatch-stream.test.ts` (a recording streamed through the proxy, the dispatch and a public route, never held whole: first bytes before the carrier ends, a reader that leaves cancels the carrier, the 256 MiB cap cut-off and the declared-length 502, `too_large`; the dispatch rules, a session-owned route refused; SEC84) | 8 |
| `apps/server/test/unit/api/core-route-owners.test.ts` | 6 |
| `apps/server/test/unit/api/platform-agent-reach.test.ts` | 4 |
| `apps/server/test/unit/api/profile-route-auth.test.ts` | 13 |
| `apps/server/test/unit/api/route-table.test.ts` | 3 |
| `apps/server/test/unit/api/voice-route-table.test.ts` | 1 |

### `apps/server/src/api/middleware/`

App-wide middleware: rate limiter and its buckets (per IP, the bearer `ip_auth` bucket, and the per-user bucket the session middleware charges), error handler with the `22P02` backstop, 5xx error mask, session and tenant-context middleware, the membership cache key the tenant context reads and the routes that change a membership delete (`membership-cache-key.ts`), internal tenancy headers and the shape check both plugins run on `X-Tenant-Id` / `X-Account-Id` before any lookup (`scope-header-shape.ts`, docs/tenant-access.md §10), the `X-Client` log context (`client-log-context.ts`: `client`, and `clientApp` / `clientVersion` for an app that names itself, on every log line of a request), and CORS for the API on its own host (`cors.ts`, registered only when `CORS_ALLOWED_ORIGINS` is set; B27).

Files: `agency-error-handler.ts`, `auth.middleware.ts`, `client-log-context.ts`, `cors.ts`, `error-handler.middleware.ts`, `error-mask.middleware.ts`, `headers.ts`, `membership-cache-key.ts`, `rate-limit-defaults.ts`, `rate-limit.middleware.ts`, `scope-header-shape.ts`, `tenant-context.middleware.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/api/middleware/cors.test.ts` | 5 |
| `apps/server/test/unit/api/middleware/error-handler.middleware.test.ts` | 11 |
| `apps/server/test/unit/api/middleware/error-mask.integration.test.ts` | 5 |
| `apps/server/test/unit/api/middleware/error-mask.middleware.test.ts` | 21 |
| `apps/server/test/unit/api/middleware/headers.test.ts` | 2 |
| `apps/server/test/unit/api/middleware/rate-limit.app-scope.test.ts` | 8 |
| `apps/server/test/unit/api/middleware/rate-limit.middleware.test.ts` | 46 |
| `apps/server/test/unit/api/middleware/rate-limit.media-upgrade.test.ts` (one count for every form of the media route; Redis away) | see the file |
| `apps/server/test/unit/api/middleware/rate-limit.scope.test.ts` | 3 |
| `apps/server/test/unit/api/middleware/rate-limit.user-bucket.test.ts` | 4 |
| `apps/server/test/unit/api/middleware/tenant-context.middleware.test.ts` | 25 |
| `apps/server/test/unit/api/client-log-context.test.ts` | 4 |

### `apps/server/src/api/responses/`

Response serialisers for campaigns and calls. A tenant-facing call's `error_message` is the
vendor-free sentence for its `error_code` (`call-error-message.ts`), never the row's raw text
(kept in the row and the logs). `formatWebRtcCallResponse` takes the call's `analysis_delay` as a
required argument (decision AD1) and serves it only beside `pending`. No AI vendor or model reaches
a tenant: `call_analysis` goes out without `_meta` (`tenantCallAnalysis`) and `transcript_meta`
as an allow-list (`tenantTranscriptMeta`: language, duration, turn count, time, diarization),
so the transcriber's vendor, model and `source_url` stay in the row.

Files: `agency-campaign.response.ts`, `call-error-message.ts`, `webrtc-call.response.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/branding/call-error-message.test.ts` | 13 |
| `apps/server/test/unit/api/webrtc-call-response-ai-vendor.test.ts` | 5 |

### `apps/server/src/api/routes/`

Route handlers. Public API layer: `auth`, `tenant`, `account`, `user`, `invites`, `notification`, `feature-flags`, `super-admin*`, `proxy-agency-*`, `dnc`, `phone-number`, `call-analysis-profiles`. Internal handler instance: `agency.routes.ts`, `agency-campaigns.routes.ts`, `agency-agents.routes.ts`. Voice engine: `webhooks.routes.ts`, `webrtc-call.routes.ts`. The agency area's one session-less route: `webhooks/report-rendered.ts` (`POST /webhooks/reports/rendered`, the report renderer's HMAC-signed callback, registered by `agencyWebhooksPlugin` beside the agency plugin, in the limiter's `webhook` bucket). Reports: `proxy-agency-reports.routes.ts` with `proxy-agency-reports/` (`runs.ts`, `subscriptions.ts`, `shared.ts`: the injectable deps, the flag gate, `resolveReportTarget`). Analysis: `webrtc-recordings.routes.ts`.

Route families: a large plugin keeps its exported function, hooks and module note in `<family>.routes.ts` and registers its routes from `<family>/` on the same instance, so the hooks apply to every one of them and the area plugins are unchanged: `agency/` (sessions, attempts, the soft phone's internal handlers and their refusal statuses and envelope, the agent's dial of one of their own contacts, `my-contact-call.ts`, shared helpers), `agency-campaigns/` (guards with the `ownedCampaign` preHandler, crud with the batched `GET /summaries`, stats, spine, retry, lifecycle), `proxy-agency-campaigns/` (ownership, crud, stats, activity, spine with the CSV export drain, lifecycle, retry, ingest), `proxy-agency-performance/` (the per-agent pairs, the whole-floor reads, shared), `proxy-agency-staffing/` (the `my-*` reads, campaign agents), `proxy-agency-softphone/` (the soft phone, docs/softphone.md §6: sessions and the switch, calls, reads, settings, shared actor / flag / envelope / enrichment), `proxy-agency-assignment/` (contact assignment, served without an internal handler hop: the supervisor's preview, commit, progress and history; the agents' dedicated caller IDs, `agent-caller-ids.ts`, DN5: list, set, release, only the set behind the flag (DN9); the agent's own contacts (`my-contacts.ts`; the summary's `caller_id` falls back to null when its read fails, `my-contacts-summary-caller-id.test.ts`; on a pool campaign its `queue` falls back to the tally's earliest open contact when the campaign probe fails, `my-contacts-summary-queue.test.ts`) and their actions, retry and the per-contact call; the shared flag gate and refusals), `proxy-agency-insights/` (the campaign insights reads, docs/insights.md "API": summary, readiness, allocation, uploads in `as-of-now.ts`; activity, trends, health in `range.ts`; Home's board `GET /home` in `home.ts`, B28a, after `agency.supervise` the account scope then the dialer flag; their query refused `400 invalid_insights_query` after the guards; the shared guard chain after `agency.supervise`: dialer flag, id shape, ownership probe), `proxy-agency-customers/` (customer history, docs/customer-history.md §2, served without an internal handler hop: `search.ts`, `timeline.ts`, `export.ts`, `options.ts` (`GET /customers/options`, the search box's default calling code); `shared.ts`, the guard chain after `agency.customer_history.read` (dialer flag, then the per-user search cap for search and export), the family's own JSON parser (`useFamilyJsonParser`: a body that is not JSON is `400 invalid_search_request`), the refusal bodies, the search lookup, `no-store` and the audit row), `super-admin/` (login, own account, tenants, admins, concurrency). Source-text guards read a whole family (`test/helpers/route-source.ts`).

Shared helpers (`helpers/`): `analysis-delay.ts` (`analysisDelayForRecord`, why a `pending` summary is held up, read from the analysis queue for the attempt detail and the soft-phone detail's media leg only while pending; a failed read is logged and answers null, decision AD1), `audit-marker.ts` (`takeAuditMarker`, the one taker of an internal answer's audit marker: the push devices', the soft-phone exit's, the inbound close's), `create-account.ts` (`createTenantAccount`, the one account create both `POST /accounts` and the super-admin route make: one transaction under a lock on the tenant row, the name rule, the slug, and the zero-call settings row for a tenant admin's create), `core-campaign.ts` (`fetchOwnedCoreCampaign`, the one campaign ownership probe; `ownedCoreCampaignOnce`, that probe read at most once per request; and `stringField`), `audit-bounds.ts` (`boundedSelector`, the bounded filters of an audit row: the retry routes and the customer-history export), `live-stats.ts` (`liveStats`, the stats strip through the internal handler, shared by the Insights summary route and the campaign report's builder; `liveStatsRead` for Home's board, which says whether the read ran for it and can read past the shared read), `csv-attachment.ts` (the `Content-Disposition` pair: `attachmentHeader` for any extension, also the report downloads' presigned URLs; `csvAttachmentHeader`), `dialer-gate.ts` (`dialerEnabled`, the agency-dialer flag gate of the Insights and customer-history families), `drain-pages.ts` (the CSV exports' page loop), `parse-or-400.ts` (one 400 per validation dialect), `path-params.ts`, `query-string.ts` (`definedQueryString`, a validated query as `callCore`'s string map: the soft phone's call list and the Missed list), `recording-played-audit.ts` (`auditRecordingPlayed`, docs/security.md SEC83: the `agency_call.recording_played` row the attempt, inbound and soft-phone recording routes write once bytes go out, ids only), `read-cursor.ts` (`readKeysetCursor`), `refusal.ts` (`sendRefusal`, the contact-assignment routes' `{ error, code, message, details? }` body), `settled.ts` (`settledValue`: independent reads started together, answered in order), `campaign-patch.ts` (`patchCampaignConfig`, the campaign settings PATCH as one function that answers: `PATCH /proxy/agency/campaigns/:id` and a campaign template's apply, CT16), `campaign-template-refusal.ts` (`sendTemplateRefusal`, the campaign template refusal body), `tenant-wide-seat.ts` (`tenantWideSeatRefused`, AA1's organisation-wide seat for `POST /accounts` and organisation templates, CT3).

Mode B's routes: `proxy-agency-push-devices.routes.ts` over `agency/push-devices.ts` (`/proxy/agency/push-devices/:deviceId`: `GET`, `PUT`, `PATCH`, `DELETE`, `POST …/test-ring` at one per 10 s per agent and device; own devices only; audited opt-in changes and removals) and `proxy-agency-inbound-ring.routes.ts` over `agency/inbound-ring.ts` (`/proxy/agency/inbound/calls/:id/ring/{answering,decline,accept}`: the first two with the offer token only, 30 a minute per IP, a uniform 404; `accept` with the agent's session and `agency.station.connect`, the station claim and the station bootstrap; audited accept and decline). `agency/device-away.ts` takes `away_ring` (its refusals, the `device_away ↔ away_ring` switch, which takes an away pause left queued) and declines a ring not yet answered on `device_away` (IQ83) and `agency/helpers.ts`'s `claimStationOrReply` ends `away_ring` on a take-over.

Live call listening (docs/listening.md §4 "As built (phase 3)"): `proxy-agency-live-calls.routes.ts` (`GET /proxy/agency/live-calls`, `GET …/:callId/number`, `POST …/:callId/listen`: the permission, then the consent flag, the edge checks, names, masking, `listenable` for the caller, the grant's own refusals and `callCore`), `proxy-agency-listen.routes.ts` (the listener socket, `wsOwner` by the agent's session, also on the media worker's app), `agency/live-calls.ts` (internal `GET /live-calls`, owner `none`, and `POST /listen-grants`, owner `body_session`), `helpers/listen.ts` (the refusal bodies and statuses, the flag's refusal, the withheld number's rule and its reveal's `404 live_call_number_withheld`, `callListenSessions` for the call details' `listen_sessions`).

The Live floor (B28b): `proxy-agency-floor.routes.ts` (`GET /proxy/agency/floor` and `GET /proxy/agency/promises/summary`: `agency.supervise`, the account scope, the dialer flag, then the query's 400 (`invalid_floor_query`, `invalid_promises_query`); never cached; the floor through `callCore` to the internal `agency/floor.ts` (`GET /floor`, owner `none`: the floor's rows, the live list's calls, liveness, today's conversations cached 30 s per account), with names and each call's listenability by the live list's `notListenableReason` only while listening is on (an unreadable flag store makes no call listenable, never the floor a 503); the promises summary from `AgencyPromiseSummaryRepository`, this layer's own read). Agent station: each row's `disconnected_since` (BE-11, the runtime's in-memory station detach times, `runtime.stationDisconnects`: `agency/station-detach-times.ts`, kept by `StationRegistry` in one process and by the primary's `StationDirectory` with media workers), and `GET /proxy/agency/floor/alerts` (AS16: the same guards, never cached; the internal `GET /floor/alerts`, owner `none`, judges the account's alerts with `agency/floor-alerts.ts` (`buildFloorAlerts`: `help`, `break_over` past the reason's limit, `disconnected` for a working agent's station gone 20 s or more and still gone; ids `<kind>:<session>:<instant the condition began>`); the public layer names the agents and drops `help` alerts while floor assist is off or unreadable).

Floor assist (LF4, LF5, LF11): `proxy-agency-floor-assist.routes.ts` (`POST`/`DELETE /proxy/agency/sessions/:id/help`, `agency.station.connect`, and `POST /proxy/agency/sessions/:id/messages`, `agency.supervise`: then the account scope, then `agency_floor_assist_enabled` (`403 floor_assist_disabled`); the actor from the session, the text trimmed and bounded, the sender's name) through `callCore` to the internal `agency/floor-assist.ts` (`POST /sessions/:id/help` and `/help/cancel`, owner `session_param`, behind `requireOwnedSession`, in any state of the live session (agent station BE-9: the state recorded as `state_at_raise`, `helpStateAtRaise`; `help_not_on_call` is no longer sent); `POST /supervisor-messages`, owner `body_session`: a session of the caller's account (else the uniform 404), whose station can receive it (`409 agent_not_live`)).

The account's callbacks (LF1, LF22): `proxy-agency-callbacks.routes.ts` (`GET /proxy/agency/callbacks?due=&campaign_id=&cursor=&limit=`: `agency.supervise`, the account scope, the dialer flag, then the query's 400 `invalid_callbacks_query`; never cached; the account's active campaigns, then one keyset page of their open callbacks from `AgencyCallbacksRepository`, this layer's own read, the owners named) over `agency/callbacks-list.ts` (the query's rules and a row's shape, pure: the customer's name by `matchName`, the campaign's `name` role first, else the guess, AS19 S1, never the number).

The account's call settings (docs/call-log.md §5, CL17–CL24): `proxy-agency-call-settings.routes.ts` (`GET` / `PUT /proxy/agency/call-settings`, `agency.calls.manage`, the account scope, behind neither the soft phone's flag nor inbound's, never cached: the setting "Every call must belong to a campaign" with its readiness, the live inbound routes with no campaign for unknown callers, the agents on no running campaign (`agentsWithoutCampaign`) and the last 30 days' calls filed under none; the switch refused `422 default_campaign_required` naming the routes, under the account's call-settings lock; audited `agency_call_settings.updated`; and `GET /proxy/agency/campaigns/:id/inbound-default-routes`, `agency.supervise`, the routes that file unknown callers under a campaign; and `GET /proxy/agency/dialling-limits`, `agency.campaigns.read`, the organisation's calling ceiling and highest pause limit for the console, docs/security.md SEC19b; and `PUT /proxy/agency/call-settings/calling-window`, `agency.calls.manage`, the account's calling window for calls with no campaign, refused when wholly outside the organisation's ceiling (`windowMeetsCeiling`), audited `agency_call_settings.calling_window_updated` in its own transaction, docs/security.md SEC19c). The public layer's own SQL, as the callbacks list. The setting is enforced where calls are made and saved: `SoftphoneService.placeCall` (`campaign_required`), `InboundCallService.submitDisposition` and its `setCampaign` / `campaignOptions`, the inbound route writes (`defaultCampaignRequired` in `agency/inbound.ts`), with `softphone/taggable-campaign.ts` the one rule for which campaigns an actor may log a call to. The catch-all rule (CL8) is in `PacingEngine.maybeFinalize` and the Start gate (`agency-campaigns/lifecycle.ts`).

The account's MagickVoice link (docs/integrations.md §2, MV13–MV19): `proxy-agency-integrations.routes.ts` (`GET`, `POST`, `DELETE /proxy/agency/integrations/magickvoice`, `POST …/verify`, `POST …/rotate`: `agency.integrations.manage`, the account scope, then `agency_automations_enabled` on the `POST`s only (`GET` and `DELETE` skip it, MV19); the service in `agency/integrations/`, refusals as `errors.ts` §11 with the server's words, our own 503s kept past the 5xx mask; audited `agency_integration.*`).
A campaign's automation run log (docs/integrations.md §7, MV56–MV63): `proxy-agency-automation-runs.routes.ts` (`GET /proxy/agency/campaigns/:id/automation-runs`, the Call log's floor and scope: `agency.supervise`, the account scope, the dialer's flag, the campaign's tenant and account (404); not behind `agency_automations_enabled`; never cached; served from SQL by `ActionRunLogRepository`).

Retrying a call's summary (docs/call-log.md §11, CL53–CL60): `proxy-agency-analysis-retry.routes.ts` (`POST /proxy/agency/calls/:id/retry-analysis`, `GET /proxy/agency/calls/analysis-failures` and `POST …/analysis-failures/retry`, all `agency.supervise`: the account scope, the call's or campaign's 404, the `agency_call_analysis` flag, the account's `analyze_calls`, the server's analysis (503 unmasked); one call's 409s; the repository's `requeueForManualRetry`, `countRetryableFailed` and `requeueFailedForRetry`; the worker woken; audited `agency_call.analysis_retried` and `agency_call.analysis_retried_bulk`; behind the dialer's flag). Tests: `test/integration/api/analysis-retry.test.ts` (every role, every gate and refusal in order, the dialer flag, a lost race, the requeued row, the audit rows, the campaign filter, another tenant's campaign, a bulk retry claimed after a live job; mutation-checked).

The account's All calls and the agent's My calls (docs/call-log.md §7, CL31–CL38): `proxy-agency-call-lists.routes.ts` (`GET /proxy/agency/calls`, `agency.supervise`: the campaign Call log's read at the account's scope, its query and `campaign_id` (a campaign, read at that campaign's own scope once it is known to be the account's, or `none`), each row's campaign named, `counts` on request and the account's `rule`; `GET /proxy/agency/my-calls`, `agency.station.connect`: the caller's own calls, the subject the session's user, numbers in full only where every campaign the row names says exactly `full` (an inbound row filed under none is masked by its matched campaign's setting), no media, `counts` (what is owed, never narrowed) and, with To follow up, `callbacks_due` from My day's call-later read on each campaign the caller is on (`myCallbacksDue`), narrowed by `campaign_id` as the rows are; both behind the dialer's flag, never cached, reading the repositories directly as My day does).

The agent's own day (agent station BE-1 to BE-3): `proxy-agency-my-day.routes.ts` (`GET /proxy/agency/my-day?campaign_id=`: `agency.station.connect`, the caller as the subject, the account scope, the dialer flag, then the query's 400 `invalid_my_day_query`; the campaign in the caller's account and the caller staffed on it or holding a live session on it, else 403 `not_staffed`; never cached; served by the public layer from SQL, `AgencyMyDayRepository`, through `buildMyDay`).

The account's abandon clips (docs/predictive.md PR5, PR16): `proxy-agency-campaigns/abandon-clips.ts` (`GET /proxy/agency/abandon-clips` and `GET …/:id/audio`, `agency.campaigns.read`; `POST /proxy/agency/abandon-clips`, `agency.campaigns.write`; the account scope first, then through `callCore`, where the internal handlers' `gate` is the dialer flag; the upload is the inbound recording's pipeline: multipart in its own sub-plugin at the inbound limits, storage checked first, `prepareInboundRecording` (the storage check, the multipart read and the decode in `helpers/recording-upload.ts`, shared with the inbound upload), the object under `inbound-audio/<tenant>/<account>/`, deleted again when the record is refused or fails; audited `agency_abandon_clip.uploaded`; the preview's headers from `helpers/audio-preview.ts`, shared with the inbound preview), its internal handlers `agency-campaigns/abandon-clips.ts` (`GET`/`POST /agency-campaigns/abandon-clips`, `GET …/:id/audio`: the key proved the request account's, the file row and the announcement written in one transaction, a name taken `409 abandon_clip_name_taken`, an unknown, inactive or other account's id `404 announcement_not_found`) over `db/repositories/agency/abandon-clip.repository.ts` (the account's active audio announcements joined to their files, tenant and account scoped on both). Tests: `test/unit/api/routes/proxy-agency-abandon-clips.routes.test.ts`, `test/integration/api/abandon-clips-routes.test.ts` (with a campaign PATCH taking the clip and a predictive create made possible by it); the floors from the source in `proxy-agency-campaigns.routes.test.ts`.

The listening history (docs/listening.md §12, LS19): `proxy-agency-listen-history.routes.ts` (`GET /proxy/agency/listen-history` and `.csv`: `agency.supervise`, then the consent flag, a flag store outage `503 listen_unavailable`, the query checked at the edge, names and masking; the CSV drained under a row ceiling and a time budget, masked, audited `agency_listen_sessions.exported`), the internal `agency/listen-history.ts` (`GET /listen-history`, owner `none`: one keyset page of visits) and `helpers/listen-history-query.ts` (the query schemas both layers use). The super-admin flag routes serve and enforce a flag's handling policy (`feature-flags/flag-policies.ts`, LS20).

Files: `account.routes.ts`, `agency-agents.routes.ts`, `agency-campaigns.routes.ts`, `agency-campaigns/abandon-clips.ts` (the abandon clips' internal handlers), `agency-campaigns/archive.ts` (archive and restore a draft or stopped campaign, AR1–AR7), `agency-campaigns/crud.ts`, `agency-campaigns/guards.ts`, `agency-campaigns/lifecycle.ts`, `agency-campaigns/retry.ts`, `agency-campaigns/spine.ts`, `agency-campaigns/stats.ts`, `agency.routes.ts`, `agency/attempts.ts`, `agency/device-away.ts`, `agency/floor.ts`, `agency/floor-assist.ts`, `agency/helpers.ts`, `agency/my-contact-call.ts`, `agency/redial.ts`, `agency/sessions.ts`, `agency/softphone-answer.ts`, `agency/softphone.ts`, `auth.routes.ts`, `call-analysis-profiles.routes.ts`, `client-config.routes.ts`, `dnc.routes.ts`, `feature-flags.routes.ts`, `helpers/analysis-delay.ts`, `helpers/audit-bounds.ts`, `helpers/audit-marker.ts`, `helpers/call-log-query.ts` (the call lists' `?type=`), `helpers/core-campaign.ts`, `helpers/close-agency-staffing.ts` (an offboarding's or an access change's staffing tidy-up), `helpers/create-account.ts` (create and rename, AA1–AA3, AX1), `helpers/csv-attachment.ts`, `helpers/dialer-gate.ts`, `helpers/drain-pages.ts`, `helpers/live-stats.ts`, `helpers/parse-or-400.ts`, `helpers/path-params.ts`, `helpers/query-string.ts`, `helpers/read-cursor.ts`, `helpers/recording-played-audit.ts`, `helpers/refusal.ts`, `helpers/settled.ts`, `helpers/softphone-list-query.ts`, `helpers/station-device.ts` (the device fields' edge schema, OS3), `invites.routes.ts`, `notification.routes.ts`, `phone-number.routes.ts` (with the organisation's numbers, AN3–AN12), `proxy-agency-campaigns/caller-id-standing.ts` (AN7), `proxy-agency-agent.routes.ts`, `proxy-agency-analysis-retry.routes.ts`, `proxy-agency-assignment.routes.ts`, `proxy-agency-assignment/agent-caller-ids.ts`, `proxy-agency-assignment/my-contact-actions.ts`, `proxy-agency-assignment/my-contacts.ts`, `proxy-agency-assignment/shared.ts`, `proxy-agency-assignment/supervisor.ts`, `proxy-agency-call-lists.routes.ts`, `proxy-agency-calls.routes.ts`, `proxy-agency-campaigns.routes.ts`, `proxy-agency-floor.routes.ts`, `proxy-agency-callbacks.routes.ts`, `proxy-agency-floor-assist.routes.ts`, `proxy-agency-campaigns/activity.ts`, `proxy-agency-campaigns/abandon-clips.ts` (the account's abandon clips: list, upload, preview), `proxy-agency-campaigns/archive.ts` (the console's archive and restore, `agency.campaigns.write`, with the session's user as who archived it, AR6), `proxy-agency-campaigns/carriers.ts`, `proxy-agency-campaigns/crud.ts`, `proxy-agency-campaigns/ingest.ts`, `proxy-agency-campaigns/lifecycle.ts`, `proxy-agency-campaigns/ownership.ts`, `proxy-agency-campaigns/retry.ts`, `proxy-agency-campaigns/spine.ts`, `proxy-agency-campaigns/stats.ts`, `proxy-agency-customers.routes.ts`, `proxy-agency-customers/export.ts`, `proxy-agency-customers/options.ts`, `proxy-agency-customers/search.ts`, `proxy-agency-customers/shared.ts`, `proxy-agency-customers/timeline.ts`, `proxy-agency-insights.routes.ts`, `proxy-agency-insights/as-of-now.ts`, `proxy-agency-insights/home.ts`, `proxy-agency-insights/range.ts`, `proxy-agency-insights/shared.ts`, `proxy-agency-my-day.routes.ts`, `proxy-agency-performance.routes.ts`, `proxy-agency-performance/floor.ts`, `proxy-agency-performance/per-agent.ts`, `proxy-agency-performance/shared.ts`, `proxy-agency-softphone.routes.ts`, `proxy-agency-softphone/calls.ts`, `proxy-agency-softphone/reads.ts`, `proxy-agency-softphone/sessions.ts`, `proxy-agency-softphone/settings.ts`, `proxy-agency-softphone/shared.ts`, `proxy-agency-staffing.routes.ts`, `proxy-agency-staffing/campaign-agents.ts`, `proxy-agency-staffing/my.ts`, `proxy-agency-station.routes.ts`, `super-admin-account-settings.routes.ts`, `super-admin-feature-flags.routes.ts`, `super-admin-phone.routes.ts`, `super-admin-gossip-trunks.routes.ts`, `super-admin-telephony-credentials.routes.ts`, `super-admin-telephony-credentials/inbound.ts`, `super-admin-usage-counts.routes.ts`, `super-admin.routes.ts`, `super-admin/account.ts`, `super-admin/admins.ts`, `super-admin/concurrency.ts`, `super-admin/login.ts`, `super-admin/tenants.ts`, `tenant.routes.ts`, `user.routes.ts`, `user/access.ts` (a member's account access, AX4–AX9), `webhooks.routes.ts`, `webhooks/plivo-inbound.ts`, `webhooks/plivo.ts`, `webhooks/twilio-inbound.ts` (Twilio's inbound answer, status and fallback routes, docs/twilio.md §2.10), `webhooks/twilio.ts` (Twilio's answer, status and recording callbacks of a bridge leg, the signature and its replay key, `twilioCallbackPublicUrl`, docs/twilio.md §2.7), `webrtc-call.routes.ts` (with `PSTN_STREAM_ROUTES`: the query form and the two path-token forms, TW8), `webrtc-recordings.routes.ts`, `proxy-agency-inbound-ring.routes.ts`, `proxy-agency-push-devices.routes.ts`, `agency/inbound-ring.ts`, `agency/push-devices.ts`, `proxy-agency-listen-history.routes.ts`, `proxy-agency-live-calls.routes.ts`, `proxy-agency-listen.routes.ts`, `agency/listen-history.ts`, `agency/live-calls.ts`, `helpers/listen-history-query.ts`, `helpers/listen.ts`, `proxy-agency-compare.routes.ts`, `proxy-agency-compare/read.ts`, `proxy-agency-compare/shared.ts`, `proxy-agency-compare/views.ts` (Compare agents, under `apps/server/src/agency/compare/`), `proxy-agency-team-performance.routes.ts` (Team performance, under `apps/server/src/agency/team-performance/`), `proxy-agency-coaching.routes.ts`, `proxy-agency-coaching/calls.ts`, `proxy-agency-coaching/plans.ts`, `proxy-agency-coaching/read.ts`, `proxy-agency-coaching/settings.ts`, `proxy-agency-coaching/shared.ts` (talking style coaching, under `apps/server/src/agency/coaching/`), `proxy-agency-campaign-templates.routes.ts`, `proxy-agency-campaign-templates/apply.ts`, `proxy-agency-campaign-templates/read.ts`, `proxy-agency-campaign-templates/shared.ts`, `proxy-agency-campaign-templates/validate.ts`, `proxy-agency-campaign-templates/write.ts`, `helpers/campaign-patch.ts`, `helpers/campaign-template-refusal.ts`, `helpers/tenant-wide-seat.ts` (campaign templates, under `apps/server/src/agency/campaign-templates/`)

| Test file | Cases |
|---|---|
| `apps/server/test/unit/api/routes/account.routes.test.ts` (with the multi-seat list, AX11, and rename, AX1) | 49 |
| `apps/server/test/unit/api/routes/call-analysis-profiles.test.ts` | 21 |
| `apps/server/test/unit/api/routes/feature-flags-client.test.ts` | 3 |
| `apps/server/test/unit/api/routes/feature-flags-internal.test.ts` | 22 |
| `apps/server/test/unit/api/routes/helpers/core-campaign.test.ts` | 4 |
| `apps/server/test/unit/api/routes/helpers/create-account.test.ts` | 15 |
| `apps/server/test/unit/api/routes/helpers/csv-attachment.test.ts` | 11 |
| `apps/server/test/unit/api/routes/helpers/live-stats.test.ts` (the read-past header sent only when asked; an answer shared unless the handler says its read ran for the call) | 7 |
| `apps/server/test/unit/api/routes/helpers/parse-or-400.test.ts` | 4 |
| `apps/server/test/unit/api/routes/helpers/path-params.test.ts` | 3 |
| `apps/server/test/unit/api/routes/helpers/refusal.test.ts` (with `retryAfterSeconds`, `Retry-After` and `retry_after_seconds` after the message; mutation-checked) | 4 |
| `apps/server/test/unit/api/routes/invites.routes.test.ts` (with the claim re-checking the claimant's listens, LS22 l, without waiting for it, LS22 w) | 142 |
| `apps/server/test/unit/api/routes/membership-fail-closed.test.ts` | 7 |
| `apps/server/test/unit/api/routes/notification.routes.test.ts` | 14 |
| `apps/server/test/unit/api/routes/phone-numbers-byoc-merge.test.ts` | 6 |
| `apps/server/test/unit/api/routes/client-config.routes.test.ts` | 28 |
| `apps/server/test/unit/api/routes/plivo-webhooks.test.ts` (a call or credential that could not be read is a 503, one with no account a 403) | 37 |
| `apps/server/test/unit/api/routes/twilio-webhooks.test.ts` (each refusal of docs/twilio.md §2.7: bad call id, token, no adapter, signature; a replayed status or recording refused, a failed one giving its key back; a repeated answer answered with the same plan; the URL rebuilt from env, never the Host; a call or credential that could not be read, or a recording URL not written, is a 503 with the key given back, never a 403) | — |
| `apps/server/test/unit/api/routes/twilio-inbound-webhooks.test.ts` (the inbound answer, status and fallback routes: verified over the stored URL, token, another account's `AccountSid`, the status replay key failing open when Redis cannot answer, a repeated token refused, a credential that could not be read a 503 (the fallback message on the answer), each decision as TwiML, the budget) | — |
| `apps/server/test/unit/api/routes/plivo-inbound-webhooks.test.ts` (the inbound answer, hangup and fallback routes: verified over the stored URL, token, nonce (503 when Redis cannot answer: fails closed), each decision rendered, the budget and its abort signal; the carrier's `Duration` passed to the router; a credential that could not be read a 503, the fallback message on the answer) | 24 |
| `apps/server/test/unit/api/routes/proxy-agency-carriers.test.ts` | 7 |
| `apps/server/test/unit/api/routes/proxy-agency-abandon-clips.routes.test.ts` (the abandon clips' public layer: what reaches the internal handler, the object stored under the account and deleted again on a refused or failed record, the audit row, the upload refusals before anything is stored, the preview's headers and its not-found) | 15 |
| `apps/server/test/integration/api/abandon-clips-routes.test.ts` (the abandon clips through the real app on real Postgres: upload, name taken, scoping, a campaign PATCH and a predictive create taking the clip, a viewer, an agent, the dialer flag) | 12 |
| `apps/server/test/unit/api/routes/proxy-feature-flags.routes.test.ts` | 4 |
| `apps/server/test/unit/api/routes/super-admin-account-settings.test.ts` | 24 |
| `apps/server/test/unit/api/routes/super-admin-accounts.test.ts` | 46 |
| `apps/server/test/unit/api/routes/super-admin-feature-flags.test.ts` (with `agency_live_listen_enabled`'s handling policy: on the catalog and the detail read, a reason to turn it on, the bulk and global refusals, LS20; with `agency_predictive_enabled`'s handling policy) | 45 |
| `apps/server/test/unit/api/routes/super-admin-memberships.test.ts` (with the role change and removal re-checking listens, LS10, without waiting for it, LS22 w; a removal of the last seat revoking the sign-ins, SEC33) | 66 |
| `apps/server/test/unit/api/routes/super-admin-phone.test.ts` | 22 |
| `apps/server/test/unit/api/routes/super-admin-telephony-credentials.test.ts` | 99 |
| `apps/server/test/unit/api/routes/super-admin-usage-counts.test.ts` | 23 |
| `apps/server/test/unit/api/routes/tenant.routes.test.ts` | 9 |
| `apps/server/test/unit/api/routes/user-cache-invalidation.wiring.test.ts` | 4 |
| `apps/server/test/unit/api/routes/user-invite-mailer-isolation.test.ts` | 6 |
| `apps/server/test/unit/api/routes/user-offboarding-staffing.test.ts` | 30 |
| `apps/server/test/unit/api/routes/user.routes.test.ts` (with an invite, a role change and a removal re-checking listens, LS22 l, without waiting for it, LS22 w) | 47 |
| `apps/server/test/unit/api/routes/voicelink-webhooks.test.ts` | 4 |
| `apps/server/test/unit/api/routes/webrtc-recordings.test.ts` | 6 |
| `apps/server/test/unit/agency/proxy-agency-softphone.routes.test.ts` (with SEC81's refused pointer and SEC83's recording-played row) | 52 |
| `apps/server/test/unit/agency/device-away-break.test.ts` | 77 |
| `apps/server/test/unit/agency/softphone-internal-routes.test.ts` (with AS19 S3(b): each campaign the bootstrap describes carries its own `phone_display`, an unknown or missing one `full`) | 59 |
| `apps/server/test/integration/api/promise-to-pay-routes.test.ts` | 23 |
| `apps/server/test/integration/api/softphone-routes.test.ts` (CL1: a call back placed over HTTP keeps its link to the missed call, and a link that does not hold is dropped with the call still placed; an override whose audit row cannot be written is not placed, SEC104) | 31 |
| `apps/server/test/integration/api/agency-call-log-inbound.test.ts` (inbound calls in the campaign Call log, docs/call-log.md §4, real Postgres through the real app: the three types on one keyset and a tie across two tables, what is and is not a row, an inbound row's facts, a missed call and its call back, the chips' counts, To follow up and the dates and that it follows Mark handled and Reopen, every filter on an inbound call, the export's rows and columns, the Call page's read with its 404s and its floor, the arrival filing a matched call, `isMissedCallFrom`, the inbound branch planned on 0070's index; mutation-checked) | 21 |
| `apps/server/test/integration/api/agency-calls-by-type.test.ts` (Calls by type, docs/call-log.md §6, real Postgres through the real app: a campaign's inbound figures on Insights, `/stats` and the report dataset beside the Call log's chip counts for the same campaign and window; a missed call and its call back, a call back that never dialled, Mark handled, the dial the customer's call stopped; a call counted under the campaign it is filed under; the dialler's figures untouched; the table the renderer draws; the statement's plan) | 15 |
| `apps/server/test/unit/agency/insights-outcomes-by-type.test.ts` (the outcomes of the three call types merged into one table, and the inbound figures' statement held to the Call log's SQL fragments) | 7 |
| `apps/server/test/integration/api/agency-all-calls.test.ts` (All calls and My calls, docs/call-log.md §7, real Postgres through the real app: the account's calls of every type on one keyset, the campaign names, the type, campaign, "none" and agent filters, the counts, the rule, the floor; an agent's own rows and nobody else's, no number its campaign hides in any response, the matched campaign's mask on a call filed under none, no media, To follow up and the callbacks due and their Campaign filter, one Missed row by its id, Mark handled; the dialler branch at the account's scope planned on 0072's index) | 21 |
| `apps/server/test/integration/agency/call-list-staffed-campaigns.test.ts` (`AgencyCallListRepository.staffedCampaigns` on real Postgres: the columns and the order, an archived campaign, another account's, a closed staffing row, a colleague's and another tenant's left out) | 3 |
| `apps/server/test/unit/agency/call-lists.test.ts` (the number an agent may see, the agent's row for each type and what it never carries, the labels, the callbacks' merge, the Call log's query parsed for every scope; My calls for agents, docs/call-log.md §12: the play hint per campaign and only on a call put through, an open Missed row's outcome strip by its own or matched campaign, a number-like name masked, the contact's campaign masking the row, the outcome filter's offer and refusals, the customer chip's words) | 23 |
| `apps/server/test/integration/api/my-calls-agent-filters.test.ts` (My calls for agents, docs/call-log.md §12, real Postgres through the real app: the outcome filter on every type and each refusal, an empty one included; the play hint per campaign and the recording route refusing every row it hides, a call never put through as `no_recording`; one customer's calls, their one 404 and a colleague's; the chip, the rows and the callbacks due masked; an unfiled Missed row judged by its matched campaign; a leg that asked for no recording refused before any audit row, another account's customer, a customer's callback past the cap, a campaign id in capitals) | 19 |
| `apps/server/test/integration/api/softphone-policy-routes.test.ts` | 18 |
| `apps/server/test/unit/api/routes/proxy-agency-reports.routes.test.ts` | 49 |
| `apps/server/test/unit/api/routes/proxy-agency-floor.routes.test.ts` (the Live floor's public layer, B28b: RBAC, the account scope, the dialer flag, then the query's 400 on both routes, never cached; the floor named, no number, listenability by the live list's rule only while listening is on, one snapshot of the account's flags per poll, served when the flag store cannot be read, the internal handler's refusal passed through and an unrecognised body a 502; the promises summary's shape and window; each row's `help` only while floor assist is on, an unreadable flag serving none (LF4, LF11), each row's `break_limit_minutes`, the limit of the reason the agent is on; BE-11 `disconnected_since` served; AS16 `GET /floor/alerts`: the guards in order, never cached, the alerts named in the handler's order, `help` alerts dropped while floor assist is off or unreadable, no names read for none, a refusal passed through, an unrecognised body a 502) | 19 |
| `apps/server/test/unit/api/routes/proxy-agency-floor-assist.routes.test.ts` (floor assist's public layer, LF4, LF5, LF11: the real RBAC (every role reaches its own Need help; messages `agency.supervise` only), the account scope then the flag (`403 floor_assist_disabled` on all three routes before anything is forwarded, an unreadable flag failing closed), the actor from the session never the body, the DELETE as the internal `/help/cancel`, the trimmed text and its 400 (a NUL or another control character included), the sender's name (a long one cut, never refused), the internal handler's answers passed through) | 15 |
| `apps/server/test/unit/api/routes/proxy-agency-callbacks.routes.test.ts` (LF22, the account's callbacks list's public layer: RBAC, the account scope, the dialer flag, then the query's 400 `invalid_callbacks_query`, never cached; each campaign's callback codes and local midnight handed to the read; the rows named, the customer's name (the `name` role first, AS19 S1) never the number; the page and its microsecond cursor; a campaign not the account's answers no rows) | 9 |
| `apps/server/test/unit/api/routes/proxy-agency-live-calls.routes.test.ts` (live calls, docs/listening.md: RBAC before the flag, the flag, a flag store that cannot be read (503 `listen_unavailable` on every route, the grant's counted), the edge checks, masking and names, a withheld number said so and its reveal refused, `listenable`, the number, the grant's refusals, forwarding and answer mapping, through the app-wide error mask: a 503 refusal keeps its code) | 14 |
| `apps/server/test/unit/api/routes/proxy-agency-listen-history.routes.test.ts` (the listening history, docs/listening.md §12: RBAC, the flag never read (listening off and a flag store outage both answer 200, LS19 as amended 2026-11-17), the query refused at the edge, names and masking, withheld by the live list's rule, the CSV's pages, row ceiling, formula guard and audit row, a refused page with no file) | 11 |
| `apps/server/test/unit/api/routes/agency-live-calls-internal.test.ts` (the internal `POST /listen-grants`: the bridge, the caps, the token and its revocation generation, a 400; each call's own open sessions; the list's AHT cache, its minute and its bound; each call's customer named as the card names them, the `name` role first, AS19 S1) | 7 |
| `apps/server/test/integration/api/away-ring-routes.test.ts` (Mode B: the push-device routes, the test ring and its limit, the `away_ring` refusals and switch, the close keeping it, force-available refused, the opt-out (`PATCH ring_enabled=false`, the Me toggle), the switch leaving nothing queued, the return, the take-over, a leave from another device telling the parked phone `left`, a named break the row missed never switched, the opt-out's and the removal's end audited as the agent) | 13 |
| `apps/server/test/integration/api/inbound-ring-routes.test.ts` (Mode B: the token-only routes and their uniform 404, accept with the agent's session and device, the per-IP limit; IQ83: `device_away` during a ring not yet answered declines it, during an answered one queues behind the call, a pause queued behind a ring that ends unbound applies at its end, and a real station socket attaching without `caps=inbound` mid-ring gets `device_away` before `ready`) | 9 |

### `apps/server/src/api/routes/proxy-agency-inbound/`

Inbound calls in the console (docs/inbound.md §8.4). `../proxy-agency-inbound.routes.ts` is the
family's plugin (session, tenant context, path-escape guard; the agency plugin's wrapper answers a
malformed id with `inbound_route_not_found` / `inbound_missed_call_not_found`). `routes.ts`: the
routes (list, read, create, PATCH, delete) and the editor's choices (`numbers`, `clips`), all
`agency.inbound.write`, audited `agency_inbound_route.*`. `missed.ts`: the Missed list and Mark
handled (`agency.inbound.read`), names filled through `agentNamesOrNone`, `agency_inbound_call.handled`
audited when the request marked the row. `shared.ts`: the actor and its role-derived `supervise`,
`requireInboundEnabled` (`403 inbound_disabled`, after the permission), the envelope's unwrap.
The internal handlers are `agency/inbound.ts` (validation past the shape: P1's voicemail refusal,
the account's clips / profile / pool campaigns; one transaction per write, the PATCH reading the
route `FOR UPDATE`; the agent's Missed scope forced from `supervise`) and `agency/inbound-answer.ts`
(each code's status and body, the envelope, the route and Missed wire mappers);
`helpers/inbound-missed-query.ts` is the Missed query, parsed at both layers. Repository additions:
`listNumberOptions` and a locked `findById` on the route repository, a `reason` filter on `listMissed`.

The final review's fix pass adds `clips.ts`: `POST /inbound/clips` (multipart in its own sub-plugin, 5 MB; storage checked first, a reviewed 503; the file prepared and decoded, stored, recorded through `callCore`, the object deleted again when the row cannot be written; audited `agency_inbound_clip.uploaded`) and `DELETE /inbound/clips/:id` (a malformed id answered here; the object removed after the row; audited `.deleted`), `agency.inbound.write` and the flag; its internal handlers are `agency/inbound-clips.ts` (the key proved the request account's, the name unique; `deleteUnused`), and `GET /inbound/clips` reads `inbound-clip.repository.ts` with `upload_available` and `connects_agents`.

P2 adds `calls.ts` (the answered call's finish: `GET` / `PATCH /inbound/calls/:id`, `…/hangup`, `…/disposition`, `…/dnc`, `agency.inbound.read`, never behind the flag; and `GET /inbound/queue`, `agency.supervise` and the flag), audited `agency_inbound_call.hung_up` / `.dispositioned` / `.dnc_marked` and `dnc_entry.created`; its internal handlers are `agency/inbound-calls.ts` (owners `none`: inbound calls connect in one process, IB8), over `runtime.inboundCalls`.

The final fix pass adds `missed-work.ts` (docs/inbound.md §7, §8.4, §11): the badge's
`GET /inbound/missed/count` (`agency.inbound.read`), a supervisor's `POST /inbound/missed/:id/assign`
(`agency.supervise`, audited `agency_inbound_call.reassigned`) and `GET /inbound/summary`
(`agency.supervise`), none behind the flag; its internal handlers are `agency/inbound-missed-work.ts`
over `countMissed` / `reassignMissed` (`inbound-call.repository.ts`) and
`db/repositories/agency/inbound-report.repository.ts` (`AgencyInboundReportRepository`: the
summary's totals and per-agent reads). `missed.ts` fills `assignee_departed` (`filterAccountMembers`)
and answers a voicemail `Cache-Control: private, no-store`. A Missed row closing itself when the
customer is reached is 0028's triggers (`packages/db/BASELINE.md`). The floor's agent row carries
`inbound_outcome_owed` (`campaign-stats.ts`).

Fix pass round 2 (docs/inbound.md §7, §11): `missed.ts` adds `POST /inbound/missed/:id/reopen`
(`agency.inbound.read`, Mark handled's rules, audited `agency_inbound_call.reopened` with how and
by whom the row had been handled) over `reopenMissed` (`inbound-call.repository.ts`, the row
locked, idempotent); a Missed row carries `closed_cause` (0030, stamped by the router at arrival
through `insertArrival`'s `closedCause`), and the summary counts closed calls by cause
(`switched_off`, `no_route`; an inactive credential as not served) and `nobody_free` /
`lines_busy` apart. 0030 moves the outbound reached triggers to the outcome.

Files: `../proxy-agency-inbound.routes.ts`, `calls.ts`, `clips.ts`, `missed.ts`, `missed-work.ts`, `routes.ts`, `shared.ts`, `../agency/inbound.ts`, `../agency/inbound-answer.ts`, `../agency/inbound-calls.ts`, `../agency/inbound-clips.ts`, `../agency/inbound-missed-work.ts`, `../helpers/inbound-missed-query.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/api/routes/proxy-agency-inbound.test.ts` (and the reassign body, the summary's range, the rate; a Missed row's `match_name` by the card's one rule, the matched campaign's `name` role first, AS19 S1) | 12 |
| `apps/server/test/integration/api/inbound-missed-work.test.ts` (the count, reassign, a departed assignee, a call back closing the row on its person-reached outcome (not the bridge) and the outcome settling the contact's callback, a voicemail outcome or a lapse leaving it open, Reopen (an agent's own, a supervisor's any, idempotent, audited once, another account's, closed again by the next conversation), the summary's numbers by closed cause and gates, the voicemail never cached; all with the flag off too) | 17 |
| `apps/server/test/integration/agency/inbound-missed-reached.test.ts` (0030's no-contact codes are the server's constants; `reopenMissed`; Reopen beside a Mark handled or a reached close at the same instant) | 7 |
| `apps/server/test/integration/agency/inbound-closed-cause.test.ts` (the router stamps `closed_cause`: hours, the kill switch, an inactive credential, no route for a matched caller and the tenant default; none for an open route) | 6 |
| `apps/server/test/integration/api/inbound-routes.test.ts` (and P2: voicemail taken with the route's warnings on every read and write; a Missed row's voicemail streamed whole and by range under the list's rules; the flag gates the routes, never the Missed list, its voicemails or Mark handled; the recordings listed with the routes playing each) | 17 |
| `apps/server/test/integration/api/inbound-clips-routes.test.ts` (recordings: an upload decoded for real and stored under the account's key, cached, audited, playable at once; every refusal before storing; the name taken and its object deleted; no storage; the internal handler refusing another account's key; delete refused while a route or an announcement uses it; another account's; access and the flag; an upload naming no account refused before anything is stored; the preview of a recording and of each standard recording, never cached, another account's or a gone object not found, the list's access) | 16 |

### `apps/server/src/api/validators/`

Zod request validators for the platform, super-admin and profile routes.

Files: `account.validator.ts`, `analytics-dimension.validator.ts`, `auth.validator.ts`, `call-analysis-profile.validator.ts`, `invite.validator.ts`, `notification.validator.ts`, `phone-number.validator.ts`, `super-admin-feature-flags.validator.ts`, `super-admin.validator.ts`, `user.validator.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/api/validators/analytics-dimension.validator.test.ts` | 10 |
| `apps/server/test/unit/api/validators/auth.validator.test.ts` | 7 |
| `apps/server/test/unit/api/validators/call-analysis-profile.validator.test.ts` | 8 |
| `apps/server/test/unit/api/validators/phone-number.validator.test.ts` | 6 |
| `apps/server/test/unit/api/validators/super-admin.validator.test.ts` | 56 |
| `apps/server/test/unit/api/validators/user.validator.test.ts` | 12 |
| `apps/server/test/unit/validators/notification.validator.test.ts` | 24 |

### `apps/server/src/audio/`

Clip decoding to PCM (`decode.ts`, decoder toolchain and truncation guard), `ensurePcmClip`, telephony clip format. `audio-length.ts`: audio headers read without a decoder (MP3 frame headers, Xing, WAV chunks; shared with `decode.ts`'s estimators) and `measureRecordingLength`, how much audio a recording file holds (MP3 frames walked, WAV `data` bytes present; null for other formats), which the dialer analysis runner judges truncation by (TR2).

Files: `audio-length.ts`, `decode.ts`, `ensure-pcm-clip.ts`, `telephony-clip.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/audio/audio-length.test.ts` (a cut-short MP3 or WAV reads short though its header declares the whole file; null, never a short length, for what it cannot read; mutation-checked) | — |
| `apps/server/test/unit/audio/decode-missing-decoder.test.ts` | 3 |
| `apps/server/test/unit/audio/decode.test.ts` | 63 |
| `apps/server/test/unit/audio/decoder-toolchain-packaging.test.ts` | 6 |
| `apps/server/test/unit/audio/ensure-pcm-clip.test.ts` | 17 |
| `apps/server/test/unit/audio/telephony-clip.test.ts` | 16 |

### `apps/server/src/audit/`

Both audit writers and their buffer (`audit-logger.ts` → `audit_logs`; `platform/` → `platform_audit_log`), partition maintenance and retention (with the row delete, at the same cutoff, of the tables kept for the audit horizon: `agency_listen_sessions`, LS12), super-admin audit helper (decision B7).

Files: `audit-buffer.ts`, `audit-logger.ts`, `audit-partition-maintenance.ts`, `audit-retention.ts`, `audit.types.ts`, `super-admin-audit.ts`, `audit-spill.ts` (a batch the buffer cannot write kept whole in an ERROR log line, the critical actions, docs/security.md SEC104), `number-hash.ts` (the keyed hash an audit row holds in place of a number, SEC102)

| Test file | Cases |
|---|---|
| `apps/server/test/integration/audit/audit-loggers.test.ts` | ~4 |
| `apps/server/test/integration/audit/audit-partition-maintenance.test.ts` (with the listen sessions' delete on the cutoff month's boundary, with their month's audit partition, LS12) | ~5 |
| `apps/server/test/unit/audit/audit-partition-maintenance.test.ts` (with `purgeAuditHorizonRows`: batches, the dry run, a failure recorded on its own) | 13 |
| `apps/server/test/unit/audit/audit-retention.test.ts` | 8 |
| `apps/server/test/unit/audit/super-admin-audit-failure-logged.test.ts` | 4 |
| `apps/server/test/unit/audit/audit-spill.test.ts` (SEC104) | — |

### `apps/server/src/audit/platform/`

The platform audit logger: catalog, vocabulary and actor types for `platform_audit_log`.

Files: `audit-actor.ts`, `audit-buffer.ts`, `audit-logger.ts`, `catalog.ts`, `vocabulary.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/audit/platform/audit-actor-call-sites.test.ts` | 7 |
| `apps/server/test/unit/audit/platform/audit-actor.test.ts` | 7 |
| `apps/server/test/unit/audit/platform/audit-logger-flush.test.ts` (`flush` writes the buffer and leaves the periodic flush running) | 1 |
| `apps/server/test/unit/audit/platform/catalog.test.ts` | 6 |
| `apps/server/test/unit/audit/platform/concurrency-super-admin-only.test.ts` | 4 |
| `apps/server/test/unit/audit/platform/vocabulary.test.ts` | 20 |

### `apps/server/src/auth/`

Firebase initialisation and identity, the session middleware and session payload, session email rules, the super-admin JWT middleware.

Files: `firebase-identity.ts`, `firebase.ts`, `session-email.ts`, `session-payload.ts` (the session body; `sessionUser` keeps `sessions_revoked_at` out of it, SEC33), `session-rules.ts` (a revoked or too-old sign-in, docs/security.md SEC23, SEC24), `session.middleware.ts`, `super-admin.middleware.ts`, `super-admin-mfa-seal.ts` (what a super-admin's sealed TOTP secret is bound to, config-free for the key move, SEC53), `super-admin-mfa-secret.ts` (the TOTP secret sealed with the server's credential sealer, KMS included, SEC42, SEC53)

| Test file | Cases |
|---|---|
| `apps/server/test/unit/auth/auth-session-email-verified.test.ts` | 6 |
| `apps/server/test/unit/auth/super-admin-mfa-secret.test.ts` (with a KMS key the MFA sealer seals under KMS and still opens env-sealed secrets, SEC53) | 2 |
| `apps/server/test/unit/auth/firebase-identity.test.ts` (with the picture kept only on Google's photo hosts, SEC75) | 25 |
| `apps/server/test/unit/auth/invite-claim-session-composition.test.ts` | 11 |
| `apps/server/test/unit/auth/session-email.test.ts` | 6 |
| `apps/server/test/unit/auth/session.middleware.test.ts` | 11 |
| `apps/server/test/unit/auth/session-user.test.ts` (the session body's user row without `sessions_revoked_at`, SEC33) | 2 |

### `apps/server/src/bootstrap/`

Background work per module area (`platform`, `voice`, `agency`, `analysis`), each returning a stop function; the singletons for the voice engine and dialer runtime. `voice.ts` also runs the carrier credentials' housekeeping (`startCredentialHousekeeping`: keyring check and sweep at boot and hourly, with their metrics).

Files: `agency.ts`, `analysis.ts`, `platform.ts`, `voice.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/bootstrap/agency-reaper-wiring.test.ts` | 4 |
| `apps/server/test/unit/bootstrap/agency-idle-session-sweep-wiring.test.ts` (OS9: the sweep built, started, stopped, its pass awaited before the runtime stops) | 2 |
| `apps/server/test/unit/bootstrap/agency-reports-wiring.test.ts` | 3 |
| `apps/server/test/unit/bootstrap/platform.test.ts` (and the push senders: unwired when unconfigured, registered and cleared when configured; the super-admin boot problems, a KMS key alone not reported, SEC53) | 13 |
| `apps/server/test/unit/bootstrap/voice-credential-housekeeping.test.ts` | 6 |

### `apps/server/src/cache/`

Redis-backed cache with an optional in-process layer, cross-instance invalidation, and the retried revocation path (Q5). `cache-invalidation.ts`: the channel an in-process cache hears it is stale on, `{ cache, key }` for the caches it lists (today the shared campaign stats read), delivered in this process and, from a media worker, to the primary as `cache.invalidate`; a cache's staleness that is nothing pacing reads goes here, never on the pacing bus.

Files: `cache-invalidation.ts`, `local-cache.ts`, `redis-cache.ts`, `revocation-unavailable.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/cache/local-cache-invalidation.test.ts` | 10 |
| `apps/server/test/integration/cache/membership-invalidation.test.ts` | ~3 |
| `apps/server/test/integration/cache/redis-cache.delbypattern.test.ts` | ~4 |
| `apps/server/test/integration/cache/tenant-record-cache.test.ts` | ~10 |
| `apps/server/test/unit/cache/cache-invalidation.test.ts` | 6 |
| `apps/server/test/unit/cache/local-cache-wiring.test.ts` | 7 |
| `apps/server/test/unit/cache/local-cache.test.ts` | 15 |
| `apps/server/test/unit/cache/redis-cache-invalidation-order.test.ts` | 4 |
| `apps/server/test/unit/cache/redis-cache-revocation.test.ts` | 3 |
| `apps/server/test/unit/cache/redis-cache.test.ts` | 24 |

### `apps/server/src/cluster/`

Composition for running as several processes on one host (`docs/scaling.md`; off unless `MEDIA_WORKERS` or `ANALYSIS_WORKERS` is set). Not a fifth module area: like `bootstrap/` and `seams/`, it wires the four areas into processes.

- Roles and the session-to-slot hash (`roles.ts`).
- The IPC wire format, one decoder per message type (`ipc-protocol.ts`; a forwarded carrier callback is `carrier.plivo_callback` or `carrier.twilio_callback`, one shared parser, each carrier's signature headers only), and the records that cross it whole (`record-codecs.ts`).
- One end of the primary ↔ child channel: typed events, deadline-bound requests, socket handoffs, close handling (`ipc-channel.ts`).
- The primary's per-role supervisor (`child-supervisor.ts`) and how it forks (`fork.ts`: heap per role, a child's output forwarded a whole line at a time).
- The upgrade handoff: the primary's plugin (`ws-handoff.plugin.ts`), the Node internals it relies on (`socket-pause.ts`), and the worker's adoption and app (`ws-adopt.ts`, `worker-app.ts`).
- The media workers: the child (`media-child.ts`, `media-child-main.ts`), and the primary's side (`media-cluster.ts`, `station-directory.ts`, `ipc-dial-dispatcher.ts`, `primary.ts` with the slot reap) (the slot reap closes a dead worker's open listen rows `server_restarted`; `listen.revoke` both ways, docs/listening.md LS10, LS16).
- The analysis workers (`analysis-child.ts`, `analysis-child-main.ts`, `analysis-children.ts`).
- Per-process loop sampling over a fixed 5 s window, read without reset (`loop-sampler.ts`).
- The primary's `/readyz` verdict with workers (`readiness.ts`, D5; also the 1 s probe cache and the `READYZ_DETAIL_TOKEN` check, D13), the shutdown order (`shutdown-order.ts`: pacing halts, then the drains together, then the rest) and the host's Postgres connection budget (`db-connection-budget.ts`, D12).

Files: `analysis-child-main.ts`, `analysis-child.ts`, `analysis-children.ts`, `child-supervisor.ts`, `db-connection-budget.ts`, `fork.ts`, `ipc-channel.ts`, `ipc-dial-dispatcher.ts`, `ipc-protocol.ts`, `loop-sampler.ts`, `media-child-main.ts`, `media-child.ts`, `media-cluster.ts`, `primary.ts`, `readiness.ts`, `record-codecs.ts`, `roles.ts`, `shutdown-order.ts`, `socket-pause.ts`, `station-directory.ts`, `worker-app.ts`, `ws-adopt.ts`, `ws-handoff.plugin.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/cluster/analysis-processes.test.ts` | 5 |
| `apps/server/test/integration/cluster/db-connection-budget.test.ts` | 1 |
| `apps/server/test/integration/cluster/media-workers.test.ts` | 3 |
| `apps/server/test/integration/cluster/mobile-stations.test.ts` | 4 |
| `apps/server/test/integration/cluster/ws-handoff.test.ts` | 8 |
| `apps/server/test/unit/cluster/analysis-children.test.ts` | 3 |
| `apps/server/test/unit/cluster/child-exit-metric.test.ts` | 1 |
| `apps/server/test/unit/cluster/child-mains.test.ts` | 3 |
| `apps/server/test/unit/cluster/child-supervisor.test.ts` | 7 |
| `apps/server/test/unit/cluster/db-connection-budget.test.ts` | 8 |
| `apps/server/test/unit/cluster/fork.test.ts` | 3 |
| `apps/server/test/unit/cluster/ipc-channel.test.ts` | 16 |
| `apps/server/test/unit/cluster/ipc-protocol.test.ts` (with `listen.revoke`'s two shapes, a revocation's `change`, and the `listen` handoff) | 21 |
| `apps/server/test/unit/cluster/lease-snapshot-window.test.ts` | 2 |
| `apps/server/test/unit/cluster/loop-sampler.test.ts` | 5 |
| `apps/server/test/unit/cluster/media-adapters.test.ts` (with BE-11: the directory's detach times from a worker's detach or exit, forgotten on attach and snapshot; fix stream: BE-11: a snapshot that drops a station records it gone; each detach's scope; `station.ended` and the read's forget; AS18: the reported capabilities, never `inbound`) | 19 |
| `apps/server/test/unit/cluster/media-child-invalidations.test.ts` (and a worker's cache invalidation sent to the primary; `listen.revoke` applied, the listens ended before the app closes; a supersede's own listens ended here and the others' sent, LS22 v) | 5 |
| `apps/server/test/unit/cluster/media-cluster.test.ts` (and a worker's `cache.invalidate` delivered to the primary's listeners) | 15 |
| `apps/server/test/unit/cluster/plivo-callback-forwarding.test.ts` | ~6 |
| `apps/server/test/unit/cluster/twilio-callback-forwarding.test.ts` (Twilio's callbacks forwarded by `w` to the worker, no hint run in the primary, the worker gone, a failed forward answered as unavailable) | — |
| `apps/server/test/unit/cluster/primary.test.ts` | 5 |
| `apps/server/test/unit/cluster/process-observability.test.ts` | 4 |
| `apps/server/test/unit/cluster/readiness.test.ts` | 17 |
| `apps/server/test/unit/cluster/roles.test.ts` | 8 |
| `apps/server/test/unit/cluster/shutdown-order.test.ts` | 3 |
| `apps/server/test/unit/cluster/socket-pause.test.ts` | 6 |

### `apps/server/src/config/`

Environment parsing: `index.ts` (exits on invalid config), `load.ts`, `schema.ts` (disjoint-keys check), `env.ts`, call duration limits.

Files: `call-duration-limits.ts`, `env.ts`, `index.ts`, `load.ts`, `schema.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/config/analysis-config.test.ts` (with `PLIVO_RECORDING_REDIRECT_HOSTS`, RC4: empty by default, a lower-cased list, and the refusals at load; the `anthropic` provider and the fallback provider, refused without a key or as the primary again; the Anthropic settings refused unless the primary or the fallback is `anthropic`) | 50 |
| `apps/server/test/unit/config/blocks-disjoint.test.ts` | 2 |
| `apps/server/test/unit/config/dialling-ceiling-config.test.ts` (`DIALLING_DEFAULT_CEILING`: never wider than 8 AM–7 PM in production, the refusal naming the per-tenant way and its bound, SEC19a) | 2 |
| `apps/server/test/unit/config/floor-sizing-defaults.test.ts` | 3 |
| `apps/server/test/unit/config/config.test.ts` (with `agency.listen`; the mail accent's default, `DEFAULT_BRAND_ACCENT`) | 23 |
| `apps/server/test/unit/config/db-session-config.test.ts` (`DB_*_TIMEOUT_MS`: off by default, the refusals, `dbSessionOptions`, each process's `application_name`) | 7 |
| `apps/server/test/unit/config/open-questions-config.test.ts` | 38 |
| `apps/server/test/unit/config/otel-config.test.ts` | 4 |
| `apps/server/test/unit/config/push-config.test.ts` (`PUSH_*`: parsed keys, every refusal by env key, no key material in a dump) | 24 |
| `apps/server/test/unit/config/schema.dialer-analysis.test.ts` | 13 |

### `apps/server/src/config/blocks/`

One config block per module area: `base`, `platform`, `agency`, `voice`, `analysis` (see `docs/seams.md`).

Files: `agency.ts`, `analysis.ts`, `base.ts`, `platform.ts`, `voice.ts`

_No dedicated test files._

### `apps/server/src/contact-lists/`

CSV parser used by roster ingest.

Files: `csv-parser.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/contact-lists/csv-parser.test.ts` | 31 |

### `apps/server/src/core/`

The voice engine: WebRTC bridge manager and session, the telephony guard host and the global / account / provider concurrency guards, concurrency control for the seam, telephony release, paced audio streamer and pace schedule, webhook URL builder; and the dialer analysis worker (a slot pool), its handle, runner, recording byte budget, vendor rate-limit breaker and transcript-quality checks. A tenant carrier credential's own cap (docs/carriers.md CR13): every call on a credential takes and counts its lease, capped or not, and the Lua compares only when a cap is set (`'none'` otherwise), so a cap set later binds at once; `credential-concurrency-guard.ts` keeps the credential scope's keys (`active_calls:credential:<id>`, tenant-wide), the cap read from Postgres and cached 5 s (an unreadable cap fails closed), the single-scope acquire and release for legacy accounts, the counts and the generation-fenced reconcile run by the self-heal sweep; in provider mode the composite Lua in `provider-concurrency-guard.ts` takes it as a fourth scope (all or none; return 7, `credential_full`), and a full cap is `carrier_account_concurrency_limit` (429), which every caller treats as `provider_concurrency_limit` (`CAPACITY_REFUSAL_CODES`). Tests: `test/unit/core/credential-concurrency.test.ts`, `test/integration/core/credential-concurrency.test.ts` (12), and `test/integration/load/concurrency-cap.test.ts` (a cap of 2 shared by two accounts' campaigns beside a service-account campaign).

Files: `account-concurrency-guard.ts`, `concurrency-guard.ts`, `credential-concurrency-guard.ts`, `dialer-analysis-runner.ts`, `dialer-analysis-worker-handle.ts`, `dialer-analysis-worker.ts`, `pace-schedule.ts`, `paced-audio-streamer.ts`, `provider-concurrency-guard.ts`, `recording-byte-budget.ts`, `telephony-concurrency.ts`, `telephony-guard-host.ts`, `telephony-release.ts`, `transcript-quality.ts`, `vendor-rate-limit-breaker.ts`, `voice-concurrency-control.ts`, `webhook-url-builder.ts`, `webrtc-bridge-manager.ts`, `webrtc-bridge-session.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/core/telephony-guard-scopes.test.ts` | ~10 |
| `apps/server/test/integration/core/voice-engine.test.ts` | ~9 |
| `apps/server/test/integration/core/ws-token-redis-down.test.ts` (the carrier's per-call tokens with Redis down, SEC96: lost after the mint, down at the mint, back since; another process refused once it is down) | 4 |
| `apps/server/test/unit/core/account-concurrency-guard.test.ts` | 60 |
| `apps/server/test/unit/core/carrier-urls.test.ts` | 13 |
| `apps/server/test/unit/core/concurrency-extend-lock.test.ts` | 21 |
| `apps/server/test/unit/core/concurrency-guard.test.ts` | 25 |
| `apps/server/test/unit/core/dialer-analysis-race.test.ts` | 4 |
| `apps/server/test/unit/core/dialer-analysis-runner.test.ts` (with RC3's `access_refused` and `access_error` counted on `surface="analysis"`, and truncation judged by the file's own length (a file holding the call analysed however early its speech ends, a short file never transcribed, the same short file re-fetched within the attempt and requeued once, then failing the job on the next attempt's first fetch, the transcript measure as the fallback for a file it cannot read, identical audio found short transcribed once more and then final), the tag carried across attempts, TR1, TR2, mutation-checked; a call under the analysis talk-time threshold transcribed, then skipped `ANALYSIS_TOO_SHORT` with its audio seconds metered and its talking style place given back) | 72 |
| `apps/server/test/unit/core/dialer-analysis-runner-fallback.test.ts` (the runner over the real analysis service with a fallback: what a job becomes when one or both providers fail, rate limits included: a rate-limited fallback never reaches the breaker and its job uses an attempt; a claim lost before the fallback abandons the run; mutation-checked) | 8 |
| `apps/server/test/unit/core/dialer-analysis-worker-handle.test.ts` | 3 |
| `apps/server/test/unit/core/dialer-analysis-worker.test.ts` | 26 |
| `apps/server/test/unit/core/group-lease-hooks.test.ts` | 1 |
| `apps/server/test/unit/core/pace-schedule.test.ts` | 15 |
| `apps/server/test/unit/core/paced-audio-streamer.test.ts` (with the inbound hold's `loop`) | 18 |
| `apps/server/test/unit/core/hold-tone.test.ts` | 3 |
| `apps/server/test/unit/core/provider-concurrency-guard.test.ts` | 19 |
| `apps/server/test/unit/core/recording-byte-budget.test.ts` | 10 |
| `apps/server/test/unit/core/telephony-concurrency-group.test.ts` | 1 |
| `apps/server/test/unit/core/telephony-guard-host.test.ts` | 31 |
| `apps/server/test/unit/core/telephony-release-wiring.test.ts` | 2 |
| `apps/server/test/unit/core/telephony-release.test.ts` | 41 |
| `apps/server/test/unit/core/vendor-rate-limit-breaker.test.ts` | 13 |
| `apps/server/test/unit/core/voice-concurrency-control.test.ts` | 8 |
| `apps/server/test/unit/core/webhook-url-builder.test.ts` | ~5 |
| `apps/server/test/unit/core/webrtc-answer-anchor.test.ts` | 3 |
| `apps/server/test/unit/core/webrtc-bridge-alaw8-media.test.ts` | 16 |
| `apps/server/test/unit/core/webrtc-bridge-backpressure.test.ts` | 5 |
| `apps/server/test/unit/core/webrtc-bridge-borrowed-socket-soak.test.ts` | 2 |
| `apps/server/test/unit/core/webrtc-bridge-credential-hangup.test.ts` | 5 |
| `apps/server/test/unit/core/webrtc-bridge-late-binding.test.ts` | 17 |
| `apps/server/test/unit/core/webrtc-bridge-listen-tap.test.ts` (the listen tap, docs/listening.md LS8, LS17: both legs byte for byte and framed; the μ-law customer by table, a frame out per frame in, the table bit for bit and against the codec path; the tap's own codecs, the session's once per frame, transcoded legs primed carry-free; no listener, no extra call; the tail after the relay's write and the dwell unchanged; the listener's soft and hard limits and 10 s of drops; fault injection (codec, encoder, framer, sink, close, a socket that errors or never drains); the fault budget, failed messages counted in 20 ms frames; `call_ended` as the hangup starts and nothing from either leg after it (LS15 f); the re-attach keeping the tap and starting the agent's leg afresh; the refusals; the budget through the seam, the default without it, no agency config read) | 50 |
| `apps/server/test/unit/core/webrtc-bridge-manager.bridged.test.ts` | 8 |
| `apps/server/test/unit/core/webrtc-bridge-manager.seams.test.ts` (with `openListenTap`'s refusals and handle through a VoiceLink call's life, closed as the hangup starts; `hasActiveCall`) | 14 |
| `apps/server/test/unit/core/webrtc-bridge-inbound.test.ts` (`acceptInboundCall`, its capacity answers and media deadline, a `no_capacity` call recording nothing; `playClipSequenceThenHangUp`) | 13 |
| `apps/server/test/unit/core/webrtc-bridge-inbound-connect.test.ts` (P2: the parked budget and backstop, the hold loop and its synchronous stop at the bind (the playback already stopped when the bind returns), the built-in tone, max duration and talk time from the bind, the bounded carrier tap, the recording at `bridged` with its webhook token, `onPreambleDone`; a non-connectable call's `parkedSeconds` as a budget floor; `isCallEnding`; a parked caller `not_bridged` for a listen tap, both legs heard after the bind, byte for byte: the caller by the μ-law table, the agent by the tap's encoder) | 33 |
| `apps/server/test/unit/core/webrtc-bridge-manager.test.ts` | 86 |
| `apps/server/test/unit/core/webrtc-bridge-unrequested-recording.test.ts` (RC1: a recording for a call that did not ask, campaign off or account ceiling, is discarded at the terminal, ending, live-callback and late doors, warned and counted once per call; the late door reads the row's flag (an inbound leg's refused admission); a call that asked keeps it; another carrier's event counts nothing) | 10 |
| `apps/server/test/unit/core/webrtc-bridge-plivo.test.ts` (with the callback adapter lookups: null for a call or credential that cannot serve, a throw for one that could not be read) | 70 |
| `apps/server/test/unit/core/webrtc-bridge-twilio.test.ts` (a Twilio call through the bridge: the dial, the answer TwiML on the path-token stream URL, `connected` then `start`, audio both ways, each terminal status, a customer's `stop`, the recording URL we build; the callback adapter lookup throwing when the call or credential could not be read) | — |
| `apps/server/test/unit/core/webrtc-bridge-ring-cancel.test.ts` | 15 |
| `apps/server/test/unit/core/webrtc-bridge-manual-correlation.test.ts` | 6 |
| `apps/server/test/unit/core/webrtc-bridge-seam-contract.test.ts` (with `openListenTap`, its options and its types, and `hasActiveCall`) | 5 |
| `apps/server/test/unit/core/webrtc-bridge-session.test.ts` | 34 |
| `apps/server/test/unit/core/webrtc-scenarios.test.ts` | 13 |

### `apps/server/src/core/bridge/`

Parts of the WebRTC bridge split out of `webrtc-bridge-manager.ts`, which stays the seam's module path (docs/seams.md §3.1) and re-exports the types: `bridge-types.ts` (`WebRtcCallError` and the exported seam types), `ws-tokens.ts` (`BridgeWsTokens`: the carrier's per-call tokens and the minted-token memory that checks them while Redis is down, SEC96; `verifyWsToken` stays on the manager as a delegate), `admission.ts` (`admitBridgeCall`: the slot acquire and its refusal mapping), `browser-leg-media.ts` (the browser leg's media format: the per-socket `pcm16`/`alaw8` tag the station handler sets and every attach reads, the `alaw8` message-size check and the 20 ms framer for carrier → browser A-law; part of the §3.1 seam), `carrier-urls.ts` (the carrier's media and status URLs for a call, with a media worker's `&w=<slot>` routing hint, D3), `hold-tone.ts` (the tones the bridge generates itself: the built-in hold tone an inbound caller hears with no hold clip, IQ24, and the recording beep, IQ14), `unrequested-recording.ts` (`UnrequestedRecordings`, RC1: a recording URL the carrier sent for a call that did not ask for one is discarded at every bridge door; this notes it once per call, a warn log and `recording_discarded_unrequested_total{provider}`, bounded oldest-first), `listen-tap.ts` (`ListenTap`, docs/listening.md LS8: a call's fan-out of both legs to its supervisors' sinks as one tag byte and 160 bytes of A-law, on its own codecs and framers (a μ-law customer by the `MULAW_TO_ALAW` table, LS17), every entry guarded, the per-leg fault budget in 20 ms frames, a bad sink ended alone, ended `call_ended` as the call starts to settle; `sendToListenerSocket`, the socket-backed send under `LISTENER_LIMITS` and `LISTENER_SOFT_LIMIT_MAX_MS`; reached through `WebRtcBridgeManager.openListenTap`, §3.1). `unrequested-recording.ts` and `listen-tap.ts` import metrics. Tested through the bridge suites above, and `carrier-urls.ts` by `apps/server/test/unit/core/carrier-urls.test.ts` (3).

`carrier-urls.ts` builds a dial's tokenised answer, status and recording callback URLs under the carrier's own webhook namespace and the stream URL, which goes in the dial (VoiceLink) or is kept for the answer XML (Plivo) or TwiML (Twilio); the stream URL carries its token and worker hint in the query or, for a carrier whose module says `streamTokenIn: 'path'` (Twilio), as path segments (`…/pstn-stream/<token>[/<w>]`, docs/twilio.md TW8); `dial-refusals.ts` names the refusals with nothing placed at the carrier (`telephony_credential_unavailable`, `carrier_rate_limited`, `carrier_auth_rejected`), each torn down with no `ended`.

`recording-recovery.ts` (`RecordingRecoveryQueue`, docs/twilio.md TW31): the recorded calls that ended with no recording URL on a carrier declaring `recoversMissingRecordings`, a Redis sorted set by end time (in memory without Redis), due 2 minutes after the end and dropped at 30, a call taken out when its recording callback stores the URL; the pass is `WebRtcBridgeManager.recoverMissingRecordings`, which reads the due calls 50 a page until none is left (at most 2,000 calls or one interval), keeps a call whose recovered URL could not be written, and stops after its current call when told; swept every 2 minutes by `startRecordingRecovery` in `bootstrap/voice.ts`, whose stop waits for a running pass. Tested by `apps/server/test/unit/core/recording-recovery.test.ts`, `apps/server/test/integration/telephony/twilio-recording-recovery.test.ts` and the inbound leg's case in `twilio-inbound-connect-bridge.test.ts`.

Files: `admission.ts`, `bridge-types.ts`, `browser-leg-media.ts`, `carrier-urls.ts`, `dial-refusals.ts`, `hold-tone.ts`, `listen-tap.ts`, `recording-recovery.ts`, `unrequested-recording.ts`, `ws-tokens.ts`

### `apps/server/src/db/`

The agency repository (`agency.repository.ts`, decision B12), membership invites, notification deliveries and preferences, the telephony provider repository (uncached, so a status change is seen on the next read), and their models.

The agency repository is a folder, `repositories/agency/`, behind the `agency.repository.ts` barrel: every caller outside the folder imports the barrel and the unit suites `vi.mock` it, so a mock of the barrel replaces what callers use. One file per class: `campaign.repository.ts` (`AgencyCampaignRepository`; its retry and dashboard methods delegate to free functions in `campaign-retry.ts` and `campaign-stats.ts`), `contact.repository.ts` (its `parkForWriteUp` holds an ended call's contact, or a wrap-up redial's, in `connected` for the write-up only while the call still holds it), `attempt.repository.ts`, `agent-session.repository.ts`, `fleet-metrics.repository.ts` (`AgencyAbandonmentRepository`, `AgencyLiveConcurrencyRepository`), `manual-call.repository.ts` (`AgencyManualCallRepository`: the soft phone's `agency_manual_calls` spine, docs/softphone.md), `softphone-settings.repository.ts` (`AgencySoftphoneSettingsRepository` and the settings validator) and `agent-stats.repository.ts` (`AgencyAgentStatsRepository`; `roster` and `groupedStats` delegate to `agent-roster-stats.ts` and `agent-grouped-stats.ts`). Contact assignment adds `assignment.repository.ts` (`AgencyAssignmentRepository`: the supervisor's operations, previewed and committed from one plan, the unstaff return, the per-contact history), `assignment-reads.repository.ts` (`AgencyAssignmentReadRepository`: the progress per agent and the agent's own contacts, list and summary) and `agent-retry.repository.ts` (`AgencyAgentRetryRepository`: the agent's reopen of not-reached contacts, which marks each for the `agent_reopened` flag on its first paced dial, and the claim for their own dial, CA7), and `agent-caller-id.repository.ts` (`AgencyAgentCallerIdRepository`, DN1–DN7: `EFFECTIVE_DEDICATION_SQL`, the one definition of a dedication that counts (its agent staffed on the campaign, and set since), applied by every read; the dial paths' one-query map of a campaign's dedicated caller IDs, the supervisor's set (one transaction under an advisory lock, the campaign row and the staffing row `FOR SHARE`) with the `taken` mapping of a unique-violation race, list and release; the campaign PATCH's guard runs in `campaign.repository.ts`'s `updateLocked`; the unstaff release is a CTE of `assignment.repository.ts`'s `returnOnUnstaff`; `agent-caller-id-repository.test.ts`), and `assignment-sql.ts`, the one definition of a contact's bucket for its owner and of whether its agent may retry it, which all three read. `drilldown-sql.ts` is the one definition of each insights roster bucket (`waiting=due_now|retry|callback`, `attempted`) and attempt slice (placed, the half-open dialled window, redial, agent manual / reopened, agent by user, override applied), read by the Contacts and Call attempts lists, their opt-in totals (`countListed`) and the insights reads, and re-exported from the barrel (docs/insights.md, WS F). Four leaves hold what more than one file emits: `sql-fragments.ts` (the shared SQL spellings: phone digits, resolved zone, occupancy intervals (per agent, per roster and per campaign), the five attempt metrics, the connect rate's two counts (`HUMAN_CONNECT_ATTEMPT_SQL`, `PLACED_FIRST_DIAL_SQL`, read by `/stats`, the agent record and the rollup alike), the voicemail code, `CONVERSATION_ATTEMPT_SQL` (a wrap-up redial chain counted once, as one conversation), the campaign INSERT columns), `query-builders.ts` (parameter accumulator, filter and keyset builders), `projections.ts` (row to wire shape, including the manual call's `AgencyManualCall`) `softphone-campaign-sql.ts` (the soft phone's one definition of a tagged call that was placed, connected and reached a person, SR2, and its count statement, read by Insights, `/stats` and the agent report; `attempt.repository.ts`'s `listCallLogForCampaign` unions the tagged calls and the inbound calls filed under the campaign (0069's `campaign_id`, ended and served; `to_follow_up` keeps the open Missed rows by `sql-fragments.ts`'s `inboundMissedOpenSql`, the Missed list's own rule, whatever the dates) with the attempts on one keyset for the call export and the console's Call log (docs/call-log.md), the attempt filters mapped by `query-builders.ts`'s `softphoneLogFilterConditions` and `inboundLogFilterConditions`, `countCallLogForCampaign` counts each type and To follow up for the Call log's chips, and `findInboundForCampaign` reads one inbound row for its Call page; `inbound-call.repository.ts`'s `insertArrival` files a matched call under its campaign and `isMissedCallFrom` is the check a call back's link must pass (CL15); `test/integration/api/agency-softphone-campaign-results.test.ts`, `test/integration/api/agency-call-log-inbound.test.ts`) and `contact-unclaim-sql.ts` (the uncharged return of a superseded dial's contact, §5.4 of docs/inbound.md, run by `contact.repository.ts`'s `unclaimUncharged` and inside `attempt.repository.ts`'s `endSupersededByInbound` transaction). The campaign insights page adds `insights-reads.repository.ts` (`AgencyInsightsReadRepository`: the roster buckets, the allocation per owner and its dial counters (from the rollup's per-agent rows, never the attempt table), the dial pace, the contacts on DNC, the upload history, and the range reads' small statements: soft-phone calls tagged to the campaign, campaign-scoped agent DNC marks, the guardrail's 24 h window for one campaign; each statement exported so its plan test EXPLAINs exactly what runs) and `insights-sql.ts`, the one definition of the roster buckets (due now, retry, callback, attempted, the suppressed split) that the summary counts and the contacts list's drill-down filters are to share. It also adds `insights-rollup.repository.ts` (`AgencyInsightsRollupRepository`, migration 0012, `docs/insights.md`: the job's batch, which claims dirty buckets with the `MATERIALIZED` + `SKIP LOCKED` pick, locks their headers and recomputes them from the attempts; and the range reads, delegated to `insights-rollup-reads.ts` (activity, trends, abandonment trend, caller IDs, recording, carrier failures, freshness, over the rollup) and `insights-range-reads.ts` (agent state seconds and the online peak over the campaign variant of the occupancy intervals, callback timing IN4)), with `insights-rollup-sql.ts`, the leaf that spells the measures, the claim and the recompute from the domain's definitions. The pacing history is `insights-pacing.repository.ts` (`AgencyInsightsPacingRepository`: the pacing history's additive minute upserts and the `health` read, stalled minutes and stall episodes by the rule in its header, IN2). Customer history adds `customer-history.repository.ts` (`AgencyCustomerHistoryRepository`, docs/customer-history.md: every read covering the number's newest `CUSTOMER_HISTORY_MAX_CONTACT_ROWS` roster rows, chosen by a per-account walk of `idx_agency_contacts_customer_history` that stops at the cap (CH14); the summary's roster rows and its SQL aggregates (`callStats`, `lastPlaced`, `liveCalls`, `latestBookings` with the booker's name, `dncForNumber`); one keyset statement per timeline source (`pageAttempts`, `pageManualCalls`, `pageCallbacks` for both channels, `pageDnc`, `pageContacts`), each with the cursor, the filters and `LIMIT n + 1`; the enrichment by primary key (`campaignsWithRoots` for the summary) and `callbackNext`; every statement bound to the visible accounts and exported as `CUSTOMER_HISTORY_SQL` so its plan test EXPLAINs exactly what runs); it reads `isOverrideUnspent` from `assignment-reads.repository.ts`. Reports add `report-run.repository.ts` (`ReportRunRepository`, `0023_reports.sql`, docs/reports.md: the ad hoc create under the per-tenant pending limit (a per-tenant advisory lock), the subscription run's insert on the unique period, the assembler's `MATERIALIZED` + `SKIP LOCKED` claim with its stale reclaim, every pipeline write fenced on `claim_generation` or `render_attempt` (RP13), the history's keyset list, notification, expiry and the pending stats) and `report-subscription.repository.ts` (`ReportSubscriptionRepository`: CRUD with each subscription's newest run, and `claimDue`, one transaction per due subscription holding its row lock, the caller's run insert and the `next_run_at` advance). Inbound calls add `inbound-route.repository.ts` (`AgencyInboundRouteRepository`, `0024_inbound.sql`, docs/inbound.md §8: an account's routes, create and update with the live-name rule answered as `name_taken`, soft delete detaching the numbers (`route_deleted`), attach / detach / the all-or-nothing `setNumbers` with every check (the tenant's active number, the account-tag rule, linked to inbound, one live route per number), the §8.2 cascade's `detachNumberEverywhere`, the answer webhook's `findRouteForNumber`; `inboundRouteToWire`) and `inbound-call.repository.ts` (`AgencyInboundCallRepository`: the spine, `insertArrival` with its `origin = 'inbound'` leg in one transaction and idempotent on the carrier's call id, the guarded `transition` map and `end` (a terminal row never moves), the Missed list's keyset read on `arrived_at`, `markHandled` (idempotent, first handler kept), and the `MATERIALIZED` + `SKIP LOCKED` sweep), and `inbound-clip.repository.ts` (`AgencyInboundClipRepository`: the account's recordings with the live routes playing each, and `deleteUnused`, under the file's row lock, refused while a live route or an active announcement uses it), `inbound-answer.repository.ts` (`AgencyInboundAnswerRepository`: the answer webhook's other reads: the per-route admission lock and live count, the caller identification over the customer-history indexes (the number's roster rows per account with the tag rule and each one's latest attempt; the calls inside the lookback by agents still active in the tenant), the account members a Missed row may be assigned to, a route's schedule, and the swept call's `callback_due_at`). `inbound-call.repository.ts` also makes P2's agent-side writes (`0027_inbound_connect.sql`: `offer`, `requeue`, `connect` guarded on the session, `saveDisposition`, `updateNotes`, `lapseUnsettled`, `findUnsettledForSession`, `findBusyForNumber`); `assignment-sql.ts`'s `numberLiveSql` reads live and owed inbound calls (`sql-fragments.ts`'s `inboundFromDigitsSql`, `inboundNumberBusySql`); `contact.repository.ts`'s `settleFromInbound` and `unclaimUncharged` settle an inbound call's contact, and `rescheduleFromInboundReplay` moves it when a same-code replay corrects its callback time or promised date. `contact.repository.ts`'s `bookInboundCallback` books an inbound callback (IB4), `chargeAttempt` and `settleFromManual` clear it, and `assignment-sql.ts`'s `isCallbackSql` reads it; `attempt.repository.ts`'s `countLiveForAccount` counts live inbound calls (IB5). Files in the folder import only the leaves, the delegate files and external modules, never the barrel or another class.

Mode B: `repositories/agency/push-device.repository.ts` (`AgencyPushDeviceRepository`: register and opt in, each answering the opt-in it replaced, revoke, the failure record, the device that holds a session's station, and with it the live session's side of the ring rule in one statement (`findForLiveSession`, the ring as it starts), `toWirePushDevice` without the tokens); `agent-session.repository.ts` keeps `away_ring_since` and `ring_misses` in `setState` and adds `restoreAwayRing` (answering the absence's start and its missed rings, so a ring's end reads neither again), `endAwayRing` (also matching a row still on `break/away_ring` whose key the reconcile cleared), `clearAwayRingSince`, `findAwayRingCandidates` (every live absence with its station's device and missed rings, or one account's for the inbound search, on 0037's partial index; who of them may be rung is `AwayRingService`'s rule), `noteRingMiss`, `ringAnswered` (a bound ring: misses reset and `away_ring_since` cleared) and `findLiveAwayRingForDevice` (the take-over's claim ends `away_ring` in its own statement); `inbound-call.repository.ts` writes the ring columns (`offer` with `channel`, `markRingAnswered`, `setRingResult`, which answers the row it wrote).

The Live floor (B28b): `repositories/agency/floor.repository.ts` (`AgencyFloorRepository`: `FLOOR_ROWS_SQL`, one row per person, every open session in the account (soft phone included, the newest joined kept should there be two) and every agent staffed on an active campaign with none, with when they last left this account, the wrap-up window each session takes (an inbound wrap-up's captured on its call, none for a timerless campaign), and the session's open Need help (LF4, `helpOpenSql` on the database's clock); `FLOOR_CALLS_TODAY_SQL`, each agent's conversations in a window, the grouped stats' `connected` for `group_by=agent`) and `repositories/agency/promise-summary.repository.ts` (`AgencyPromiseSummaryRepository`: `PROMISE_SUMMARY_SQL`, the promises recorded in a window on the three call tables per campaign, summed in NUMERIC on 0050's indexes; `PROMISE_CAMPAIGNS_SQL`, the active campaigns whose catalog asks for one). Home's `status_changed` reads a stop's time from the campaign row's `stopping_at`, which `AgencyCampaignRepository.transitionStatus` stamps on entering `stopping` (0051).

My day (agent station BE-1, BE-3): `repositories/agency/my-day.repository.ts` (`AgencyMyDayRepository`: `MY_DAY_COUNTS_SQL`, the agent's attempts on one campaign in the day through the agent record's `AGENCY_ATTEMPT_METRICS_SQL`, the agent's sessions first, plus the promises written in the day on them; `myCallLaterStatement`, the agent's own pending call-laters due before the day's end, in one scan: on `pool` the ones they booked, on 0058's `idx_agency_contacts_my_callbacks` (its predicate repeated byte for byte, `MY_CALLBACKS_INDEX_PREDICATE_SQL`), on `strict` / `preferred` the ones assigned to them, on `idx_agency_contacts_assignee`, oldest first, at most 20, the counts uncapped). The disposition's contact write (`AgencyContactRepository.releaseFromDisposition`) stamps the call-later's booker (0057) in its guarded statement; `chargeAttempt`, `settleFromManual` and `settleFromInbound` clear it. `probeCampaignQueue` is a pool campaign's queue probe (BE-5).
The supervisors' alerts (agent station AS16): `repositories/agency/floor-alerts.repository.ts` (`AgencyFloorAlertsRepository`: `FLOOR_ALERTS_HELP_SQL`, the account's open Need help requests on `idx_agency_agent_sessions_help_open`; `FLOOR_ALERTS_SESSIONS_SQL`, the account's open sessions on a break or whose station went, on `uq_agency_agent_live_tenant`, with the state a row written `offline` left, from its last `→ offline` event on `idx_agency_session_events_agent`).

Floor assist (LF4, LF5): `repositories/agency/floor-assist.repository.ts` (`AgencyFloorAssistRepository`: Need help on the session row, every transition one statement (raise, answer, cancel, the session ending and the sweep's `SWEEP_EXPIRED_SQL`, each a `WITH prior AS MATERIALIZED (… FOR UPDATE)` pick that answers the request as it found it and whether it was past the expiry, a transition on one session expiring it then), the expiry against the database's clock, by `sql-fragments.ts`'s `helpOpenSql`, the open-and-fresh rule every read applies (the station's `ready.help`, the floor's rows); `LIVE_CALL_FOR_SESSION_SQL`, the call a request is raised on, on the three spines; the messages' insert and delivered mark).

The account's callbacks (LF22): `repositories/agency/callbacks.repository.ts` (`AgencyCallbacksRepository`: the account's active campaigns, or the one named; `callbacksPageStatement`, one keyset page of their open callbacks overdue or due later today by due time, per campaign a LATERAL on the 0053 migration's `idx_agency_contacts_callbacks`, whose predicate it repeats as `CALLBACK_CANDIDATE_SQL`, each owner live by `presentSessionSql`). The floor's `break_limit_minutes` (LF6, LF20) is `breakLimitMinutes` (`packages/domain/src/break-manager.ts`) over the row's campaign catalog, in the internal `api/routes/agency/floor.ts`.

Live call listening: `repositories/agency/live-call.repository.ts` (`AgencyLiveCallRepository`: the account's live calls on the three spines (the dialler's on `idx_agency_attempts_account_live`), scoped in each and on the leg, and each campaign's AHT through `ahtSecondsSql`, the campaign stats' own fragment in `sql-fragments.ts`, a campaign's whole history and so cached a minute by the internal handler); `repositories/agency/listen-session.repository.ts` (`AgencyListenSessionRepository`, `agency_listen_sessions`, 0047, 0048: open a session's row, stamp it live, close an open one once with its reason and counters (and `live_at` if its stamp was lost), the calls' open sessions, a call's live sessions for "Listened to by", one supervisor's open sessions, the boot and worker reap that closes a dead process's open rows `server_restarted` by replica, and a live process's sweep of its own rows it no longer holds).

The account's call settings: `repositories/agency/call-settings.repository.ts` (`AgencyCallSettingsRepository`: `agency_call_settings`, 0071; `requireCampaign` read fresh for every dial and inbound outcome, `setRequireCampaign` under `lockAccount`, `callingWindow` / `setCallingWindow` / `setCallingWindowAudited` (SEC13, SEC19c: the window and its audit row under `lockAccount` in one transaction), the transaction advisory lock the inbound route writes take too, `listMembersWithStaffing` and `countUnfiledCalls` for Settings › Calls; docs/call-log.md §5). `AgencyInboundRouteRepository.listMissingDefaultCampaign` and `listDefaultingTo` read the routes' campaign for unknown callers; `AgencyInboundCallRepository.fileUnderCampaign` files an unknown caller's call.

The account's MagickVoice link: `repositories/agency/integration-link.repository.ts` (`AgencyIntegrationLinkRepository`: `agency_integration_links`, 0078; tenant, account and provider in every statement, `insert` answering `already_connected` on the partial unique index, `recordCheck` and `replaceKey` only over the key version read, `disconnect` erasing the sealed key; docs/integrations.md §2).

Call lists across campaigns (docs/call-log.md §7): `AgencyAttemptRepository.listCallLog` / `countCallLog` take a `CallLogScope` (a campaign, the account, one agent in the account) and are the campaign Call log's statement with that term fixed; the dialler branch at the account's and an agent's scope is a range of `idx_agency_attempts_account_created` (0072), an agent's attempts filtered to their sessions and bounded below by their first one. `repositories/agency/call-list.repository.ts` (`AgencyCallListRepository`) reads what a page needs beside its rows: each campaign's name, `phone_display` and outcome list (`campaigns`; `campaignNames` where a list only names them, All calls), and each roster contact's name columns (`contactNameContextSql`), by primary key; the account's campaigns an agent is actively staffed on, archived ones left out, for their callbacks due (`staffedCampaigns`, one statement); and, for the inbound rows of a page filed under no campaign, the campaign of the contact each matched (`inboundMatchedCampaigns`), for the mask alone. `GET /proxy/agency/inbound/missed/:id` (`proxy-agency-inbound/missed.ts` over `routes/agency/inbound.ts`) is one Missed row under the list's rules, which My calls' Call back reads the number from.

A campaign's inbound figures (docs/call-log.md §6, CL25–CL30): `repositories/agency/inbound-campaign-sql.ts` (`inboundCampaignCountsStatement`: received, answered, missed, talk time and open-hours calls over a window on `arrived_at`, and the open Missed rows as of now; `outcomesByTypeStatement`: the campaign's outcomes on its soft-phone and inbound calls), beside `softphone-campaign-sql.ts`. What an inbound row of a campaign is, is spelled once in `sql-fragments.ts` (`inboundCampaignRowConditions`, `inboundAnsweredSql`, `inboundMissedSql`, `inboundMissedOpenSql`, `inboundOpenHoursSql`) for the Call log's branch, its counts, these figures and the inbound summary.

The listening history: `repositories/agency/listen-history.repository.ts` (`AgencyListenHistoryRepository.listVisits`, `LISTEN_HISTORY_SQL`: the sessions that went live (`live_at` set, as "Listened to by"), a supervisor's sessions on one call merged into visits, 30 s gap or an open session, the time listened counted once, keyset newest first, tenant and account scoped; the call, campaign, route and contact LEFT joined, docs/listening.md §12).

Files: `models/agency.model.ts`, `models/membership-invite.model.ts`, `models/notification.model.ts`, `repositories/agency.repository.ts`, `repositories/agency/agent-caller-id.repository.ts`, `repositories/agency/agent-grouped-stats.ts`, `repositories/agency/agent-retry.repository.ts`, `repositories/agency/agent-roster-stats.ts`, `repositories/agency/agent-session.repository.ts`, `repositories/agency/agent-stats.repository.ts`, `repositories/agency/assignment-reads.repository.ts`, `repositories/agency/call-list.repository.ts`, `repositories/agency/call-settings.repository.ts`, `repositories/agency/assignment-sql.ts`, `repositories/agency/assignment.repository.ts`, `repositories/agency/attempt.repository.ts`, `repositories/agency/callbacks.repository.ts`, `repositories/agency/campaign-retry.ts`, `repositories/agency/campaign-stats.ts`, `repositories/agency/campaign.repository.ts`, `repositories/agency/contact-unclaim-sql.ts`, `repositories/agency/contact.repository.ts`, `repositories/agency/customer-history.repository.ts`, `repositories/agency/drilldown-sql.ts`, `repositories/agency/fleet-metrics.repository.ts`, `repositories/agency/inbound-answer.repository.ts`, `repositories/agency/inbound-call.repository.ts`, `repositories/agency/inbound-campaign-sql.ts`, `repositories/agency/inbound-log-sql.ts` (the inbound call as a row of a call list: one SELECT list for the Call log's inbound branch and the customer history's inbound rows), `repositories/agency/inbound-clip.repository.ts`, `repositories/agency/inbound-route.repository.ts`, `repositories/agency/integration-link.repository.ts` (the MagickVoice link, 0078; tested by `test/integration/agency/integration-link-repository.test.ts`), `repositories/agency/insights-calls-taken.ts` (the calls each agent of a campaign took on predictive work, IN15), `repositories/agency/insights-pacing.repository.ts`, `repositories/agency/insights-range-reads.ts`, `repositories/agency/insights-reads.repository.ts`, `repositories/agency/insights-rollup-reads.ts`, `repositories/agency/insights-rollup-sql.ts`, `repositories/agency/insights-rollup.repository.ts`, `repositories/agency/insights-sql.ts`, `repositories/agency/manual-call.repository.ts`, `repositories/agency/my-day.repository.ts`, `repositories/agency/projections.ts`, `repositories/agency/query-builders.ts`, `repositories/agency/report-run.repository.ts`, `repositories/agency/report-subscription.repository.ts`, `repositories/agency/softphone-campaign-sql.ts`, `repositories/agency/roster-presence.repository.ts` (what a roster import finds already in its campaign, IM3: numbers by the digits index, exact copies by `row_fingerprint`, key-column parts paged on `(created_at, id)`, each bounded by the job's own start), `repositories/agency/softphone-settings.repository.ts`, `repositories/agency/sql-fragments.ts`, `repositories/membership-invite.repository.ts`, `repositories/notification-delivery.repository.ts`, `repositories/notification-preference.repository.ts`, `repositories/telephony-provider.repository.ts`, `sql-utils.ts` (SQL spellings shared across areas: `endsWithDigitsSql`), `repositories/agency/push-device.repository.ts`, `repositories/agency/listen-history.repository.ts`, `repositories/agency/listen-session.repository.ts`, `repositories/agency/live-call.repository.ts`, `repositories/agency/compare-reads.ts`, `repositories/agency/compare-view.repository.ts` (Compare agents, under `apps/server/src/agency/compare/`), `repositories/agency/team-performance-reads.ts` (Team performance, under `apps/server/src/agency/team-performance/`), `repositories/agency/campaign-template.repository.ts` (campaign templates, 0067: versions on `expected_version`, names per scope under an advisory lock, the scope's default, archive and restore; tested by `test/integration/agency/campaign-template-repository.test.ts`)

| Test file | Cases |
|---|---|
| `apps/server/test/integration/agency/insights-pacing-repository.test.ts` | 11 |
| `apps/server/test/integration/agency/listen-history.test.ts` (the listening history on real Postgres: the merge within the gap and past it, joining an open or overlapping session, the time counted once, the last-ended reason, a session that never went live left out, the scopes, the filters, keyset pages with tied starts, the joins after a purged call row; only the contact's name columns and its campaign's display leave the database, the `name` role first, AS19 S1; the internal handler and the public routes together: masking, withheld, a malformed cursor, the CSV and its audit row) | 11 |
| `apps/server/test/integration/agency/listen-history-plan.test.ts` (LS22 t: on 20,000 seeded sessions, the history's first page and a page from a cursor walk `idx_agency_listen_sessions_account_started` by the tenant and the account, with no sequential scan, reading about a page of sessions) | 2 |
| `apps/server/test/integration/agency/listen-session-repository.test.ts` (every method on real Postgres: the tenant and account scopes, the open-only reads, a close that wins once and its race, no end before the start, `markLive` and the live-only "Listened to by", the boot reap and a live process's sweep) | 10 |
| `apps/server/test/integration/agency/break-overrun.test.ts` (BE-12, AS12, real Postgres: a break past its limit recorded on the event that ends it (back to Ready, a switch to another break, the session's end; the built-ins and the campaign's own catalog), counted once; nothing for a break inside its limit, a reason with no limit, a reserved break, the soft phone, a transition not out of a break, or the startup reaper's cut; 0062: the station's presence offline suspends a break (its start kept, nothing judged), the resume with that start judges 25 + 25 minutes of Lunch once, a second drop keeps the suspension, a session that ends or moves on without resuming it has it judged as ended at the drop on the drop's event, the reaper clears a suspension and judges nothing; the agent report's `agentBreakOverruns`, this account's and the window's only) | 10 |
| `apps/server/test/integration/agency/break-overrun-station-drop.test.ts` (BE-12, AS12, 0062, the real runtime on real Redis and Postgres: a Lunch split by a station drop (`releaseStationOnClose`, the lease lapsed) resumed by the rehydrate over the station attach's row or the join upsert's, its start kept in Redis and as the row's `state_since`, one overrun of 25 + 25 minutes counted once; a station back the next day starts a fresh Lunch and the suspended one is judged as ended at the drop; a reserved break is not carried; a station back inside the 45 s `offline` lease its close wrote resumes the same way, and a Ready agent back then lands in `break`, never `offline`) | 4 |
| `apps/server/test/integration/agency/floor-alerts.test.ts` (AS16, real Postgres: the account's open requests with their state (never another account's, tenant's, a left, answered or expired one); the breaks and the gone sessions asked about, with the state a row written `offline` left; the internal `GET /floor/alerts` over a stand-in runtime: each kind once in order, ids the same on a second poll, a break short of its limit and a drop under 20 s not alerted, the agent back clears it, liveness unknown never `disconnected`, no account 400; the floor's `disconnected_since`; both statements' plans on their indexes on a seeded table; fix stream: a gone soft-phone session's live call; a soft-phone agent dropped mid-call alerts; the read forgets its account's ended sessions) | 10 |
| `apps/server/test/integration/agency/idle-session-sweep.test.ts` (OS9, real Postgres: `findIdleOffline` past the cutoff, oldest first, never a working, recent, on-break or left session; dated by the last `→ offline` event over a stale `state_since`, `markAllOffline` the real writer, or by `state_since` when it is the later; a row written within the cutoff, an away-ring session, never; a soft-phone session; `leaveIdle` at the moment it went, no transition, guarded; the agent joins again; one pass over the real statements) | 11 |
| `apps/server/test/integration/agency/floor-repository.test.ts` (B28b, real Postgres: the floor's rows across campaigns, the soft phone, a staffed agent never signed in, one who left today and one before, one live in another account, a session on a completed campaign, an inbound call, the newest of two open sessions; the conversations in the window at its edges and a redial chain once, equal to the grouped stats' `connected` by agent; the internal handler's call in progress with the name and no number, labels, liveness unknown as null, totals, calls today kept apart per account; a third account's `left_at` never another account's later session, and the wrap-up window served (the campaign's, null when timerless, an inbound wrap-up's captured or default); the open sessions on `uq_agency_agent_live_tenant` on a seeded table; BE-11: a gone station's `disconnected_since`) | 14 |
| `apps/server/test/integration/agency/floor-assist-repository.test.ts` (LF4, LF5, real Postgres: raise, again (idempotent, also three at once), after an answer, never on a left session or across tenants and accounts, an expired one expired by the raise; the 15-minute expiry at its edge on the database's clock (rows backdated), an answer, cancel or session end past it expiring it instead, one session's or the sweep's across more than a batch, an answered one never; answer, cancel, the session ending and two sweeps racing over requests a minute past and a minute short of the expiry, exactly one winner each and an expiry only for the due ones; the sweep and an answer racing on both sides (past it, expired once by whichever reaches it; short of it, the answer) and at the edge never both; an answer begun before the agent raised again over an expired request, waiting on the row, answering the new one never before its raise; the floor's rows' help (never another account's, tenant's, a left, answered or expired one) and the internal floor handler's `help`; the call raised on per spine, none in wrap-up; messages stored then delivered; the sweep's plan on 0052's index and each spine's; BE-9 (0059): `help_state` recorded by the raise, kept by an answer and a repeated raise, cleared with `help_raised_at` by the cancel, the session's end, the sweep, an expired answer and an expiring raise, none on a request raised before it, and the CHECK) | 23 |
| `apps/server/test/integration/agency/floor-assist-e2e.test.ts` (LF4, LF5, LF11, the whole server on the mock VoiceLink carrier: raise on a call (its call), again, on the floor; answered by a listen going live and by a message (the frames, once, the stored message, one audit row each); cancel; raised in wrap-up then the session's leave (`session_ended`); the 15-minute expiry (backdated) on the floor at once and by the sweep, once; BE-9: raised while Ready (`state_at_raise: 'available'`, no call) and answered by a message, raised on a break; a colleague's and a supervisor's raise and cancel, another account's agent and a malformed id the 404; agents, operators and the agent themselves refused messages, another account's and another tenant's supervisors and a malformed session id the 404; `message_invalid` (a NUL or another control character, at the public layer and the internal handler); a sender's very long name cut, the message delivered; `agent_not_live` with no station and on a left session; the flag off on every route and the floor; a phone station (LF16): an older build without `caps=floor_assist` refused messages and told no `ready.help`, the app's `caps=inbound,floor_assist` told it and sent the message and its answer) | 14 |
| `apps/server/test/integration/agency/floor-assist-expiry-wall-clock.test.ts` (wall-clock lane, LF4: a 1.5 s expiry on the database's clock and the sweep's real 200 ms timer: the floor stops serving the request at the expiry before any sweep, the timer expires it once with its frame and audit row, an answered one never) | 1 |
| `apps/server/test/integration/agency/promise-summary-repository.test.ts` (B28b, real Postgres: promises on the three call tables by when written, per campaign and the null row, amounts exact past a float's precision, a promise without an amount, the window's edges, other accounts and tenants never, the active promise campaigns; each table on its 0050 index) | 6 |
| `apps/server/test/integration/agency/callbacks-list.test.ts` (LF22, real Postgres through the route: the open callbacks of the account's active campaigns only, overdue and today (the campaign's own midnight), oldest due first across campaigns, paged at 1, 2 and 3 without a gap or a repeat; another account and another tenant see none; the owner live by the CA5 rule; never a number, in a row or a cursor; the plan: each campaign's page on `idx_agency_contacts_callbacks`, never the dialable index or a scan, under 1,000 rows read of 40,000 seeded; one campaign's overdue and due-today rows are its allocation's `callbacks_overdue` and `callbacks_due_today`, the figures its Callbacks tab links here) | 9 |
| `apps/server/test/integration/agency/home-status-change.test.ts` (B28b, real Postgres: `stopping_at` stamped on entering `stopping` at the statement's instant, a second Stop and `stopped` keeping it; a supervisor's pause and the guardrail's through the repository's transitions and a stop timed by its row, never its audit row, a campaign stopped before 0051 with no time, on the board's `status_changed`; the reload straight after Stop, inside the board's memo, serving the stop and its time with no audit row) | 4 |
| `apps/server/test/integration/agency/live-call-plan.test.ts` (the live list's dialler spine on `idx_agency_attempts_account_live`, keyed by the account, the soft-phone and inbound spines on their account live indexes, the campaign AHT read by `campaign_id` on an index, on seeded tables) | 4 |
| `apps/server/test/integration/repositories/agency-ingest-job-account-scope.test.ts` | ~9 |
| `apps/server/test/integration/repositories/membership-invite-claim-confinement.test.ts` | ~7 |
| `apps/server/test/integration/repositories/notification-delivery.repository.test.ts` | ~42 |
| `apps/server/test/integration/repositories/notification-preference.repository.test.ts` | ~32 |
| `apps/server/test/integration/repositories/user-email-proof.test.ts` | ~31 |
| `apps/server/test/unit/db/repositories/membership-invite.repository.test.ts` | 38 |
| `apps/server/test/unit/db/repositories/notification-delivery.repository.test.ts` | 45 |
| `apps/server/test/unit/db/repositories/notification-preference.repository.test.ts` | 27 |
| `apps/server/test/unit/db/repositories/telephony-provider.repository.test.ts` | 6 |
| `apps/server/test/unit/db/agency-repository-sibling-imports.test.ts` (no file in `repositories/agency/` imports a sibling `*.repository.js`: SQL two files share lives in a leaf such as `contact-unclaim-sql.ts`) | 3 |
| `apps/server/test/unit/db/contact-name-context-sql.test.ts` (`contactNameContextSql`: the one SQL spelling of the columns a contact's name is read from, a superset of the domain's guess plus the campaign's `name` role's column, AS19 S1; `matchName` never reads a phone-typed column) | 4 |

### `apps/server/src/dialling-policy/`

A tenant's dialling policy (`docs/security.md` §1.2, SEC10–SEC19): `policy.ts` (the platform's defaults from `config.dialling` and a tenant's row over them), `abandonment.ts` (`effectiveAbandonmentLimits`, SEC18's clip, a pure leaf), `destinations.ts` (a number's country calling code and its destination, `1-876` for a NANP area outside the US and Canada, SEC14a, the built-in block of international-network and premium ranges, SEC15, and the allow-list check, SEC14), `dialling-policy.service.ts` (the 30 s cached reader behind the seam `seams/dialling-policy.ts`, fail closed), `leg-admission.ts` (`admitOutboundLeg`, the bridge's check of destination and ceiling, SEC12) and `events.ts` (the log, metric and audit of a refusal and of a first foreign call, SEC16). The super-admin routes are `api/routes/super-admin/dialling-policy.ts` (SEC19; a tenant's ceiling inside the absolute bound, 8 AM–9 PM, SEC19a).

Tests: `test/unit/dialling-policy/destinations.test.ts` (SEC14a, SEC15), `test/unit/core/bridge-dialling-policy-guard.test.ts`, `test/unit/agency/calling-ceiling.test.ts`, `test/unit/agency/pre-dial-gates-policy.test.ts`, `test/unit/agency/abandonment-tenant-maximum.test.ts`, `test/unit/agency/agency-csv-ingest.test.ts` (the ingest's destination rule), `test/integration/api/super-admin-dialling-policy.test.ts`, `test/integration/agency/dialling-policy-paths.test.ts` (with SEC19a: a widened tenant ceiling on pacing, the soft phone and the bridge), `test/unit/config/dialling-ceiling-config.test.ts`, and `packages/db/test/integration/db/tenant-dialling-policy-migrations.test.ts`.

Files: `abandonment.ts`, `destinations.ts`, `dialling-policy.service.ts`, `events.ts`, `leg-admission.ts`, `policy.ts`

### `apps/server/src/dnc/`

DNC list service and repository (`dnc_entries`, E.164 input, fail-closed reads; decision B8). The list's search (`GET /dnc?phone=`, `dncPhoneSearch`) reads a whole number in any common form by the customer-history number rule and also matches the digits typed as the end of a number (at least 4), a `+` number cut short as the start of one (its calling code and 4 more digits, 7 in all for a code the rule does not list; a range on `idx_dnc_entries_tenant_phone`, `startsWithE164Sql`), and text typed with `00` as an ending and, once what follows the `00` clears the `+` floor, the start of a number too. Fewer digits are refused with a 400 `search_too_short` (an ending) or `search_prefix_too_short` (a `+` number), by the rule the console's DNC page checks before it sends (`dncSearchShortfall`, `packages/domain/src/dnc-search.ts`); every arm is index-served (`0034_dnc_phone_ending_index.sql`). The ending's SQL is `endsWithDigitsSql` in `apps/server/src/db/sql-utils.ts`, shared with the contacts' phone suffix search.

The Do Not Call page's add takes a stated scope (DS1–DS4): `dnc.routes.ts` resolves every campaign, an account or one campaign (a campaign of an account the caller manages, stored as the station's mark is), and the repository's `insertMany` with `coverage` skips a number a wider entry already blocks there (`already_covered`). The list and the account-scoped removal read ownership (`ownedByAccountSql`: an account's entries and its campaigns', DS6), and `describeScopes` names each entry's scope (`scope`, `scope_account_id`, `account_name`, `campaign_name`, DS7). `dncEntryScope` is the one definition of an entry's reach (re-exported by `agency/dnc-registry.ts`).

Files: `dnc.repository.ts`, `dnc.service.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/api/dnc-page-scope.test.ts` (the page's scopes through the real app, then the dial-time check on what landed; DS1–DS6) | 15 |
| `apps/server/test/integration/api/station-suppress-dnc.test.ts` (a station `suppress` outcome writes the campaign's Do Not Call entry, by whoever filed it, once, decided on the locked row, with its audit row and the sweep of the campaign's other rows; the dial-time check blocks that campaign only; `dnc_recorded` on the answer, false for a number the list cannot hold; DS8; the audit row in the entry's transaction for the outcome and Mark DNC, a row that cannot be written listing nothing, SEC104) | 11 |
| `apps/server/test/integration/dnc/dnc-campaign-scope.test.ts` | ~10 |
| `apps/server/test/integration/dnc/dnc-index-usage.test.ts` | ~5 |
| `apps/server/test/integration/dnc/dnc-list-search.test.ts` (what each typed form finds, and the plan) | 22 |
| `apps/server/test/integration/dnc/dnc-scope-sentinel.test.ts` | ~6 |
| `apps/server/test/unit/dnc/dnc.repository.test.ts` | 30 |
| `apps/server/test/unit/dnc/dnc.routes.test.ts` | 57 |
| `apps/server/test/unit/dnc/dnc.service.test.ts` | 39 |

### `apps/server/src/feature-flags/`

Feature-flag service, registry and initialisation. Every reader degrades to the registry default on an outage except `strictSnapshot`, which rejects (`FlagReadError`): live listening's access check and grant read their flags through it (docs/listening.md LS16 d).

`flag-policies.ts`: the handling policies of the few flags that need more than a toggle, read from each definition's `policy` (contracts `flags.ts`; today `agency_live_listen_enabled`: a reason to turn it on, never in a bulk rollout, no global On; LS20), served and enforced by the super-admin flag routes.

Files: `feature-flag.service.ts`, `flag-policies.ts`, `index.ts`, `registry.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/feature-flags/feature-flag.service.test.ts` (with `agency_live_listen_unrecorded` client-exposed) | 5 |
| `apps/server/test/unit/feature-flags/feature-flag.service.test.ts` | 46 |
| `apps/server/test/unit/feature-flags/flag-policies.test.ts` (LS22 p: the env default that turns the consent gate on is named, nothing otherwise, and boot warns once for it, naming the flag and the env var) | 2 |
| `apps/server/test/unit/feature-flags/flag-snapshot.test.ts` (with `strictSnapshot`: an outage rejects) | 34 |
| `apps/server/test/unit/feature-flags/registry-contracts.test.ts` | 4 |
| `apps/server/test/unit/feature-flags/registry.test.ts` (`agency_floor_assist_enabled`: off, tri-scoped, client-exposed, no policy (LF11); `agency_predictive_enabled`: off, tenant and account only, never bulk (PR1)) | 26 |

### `apps/server/src/invites/`

Invite issuing and invite state, and the membership provisioning `POST /users/invite` and the super-admin tenant create and add-user share (`membership-provisioning.ts`: the create-or-reactivate transactions, the proven-or-stub user, the guarded invitation).

Files: `invite-issuer.ts`, `membership-invite-state.ts`, `membership-provisioning.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/invites/invite-issuer.test.ts` | 26 |
| `apps/server/test/unit/invites/membership-provisioning.test.ts` (with a seat written meanwhile answered `already_member`) | 7 |
| `apps/server/test/unit/invites/membership-invite-state.test.ts` | 6 |

### `apps/server/src/maintenance/`

Retention purge for analysis jobs, calls and transcripts, inbound voicemails, and the recording
links of calls that did not ask for one (RC5: every run, keyset batches on 0046's index, its
failure its own), and the Live floor's supervisor messages past 90 days (LF5: every run, whatever the windows,
batches on 0052's index, its failure its own).

Since docs/security.md SEC100–SEC109, customer data past each tenant's period (180 days by default, or the tenant's own): `retention-periods.ts` (the periods and per-tenant cutoffs, the `magick.retention_purge` setting that keeps the deletes from marking Insights buckets, and the carry into `agency_insights_carried_*` that keeps their counts through every rebuild, SEC107), `retention-tenant-rows.ts` (one tenant's calls, attempts, soft-phone and inbound calls, contacts, settled DNC messages and removed DNC entries, in bounded batches, SEC103; a contact a live or unsettled inbound call matched is kept, SEC103b), `retention-abandoned-uploads.ts` (roster files no import names, past a week or the tenant's shorter period, SEC103a). Every period is held to `RETENTION_MIN_DAYS` (SEC100a). "Erase this number" is `apps/server/src/agency/customer-erasure.ts` (SEC111–SEC117), its routes `api/routes/proxy-agency-customers/erase.ts` and `api/routes/super-admin/customer-data.ts` (with a tenant's retention period).

Files: `retention-purge.ts`, `retention-periods.ts`, `retention-tenant-rows.ts`, `retention-abandoned-uploads.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/maintenance/customer-data-retention.test.ts` (SEC100, SEC100a, SEC103, SEC103a, SEC103b, SEC107: every customer table past the period, a running campaign's contacts kept, a contact a live or unsettled inbound call matched kept, a tenant's own period, a period saved under a raised floor held to it, roster files no import names, the rollup kept, a backlog past a batch, the dry run) | — |
| `apps/server/test/integration/agency/insights-rollup-carried.test.ts` (SEC107, 0120: the counts of attempts the purge or an erasure deleted survive every later rebuild of their buckets) | — |
| `apps/server/test/integration/maintenance/customer-erasure.test.ts` (SEC111–SEC117: every table, another number's, account's and tenant's rows kept, the DNC entry, or none and nothing held when asked not to block (SEC113), a live call's refusal, the audit in the transaction, idempotent, the files with every version, the 0117 plan) | — |
| `apps/server/test/unit/agency/customer-erasure.test.ts` (SEC113: only an explicit `false` leaves the Do Not Call list alone; the super-admin body's default; mutation-checked) | — |
| `apps/server/test/integration/api/customer-erasure-routes.test.ts` and `super-admin-customer-data.test.ts` (who may erase and where, the choice to block, the search binding, the 409; the retention route's bounds and audit) | — |
| `apps/server/test/integration/maintenance/agency-retention-purge.test.ts` (the RC5 step: recording links of calls that did not ask for one cleared on every run, any age, and nothing else; a row another transaction holds skipped, never waited on, and cleared next run; a cleared campaign call's Insights mark; and the inbound voicemail step: an aged voicemail's object deleted and forgotten, a recent one kept, the dry run; supervisor messages past 90 days deleted on every run, dry run counted (LF5)) | 10 |
| `apps/server/test/unit/maintenance/retention-purge.test.ts` (the RC5 recording step every run, counted in a dry run, its `MATERIALIZED` + `SKIP LOCKED` batch walked by id until a short batch, its failure its own (the later steps run, the report and Slack say so); and the voicemail step, last: delete then forget, a failed delete counted and the rest gone on with, no bucket skipped, the keyset past a batch, the dry run; the supervisor messages step every run, its batches, its failure its own, its dry run (LF5)) | 28 |

### `apps/server/src/notifications/`

Mailjet client, notification engine (audience, catalog, delivery, period), invite mailer and token, campaign-completion mail, the report-ready mail (`agency.report.ready`: the requester with `email_me`, or a subscription's recipients re-checked against RBAC at send time; per-user preference; one claim per run and recipient; a link to the run page), the notice to an invitation's sender when an agent joins on another address (`team.member.joined_with_other_address`, docs/security.md SEC32), HTML escaping.

`push/` is the push senders behind the agency → platform push seam (Mode B, `docs/seams.md` §3.6): `credentials.ts` parses the `PUSH_*` keys (the config block calls it), `jwt.ts` signs RS256 and ES256 with `node:crypto`, `fcm-sender.ts` is FCM HTTP v1 (the OAuth assertion and its 55-minute cache, traded at boot and again 5 minutes before it ends once `start`ed, a data-only HIGH message, the error mapping), `apns-sender.ts` APNs VoIP over one reused HTTP/2 session (`ring` and `test_ring` only, the 50-minute provider token, reconnect after a GOAWAY or a dead peer), `common.ts` the `Retry-After` hold and the one place a send is counted and logged, `push-sender.ts` the routing sender `bootstrap/platform.ts` registers and `setPushTransportsForTests`. The mock carrier for tests is `apps/server/test/mocks/push/`.

Files: `agency-campaign-completion.ts`, `agency-report-ready.ts`, `engine/audience.ts`, `engine/catalog.ts`, `engine/deliver.ts`, `engine/period.ts`, `escape-html.ts`, `invite-claimed-other-address.ts`, `invite-mailer.ts`, `invite-token.ts`, `mailjet.client.ts`, `templates/agency-report-ready.template.ts`, `templates/agent-invite.template.ts`, `templates/invite-claimed-other-address.template.ts`, `templates/invite-email.layout.ts`, `templates/invite-email.ts`, `templates/workspace-invite.template.ts`, `push/apns-sender.ts`, `push/common.ts`, `push/credentials.ts`, `push/fcm-sender.ts`, `push/jwt.ts`, `push/push-sender.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/notifications/agency-campaign-completion.test.ts` (with the configured accent, `DEFAULT_BRAND_ACCENT` without one) | 47 |
| `apps/server/test/unit/notifications/agency-campaign-unsubscribe.test.ts` | 8 |
| `apps/server/test/unit/notifications/agency-report-ready.test.ts` | 13 |
| `apps/server/test/unit/notifications/agent-invite.template.test.ts` | 29 |
| `apps/server/test/unit/notifications/engine/audience.test.ts` | 34 |
| `apps/server/test/unit/notifications/engine/catalog.test.ts` | 29 |
| `apps/server/test/unit/notifications/engine/deliver.test.ts` | 6 |
| `apps/server/test/unit/notifications/engine/period.test.ts` | 4 |
| `apps/server/test/unit/notifications/invite-email.test.ts` | 25 |
| `apps/server/test/unit/notifications/invite-mailer.test.ts` | 77 |
| `apps/server/test/unit/notifications/invite-token.test.ts` | 14 |
| `apps/server/test/unit/notifications/mailjet.client.test.ts` | 8 |
| `apps/server/test/unit/notifications/push/apns-sender.test.ts` (against the mock carrier's HTTP/2 server: headers, ES256 token and its cache, skipped types, every error, timeout, session reuse, GOAWAY, cut connection, dead peer, refused stream) | 32 |
| `apps/server/test/unit/notifications/push/fcm-sender.test.ts` (the assertion, token cache and single flight, 401 retry, the token traded at start and kept fresh, the message, every error, Retry-After hold, timeout, logs) | 36 |
| `apps/server/test/unit/notifications/push/jwt.test.ts` | 3 |
| `apps/server/test/unit/notifications/push/push-sender.test.ts` (routing by platform, unconfigured, the test transports, end to end on the mock carrier) | 9 |
| `apps/server/test/unit/notifications/workspace-invite.template.test.ts` | 19 |

### `apps/server/src/proxy/`

Path-traversal check used by `callCore` (`isUnsafeCorePath`).

Files: `safe-core-path.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/proxy/safe-core-path.test.ts` | 16 |

### `apps/server/src/rbac/`

`requirePermission` middleware over the roles and matrix in `packages/contracts/src/rbac.ts`, and
`selectMembership` (`select-membership.ts`: which of a user's memberships a request acts under), shared
by the tenant context (`api/middleware/tenant-context.middleware.ts`) and live listening's access
check (`agency/listen/listen-access.ts`), and `membership-changed.ts` (`membershipAdded` /
`membershipRevoked`: the member routes' cached membership dropped, then the subscribers the
bootstraps register with `onMembershipChanged` told, `added` or `revoked`, without waiting for them;
live listening's re-check, docs/seams.md §4, LS22 w).

Files: `account-access.ts` (who may change which accounts a member opens, and the access panel's `version`, AX4–AX8; its tests are listed under the API routes), `membership-changed.ts`, `rbac.middleware.ts`, `select-membership.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/rbac/membership-changed.test.ts` (with the change answering before a held subscriber, its kind, and a late rejection logged, LS22 w) | 4 |
| `apps/server/test/unit/rbac/rbac-middleware.test.ts` | 7 |
| `apps/server/test/unit/rbac/roles.agent.test.ts` | 18 |
| `apps/server/test/unit/rbac/roles.test.ts` | 19 |

### `apps/server/src/seams/`

The cross-module seams: bridge → analysis hooks, super-admin → concurrency control, inbound carrier callbacks → the agency inbound router, (Mode B) agency → the push senders that ring an away agent's phone, and the voice engine, inbound and background work → tenant access (whether a tenant's account is on hold) (see `docs/seams.md` §3).

Files: `bridge-analysis-hooks.ts`, `concurrency-control.ts`, `inbound-call-router.ts`, `push-sender.ts`, `tenant-access-gate.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/seams/push-sender.test.ts` | 3 |
| `apps/server/test/unit/seams/tenant-access-gate.test.ts` | — |

### `apps/server/src/services/`

Tenant and account name resolution for the internal tenancy headers.

Files: `tenant-name-resolver.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/services/tenant-name-resolver.test.ts` | 14 |
| `apps/server/test/unit/services/tenant-record-cache.edge.test.ts` | 7 |

### `apps/server/src/settings/`

Per-account settings resolved to effective values.

Files: `agency-account-settings.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/integration/settings/agency-account-settings.test.ts` | ~1 |
| `apps/server/test/unit/settings/agency-account-settings.test.ts` | 13 |

### `apps/server/src/storage/`

The one S3 module (decision B14). The reports pipeline adds `uploadStream` (a multipart `@aws-sdk/lib-storage` upload of a stream of unknown length, resolving to its bytes; an `AbortSignal` cancels its requests and aborts the multipart upload), `uploadJson`, and `getPresignedUrl`'s options (`filename` served as an RFC 6266 `Content-Disposition` through the CSV exports' `attachmentHeader`, `contentType`).

Files: `s3.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/storage/s3-ingest-reads.test.ts` | 9 |
| `apps/server/test/unit/storage/s3-report-helpers.test.ts` | 10 |
| `apps/server/test/unit/storage/s3-delete-all-versions.test.ts` (SEC117: every version and delete marker of exactly the key, by VersionId, page by page; an unversioned bucket's `null`; a refused version throws) | 5 |
| `apps/server/test/unit/storage/s3-upload-stream-abort.test.ts` (the real lib-storage `Upload` over a faked HTTP handler) | 4 |

### `apps/server/src/telephony/`

Telephony provider factory and types; the carrier REST errors whose dial outcome is unknown (`carrier-errors.ts`: a timed-out or unreadable `add_lead`, read by the bridge and the dialer to defer the redial); the carrier modules (each carrier's media-stream protocol and hangup style, which the bridge asks instead of branching on a provider name) and the carrier catalogue (`carrier-catalog.ts`, docs/carriers.md §2.2): every carrier once, from its codec-free entry in its own folder (`<carrier>/<carrier>.capabilities.ts`: ringing, account modes, inbound, whether service recordings are public, its env webhook base), with the mode helpers every account rule reads (`carrierHasServiceAccount`, `carrierTakesTenantAccounts`, `carrierAccountModeAllowed`, CR1) and `carrierCancelsRinging` for readers that must not load the codecs (the agency repository's projections); the VoiceLink adapter, media protocol, webhook normaliser, token manager and carrier fixture. `factory.ts` builds the service's own adapters from env (`SERVICE_ADAPTERS`) and BYOC adapters from tenant credentials (`TENANT_ADAPTERS`, `getForCredentialId`, decisions B18–B22): it peeks the credential row on every use and refuses another tenant or provider before any secret is opened, calls `resolve` only on a cache miss (keyed by peek's version list), and drops cached adapters only on `CredentialUnavailableError`, rethrowing transient errors unchanged. Plivo, on tenants' own accounts (B18–B22, PL1–PL16): `plivo/plivo.adapter.ts` (create-call on the fixed API host returning the `request_uuid`, cancel by request id, hangup by call id, the answer XML, `verifyCarrierRequest`, number listing for sync; `setPlivoTransportForTests` is how tests reach the mock), `plivo.credential-spec.ts` (the credential spec: fields, the check and the number listing on the fixed API host), `plivo-signature.ts` (V3 signatures against the current and grace tokens), `plivo-dial-rate.ts` (the per-account calls-per-second gate: a sliding 1000 ms window, a Lua script over a ZSET in Redis, sent by its SHA1 with `EVALSHA` and in full only on `NOSCRIPT`), `plivo.media.ts` (the carrier module: μ-law 8 kHz `start` / `media` / `playAudio`, REST hangup, stream URL in the answer XML, the `lifecycle` reader), `plivo.webhook.ts` (callback normaliser, outcome classifier, lifecycle events), `inbound-token.ts` (the inbound webhooks' purpose token per credential: minted 256-bit, stored only as sha256 hex, docs/inbound.md §3.1; a Re-point's grace `INBOUND_TOKEN_REPOINT_GRACE_SECONDS`), `inbound-urls.ts` (the inbound Application's answer, hangup and fallback answer URLs on `PLIVO_WEBHOOK_BASE_URL`, stored without the token; `withInboundToken`, `splitInboundToken`, and `inboundSignedUrl`, the signature's subject the webhooks verify), `plivo-inbound.wire.ts` (the Application and number-app REST shapes: request builders, response readers, `PlivoApiError`; `PlivoAdapter`'s inbound members send them), `plivo-inbound.webhook.ts` (the inbound Application's callbacks read: an arriving call's `From` / `To` / `CallUUID`, a withheld caller null; the hangup; the bridge event a hangup becomes; the fixed XML Plivo speaks for the fallback and the tenant default) with `plivo-inbound.fixture.json` (every entry unverified until P0), and `plivo-carrier.fixture.json` (the callback shapes, and the inbound REST shapes marked unverified until P0, pinned by its fixture test). `recording-access.ts`: which hosts a call's recording may be fetched from and which headers go with the first request only, per carrier and account mode, from the call row's provider, pinned credential and tenant (B21; a typed refusal, no fallback; a tenant entry is handed the credential already resolved), and for Plivo the operator's redirect hosts (`PLIVO_RECORDING_REDIRECT_HOSTS`, RC4, empty by default). VoiceLink on a tenant's own account (docs/carriers.md CR2–CR5, CR12): `voicelink/voicelink.credential-spec.ts` (the tenant's login: `username` public and the account ref, `password` sealed, write-only and never trimmed; the check logs in at `VOICELINK_BASE_URL` with redirects refused and a 10 s bound, 401/403/422 rejected, anything else unreachable; reserves the service's `VOICELINK_USERNAME`; no `listNumbers`, so its numbers are added by hand, CR6), `voicelink/voicelink-tenant.ts` (the tenant adapter: env for everything but the credential's login; one login per credential, secret version and API base, shared by the dial and call-control adapters, in a cache of at most 256, CR4). In tenant mode the adapter's refusals are typed: a refused login or a 401 after one re-login `CarrierAuthRejectedError`, 429 `CarrierRateLimitedError`, any other non-2xx `CarrierDialRefusedError` with its status, no API base `CarrierDialNotSentError`; the service account's are unchanged. `carrier-dial-readiness.ts` takes the account mode: a tenant account also needs what its catalogue entry's `tenantAccountsReady` asks of env (VoiceLink: its API host). `carrier-number-source.ts`: `carrierNumberSource` (`sync` when the carrier's spec lists numbers, `manual` when not, null without tenant accounts; CR6). Recordings are fetched and streamed by the server on every carrier and account, a VoiceLink call pinned to a tenant credential included (docs/security.md SEC80, SEC81; CR12's redirect is gone): `utils/recording-proxy.ts`'s `proxyCallRecording` resolves a pinned credential for `recording`, checks the stored URL against the carrier's hosts and streams the bytes; `utils/recording-url-resolver.ts`'s `resolveClientRecordingUrl` gives the client the caller's own proxy path, never the stored URL. A public recording route refuses any pointer the internal handler might answer with (`sendRecordingPointer` in `api/routes/proxy-agency-calls.routes.ts`, also used by the soft-phone recording route: a 502, logged), and the console's fetchers ask for the audio and never follow a JSON answer (`RECORDING_FETCH_ACCEPT`, `readyRecording` in `apps/console/src/api/agencySpine.ts`; tested by `apps/console/src/__tests__/api/recordingFetchers.test.ts`, 21). `credentials/account-ref.ts`: every spec's account ref fits the column (100), measured after lower-casing.

Twilio, on the service's own account (optional, from env) and on tenants' own accounts, outbound and inbound (docs/twilio.md, TW1–TW33): `twilio/twilio.capabilities.ts` (the catalogue entry: both modes, inbound, recordings never public, `serviceAccountReady`), `twilio/twilio-ids.ts` (a leaf: the fixed API host, the id shapes, the recording URL we build and `isTwilioRecordingUrlOf`, TW14's path bound), `twilio/twilio.adapter.ts` (`TwilioAdapter`, `createTwilioServiceAdapter` (built even with no service account: it refuses every dial unsent), `createTwilioAdapter`, `setTwilioTransportForTests`, `renderTwilioAnswerTwiml`: the create-call on the fixed host behind the calls-per-second gate, hangup by Call SID with 404 and 400/21220 read as already gone, `getCallStatus`, `getRecordingUrl`, `startRecording`, `limitCallDuration` (their failures a `TwilioApiError`: 401 or 403 `auth_rejected`, 429 or 5xx `unreachable`, any other `refused`), `verifyCarrierRequest`, and `request`, which the inbound client sends through; `TWILIO_CALLBACK_RETRY_OVERRIDES` and `withTwilioCallbackRetries`, the connection overrides every status and recording callback URL carries, docs/twilio.md §2.7), `twilio/twilio.credential-spec.ts` (Account SID and Auth Token; the check on the Accounts fetch, the paged number listing that follows only this account's own `next_page_uri`, the service's SID reserved), `twilio/twilio-account-owner.ts` (which account the calls-per-second gate counts a dial in: the owner, read from the Accounts fetch's `owner_account_sid` at an account's first dial and kept for the process, the account itself until then or after a failed lookup, TW12), `twilio/twilio-signature.ts` (`X-Twilio-Signature` against the current and grace tokens over each signing form of the URL, constant-time), `twilio/twilio.media.ts` (the carrier module: μ-law 8 kHz Media Streams, REST hangup, the stream URL in the answer TwiML, `streamTokenIn: 'path'`, `recoversMissingRecordings`, `limitsInboundCallDuration`), `twilio/twilio.webhook.ts` (callback normaliser, outcome classifier, lifecycle events, the recording URL from a callback), `twilio/twilio-inbound.api.ts` (`InboundCarrierApi` on a tenant's account: a TwiML App per credential, a number's `VoiceApplicationSid`, never set on a number on a SIP trunk (`on_trunk`, TW33); its number lookup gives the number's App and trunk at once), `twilio/twilio-inbound.wire.ts` (the TwiML App and number REST shapes; the App's `StatusCallback` with `TWILIO_INBOUND_STATUS_OVERRIDES`), `twilio/twilio-inbound.webhook.ts` (an arriving call read, the five withheld-caller numbers `TWILIO_WITHHELD_CALLERS`, the hangup, the TwiML for each decision with `<Say language="en-GB">`, the fixed fallback TwiML) and `twilio/twilio-carrier.fixture.json` (the callback and REST shapes, pinned by its fixture test). `dial-rate.ts`: the carrier-neutral calls-per-second gate (`dialRateKey(carrier, account)`, `acquireDialSlot`, the in-memory and Redis limiters, set at voice bootstrap), moved from `plivo/plivo-dial-rate.ts`, which re-exports it under its old names with its own process-wide instance on the same Redis keys. `recording-access.ts` also holds Twilio's two entries (the service's pair from env, refused `store_unconfigured` while unset; a tenant's from the credential) and the optional `urlAllowed` every first request is checked with (TW14). `carrier-dial-readiness.ts` also reads a carrier's `serviceAccountReady` for the service account (`serviceAccountDialReady`, TW3). Plivo's `plivo/inbound-urls.ts` and `plivo/inbound-token.ts` now re-export the neutral modules in `telephony/inbound/`.

Files: `dial-number.ts` (the one number a dial may name: Plivo, Twilio, GosSIP), `caller-id-hold.ts` (caller IDs whose trunk cannot take a dial for now, shared on Redis, docs/gossip.md §5), `carrier-catalog.ts`, `carrier-dial-readiness.ts`, `carrier-errors.ts`, `carrier-module.ts`, `carrier-modules.ts`, `carrier-number-source.ts`, `factory.ts`, `invalid-number.ts` (`isInvalidNumberCause`, the one dead-number word list the attempt classifier and the VoiceLink switched-off check share, SO1), `plivo/inbound-token.ts`, `plivo/inbound-urls.ts`, `plivo/plivo-carrier.fixture.json`, `plivo/plivo-inbound.fixture.json`, `plivo/plivo-inbound.webhook.ts`, `plivo/plivo-inbound.wire.ts`, `plivo/plivo-dial-rate.ts`, `plivo/plivo-signature.ts`, `plivo/plivo.adapter.ts`, `plivo/plivo.capabilities.ts`, `plivo/plivo.credential-spec.ts`, `plivo/plivo.media.ts`, `plivo/plivo.webhook.ts`, `recording-access.ts`, `types.ts`, `webhook-grace.ts`, `voicelink/voicelink-carrier.fixture.json`, `voicelink/voicelink-token-manager.ts`, `voicelink/voicelink.adapter.ts`, `voicelink/voicelink.capabilities.ts`, `voicelink/voicelink.media.ts`, `voicelink/voicelink.types.ts`, `voicelink/voicelink.webhook.ts` Also `voicelink/voicelink.credential-spec.ts`, `voicelink/voicelink-tenant.ts`, `dial-rate.ts`, `twilio/twilio-carrier.fixture.json`, `twilio/twilio-ids.ts`, `twilio/twilio-account-owner.ts`, `twilio/twilio-inbound.api.ts`, `twilio/twilio-inbound.webhook.ts`, `twilio/twilio-inbound.wire.ts`, `twilio/twilio-signature.ts`, `twilio/twilio.adapter.ts`, `twilio/twilio.capabilities.ts`, `twilio/twilio.credential-spec.ts`, `twilio/twilio.media.ts`, `twilio/twilio.webhook.ts`.

| Test file | Cases |
|---|---|
| `apps/server/test/unit/telephony/byoc-factory.test.ts` | 8 |
| `apps/server/test/unit/telephony/byoc-registry.test.ts` | 27 |
| `apps/server/test/unit/telephony/carrier-conformance.test.ts` (every per-carrier list held to the catalogue, docs/carriers.md §4; with `machineDetection` and `carrierSupportsPredictive` pinned for every carrier, docs/predictive.md PR2, PR3) | 32 |
| `apps/server/test/unit/telephony/carrier-number-source.test.ts` | 3 |
| `apps/server/test/unit/telephony/carrier-dial-readiness.test.ts` (with the account mode: a tenant VoiceLink account needs its API host) | 11 |
| `apps/server/test/unit/telephony/voicelink/voicelink-credential-spec.test.ts` | 29 |
| `apps/server/test/unit/telephony/voicelink/voicelink-tenant.test.ts` | 27 |
| `apps/server/test/integration/telephony/voicelink-tenant-call-e2e.test.ts` (with `voicelink-tenant-rig.ts`: a full call on the tenant's login and DID, the recording proxied and refused once the credential is revoked; a refused login pauses `carrier_auth` and marks the credential `invalid`; a disabled credential pauses `carrier_account_unavailable`; a service-account campaign beside it dials on the service login; the reserved username refused) | 5 |
| `apps/server/test/integration/telephony/voicelink-outcome-evidence-e2e.test.ts` (0102, SO1–SO3, on `voicelink-tenant-rig.ts`: a busy and a no-answer call keep the carrier's cause and SIP code on the row, no error; a switched-off phone the carrier names settles `unreachable` and is retried on its own 120-minute default) | 3 |
| `apps/server/test/unit/telephony/carrier-errors.test.ts` | ~4 |
| `apps/server/test/unit/telephony/carrier-modules.test.ts` | 45 |
| `apps/server/test/unit/telephony/provider-capabilities.test.ts` | 15 |
| `apps/server/test/unit/telephony/recording-access.test.ts` (with the hosts Plivo's access accepts and refuses, PL6 as amended 2026-11-18) | 49 |
| `apps/server/test/unit/telephony/voicelink/redact-url-tail.test.ts` | 7 |
| `apps/server/test/unit/telephony/voicelink/voicelink-carrier.fixture.test.ts` | 178 |
| `apps/server/test/unit/telephony/voicelink/voicelink-token-manager.test.ts` | 23 |
| `apps/server/test/unit/telephony/voicelink/voicelink.adapter.edge-cases.test.ts` | 14 |
| `apps/server/test/unit/telephony/voicelink/voicelink.adapter.test.ts` | 38 |
| `apps/server/test/unit/telephony/voicelink/voicelink.webhook.test.ts` (with SO1: a switched-off phone the carrier names, read before the 480 rule; a bare 480 stays no answer) | 160 |
| `apps/server/test/unit/telephony/plivo/inbound-token.test.ts` | 2 |
| `apps/server/test/unit/telephony/plivo/inbound-urls.test.ts` | 4 |
| `apps/server/test/unit/telephony/plivo/plivo-inbound.webhook.test.ts` | 15 |
| `apps/server/test/unit/telephony/plivo/plivo-carrier.fixture.test.ts` | 64 |
| `apps/server/test/unit/telephony/plivo/plivo-config.test.ts` | 21 |
| `apps/server/test/unit/telephony/plivo/plivo-inbound-adapter.test.ts` (with `startRecording`, the Record API) | 19 |
| `apps/server/test/integration/telephony/plivo-inbound-admin.test.ts` | 26 |
| `apps/server/test/unit/telephony/plivo/plivo-dial-rate.test.ts` | ~15 |
| `apps/server/test/unit/telephony/plivo/plivo-signature.test.ts` | ~5 |
| `apps/server/test/unit/telephony/plivo/plivo.adapter.test.ts` | 89 |
| `apps/server/test/unit/telephony/dial-rate.test.ts` (the neutral gate: keys per carrier and account, Plivo's Redis key unchanged) | — |
| `apps/server/test/integration/telephony/dial-rate.test.ts` (the Redis limiter: one window per carrier account under `<prefix><carrier>:dial_rate:<account>`, Plivo's key unchanged, the wait until the slot frees) | — |
| `apps/server/test/unit/telephony/twilio-config.test.ts` (TW3: both halves or neither, malformed values, required when `TELEPHONY_ENABLED_PROVIDERS` names twilio, the URL settings) | — |
| `apps/server/test/unit/telephony/twilio/twilio.adapter.test.ts` (the create-call body field by field, every row of docs/twilio.md §2.6, the gate and aborts, the gate keyed by a subaccount's owner (the lookup, two accounts under one parent sharing a window, an unknown owner keeping the account's own), the id guards, hangup's already-gone answers, `getCallStatus`, `startRecording`, the TwiML; the unconfigured service adapter) | — |
| `apps/server/test/unit/telephony/twilio/twilio-signature.test.ts` (vectors: the query in the URL, sorted params, an empty value, the signing forms, a grace token, a wrong token) | — |
| `apps/server/test/unit/telephony/twilio/twilio.credential-spec.test.ts` (the check's verdicts, paging and `next_page_uri` off the account refused, skips, `too_many`, the reserved SID) | — |
| `apps/server/test/unit/telephony/twilio/twilio-carrier.fixture.test.ts` (every callback shape of `twilio-carrier.fixture.json` through the readers) | — |
| `apps/server/test/unit/telephony/twilio/twilio-recording-access.test.ts` (an entry on both modes; the service account unconfigured refused `store_unconfigured`, not permanent; a tenant credential with no token or a malformed SID refused) | — |
| `apps/server/test/unit/telephony/twilio/twilio-token-not-logged.test.ts` (the Auth Token in no log line or error of the adapter) | — |
| `apps/server/test/unit/telephony/twilio/twilio.mock-carrier.test.ts` (the real adapter against the mock Twilio carrier: dial, hangup's already-gone answers, another account, faults, record on demand, signed callbacks) | — |
| `apps/server/test/unit/telephony/twilio/twilio-inbound.test.ts` (the inbound wire readers and builders, the client's answers per status, the TwiML for each decision) | 25 |
| `apps/server/test/integration/telephony/twilio-inbound-admin.test.ts` (Enable, health, Re-point, Disable, Link and Unlink with the previous app restored, a linked number on a SIP trunk, taken off one or moved to another App and put back by Re-point, what Re-point holds the credential's lock across, on mock Twilio and real Postgres) | 24 |

### `apps/server/src/telephony/credentials/`

Per-tenant carrier credentials (BYOC, decisions B18–B22). `credential-sealer.ts`: AES-256-GCM envelope encryption under the env keyring (`TELEPHONY_CREDENTIAL_KEYS`), bound to tenant, credential, provider and version. `credential-specs.ts`: the `CredentialSpec` interface and the list of specs, one per carrier taking tenant accounts, each in its carrier's folder (Plivo's in `plivo/plivo.credential-spec.ts`, re-exported here); a spec may reserve account refs (`reservedAccountRefs`, CR3: the service's own account, refused at create and rotate as `account_ref_reserved`, case-insensitively); Plivo's number rule `plivoNumberToE164` lives in `packages/domain/src/plivo-number.ts`, shared with the inbound webhooks, and is re-exported here. `credential-service.ts`: create, rotate, verify, disable, enable, revoke, the hourly sweep (shred revoked once their calls are past the 2 h post-end hold, prune retired versions), `peek(id, purpose)` (row checks only, nothing opened) and `resolve(id, purpose)` (grace versions opened best effort) for the registry; `CredentialUnavailableError` carries a `kind`, and `verify` opens only the current secret and answers `invalid_transition` or `version_conflict` when its version-pinned write does not land. `secret.ts`: a box that never prints its value. `safe-issues.ts`: validation messages with no submitted value. `index.ts`: the process's one service, built from config; a keyring with no entries after trim (`keyringEntries`) is no store. `configured-sealer.ts` (`buildSealerFromConfig`, re-exported by `index.ts`): the one sealer builder (KMS when `TELEPHONY_CREDENTIAL_KMS_KEY_ID` is set, else the keyring), shared with the super-admin two-step sign-in without the service's repositories (SEC53). `syncNumbers` copies an `active` credential's numbers from the carrier (`CredentialSpec.listNumbers`; Plivo: paged, fixed host, Basic auth, no redirects, at most 50 pages) into `phone_numbers`, pinned to the credential and assigned to its tenant untagged: a number registered elsewhere is a conflict, never taken over, and a number gone from the account is retired, never deleted. `revoke` is refused while inbound is enabled (`inbound_enabled`). `inbound-service.ts` (`TelephonyInboundService`, `getTelephonyInboundService` in `index.ts`): inbound on a tenant credential of any inbound carrier (Plivo, Twilio; carrier-neutral since TW19, its client, settings, error reading and copy from the registry in `telephony/inbound/`) (docs/inbound.md §8.1, §8.2, IB6): Enable (the Application made, or adopted by its name `inbound-<credential id>`), Disable, Health (the Application's URLs, and the linked numbers read at the carrier, the first `INBOUND_HEALTH_NUMBERS_MAX` (25): `numbers_on_trunk`, `numbers_off_app`), Re-point (a missing Application recreated and the linked numbers moved; one still there: each linked number found off it, not on a SIP trunk, put back, named in the answer's `repoint` and the audit row, a carrier failure there naming the rest not checked without failing the Re-point), Link / Unlink a number (its previous app kept and restored), and the §8.2 cascade (`reconcileNumber`, `reconcileCredential` after a sync: route detached and link cleared in one transaction, then the previous app restored at the carrier; never throws; a credential disable runs none and keeps every link). Each carrier call runs inside the transaction that records it, the credential row locked; every write audited in `super_admin_audit_log`. The credential's inbound state says whether this deployment connects agents (`connects_agents`, `MEDIA_WORKERS`); a number's carries its open tenant-default Missed rows (`unrouted_missed`). `inbound-monitor.ts` (`startInboundMonitor`, from `bootstrap/voice.ts`, main process): `agency_inbound_connect_available` at boot, the boot warnings (inbound enabled with media workers on; in production, per carrier, with no off-deployment fallback set: `PLIVO_INBOUND_FALLBACK_ANSWER_URL`, `TWILIO_INBOUND_FALLBACK_URL`) and the Application health check every 15 minutes over every inbound-enabled credential (`runInboundHealthPass`, `agency_inbound_applications{health}`; the linked numbers found on a SIP trunk, and those found off the inbound app, logged per credential with a remedy that works and totalled in `agency_inbound_numbers_on_trunk` and `agency_inbound_numbers_off_app`, TW33).

Files: `configured-sealer.ts`, `credential-sealer.ts`, `credential-service.ts`, `credential-specs.ts`, `inbound-monitor.ts`, `inbound-service.ts`, `index.ts`, `safe-issues.ts`, `secret.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/telephony/credential-number-sync.test.ts` | 46 |
| `apps/server/test/unit/telephony/credential-sealer.test.ts` | 30 |
| `apps/server/test/unit/telephony/credential-service.test.ts` | 61 |
| `apps/server/test/unit/telephony/inbound-monitor.test.ts` | 9 |
| `apps/server/test/unit/telephony/inbound-service.test.ts` | 40 |

### `apps/server/src/telephony/gossip/`

GosSIP, our own SIP edge as a carrier (docs/gossip.md): its connection and its trunks. `gossip-edge.ts`: this process's one client and the callback stores, `gossipConfigured`. `gossip-trunk-settings.ts`: the settings' shape and the messages an operator reads, which never repeat a value. `gossip-trunk-seal.ts`: the sealing context of a trunk's password (GS6). `gossip-trunk-service.ts`: list with the edge's state (one health read a request, on a short timeout), create, edit, delete, send again (a number is moved by the phone routes, through the repository); the password is kept through an edit unless the server, port, transport, username or realm changes, and an edit of a form that is out of date is refused. `gossip-trunk-sync.ts`: the main process's trunk sync (GS8), its state per trunk, the gauges. `gossip-sync-seam.ts`: where callbacks and dials reach it. The carrier itself: `gossip.capabilities.ts` (the catalogue entry, GS9, GS11, GS5), `gossip.adapter.ts` (the dial and its answers, §5), `gossip.ending.ts` (the one table that reads how a call ended, for the dial's answer, the callback and the state read), `gossip-dial-trunk.ts` (the trunk, chosen again at the dial, GS4), `gossip.media.ts` (frames, the reconnect window, the signed upgrade), `gossip-ids.ts`. Recordings (GS11): `gossip-recording-url.ts` (the address, and which are ours), `gossip-recordings.ts` (signed for one fetch, deleted), `gossip-recording-sweep.ts` (the files of calls that are gone, main process). Callback routes: `api/routes/webhooks/gossip.ts`. Trunk routes: `api/routes/super-admin-gossip-trunks.routes.ts`; started by `startGossipSync` (`bootstrap/voice.ts`).

Files: `gossip.adapter.ts`, `gossip.capabilities.ts`, `gossip.ending.ts`, `gossip.media.ts`, `gossip-dial-trunk.ts`, `gossip-edge.ts`, `gossip-ids.ts`, `gossip-recording-sweep.ts`, `gossip-recording-url.ts`, `gossip-recordings.ts`, `gossip-sync-seam.ts`, `gossip-trunk-seal.ts`, `gossip-trunk-service.ts`, `gossip-trunk-settings.ts`, `gossip-trunk-sync.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/telephony/gossip/gossip-adapter.test.ts` (the dial's request field by field, each answer of docs/gossip.md §5, a lost answer looked up, how long a caller ID is held, the time limits, the hang-up and its retries, the state read) | see the file |
| `apps/server/test/unit/telephony/gossip/gossip-recordings.test.ts` (which addresses are ours, one signed for a fetch) | see the file |
| `apps/server/test/integration/telephony/gossip-recording.test.ts` (GS11 through the whole server: the callback, playback, analysis, and each way a file goes with its call) | see the file |
| `apps/server/test/unit/telephony/gossip/gossip-ending.test.ts` (how each ending of a call is read, whose fault it was, and when a number is retired) | see the file |
| `apps/server/test/unit/telephony/gossip/gossip-config.test.ts` (the `GOSSIP_*` settings: none or all five, and what each accepts; the recording bucket) | see the file |
| `apps/server/test/unit/core/webrtc-bridge-gossip.test.ts` (the bridge: a settled dial, a dropped media socket and its waits, the relay shut until the same call's `start`, a replaced socket, the hang-up on every end the edge did not report and how long it is waited for, a person who answered and got no audio, what a `stop` says, a dial with no clear answer, an edge restart) | see the file |
| `apps/server/test/unit/cluster/gossip-callback-forwarding.test.ts` (a verified callback forwarded by `w` or by the call's lease, the worker gone or late, the sync asked for from a worker) | see the file |
| `apps/server/test/integration/telephony/gossip-dial-trunk.test.ts` (the trunk of a dial, on real Postgres: shared, reserved, disabled, another tenant's) | see the file |
| `apps/server/test/integration/telephony/gossip-call-e2e.test.ts` (with `gossip-rig.ts`, the whole server and a fake edge: calls in both station formats, forged, replayed, early and repeated callbacks, forged upgrades, refused signatures counted, Redis away, `/events`, not configured) | see the file |
| `apps/server/test/integration/telephony/gossip-trunk-trouble.test.ts` (the real pacing loop against a full, broken or silent trunk: how often a person and a number are dialled, what is charged, the pause; people who answered and never got our audio) | see the file |
| `apps/server/test/integration/telephony/caller-id-hold.test.ts` (a hold across processes, on real Redis) | see the file |
| `apps/server/test/integration/telephony/gossip-predictive-e2e.test.ts` (with `gossip-predictive-rig.ts`, predictive on it through the whole server and a fake edge: ringing ahead, the pick at the answer, the clip, surplus cancels and one that crosses an answer, a pause) | see the file |
| `apps/server/test/integration/telephony/gossip-predictive-trunk.test.ts` (the same against a full, broken, silent or restarted trunk, a dropped media socket, and each reason to dial one call for each free agent) | see the file |
| `apps/server/test/integration/telephony/gossip-real-edge-predictive.test.ts` (on demand, skipped the same way: predictive on the real edge, up to ten agents and sixty people) | see the file |
| `apps/server/test/integration/api/agency-campaign-predictive-gossip.test.ts` (choosing predictive on it through the campaign API) | see the file |
| `apps/server/test/integration/cluster/gossip-media-workers.test.ts` (media workers on: a reconnect reaches the worker that has the call; a worker's death, a process killed between a dial and its answer, an edge restart) | see the file |
| `apps/server/test/integration/telephony/gossip-real-edge-trunks.test.ts` (on demand, skipped the same way: the trunk routes and the sync against the real edge: each edit, a refusal, a kill in the middle of a push, an empty restart) | see the file |
| `apps/server/test/integration/telephony/gossip-real-edge.test.ts` (on demand: the real edge and its simulated trunk, docs/gossip.md §8; skipped unless `GOSSIP_EDGE_BIN` and `GOSSIP_SIMTRUNK_BIN` are set) | see the file |
| `apps/server/test/unit/telephony/gossip/gossip-trunk-settings.test.ts` (each setting's limits; no message repeats a value) | see the file |
| `apps/server/test/unit/telephony/gossip/gossip-trunk-sync.test.ts` (against a fake edge: restart, down at boot, an edit during a push, a password that does not open, the last trunk off, a wrong token or account; mutation-checked) | see the file |
| `apps/server/test/unit/bootstrap/voice-gossip-sync.test.ts` (nothing while not configured, no boot without Redis, the warning for a plain `http` public address, the keyring check's key ids) | see the file |
| `apps/server/test/integration/bootstrap/voice-gossip-sync.test.ts` (`startVoice` starts the sync and its stop function ends it; mutation-checked) | see the file |
| `apps/server/test/integration/api/super-admin-gossip-trunks.routes.test.ts` (the routes on real Postgres and a fake edge: the password never answered, audited or stored open, when it is asked for again, the edge down or hanging, not configured; a deleted tenant's trunk; numbers on trunks: add, move, assign, pin, restore; mutation-checked) | see the file |

### `apps/server/src/telephony/inbound/`

The carrier-neutral inbound pieces (docs/twilio.md TW19, docs/inbound.md §3.1, §8.1): `inbound-carrier-api.ts` (`InboundCarrierApi`, what the inbound operator service asks of a carrier: the inbound app's create, read, update, delete and find by name, a number's app read and set; `InboundCarrierFailure`), `inbound-carriers.ts` (the per-carrier registry: `findInboundCarrier`, `inboundCarrierNames`, `inboundFallbackOf`, `inboundCarrierFailure`; Plivo's and Twilio's entries, each with its client factory, env settings, error reading and operator copy), `inbound-urls.ts` (the inbound app's answer, hangup and fallback URLs on the carrier's webhook base, stored without the token; `withInboundToken`, `splitInboundToken`, `inboundSignedUrl`) and `inbound-token.ts` (the purpose token per credential, stored only as its hash; the Re-point grace), the last two moved from `telephony/plivo/`, which re-exports them.

Files: `inbound-carrier-api.ts`, `inbound-carriers.ts`, `inbound-token.ts`, `inbound-urls.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/telephony/plivo/inbound-token.test.ts` (through the re-export; counted under `telephony/`) | — |
| `apps/server/test/unit/telephony/plivo/inbound-urls.test.ts` (through the re-export; counted under `telephony/`) | — |
| `apps/server/test/unit/telephony/carrier-conformance.test.ts` (the registry held equal to the carriers declaring `inbound`, each client serving every member of `InboundCarrierApi`) | — |

### `apps/server/src/transcription/`

Transcriber factory, the Gemini transcriber (on the `ai/` gemini client) and the Sarvam transcriber, the recording fetcher with its host allow-list.

Files: `gemini-transcriber.ts`, `index.ts`, `recording-fetcher.ts`, `sarvam-transcriber.ts`, `types.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/transcription/gemini-transcriber.test.ts` | 21 |
| `apps/server/test/unit/transcription/index.test.ts` | 15 |
| `apps/server/test/unit/transcription/recording-fetcher.test.ts` (with RC3's failure counter by reason, and Plivo's regional media hosts on the real access) | 47 |
| `apps/server/test/unit/transcription/sarvam-transcriber.test.ts` | 7 |

### `apps/server/src/tenant-access/`

Tenant access (docs/tenant-access.md): a super admin puts an organisation's account on hold. `types.ts` (the cached state, its IPC form, `TenantNotFoundError`), `views.ts` (what an agent and staff are shown, TA13; the `x-tenant-access` header, TA14; the session's `access` map; the super admin's view), `tenant-access.service.ts` (`TenantAccessService`: the whole `tenant_access` table in memory, the boot load and 30 s reload, `onChange`, the gates' reads, and the one writer, `set` and `restore`, in the pinned order of TA7 with both audit rows of TA12; `setTenantHoldHook`, registered by the agency area), `index.ts` (one service per process: `initTenantAccessService`, `getTenantAccessService`, `peekTenantAccessService`), `request-gate.ts` (gate 1, the last step of `tenantContextMiddleware`: `applyTenantAccessGate`, `evaluateTenantRequest`, `routeKeyOf`, the 423 body; TA3–TA5, docs/tenant-access.md §7.1), `write-allow-list.ts` (`TENANT_WRITE_ALLOW_LIST`, the writes allowed on hold, each with its TA3 reason). It imports the db repository, contracts and the audit writers. The platform bootstrap, the media child's boot, the cluster relay, the super-admin routes, the session payload, the tenant-context middleware and the invite claim import it, and so do the agency area's hold hook (`bootstrap/agency.ts`, `agency/account-hold-pause.ts`) and station relay (`agency/station-registry.ts`, `agency/station-socket.ts`); the voice engine, inbound, analysis, the automations, the reports tick, the join routes' rehydrate-only check (`api/routes/agency/helpers.ts` `refuseNewSessionOnHold`, TA48) and the return from the soft phone (`agency/softphone/softphone-service.ts` `returnFromSoftphone`, TA51) read only the seam `seams/tenant-access-gate.ts`. The SQL is `packages/db/src/repositories/tenant-access.repository.ts` (0101).

Files: `index.ts`, `request-gate.ts`, `tenant-access.service.ts`, `types.ts`, `views.ts`, `write-allow-list.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/tenant-access/tenant-access.service.test.ts` | — |
| `apps/server/test/unit/tenant-access/types.test.ts` | — |
| `apps/server/test/unit/tenant-access/views.test.ts` | — |
| `apps/server/test/unit/tenant-access/request-gate.test.ts` (the decision table; the gate on a real route) | — |
| `apps/server/test/unit/tenant-access/write-allow-list.test.ts` (every key a registered route, the pinned list, every write classified, with `test/helpers/tenant-access-write-classification.ts`) | — |
| `apps/server/test/unit/bootstrap/agency-tenant-access-wiring.test.ts` (the hold hook and the station relay registered) | — |
| `apps/server/test/integration/api/super-admin-tenant-access.test.ts` (the super-admin routes, both audit rows, the list's `access_level`) | — |
| `apps/server/test/integration/api/auth.routes.test.ts` (the session's and `/me`'s `access`) | — |
| `apps/server/test/integration/api/tenant-access-gate.test.ts` (through the real app: every denied route 423, no allowed route 423, the header, the invite claim) | — |
| `apps/server/test/integration/api/tenant-access-station-frame.test.ts` (the frame after `ready`, on a change, `null` on restore) | — |
| `apps/server/test/integration/agency/account-hold-pause.test.ts` (the hold hook's pause) | — |
| `apps/server/test/integration/agency/tenant-access-pacing.test.ts` (the pacing reconciler) | — |
| `apps/server/test/unit/core/bridge-tenant-access-guard.test.ts` (the bottom guard in `placeOutboundLeg`) | — |
| `apps/server/test/integration/agency/inbound-account-on-hold.test.ts` (inbound on hold) | — |
| `apps/server/test/integration/agency/tenant-access-background.test.ts` (analysis, scheduled reports, automations on hold) | — |
| `packages/db/test/integration/repositories/tenant-access.repository.test.ts`, `packages/db/test/integration/db/tenant-access-migration.test.ts` | see `packages/db` |

The rest of the hold's tests (the dial refusal's vocabulary, the soft phone's 423, the breaker) are listed in docs/tenant-access.md §9.

### `apps/server/src/tts/`

On-disk clip cache and its sweeper (no text-to-speech).

Files: `tts-file-cache.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/tts/hash-audio-file-content.test.ts` | 9 |
| `apps/server/test/unit/tts/tts-cache-sweep-liveness.test.ts` | 18 |
| `apps/server/test/unit/tts/tts-cache-sweep-metrics.test.ts` | 14 |
| `apps/server/test/unit/tts/tts-cache-sweep.test.ts` | 37 |
| `apps/server/test/unit/tts/tts-file-cache-atomic.test.ts` | 14 |
| `apps/server/test/unit/tts/tts-file-cache.test.ts` | 12 |

### `apps/server/src/utils/`

Shared helpers: audio and FIR filter (`audio-fir.ts`: the bridge's A-law 8k ⇄ PCM16 16k transcoder and Plivo's μ-law one, `MulawTranscoder`, allocation-free per frame and pinned byte for byte to a frozen pre-rewrite copy, `test/helpers/reference-audio-fir.ts`; `scripts/bench-transcoder.ts` times both), the `X-Client` parser (`client-header.ts`: which app sent a request; never an auth or rate-limit input), concurrency, decode gate, the one UUID shape check (`uuid.ts`, shared by routes and agency modules), a zod error as a refusal's `details` (`zod-details.ts`: `zodDetails`, the first message per field path, a root issue under the key the caller names: the campaign-template routes `body`, assignment `operation`), phone normaliser, recording URL signing (15 minutes, docs/security.md SEC82) and resolution (always the caller's own proxy path, never the stored URL, SEC80), recording proxy, URL redaction (logs and OTel spans), the OTel SDK's pure configuration (`otel-sdk-config.ts`: export interval, resource, metric views, fresh gauges, the shutdown bound, and the trace config: pg without parameter values or pool-connect spans, untraced probes and PostHog), a promise bounded by wall clock (`with-timeout.ts`, import-free: the OTel shutdown flush and the report build), retry, safe emit, webhook base URL, WebSocket no-delay, the inbound WebSocket message bound (`ws-limits.ts`: `maxPayload`, sized per WebSocket route), the Redis client options (`redis-options.ts`: command, connect and retry bounds, used by `index.ts`), WebSocket send back-pressure (`ws-backpressure.ts`: stale media dropped past a soft limit, a station closed 4408 past the hard cap; `LISTENER_LIMITS` for a supervisor's listener socket; `closeThenTerminate`, the station's backlog close generalised, for every listener close), abort errors.

Files: `abort-error.ts`, `audio-fir.ts`, `audio.ts`, `client-header.ts`, `concurrency.ts`, `decode-gate.ts`, `name-key.ts` (`nameKey`, the "already taken" rule of account and campaign template names), `otel-sdk-config.ts`, `phone-normalizer.ts`, `recording-proxy.ts`, `recording-url-resolver.ts`, `recording-url.ts`, `redact-url.ts`, `redis-options.ts`, `retry.ts`, `safe-emit.ts`, `uuid.ts`, `webhook-base.ts`, `with-timeout.ts`, `ws-backpressure.ts`, `ws-limits.ts`, `ws-nodelay.ts`, `zod-details.ts`

| Test file | Cases |
|---|---|
| `apps/server/test/unit/utils/audio-downmix.test.ts` | 11 |
| `apps/server/test/unit/utils/audio-fir-mulaw.test.ts` | ~5 |
| `apps/server/test/unit/utils/audio-fir.test.ts` | 24 |
| `apps/server/test/unit/utils/audio-fir.reference.test.ts` | 14 |
| `apps/server/test/unit/utils/audio.test.ts` | 41 |
| `apps/server/test/unit/utils/concurrency.core.test.ts` | 9 |
| `apps/server/test/unit/utils/redis-options.test.ts` | 5 |
| `apps/server/test/unit/utils/concurrency.test.ts` | 14 |
| `apps/server/test/unit/utils/decode-gate.test.ts` | 23 |
| `apps/server/test/unit/utils/metrics-tts-clip-cache.test.ts` | 7 |
| `apps/server/test/unit/utils/otel-sdk-config.test.ts` | 36 |
| `apps/server/test/unit/build/package-versions.test.ts` (the bundled packages' versions the build injects: `dependencies` only, never the runtime-loaded renderer, checked against what esbuild inlined; read back by `@magick-agency/observability`) | 7 |
| `apps/server/test/unit/utils/recording-proxy-resolve.test.ts` (SEC80: the proxy path on every carrier, never the stored URL) | 5 |
| `apps/server/test/unit/utils/recording-proxy.test.ts` (with Plivo's regional media hosts proxied and a host with an empty label refused; SEC81: a tenant-pinned VoiceLink call fetched and streamed, never redirected, whatever the `Accept`) | 60 |
| `apps/server/test/unit/utils/recording-proxy-diagnosis.test.ts` (RC1 404 for a call that did not ask; RC3 every "could not reach" answer's status, `reason`, log fields and counter, hosts only, never the URL; the 504 headers timeout; RC4 redirect hosts off by default, exact, hops only, no credential) | 21 |
| `apps/server/test/unit/utils/client-header.test.ts` | 7 |
| `apps/server/test/unit/utils/recording-url.test.ts` (SEC82: a signed link lives 15 minutes by default) | 14 |
| `apps/server/test/unit/utils/trace-context.test.ts` | 4 |
| `apps/server/test/unit/utils/redact-url.test.ts` (with the path-token stream URL's token segment redacted, TW8) | 28 |
| `apps/server/test/unit/utils/recording-url-allowed.test.ts` (`urlAllowed` refusing the first URL in the playback proxy and the analysis fetch before any request, `url_not_allowed`; a throwing check refuses) | — |
| `apps/server/test/unit/utils/retry.test.ts` | 9 |
| `apps/server/test/unit/utils/uuid.test.ts` (`isUuid`) | 1 |
| `apps/server/test/unit/utils/zod-details.test.ts` (`zodDetails`) | 3 |

### Cross-cutting tests (`apps/server`)

Scenario, flow, guard and setup tests that span several modules. `test/integration/telephony/` runs
Plivo calls end to end through the real server (pacing, bridge, `PlivoAdapter`, the credential
service over a test keyring) against the mock Plivo carrier; `plivo-rig.ts` builds it.

| Test file | Cases |
|---|---|
| `apps/server/test/integration/flows/concurrency-guards.test.ts` | ~24 |
| `apps/server/test/integration/flows/ensure-pcm-clip-heal.test.ts` | ~4 |
| `apps/server/test/integration/flows/feature-flag-rollout.test.ts` | ~4 |
| `apps/server/test/integration/flows/tts-cache-sweep-scale.test.ts` | ~6 |
| `apps/server/test/integration/scripts/create-super-admin.test.ts` | ~5 |
| `apps/server/test/unit/branding/no-parent-brand.test.ts` | 5 |
| `apps/server/test/unit/deploy/mobile-app-links.test.ts` | 17 |
| `apps/server/test/unit/deploy/production-packaging.test.ts` | 18 |
| `apps/server/test/unit/scenarios/feature-flag-rollout-scenarios.test.ts` | 3 |
| `apps/server/test/unit/scenarios/stale-call-sweep-lifecycle-scenarios.test.ts` | 4 |
| `apps/server/test/unit/scenarios/voicelink-config-factory-scenarios.test.ts` | 5 |
| `apps/server/test/unit/scenarios/voicelink-webrtc-lifecycle-scenarios.test.ts` | 3 |
| `apps/server/test/unit/test-redis-guard.test.ts` | 7 |
| `apps/server/test/integration/telephony/plivo-call-e2e.test.ts` | ~6 |
| `apps/server/test/integration/telephony/plivo-machine-detection-e2e.test.ts` and `twilio-machine-detection-e2e.test.ts` (answering-machine detection, docs/carriers.md §2.2a: the dial asks synchronously, a machine is hung up at the verdict and settles `machine` with the agent released, never answered or abandoned; a person is put through; a verdict nobody asked for is ignored; mutation-checked) | — |
| `apps/server/test/integration/telephony/voicelink-recording-off-e2e.test.ts` (RC1 through the mock VoiceLink carrier: a call with recording off gets VoiceLink's recording URL anyway; the raw row stores none, the signed playback route answers 404, the counter counts it once; the call that asked keeps its URL) | 1 |
| `apps/server/test/integration/telephony/plivo-cluster-forwarding.test.ts` | ~3 |
| `apps/server/test/integration/telephony/plivo-dial-rate.test.ts` | ~5 |
| `apps/server/test/integration/telephony/twilio-call-e2e.test.ts` (with `twilio-rig.ts`: a campaign dial and a soft-phone dial on a tenant credential and on the service's account; answer, audio both ways, either side hanging up, a hang-up while ringing, busy, no answer, failed; the recording stored as our URL and played through the proxy; 401, 429, five refusals, a credential cap, a revoked credential, a number by hand on the service's account) | — |
| `apps/server/test/integration/telephony/twilio-cluster-forwarding.test.ts` (callbacks forwarded to a media worker and verified there) | — |
| `apps/server/test/integration/telephony/twilio-dial-rate.test.ts` (two processes on one Twilio account share one window; two subaccounts of one parent and the parent share the parent's) | — |
| `apps/server/test/integration/telephony/twilio-callback-retry-rotation.test.ts` (with mock Twilio's connection overrides: a status and a recording callback answered 503 retried and processed once, a credential read failing for the terminal and a recording URL write failing among them; a callback signed with the old Auth Token verified inside the 24 h rotation grace and refused 403 after it) | — |
| `apps/server/test/integration/telephony/twilio-ring-deadline-wall-clock.test.ts` (the ring deadline with a lost terminal, settled as its callback would settle it, a lost `completed` included; the wall-clock lane) | — |
| `apps/server/test/integration/telephony/live-listen-twilio-e2e.test.ts` (a supervisor hears both legs of a Twilio call, on a tenant's and on the service's account) | — |
| `apps/server/test/integration/telephony/twilio-inbound-e2e.test.ts` (with `twilio-inbound-rig.ts`: mock Twilio rings a linked number: open, the caller hanging up, withheld, closed, a disabled credential, unlinked and never-synced numbers, a wrong signature, a replayed status, the answer URL failing, a revoked credential) | — |
| `apps/server/test/integration/telephony/twilio-inbound-connect-bridge.test.ts` (an inbound Twilio caller held, the agent bound: audio both ways, recorded from the bind with the Recordings API; a caller who hangs up on hold) | — |

### Load, soak and scenario suites (`apps/server`, 2026-10-23)

A full floor of agents under load, over real sockets, real Postgres and real Redis.
`apps/server/test/helpers/load-scale.ts` holds the shared knobs: default sizes keep each file
under about a minute, `LOAD_SCALE=<n>` multiplies them for a deliberate soak, and `LOAD_SEED`
pins the seeded PRNG (every file prints its seed). An `it.fails` case pins an open defect
([`status.md`](status.md), "Load and scenario suites") and goes red the moment it is fixed.

**Mocks** (`apps/server/test/mocks/`), Node-native on `ws` rather than WireMock: in this system
the server is the WebSocket *server* on both sockets that matter (consoles connect to the station
socket; VoiceLink dials out to the `websocket_url` sent in `add_lead`), so a mock carrier has to be
a WebSocket *client*, which a stub server cannot be.

| Mock | What it is |
|---|---|
| `mocks/voicelink/` | Scriptable VoiceLink carrier: login, `add_lead` and CDR REST with injectable faults (latency, status, hang, malformed JSON, TCP reset, held responses); per-call scripts that open the media WS to the server, send `start` (A-law 8 kHz), stream seeded audio, post webhooks (duplicated, shuffled, out of order) and end by any close code or a TCP destroy |
| `mocks/plivo/` | Scriptable Plivo carrier: Plivo's REST paths with Basic auth (account check, paged numbers, create-call `request_uuid`, cancel by request id, hangup by call id) and per-route faults (any status, a hang to the client's timeout, an unreadable 2xx, a reset, latency); a placed call runs a script of V3-signed callbacks (ring, answer, hangup, recording), fetches and parses our answer XML, opens its `<Stream>` with Plivo's `start`, paced μ-law `media` and `stop`, and records `playAudio` (with each frame's arrival time). A REST cancel or hangup posts the matching hangup callback. Inbound P2: the Record API (`POST …/Call/{uuid}/Record/`, its snake_case callback posted when the call ends) and the caller's background media with pause and resume steps. Reached only through `setPlivoTransportForTests` (`https://api.plivo.com` URLs sent to its loopback port) |
| `mocks/twilio/` | Scriptable Twilio carrier, written from docs/twilio.md §2 and Twilio's own documents, not from the adapter: the Accounts fetch, Calls create, fetch and update, a call's Recordings list and recording media with Basic auth, `IncomingPhoneNumbers` (paged; update), `Applications` (create, fetch, update, delete, list by name); scripted calls that fetch the answer URL, open the stream to the path-token URL, send `connected`, `start`, paced μ-law `media` and `stop`, and post signed status and recording callbacks (retried as their connection overrides ask, signed without the fragment; a recording callback held back or sent late on request); a number's App and SIP trunk excluding each other (`attachNumberToTrunk`); our outbound media checked as base64 μ-law (`frameProblems`); faults; an inbound call to a linked number. Tests reach it through `setTwilioTransportForTests(carrier.fetch)` |
| `mocks/station-fleet.ts` | N agent consoles over real `ws` with real station tokens: heartbeat, ready / break / disposition, reconnect, network drop, silence, slow reader, rapid connect-disconnect, seeded hostile frames; frames recorded with timestamps; `client=` web, mobile or a mix |

| Test file | Cases | Guards |
|---|---|---|
| `apps/server/test/unit/load/load-scale.test.ts` | 3 | The shared PRNG is deterministic and in bounds |
| `apps/server/test/unit/load/mock-plivo-carrier.test.ts` | 15 | The mock Plivo carrier itself, driven by the real `PlivoAdapter`: auth, faults, signed callbacks, the answer XML and media stream |
| `apps/server/test/unit/load/mock-twilio-carrier.test.ts` | 72 | The mock Twilio carrier itself: its signature against a vector worked by hand, auth, the account's owner, paging, faults, scripted calls, callbacks out of order, the connection overrides' retries, the trunk/App exclusion, the media checks, absent and late recording callbacks |
| `apps/server/test/unit/load/mock-voicelink-carrier.test.ts` | 6 | The mock carrier itself: URL rewrite, auth and 422, fault ordering, a `start` the product parses, audio surviving the real codec |
| `apps/server/test/unit/telephony/voicelink/voicelink-adapter-mock-carrier.test.ts` | 22 | Adapter and token manager over real sockets: single-flight login under a burst, one re-login per 401 burst, faults fail only the dials they hit; a hung `add_lead` or login is abandoned at its timeout (the former 2 `it.fails`), a timed-out or unreadable `add_lead` is outcome-unknown and never retried; a CDR lookup's 401 retry gets its own deadline |
| `apps/server/test/unit/load/bridge-row-write-order.test.ts` | 1 | No live status lands over a terminal one, 200 calls with shuffled ringing / answered / terminal |
| `apps/server/test/unit/load/station-storm.test.ts` | 4 | 150 consoles across 3 tenants: registered once, no cross-talk, tab races leave one live station (4409 for the rest) |
| `apps/server/test/unit/load/station-heartbeat-scale.test.ts` | 1 | A floor of consoles on the server's probe: the ones that stop answering are reaped 4408 30–35 s after their last pong, the quiet ones (pongs, no app ping) are kept with their key and lease renewed until the 3 minute app-silence backstop closes them 4408; reconnects come back in `break`; the sweep and the probes stop when the floor empties |
| `apps/server/test/unit/load/station-backpressure.test.ts` | 3 | Stalled consoles do not hold up broadcasts; their media past the soft limit is dropped, control frames never; past the hard cap a console is closed 4408 `station_send_backlog` (the former `it.fails`, unbounded send buffer, is fixed) |
| `apps/server/test/unit/load/station-inbound-fuzz.test.ts` | 5 | About 2,800 seeded hostile frames never throw or disturb bystanders (the `null` frame crash); a frame past `maxPayload` (64 KiB) is refused 1009, text or binary (the former `it.fails`, no frame-size limit, is fixed) |
| `apps/server/test/unit/load/wrapup-manager-interleavings.test.ts` | 2 | Seeded interleavings of enter / disposition / force / cancel / timer: each wrap-up closes once, no early `auto_return` |
| `apps/server/test/unit/load/in-flight-contention.test.ts` | 2 | `InFlight.settle` waits only on work tracked at drain start |
| `apps/server/test/unit/load/audit-buffer-drain-under-load.test.ts` | 4 | Both audit buffers drain fully when shutdown lands mid-flush |
| `apps/server/test/unit/load/pacing-tick-properties.test.ts` | 1 | The real tick over 3,000 seeded floors: every term of the dial formula, longest-idle order, surplus release |
| `apps/server/test/unit/load/dialer-math-properties.test.ts` | 8 | Property families over retry, our-fault, abandonment, guardrail, calling hours, caller-id rotation |
| `apps/server/test/integration/load/voicelink-media-ws-load.test.ts` | ~8 | 50 simultaneous carrier streams in order both ways; `alaw8` stations beside `pcm16` ones (A-law byte for byte both ways); token gate; `start` failures; slow carrier; every close shape settles once; mid-call reconnect |
| `apps/server/test/integration/load/listen-media-load.test.ts` (wall-clock lane; its listeners run in a child process, `listen-load-clients.ts` beside it) | 4 | Live listening's load check (docs/listening.md §10): 100 calls at 50 frames a second each way (real carrier and agent sockets, half `alaw8`, half `pcm16`) with nobody listening, then 6 and 20 listeners through the real grant and upgrade, one stalled; zero frames lost on either leg; with listeners, loop utilisation, loop delay p99 and each direction's frame latency (p50, p95) within bounds of the same floor's quiet window, the relay's dwell as a secondary check; 50 messages a second per leg to every reading listener; the stalled one dropped at its soft limit then ended `send_backlog` after 10 s of drops, its call untouched; the listen metrics, a 21st grant refused `503 listen_limit_server` with its code through the error mask; no leaks; the timing bounds asserted only with 4 or more CPUs or when asked (`LISTEN_LOAD_BOUNDS=on`, a `LOAD_SCALE` soak), else printed, the gate itself tested (LS22 m) |
| `apps/server/test/integration/load/voicelink-webhook-storm.test.ts` | ~3 | 40 calls of duplicated, shuffled, concurrent webhooks settle once with recordings and carrier ids kept; 1 `it.fails` (terminal overtaking `answered`) |
| `apps/server/test/integration/load/insights-rollup-scale.test.ts` | 1 | One campaign's month (50,000 attempts; `LOAD_SCALE=20` is 1M), 50 agents' state changes: the 0012 backfill marks every bucket, the job drains it, every lifetime rollup read under 300 ms; prints timings and plans (`INSIGHTS_SCALE_OUT=<file>` appends them) |
| `apps/server/test/integration/load/insights-range-routes-scale.test.ts` | 1 | Opt-in (`INSIGHTS_RANGE_SCALE=1`; skipped in the lanes, it leaves real statistics behind): the range routes' assembly and the allocation on one owned campaign's month (`LOAD_SCALE=20` is 1M attempts), cold, lifetime and last 7 days, and the occupancy intervals' plan on analysed tables; reports, asserts no times |
| `apps/server/test/integration/load/voicelink-full-stack.test.ts` | ~1 | Real app, real stations, pacing engine dialling through the real adapter into the mock carrier; no leaks |
| `apps/server/test/integration/load/voicelink-dial-outcome-unknown.test.ts` | 2 | The same stack, five refused dials (unreadable 200, `add_lead` timeout, 500, an agent hang-up during a hung `add_lead`, an outcome-unknown dial at the our-fault bound): each settled once; an outcome-unknown one (the raced hang-up too) `pending` on the our-fault ledger, `attempt_count` untouched and not dialable before `dialed_at` + 15 min, `exhausted` at the bound; a plain refusal by the retry policy; one `released` per dial; no leaks. And an outcome-unknown dial whose hold write fails: the stranded-contact sweep that recovers it keeps it until `dialed_at` + 15 min |
| `apps/server/test/integration/load/voicelink-bridge-setup-failure.test.ts` | 3 | The same stack, the carrier-token store or the webhook base (an input of the carrier request) failing after the bridge session is registered: no session, slots, lease, timer or media token left, no `ended`, the attempt `failed` and uncharged (`BRIDGE_SETUP_FAILED`, not a carrier refusal), one `released`; the contact held 1 min (`PRE_CARRIER_FAILURE_REDIAL_DELAY_MS`), then its next dial reaches the carrier. And every call row INSERT failing on a short list with free agents: each contact dialled once in the window, nothing charged, nobody retired |
| `apps/server/test/integration/load/station-floor.test.ts` | ~2 | 150-agent join / connect / available storm and a reconnect storm through the real routes |
| `apps/server/test/integration/load/station-floor-soak.test.ts` | ~1 | 100 agents, about 520 calls through wrap-up and disposition; console = Redis = session row |
| `apps/server/test/integration/load/floor-run.test.ts` | ~1 | 100 agents, 5 campaigns, 3 tenants, 2,200 contacts to exhaustion; invariants and the pacing law every round |
| `apps/server/test/integration/load/pacing-skip.test.ts` | ~5 | The scheduled path: available→dial within one round after idle (real timers), the safety tick finds an unannounced change, a lowered limit reaches two engines on one bus (and through the TTL), a churning floor keeps the pacing law with no missed wake-up |
| `apps/server/test/integration/load/pacing-statements.test.ts` | ~2 | Statement harness: pg statements and Redis commands per second for N campaigns × M agents, idle and at the limit (`PACING_HARNESS_*`) |
| `apps/server/test/integration/load/multi-campaign-share.test.ts` | ~3 | Two running campaigns on one account (MC1, MC2): the limit split evenly, 60 churn rounds each matching the fewest-live-first split with account live never above the limit, a tick whose dials outlive its round not granted again by the next (the pending-dial ledger, on real Postgres), and a campaign with nothing due leaving the whole limit to the other |
| `apps/server/test/integration/load/agent-churn.test.ts` | ~2 | Breaks, drops, re-attaches, leaves and late joins: no orphaned reservation; 1 `it.fails` (Available during an announced call) |
| `apps/server/test/integration/load/concurrency-cap.test.ts` | ~4 | Guards on real Redis gate dials without losing contacts; 2 `it.fails` (provider share ignored by the tick; refused dial stamped `dialed_at`) |
| `apps/server/test/integration/load/tenant-isolation.test.ts` | ~1 | A saturated tenant beside a small one: no starvation, caps and DNC scoped per tenant |
| `apps/server/test/integration/load/burst-answers.test.ts` | ~1 | 60 answers in one burst with a third of the stations lost: exactly those abandoned, the rest bridged once |
| `apps/server/test/integration/load/retry-storm.test.ts` | ~1 | Two leaders over a mostly-retryable roster: attempt numbers unique and gapless; retry campaign lineage |
| `apps/server/test/integration/load/campaign-controls.test.ts` | ~1 | Pause / resume / stop with 60 calls in flight: no dial after pause or stop, `stopping` → `stopped` once drained |
| `apps/server/test/integration/load/agent-state-linearizability.test.ts` | ~4 | Concurrent agent-state ops checked for linearizability against a model of the Lua scripts |
| `apps/server/test/integration/load/leader-lease-contention.test.ts` | ~4 | Exactly one pacing leader among racers; renew never extends a new holder |
| `apps/server/test/integration/load/concurrency-guard-storms.test.ts` | ~10 | Acquire / release / extend / reconcile storms never over cap, nothing leaked; 2 `it.fails` (lowered limit cached stale) |
| `apps/server/test/integration/load/token-redemption-races.test.ts` | ~5 | Station and carrier WS tokens: one redemption wins, purposes never cross |
| `apps/server/test/integration/load/contact-claim-contention.test.ts` | ~7 | Concurrent claimers and settlers, `SKIP LOCKED`, DNC racing claims, overlapping stranded-contact sweeps |
| `apps/server/test/integration/load/floor-morning-rush.test.ts` | ~5 | 90 agents sign in, join, connect and poll across 3 tenants; every body swept for foreign ids |
| `apps/server/test/integration/load/session-join-races.test.ts` | ~3 | Racing joins: one session, the documented 409, one "session started" event |
| `apps/server/test/integration/load/disposition-storm.test.ts` | 2 | Concurrent and duplicate dispositions with supervisor reads: exactly-once effects, no deadlocks; a stale same-code replay of an old attempt leaves a contact a later call settled as it is (the former `it.fails`, stale replay reopens a contact, is fixed) |
| `apps/server/test/integration/load/campaign-mutation-races.test.ts` | ~6 | Racing lifecycle and PATCH requests end legal and audited; 2 `it.fails` (audit `from`, combined calling window) |
| `apps/server/test/integration/load/roster-ingest-concurrency.test.ts` | ~3 | Concurrent ingests: one live import per campaign (IM7), re-imports skip (IM3), totals exact, chunk idempotency keys honoured |
| `apps/server/test/integration/load/rate-limit-bursts.test.ts` | ~5 | Exact ceilings, 429 body and headers, per-client buckets, probes and webhooks unaffected |
| `apps/server/test/integration/load/rate-limit-user-bucket.test.ts` | ~3 | A floor behind one NAT address: a per-user budget each, an exact per-user ceiling under a burst, the bearer IP bucket apart from the unauthenticated one |
| `apps/server/test/integration/load/resource-exhaustion.test.ts` | ~4 | A tiny and a starved pg pool, Redis cut, and Redis stalled (TCP up, no replies), with the client built as `index.ts` builds it: probes correct, answers within 10 s, no 401 sign-outs, recovery |
| `apps/server/test/integration/load/hostile-input-fuzz.test.ts` | ~6 | Seeded fuzz over every route from `onRoute`: 4xx per contract, never a 500 or a stack; 2 `it.fails` (a headerless multipart part hangs the roster upload and the abandon clip upload) |

Harnesses beside them: `integration/load/floor-harness.ts` and `floor-pool.ts` (multi-tenant world
on one real `AgencyRuntime`; `scheduled: true`, or `FLOOR_SCHEDULED=1` for every floor suite, drives
the engine's `runRound` instead of `tickOnce`), `statement-counter.ts` (counts pg statements and Redis
commands for the pacing statement harness), `station-floor-harness.ts`, `voicelink-load-harness.ts` (real
`buildApp` pointed at the mock carrier, `assertNoLeaks`), `load-harness.ts` (bulk-seeded floor for
the API suites), `unit/load/station-load-harness.ts`.

## `grafana`

### `grafana/`

Agency's alert rules and dashboard as a Terraform root module with its own state, under its own key in the S3 state bucket that `aws/state` makes (decision B6); it also owns the stack's routing: a Slack contact point, the nightly mute timings and the notification policy. See `grafana/README.md`.

Files: `README.md`, `dashboards/magick-agency-overview.json`, `scripts/metric-declarations.mjs`, `terraform/alert-rules.tf`, `terraform/alerting.tf`, `terraform/dashboard.tf`, `terraform/routing.tf`, `terraform/terraform.tfvars.example`, `terraform/variables.tf`, `terraform/versions.tf`

| Test file | Cases |
|---|---|
| `grafana/scripts/validate-alerts.test.mjs` (`pnpm test:grafana`, node:test; with a closed label's values held to their declarations) | 20 |
| `grafana/scripts/validate-dashboard.test.mjs` (`pnpm test:grafana`, node:test; with a closed label's values held to their declarations) | 33 |

## `tooling` and release configuration

### `tooling/`

`test-env.ts` (the per-worktree test database and Redis db), the Vitest decorator transform, and the guard over the release-please setup (B24): `release-please-config.json` and `.release-please-manifest.json` at the root, `.github/workflows/release-please.yml` and `pr-title.yml`. See [`operations.md`](operations.md), "Releases and versioning".

`ci-scope.mjs` picks what CI runs from the diff of a pull request or a push to `main`, and its guard holds the rules to the files each package's suites read outside the package ([`operations.md`](operations.md), "What CI runs").

`contracts-literals.mjs` regenerates `packages/contracts/fixtures/agent/literals.json`, the literal unions the agent app switches on (85 vocabularies, the inbound ones, `station_capabilities` and the agent station's (tile icons, number display, call-later sources, fact roles and types, script placeholders and AS19's fixed ones, My day's) included, and the numbers it says or acts on: the close codes, `help_expiry_ms`), and with `--check` fails when it is stale ([`mobile.md`](mobile.md), "Wire types").

`palette-dart.mjs` generates the agent app's colours from the web palettes into
`apps/mobile/lib/app/theme/palettes.g.dart` (the mapping, classic's overrides, the phone's contrast
and opacity checks), and with `--check` fails when it is stale (B29, [`theming.md`](theming.md) §7).

Files: `ci-scope.mjs`, `ci-scope.test.mjs`, `contracts-literals.mjs`, `palette-dart.mjs`, `palette-dart.test.mjs`, `release-please.test.mjs`, `test-env.ts`, `vitest-decorator-transform.ts`

| Test file | Cases |
|---|---|
| `tooling/ci-scope.test.mjs` (`pnpm test:tooling`, node:test) | 21 |
| `tooling/palette-dart.test.mjs` (node:test: colour parsing and contrast, the mapping, classic pinned to the app before B29, the one known shortfall, opacity, the native screens' copies, the Dart source) | 14 |
| `tooling/release-please.test.mjs` (`pnpm test:release`, node:test) | 10 |

## `packages/contracts`

### `packages/contracts/src/`

Dialer types (`agency.ts`, a barrel over `agency/`), error-code unions and lists including the action and soft-phone error unions (`errors.ts`), feature flags (`flags.ts`), roles, permission matrix and the invite address rule `inviteRequiresMatchingAddress` (`rbac.ts`, decision B25, every role but agent since SEC31), shared primitives (`primitives.ts`: `SortOrder`, `STATS_BUCKET_UNITS`, `OffsetPage`, the `AllListed` exhaustiveness check), barrel.

Files: `agency.ts`, `errors.ts`, `flags.ts`, `index.ts`, `primitives.ts`, `rbac.ts`

| Test file | Cases |
|---|---|
| `packages/contracts/test/agent-fixtures.test.ts` (the agent app's fixtures against the contract, `softphone.json`, `customer-history.json`, `inbound.json` and `floor-assist.json` included, and the inbound and floor assist vocabularies of `literals.json`, the Need help expiry extracted as the contract computes it; the agent station's samples: the bootstrap with icons, roles, types, script and masked number, the booked call-later with typed facts, AS19's chosen facts on the bootstrap and the panel with a script using their keys, AS20's More details typed from the same vocabulary, Need help raised while Ready and on a break, My day) | 438 |
| `packages/contracts/test/agent-station.test.ts` (the agent station redesign: the tile icons and their none-for-unknown reader, the call-later sources, fact roles and types, number display, script bounds and placeholders, the daily target's bounds, My day's and the alerts' vocabularies, AS19's fact bounds, key pattern, fixed placeholders and optional fields, the console re-exports; snapshots and type-level pins) | 11 |
| `packages/contracts/test/agent-caller-id.test.ts` | 2 |
| `packages/contracts/test/assignment.test.ts` | 9 |
| `packages/contracts/test/breaks.test.ts` (LF6, LF20: the break limit's bounds, 1–240 and the floor's 30, and `isAgencyBreakLimitMinutes`) | 2 |
| `packages/contracts/test/call-log.test.ts` (the campaign Call log's types in chip order, their words as Live calls says them, a row and a count for every type, the soft-phone status filter's values; the inbound type, To follow up among the filters, the inbound-only happenings, the four campaign sources; My calls' chips in their order and words, "No campaign" and "Before the rule", a callback's "Due …" and "Late by …") | 9 |
| `packages/contracts/test/callbacks.test.ts` (LF22: the callbacks list's `due` values, sources, page sizes and refusal code) | 2 |
| `packages/contracts/test/archivable-status.test.ts` (which statuses may be archived, AR2) | 1 |
| `packages/contracts/test/compare.test.ts` (Compare agents: vocabularies, the metric catalog's directions, gaps and floors, metric ids both ways, the ref rule, outcome-set defaults, the window rule, the withheld reasons) | 29 |
| `packages/contracts/test/team-performance.test.ts` (Team performance: the vocabularies, the main outcome's Compare metrics and their floors, the limits, the window rule against the reports' and Compare's) | — |
| `packages/contracts/test/console-wire-derived.test.ts` (the bootstrap's `script` and `phone_display`, an outcome's `icon`, added deliberately) | 1 (plus 24 type-level pins) |
| `packages/contracts/test/console-wire-diff.test.ts` | 2 |
| `packages/contracts/test/errors.test.ts` (the customer-history, report, inbound and listen code lists: a hand-written snapshot and a two-way type guard; a live row's not-listenable reasons a subset of the listen codes; the number reveal's own code and `customer_phone_withheld`; the floor assist codes (LF4, LF5); the compare codes: snapshot, statuses, the one list the console layer re-exports, no overlap with the other unions) | 36 |
| `packages/contracts/test/exports.test.ts` (live listening's vocabularies, wire sizes, close codes (`access_unverified`'s 4503 among them) and their re-exports among the rest) | 15 |
| `packages/contracts/test/listen-history.test.ts` (the listening history: words for exactly the end reasons, the merge gap twice the reconnect window, the page ceiling; words for exactly the call origins) | 4 |
| `packages/contracts/test/flags.test.ts` (with `agency_live_listen_unrecorded` client-exposed, LS20; a handling policy on the consent gate alone; `agency_floor_assist_enabled`; `agency_compare_enabled`; `agency_predictive_enabled` pinned: no global scope, no envVar, never bulk) | 47 |
| `packages/contracts/test/rbac.test.ts` | 74 |
| `packages/contracts/test/reports.test.ts` (report vocabularies, constants, the RP2 window rule, `reportFileName`, the subpath export, and type-level pins that each dataset block is the screen's wire type) | 13 |
| `packages/contracts/test/inbound-route-warnings.test.ts` (`inboundRouteWarnings`: no opening hours, a deployment that cannot connect, a call recorded unannounced; the actions offered; the standard recordings' words and slots, only call-back and voicemail promising a call back; the `connect_unavailable` words naming the call-back message) | 10 |
| `packages/contracts/test/stall.test.ts` | 4 |

`packages/contracts/test/type-equals.ts` is the shared type-level `Equals` / `Same` helper.

### `packages/contracts/src/agency/`

The dialer contract, one file per surface, re-exported by `../agency.ts`: shared enumerations (`enums.ts`), campaign-derived config and the session bootstrap (`session.ts`), the station socket, its close codes and media formats (`pcm16` JSON, `alaw8` binary A-law; `station.ts`), action and session-state routes with the Phase 2 pool (`actions.ts`), campaign stats and the campaign rate floor (`campaign-stats.ts`), the campaign config defaults the server applies and the console previews — built-in disposition catalog, our-fault redial bound (`campaign-defaults.ts`), lifecycle and retry campaigns (`campaign-lifecycle.ts`), series, agent record, roster and grouped reads (`performance.ts`), the attempt spine (`spine.ts`), the soft phone: session kind, manual call, call fields, settings, the `manual_call` frame and every soft-phone route's bodies (`softphone.ts`, `docs/softphone.md`), the reserved break codes and their labels (`breaks.ts`: `soft_phone`, the mobile app's `device_away`), contact assignment's campaign settings, their vocabularies and defaults (`assignment.ts`, migration 0009; the agent's queue frame is in `station.ts`), inbound calls (`inbound.ts`, docs/inbound.md: the spine's state, outcome, missed-reason, follow-up-status and sticky-reason lists, a route's configuration with its sticky modes, unconnected actions and clip slots, `AGENCY_INBOUND_ROUTE_DEFAULTS` and `AGENCY_INBOUND_ROUTE_LIMITS`, the contact callback sources; each list pinned to its CHECK by `inbound-migration.test.ts`). The client kind (`AgencyClientKind`) is in `station.ts` too.

The agent station redesign (docs/agent-station.md, AS18: optional fields only): `tile-icons.ts`
(BE-13: `AGENCY_TILE_ICONS`, `isAgencyTileIcon`, `agencyTileIconOrNone`; the `icon` on
`AgencyDisposition` and `AgencyBreakReason`), `customer-facts.ts` (BE-6: the context roles and field
types, `AgencyCustomerFacts` and `AgencyFactTile` on `AgencyReservedAttempt.facts`),
`agent-script.ts` (BE-8: `AgencyAgentScript`, its bounds and placeholders, on
`AgencySessionBootstrap.script`); in `session.ts` `AgencyPhoneDisplay` (AS9, on the bootstrap) and
`AgencyContextDisplay.roles` / `.types`; in `station.ts` `AgencyAttemptCallback` (BE-4,
`AgencyReservedAttempt.callback`); in `floor-assist.ts` `AgencySessionHelp.state_at_raise` (BE-9).
AS19, the card's chosen facts: in `customer-facts.ts` `AgencyFactField` and its bounds
(`AGENCY_FACT_FIELDS_MAX`, `AGENCY_FACT_LABEL_MAX_CHARS`, `AGENCY_FACT_KEY_MAX_CHARS`,
`AGENCY_FACT_KEY_PATTERN`), the tile's `label` / `key` / `highlight` and the types `number`, `phone`
and `yes_no`; `AgencyContextDisplay.facts` in `session.ts`; `AGENCY_SCRIPT_FIXED_PLACEHOLDERS` in
`agent-script.ts`; `AgencySoftphoneCampaign.phone_display` in `softphone.ts` (S3(b)). AS20, More details:
`AgencyCustomerFacts.more` and `AGENCY_MORE_DETAILS_MAX` in `customer-facts.ts`,
`AgencyContextDisplay.more_hidden` in `session.ts`. The rule cases are
`fixtures/agent/fact-rules.json` (S5: the phone rule, the parse per type, `scriptPieces`, the allowed
keys, the name and place guess, the hero rule with facts, `chosenFactTiles`, unique names, the legacy
pre-fill; AS20's `more_detail_tiles` and `looks_like_phone`, the domain's only), read by
`packages/domain/test/unit/agency/fact-rules.test.ts` and, but the editor's and AS20's tables,
`agency_wire`'s `fact_rules_test.dart`; the chosen-facts samples are
`station.json#reserved_facts_chosen` (with `facts.more`) and `session.json#bootstrap_facts_chosen`.

Mode B: `push-devices.ts` (the push device, its register and opt-in bodies and status, the ring push and its types, the ring-off and push-failure reasons, the away-ring refusals); `breaks.ts` gains `away_ring`; `inbound.ts` the ring fields, constants, results, decline reasons, the ring routes' bodies and the codes `ring_not_offered`, `ring_expired`, `already_accepted`. Samples in `fixtures/agent/push.json`, `inbound.json` and `station.json`.

Live call listening (`docs/listening.md`): `listen.ts` (the calls' origins, the listener socket's leg tags, wire sizes and timings, its client and server frames, the end reasons, the close codes and each end reason's code).

Campaign templates (`docs/campaign-templates.md` §3): `campaign-template-sections.ts` (`AGENCY_CAMPAIGN_TEMPLATE_SECTIONS`, the one declaration of which campaign fields belong to which section, and nothing else lists them; the section keys, the account-only parts (CT5), the flag-gated sections, `AGENCY_CAMPAIGN_TEMPLATE_NULLABLE_FIELDS` (CT19), the section sources and the note codes); in `campaign-defaults.ts` `AGENCY_NEW_CAMPAIGN_TIMEZONE` (CT18) and the frozen column defaults the built-in settings are made from; in `softphone.ts` `AgencySoftphoneOutcomesTemplate` and the settings answer's `outcomes_template` (CT11, CT21).

Automation rules (`docs/integrations.md` §6, MV20–MV28): `automation-rules.ts` (`AgencyAutomationRule` and its trigger, condition, variable source and action types; the closed lists `AGENCY_AUTOMATION_TRIGGER_KINDS`, `…_CALL_TYPES` (`campaign` only in phase 1), `…_CONDITION_FACTS`, `…_CONDITION_OPS`, `…_FACTS`, `…_ACTION_KINDS`, `AGENCY_ACTION_RUN_STATUSES`; `AGENCY_AUTOMATION_LIMITS`; `AGENCY_AUTOMATION_NO_DISPOSITION_CODE`); the campaign's `automation_rules` in `api/agency/agency-campaign.ts`, and the account-only `automations` template section and the `automation_codes_missing` note in `campaign-template-sections.ts`.

Files: `actions.ts`, `assignment.ts`, `automation-rules.ts`, `breaks.ts`, `campaign-defaults.ts`, `campaign-lifecycle.ts`, `campaign-stats.ts`, `campaign-template-sections.ts`, `enums.ts`, `inbound.ts`, `performance.ts`, `session.ts`, `softphone.ts`, `spine.ts`, `station.ts`, `listen.ts`, `station-device.ts` (one station per agent: the device fields and the two refusals, OS1–OS8), `push-devices.ts`, `tile-icons.ts`, `customer-facts.ts`, `agent-script.ts`

| Test file | Cases |
|---|---|
| `packages/contracts/test/campaign-template-sections.test.ts` (the section map is the spec's §3 table in its order, no field in two sections, the name, card display and lifecycle left out, the account-only parts, assignment and inbound gated on their features, the console layer's re-export not a copy; the column defaults frozen) | ~7 |

### `packages/contracts/src/api/agency/`

Console wire types for the agency API: campaigns, series, stats, spine, activity, analysis profiles, DNC, calls, attempt call, soft phone, contact assignment (`assignment.ts`: the supervisor's operations, progress and history, the agent's own contacts and agent-led retry; the public API layer serves those routes itself, so they have no dialer-contract twin), the Live floor's reads (`floor.ts`: the account's agents, their states and calls in one read; `promises.ts`: promises to pay written today per campaign; decision B28b, console-side only), customer history (`customer-history.ts`: the search, timeline, export and options shapes, the filter caps `CUSTOMER_FILTER_LIST_MAX` and `CUSTOMER_FILTER_CODE_MAX`, the family's error codes; also served without a dialer twin), reports (`reports.ts`, docs/reports.md: runs, the create request, the history page, downloads, subscriptions, their vocabularies and constants, the RP2 window rule `reportWindowProblem`; the error codes are `errors.ts` §5, re-exported), inbound calls (`inbound.ts`, docs/inbound.md: the route DTOs, the Missed inbound item, its query and page, the mark-handled answer; the dialer vocabularies re-exported, the error codes `errors.ts` §6), Home's board (`home.ts`, B28a: `AgencyHomeBoard`, the cap and the active statuses; served by the public API layer itself), dedicated caller IDs (`agent-caller-id.ts`, DN1–DN10: the supervisor's list, set and release, their refusal codes, the PATCH's `caller_id_dedicated`, the audit actions; also served by the public API layer itself), live calls (`live-calls.ts`, docs/listening.md: the live list and its row, the number reveal, the listen grant, the refusal body, a call's listen sessions; the socket's vocabularies re-exported from `../../agency/listen.ts`, the error codes `errors.ts` §7), the agent station redesign (docs/agent-station.md: My day, `my-day.ts`, `GET /proxy/agency/my-day`, BE-1 to BE-3; the supervisor alerts in `floor.ts`, `GET /proxy/agency/floor/alerts`, AS16, and `AgencyFloorAgent.disconnected_since`; the campaign's `daily_target_calls`, `agent_script` and `phone_display` in `agency-campaign.ts`), campaign templates (`campaign-templates.ts`, docs/campaign-templates.md §6: the template, its summary, versions, the effective read with its sources and notes, the create, replace, default, archive, restore and apply bodies and answers, `template_source` on the campaign, the scopes, the name, description, apply and size caps, the error codes and their statuses; the section map re-exported from `../../agency/campaign-template-sections.ts`). Declarations identical to the dialer contract are re-exported from it, and the ones that differ are derived from it; `CONTRACT-DIFF.md` lists each.

Files: `agency-activity.ts`, `agency-campaign-series.ts`, `agency-campaign.ts`, `agency-spine.ts`, `agency-stats.ts`, `agency.ts`, `agent-caller-id.ts`, `assignment.ts`, `attempt-call.ts`, `call-analysis-profile.ts`, `call-log.ts` (the campaign Call log, docs/call-log.md: rows as a union on `type`, the `?type=` filter, the chips' counts), `coaching.ts` (talking style coaching, docs/talking-style.md §10.1: the facet catalog, the versions and limits, the query, response, options, a call's style, feedback, plans and settings shapes, the error codes re-exported from `errors.ts` §12; console-side only, no mobile fixture in this release), `compare.ts` (Compare agents, docs/compare-agents.md §8), `customer-history.ts`, `campaign-templates.ts` (campaign templates, docs/campaign-templates.md §6), `dnc.ts`, `floor.ts`, `home.ts`, `inbound.ts`, `index.ts`, `live-calls.ts`, `my-day.ts`, `promises.ts`, `reports.ts`, `shared.ts`, `softphone.ts`, `team-performance.ts` (Team performance, docs/team-performance.md §5), `webrtc-call.ts`

_No dedicated test files._

### `packages/contracts/src/reports/`

The report dataset and render protocol (docs/reports.md), shared by the server and the report renderer, exported as `@magick-agency/contracts/reports` (`index.ts`; an explicit `exports` entry, not re-exported from the root): the dataset base, definitions and detail-file descriptors (`dataset.ts`, `REPORT_DATASET_VERSION`, `ReportRosterBenchmark`), the agent review (`agent.ts`), the campaign report (`campaign.ts`), the account report (`account.ts`), the SQS message, the signed callback and its header names (`render.ts`), and the download file name (`file-name.ts`, `reportFileName`). Each dataset block a screen already serves is that screen's wire type. Tested by `packages/contracts/test/reports.test.ts`.

Files: `account.ts`, `agent.ts`, `campaign.ts`, `dataset.ts`, `file-name.ts`, `index.ts`, `render.ts`

### `packages/contracts/src/api/platform/`

Wire types for the platform API: auth and session, team, invites, notifications, settings, feature flags, super-admin and usage. `console-urls.ts` is the console's tenant/account URL scope (B26): `consoleScopePrefix` builds `/t/:tenantId/a/:accountId` and `CONSOLE_SCOPE_PREFIX_RE` matches it, used by the console's `utils/urlScope.ts` and by the server's campaign-completion link, so the two build one shape. `super-admin-telephony-credentials.ts` also exports `TELEPHONY_CREDENTIAL_ERROR_CODES`, the runtime list of its error-code union with an exhaustiveness guard (snapshot in `exports.test.ts`). `super-admin-inbound.ts`: a credential's inbound state and Application health, a number's inbound link and why it cannot be linked, the routes' responses, and the super-admin audit actions inbound writes (docs/inbound.md §8.1, IB6); the inbound refusals are codes of `TelephonyCredentialErrorCode`.

Files: `auth.ts`, `console-urls.ts`, `feature-flags.ts`, `index.ts`, `invite.ts`, `notifications.ts`, `settings.ts`, `super-admin-gossip-trunks.ts` (the SIP trunks, docs/gossip.md §2), `super-admin-inbound.ts`, `super-admin-telephony-credentials.ts`, `super-admin-usage.ts`, `super-admin.ts`, `team.ts`

| Test file | Cases |
|---|---|
| `packages/contracts/test/console-urls.test.ts` | 15 |

## `packages/db`

### `packages/db/src/`

pg pool (default 30 connections; every acquire timed into `db_pool_acquire_seconds` and the `db_pool_clients_*` gauges fed; TCP keepalive; an `'error'` listener on every client, so a connection Postgres ends under a checked-out client is logged and discarded rather than ending the process; `application_name` and the session timeouts set on each new connection by `sessionSettingsSql`, the ones that are off RESET) and TLS options (`connection.ts`), migrations directory, pg error helpers, barrel.

Files: `connection.ts`, `index.ts`, `migrations-dir.ts`, `pg-errors.ts`

_No dedicated test files._

### `packages/db/src/models/`

Row models for the shared tables.

Mode B: `push-device.model.ts` (`PushDeviceRecord`, `pushTokenOf`: the token for the device's platform).

Files: `account-settings.model.ts`, `account.model.ts`, `agency-call.model.ts`, `announcement.model.ts`, `audio-file.model.ts`, `audit.model.ts`, `call-analysis-profile.model.ts`, `call.model.ts`, `conversation-entry.model.ts`, `dialer-analysis-job.model.ts`, `feature-flag.model.ts`, `membership.model.ts`, `phone-number.model.ts`, `prompt.model.ts`, `static-call.model.ts`, `super-admin.model.ts`, `telephony-credential.model.ts`, `telephony-provider.model.ts`, `tenant-phone-assignment.model.ts`, `tenant.model.ts`, `user.model.ts`, `push-device.model.ts`

| Test file | Cases |
|---|---|
| `packages/db/test/unit/db/push-device-model.test.ts` | ~1 |

### `packages/db/src/models/platform/`

Platform audit model.

Files: `audit.model.ts`

_No dedicated test files._

### `packages/db/src/repositories/`

Shared repositories: tenants, accounts, users, memberships, super-admins and their audit, phone numbers and assignments, account settings, provider concurrency, agency calls, staffing, call-analysis profiles, analysis jobs, audio files, announcements, feature flags, audit, usage counts. Inbound (`0024_inbound.sql`): `telephony-credential.repository.ts` stores a credential's inbound Application, its URLs and the token's hash (`findInbound`, `enableInbound`, `repointInbound` with the previous token's grace, `disableInbound` refused while numbers are linked, `inboundTokenMatches`, and `findInboundForCallback`, the inbound webhook's one read of the state and the token match; the hashes are never read back); `phone-number.repository.ts` adds a number by hand pinned to a credential (`createPinned`, docs/carriers.md CR6: only an `active` credential of the number's carrier, assigned untagged to the credential's tenant in the same transaction by `assignPinnedToCredentialTenant`, the assignment the sync makes too), moves a number on the service's account onto a credential once (`pin`, `POST /super-admin/phone-numbers/:id/pin`: refused while it is assigned to another tenant or a service-account campaign not finished holds it as a caller ID; credential row, then number row locked, the order `createPinned` and the sync take; `tenant-phone-assignment.repository.ts`'s `assign` takes the number `FOR SHARE` so an assignment cannot race a pin) and finds which of some numbers are pinned (`findPinnedAmong`, CR9); it reads a number's inbound link with what Link checks (`findInboundLink`, `listInboundForCredential`), links it under the credential's `FOR SHARE` lock in the caller's transaction (`linkInbound`) and clears it, returning it as it was (`clearInboundLink`); `telephony-credential.repository.ts`'s `lockInbound` holds the credential row for an inbound change, and `revoke` does not land while inbound is enabled; `usage-counts.repository.ts` counts inbound calls with an account apart from the dials (calls, answered, connected, carrier time, hold time, talk and analysis seconds), the dial columns placed calls only; `telephony-credential.repository.ts`'s `listInboundEnabled` lists the credentials the scheduled health check walks; `phone-number.repository.ts`'s `findAll` names a number's live route (`inbound_route_name`) and `findUnroutedMissed` counts a number's open tenant-default Missed rows; `agency-call.repository.ts`'s `'agency'` scope takes `origin = 'inbound'` legs. RC1: every row `agency-call.repository.ts` returns has `recording_url` nulled unless the call asked for a recording, and its `update` stores a non-null `recording_url` only on such a row; `dialer-analysis-job.repository.ts` queues, promotes and expires on `hasRecordingSql` (`utils/recording-request.ts`). It also holds why a queued job's summary is waiting (decision AD1): `RATE_LIMITED_ERROR_CODE`, the one spelling `requeueRateLimited` writes; `VENDOR_REFUSING_SQL` (the AI vendor's newest answer was a refusal: the newest `vendor_refused_at` of a queued `RATE_LIMITED` job is newer than the newest `completed_at`, 0054's columns, each one probe of 0055's partial indexes; `requeueRateLimited` stamps the first, `completeWithAnalysis` the second, completion and manual retry clear the first, graceful requeue and stale recovery keep it); `analysisDelaySql(job)` (`'vendor_unavailable'` for a queued job while it holds, else NULL), read by `analysisDelayFor(callId)` and by the soft-phone list read (`manual-call.repository.ts`). A supervisor's retry (docs/call-log.md §11): `requeueForManualRetry` (one call), `countRetryableFailed` and `requeueFailedForRetry` (an account's or a campaign's failed jobs, and expired ones holding a recording, within a window and under the lifetime ceiling, never an erased call; the MATERIALIZED claim with SKIP LOCKED, newest first, the calls mirrored to `pending`).

Files: `account-settings.repository.ts`, `account.repository.ts`, `agency-call.repository.ts`, `agency-campaign-agent.repository.ts`, `announcement.repository.ts`, `audio-file.repository.ts`, `audit.repository.ts`, `call-analysis-profile.repository.ts`, `dialer-analysis-job.repository.ts`, `feature-flag.repository.ts`, `gossip-trunk.repository.ts` (the SIP trunks and a number's trunk, GS2, GS3; a trunk is locked before its numbers), `membership.repository.ts`, `phone-digits.ts` (`digitsSql`: a number as its digits, every caller-ID judgement's match to the inventory, AN15; tested through `service-caller-ids.test.ts`, `organisation-numbers.e2e.test.ts` and the two script tests above), `phone-number.repository.ts`, `provider-concurrency.repository.ts`, `super-admin-audit.repository.ts`, `super-admin.repository.ts`, `telephony-credential.repository.ts`, `tenant-phone-assignment.repository.ts` (also the numbers-per-account reads and writes: the standing of a service caller ID per account and carrier, the credential's numbers, "Used by" and the campaigns using a number by digits, the locked tag replace, AN1–AN15), `tenant.repository.ts`, `usage-counts.repository.ts`, `user.repository.ts`

| Test file | Cases |
|---|---|
| `packages/db/test/integration/repositories/account-settings-toggles-writer.test.ts` | ~5 |
| `packages/db/test/integration/repositories/account-settings-webrtc-writer.test.ts` | ~4 |
| `packages/db/test/integration/repositories/account-settings.repository.test.ts` | ~23 |
| `packages/db/test/integration/repositories/account.repository.test.ts` | 17 |
| `packages/db/test/integration/repositories/agency-campaign-agent.concurrency.test.ts` | ~11 |
| `packages/db/test/integration/repositories/agency-campaign-agent.repository.test.ts` | ~43 |
| `packages/db/test/integration/repositories/announcement-advanced.repository.test.ts` | ~14 |
| `packages/db/test/integration/repositories/announcement.repository.test.ts` | ~14 |
| `packages/db/test/integration/repositories/audio-file-advanced.repository.test.ts` | ~13 |
| `packages/db/test/integration/repositories/audio-file-pcm.repository.test.ts` | ~5 |
| `packages/db/test/integration/repositories/audio-file.repository.test.ts` | ~11 |
| `packages/db/test/integration/repositories/audit.repository.test.ts` | ~12 |
| `packages/db/test/integration/repositories/call-analysis-profile.repository.test.ts` | ~6 |
| `packages/db/test/integration/repositories/claim-limit.test.ts` (with the bulk summary retry's pick under the re-running plan) | 6 |
| `packages/db/test/integration/repositories/credential-call-insert.repository.test.ts` | ~7 |
| `packages/db/test/integration/repositories/dialer-analysis-job.repository.test.ts` (AD1 too: the outage, the drain cleared by a later completion while refused jobs stay queued, a later refusal, a graceful requeue and a stale recovery keeping a refusal's time, the columns' writers; an `ANALYSIS_TOO_SHORT` skip recording its audio seconds) | 15 |
| `packages/db/test/integration/repositories/dialer-analysis-bulk-retry.test.ts` (what is retryable: the account, the window, the ceiling, an expired call's recording, an erased call; the requeued row and its `bulk_retry_at`; the campaign filter; the limit, least-tried then newest first; the claim taking a live job before a bulk-retried one and a one-call retry clearing the mark; a locked row passed over; mutation-checked) | 7 |
| `packages/db/test/integration/repositories/gossip-trunk.repository.test.ts` (a number and its trunk held to GS2 and GS3 for every caller, on two connections at once: delete against add or move, assign against move; mutation-checked) | see the file |
| `packages/db/test/integration/repositories/membership.repository.test.ts` | ~33 |
| `packages/db/test/integration/repositories/phone-number-inbound.repository.test.ts` | 9 |
| `packages/db/test/integration/repositories/phone-number-sync.repository.test.ts` | 18 |
| `packages/db/test/integration/repositories/phone-number.repository.test.ts` | ~8 |
| `packages/db/test/integration/repositories/phone-number-pinned.repository.test.ts` (`createPinned`, `findPinnedAmong`, CR7) | 9 |
| `packages/db/test/integration/repositories/provider-concurrency.repository.test.ts` | ~6 |
| `packages/db/test/integration/repositories/shared-infra-coverage.test.ts` | ~8 |
| `packages/db/test/integration/repositories/telephony-credential.repository.test.ts` | 40 |
| `packages/db/test/integration/repositories/tenant.repository.test.ts` | ~13 |
| `packages/db/test/integration/repositories/usage-counts.repository.test.ts` | 10 |
| `packages/db/test/integration/repositories/usage-counts-inbound-carrier.test.ts` (`inbound_seconds` reads the carrier's duration, 0029's `carrier_seconds`, when known, else answer to end; 0 is a duration; the CHECK) | 3 |
| `packages/db/test/integration/repositories/user-addressable-members.repository.test.ts` | ~11 |
| `packages/db/test/unit/db/repositories/account-settings.repository.test.ts` | 24 |
| `packages/db/test/unit/db/repositories/account.repository.test.ts` | 23 |
| `packages/db/test/unit/db/repositories/audio-file.repository.test.ts` | 12 |
| `packages/db/test/unit/db/repositories/audit-find-filtered.test.ts` | 10 |
| `packages/db/test/unit/db/repositories/call-analysis-profile.repository.test.ts` | 9 |
| `packages/db/test/unit/db/repositories/dialer-analysis-job.repository.test.ts` | 30 |
| `packages/db/test/unit/db/repositories/feature-flag.repository.test.ts` | 12 |
| `packages/db/test/unit/db/repositories/membership.repository.test.ts` | 33 |
| `packages/db/test/unit/db/repositories/super-admin-audit.repository.test.ts` | 14 |
| `packages/db/test/unit/db/repositories/super-admin.repository.test.ts` | 7 |
| `packages/db/test/unit/db/repositories/tenant.repository.test.ts` | 15 |
| `packages/db/test/unit/db/repositories/user.repository.test.ts` | 16 |
| `packages/db/test/unit/db/repositories/webrtc-call-repository-analysis.test.ts` | 9 |
| `packages/db/test/unit/db/repositories/webrtc-call-scope.test.ts` | 13 |

### `packages/db/src/repositories/platform/`

Platform audit repository.

Files: `audit.repository.ts`

| Test file | Cases |
|---|---|
| `packages/db/test/unit/db/repositories/platform/audit.repository.test.ts` | 30 |

### `packages/db/src/utils/`

Single-flight, SQL update builder, TTL cache, the recording predicate (`recording-request.ts`, RC1: `honourRecordingRequest` for a call row, `recordingUrlSql` / `hasRecordingSql` for SQL readers; a call has a recording only when `recording_requested`; import-free, so SQL built at load time and suites that mock the call repository get the real one), and `withTransaction` (`transaction.ts`): BEGIN with an isolation level and READ ONLY, COMMIT, ROLLBACK on a throw, release on every path, destroy a client whose ROLLBACK failed, `tx.rollback()` to end early without throwing, and `client` to join a caller's open transaction (decision B8). Import-free: the caller passes its pool. Imported as `@magick-agency/db/utils/transaction`.

Also `cancel-backend.ts` (`cancelBackend`: `pg_cancel_backend` on a fresh unpooled connection built from the pool's settings, of the pid the caller read with `pg_backend_pid()` (never `processID`, a pooler's number behind the session pooler), bounded, never throwing or rejecting) and `cancellable-read.ts` (`openCancellableRead` / `withCancellableRead`: one read-only transaction its caller can stop: BEGIN and one settings statement (the pid, `statement_timeout` under the session's or the role's ceiling, optionally the idle-in-transaction bound and further settings), a deadline's later statements under what is left of it, the cancel sent once and awaited, the connection destroyed after a cancel or a failed ROLLBACK, a stuck statement abandoned after a grace; Compare agents' read and the report cursor, each with its own options).

Files: `cancel-backend.ts`, `cancellable-read.ts`, `recording-request.ts`, `single-flight.ts`, `sql-update.ts`, `transaction.ts`, `ttl-cache.ts`

| Test file | Cases |
|---|---|
| `packages/db/test/integration/cancel-backend.test.ts` (a running statement cancelled by its backend's `pg_backend_pid()` while the only pooled connection is busy with it; false, never a throw or a rejection, when the server is unreachable, the backend does not exist, or the connection cannot even be built; mutation-checked) | 4 |
| `packages/db/test/integration/db/pool-wait-metrics.test.ts` | 3 |
| `packages/db/test/integration/cancellable-read.test.ts` (the session ceiling keeps the pool's lower timeout, the role's escapes it, further settings for the transaction only, the pid the backend's own; a real stop cancels by that pid and the connection is destroyed, its backend gone) | 2 |
| `packages/db/test/integration/db/pool-session-settings.test.ts` (`application_name`; each session timeout applied before a connection's first statement, none when unset; the settings SQL replacing what an earlier client left on a reused session; `SET LOCAL` lifts one for a transaction; the idle limit ending a checked-out session without ending the process, logged once as a held connection's warning; an idle pooled connection ended by `pg_terminate_backend` logged once, as a pool error only) | 7 |
| `packages/db/test/integration/db/transaction.test.ts` | 8 |
| `packages/db/test/unit/utils/single-flight.test.ts` | 19 |
| `packages/db/test/unit/utils/sql-update.test.ts` | 8 |
| `packages/db/test/unit/utils/cancellable-read.test.ts` (on a fake connection: the settings statement for each ceiling, a finished read rolled back and released, a failure destroyed only with `destroyAfterFailure`, a failed ROLLBACK destroyed; a stop: the cancel once by the backend's pid, awaited (also when the statement ends first), no further statement, the connection destroyed; the grace, an unsent cancel's bound, a throwing cancel, no grace waiting for the statement; a deadline's lowering past the slack only; mutation-checked) | 16 |
| `packages/db/test/unit/utils/transaction.test.ts` | 14 |
| `packages/db/test/unit/utils/ttl-cache.test.ts` (and `markStale`: the load in flight still joined, never cached, one load at a time through a burst) | 60 |

### Cross-cutting tests (`packages/db`)

Scenario, flow, guard and setup tests that span several modules. The migrations themselves are SQL
files in `packages/db/migrations/`, `0001_baseline.sql` to
`0026_inbound_live_indexes.sql` (0009 and 0010 are contact assignment's; tested by
`db/contact-assignment-migration.test.ts`; `0008_wrapup_redial.sql`, the wrap-up redial's, by
`db/wrapup-redial-migration.test.ts`; 0011, the insights page's shared schema, by
`db/insights-foundation-migration.test.ts`; 0012, the insights rollup and its dirty-marking
triggers, by `db/insights-rollup-migration.test.ts`; 0013, the pacing history, by
`db/insights-pacing-history-migration.test.ts`; 0014, the rollup's connect-rate measures and carrier
errors, by `db/insights-rollup-facets-migration.test.ts`; 0015, several running campaigns per account (MC6) and the account-wide live-number index (MC4), by `db/multiple-running-campaigns-migration.test.ts`; 0016, the customer-history soft-phone destination index (CH9), by `db/customer-history-indexes-migration.test.ts`; 0017, the customer-history roster index that bounds every read to the newest 2,000 rows (CH14), by `db/customer-history-contacts-index-migration.test.ts`; 0018, the dedicated caller IDs per agent per campaign (DN1), by `db/agent-caller-ids-migration.test.ts`; 0019, Plivo numbers (the `plivo` provider row active, `phone_numbers.telephony_credential_id`) and the `carrier_auth` pause reason, by `db/plivo-numbers-migration.test.ts`; 0020, the `carrier_account_unavailable` pause reason, by `db/carrier-account-unavailable-migration.test.ts`; 0021, the `carrier_refusing_calls` pause reason, by `db/carrier-refusing-calls-migration.test.ts`; 0022, automatic outcomes for unanswered calls (OD4), by `db/outcome-dispositions-migration.test.ts`; 0023, report runs and subscriptions and the agent-first sessions index (docs/reports.md), by `db/reports-migration.test.ts`; 0024 and 0025, inbound calls (routes, route numbers, the spine, `agency_calls.origin = 'inbound'`, contact callbacks, credential and number inbound state; 0025 validates 0024's big-table CHECKs, docs/inbound.md §9), by `db/inbound-migration.test.ts`; 0026, the per-account live inbound calls index pacing's count of admitted calls reads (IB5), the inbound callbacks index CA5's code-less sweep reads and `callback_source` in the insights roster index, by `db/inbound-live-indexes-migration.test.ts`).

| Test file | Cases |
|---|---|
| `packages/db/test/integration/agency/webrtc-call-scope-isolation.test.ts` | 15 |
| `packages/db/test/integration/plan-transaction.test.ts` (the plan tests' transaction helper, `test/integration/plan-transaction.ts`: a plan test that timed out mid-seed has its transaction cancelled, rolled back and its client released by the file's `afterEach`) | 3 |
| `packages/db/test/integration/db/agent-caller-ids-migration.test.ts` | 5 |
| `packages/db/test/integration/db/outcome-dispositions-migration.test.ts` | 7 |
| `packages/db/test/integration/db/reports-migration.test.ts` | 11 |
| `packages/db/test/integration/db/inbound-migration.test.ts` | 31 |
| `packages/db/test/integration/db/away-ring-sessions-index-migration.test.ts` (0037, Mode B: the partial index's definition, the ring search's plan using it, down then up) | 3 |
| `packages/db/test/integration/db/table-storage-settings-migration.test.ts` (0038: exactly these autovacuum and fillfactor parameters on exactly these tables, down then up) | 2 |
| `packages/db/test/integration/db/retention-purge-indexes-migration.test.ts` (0039: the two definitions, each purge read's plan, no plain `created_at` index, the refusal of an invalid pre-built index, down then up) | 6 |
| `packages/db/test/integration/db/drop-duplicate-indexes-migration.test.ts` (0040: the seven gone, each lookup an index scan on its covering unique index, down then up) | 9 |
| `packages/db/test/integration/db/recording-honours-request-migration.test.ts` (0043: only the buckets of attempts whose call holds a link it did not ask for are marked for a recount, the links kept, down then up) | 2 |
| `packages/db/test/integration/db/unrequested-recordings-index-migration.test.ts` (0046: the definition, the purge's batch pick on it in id order from the keyset and its dry-run count, the invalid-index refusal, down then up) | 5 |
| `packages/db/test/integration/db/inbound-ring-migration.test.ts` (0036, Mode B: the push devices table, its CHECKs and partial token indexes, the ring columns, the session's `ring_misses` and `away_ring_since`, each CHECKed list equal to its contract list, the down) | ~11 |
| `packages/db/test/integration/db/listen-sessions-migration.test.ts` (0047, live call listening: the session table, every CHECK both ways, its stored lists against the contract's and `ck_agency_calls_origin`, the three indexes and their plans on analysed data, `listOpenForCalls`' and `listForCall`'s among them, the Down's refusal while rows exist, down then up) | 7 |
| `packages/db/test/integration/db/listen-sessions-unverified-migration.test.ts` (0048: the end reason's CHECK with `access_unverified` against the contract, `live_at` and its CHECK, the backfill of older rows, the Down's refusal while an `access_unverified` row exists, down then up) | 4 |
| `packages/db/test/integration/db/promise-summary-indexes-migration.test.ts` (0050, B28b: the three indexes' definitions, the refusal of an invalid index left by a failed concurrent build, down then up) | 3 |
| `packages/db/test/integration/db/account-callbacks-index-migration.test.ts` (0053, LF22: the index's definition and comment, the Up's and the Down's lock timeout first, the refusal of an invalid index left by a failed concurrent build, one built beforehand recorded, down then up) | 6 |
| `packages/db/test/integration/db/analysis-bulk-retry-migration.test.ts` (0099, CL56: `bulk_retry_at` nullable with no default and its comment, the lock timeout, no index, down then up; 0100: `idx_dialer_analysis_jobs_retryable` exactly, the retry count's plan reading it on a seeded history, the invalid-index refusal, down then up) | 7 |
| `packages/db/test/integration/db/analysis-vendor-answers-migration.test.ts` (0054 and 0055, AD1: `vendor_refused_at` and `completed_at` nullable with no default and their comments, 0054's lock timeout before the ADD COLUMNs and no index in it, the two partial indexes' definitions, the delay read's plan on a seeded queue probing each from its end with no table scan, the invalid-index refusal, down then up leaving the rows there null) | 6 |
| `packages/db/test/integration/db/campaign-archive-migration.test.ts` (0063, AR1–AR7: the three nullable columns, the validated CHECK that only a draft or stopped campaign is archived and cannot leave draft while archived, the Up's lock timeout, down then up leaving every row not archived) | 5 |
| `packages/db/test/integration/db/campaign-stopping-at-migration.test.ts` (0051, B28b: `agency_campaigns.stopping_at` nullable with no default and its comment, the Up's lock timeout before the ADD COLUMN, down then up leaving the rows already there null, a stopping campaign included) | 3 |
| `packages/db/test/integration/db/floor-assist-migration.test.ts` (`0052_floor_assist.sql`, LF4, LF5: the four help columns nullable with no default, the help CHECK NOT VALID and enforced both ways, the partial index and the plan that reads it, the messages table with its CHECK (1 to 500 characters, trimmed, counted in characters) and the purge's index, the Up's lock timeout, down then up with rows in place) | 7 |
| `packages/db/test/integration/db/agent-station-migrations.test.ts` (0056 to 0062, the agent station redesign: the campaign's target, script and number display with their CHECKs; the call-later booker's columns nullable with no default, its CHECK added NOT VALID and validated by 0058, the partial index by its definition, the plan of My day's read shape, the invalid-index refusal and one built beforehand; `help_state` and its NOT VALID CHECK; the break overrun columns and their NOT VALID CHECK; 0061's corrected comment on the limit (the catalog's when the break ended), its Up of comments only and its Down putting 0060's back; 0062's `suspended_break_since`, nullable with no default and no CHECK; every Up and Down's lock timeout; down then up with rows in place) | 26 |
| `packages/db/test/integration/db/campaign-call-tones-migration.test.ts` (0103, AS24: `call_tones` boolean not null default true and its comment; the Up's and Down's lock timeout; down then up with a row that had turned it off, read true again) | 3 |
| `packages/db/test/integration/db/listen-history-index-migration.test.ts` (0049, LS22 t: the index's definition, the refusal of an invalid index left by a failed concurrent build, down then up) | 3 |
| `packages/db/test/integration/db/inbound-live-indexes-migration.test.ts` | 6 |
| `packages/db/test/integration/db/inbound-missed-follow-up-migration.test.ts` (0028: `handled_reason`, the inbound reached trigger and its races, the summary's index and its plan, down and up) | 8 |
| `packages/db/test/integration/db/inbound-reach-settles-migration.test.ts` (0029: `callback_reopened` false by default, `carrier_seconds` and its CHECK, no rewrite of `agency_contacts`, down and up) | 3 |
| `packages/db/test/integration/db/inbound-reached-on-outcome-migration.test.ts` (0030: the outbound triggers on a person-reached outcome, never the bridge, a no-contact code or an unbridged call; a redial; the number by its digits; races; the digits index and its plan; `closed_cause` and its backfill; down restores 0028, and up) | 13 |
| `packages/db/test/integration/db/attempt-indexes-migration.test.ts` | 4 |
| `packages/db/test/integration/baseline-down-up.test.ts` | 8 |
| `packages/db/test/integration/baseline.test.ts` | 56 |
| `packages/db/test/integration/db/carrier-account-unavailable-migration.test.ts` | ~2 |
| `packages/db/test/integration/db/contact-assignment-migration.test.ts` | 15 |
| `packages/db/test/integration/db/contacts-in-flight-index-migration.test.ts` | 1 |
| `packages/db/test/integration/db/multiple-running-campaigns-migration.test.ts` | 5 |
| `packages/db/test/integration/db/customer-history-indexes-migration.test.ts` | 3 |
| `packages/db/test/integration/db/customer-history-contacts-index-migration.test.ts` | 3 |
| `packages/db/test/integration/db/plivo-numbers-migration.test.ts` | ~3 |
| `packages/db/test/integration/db/twilio-provider-migration.test.ts` (`0094`: the row seeded inactive, idempotent, down keeping it while a number or credential names it) | — |
| `packages/db/test/integration/db/twilio-active-migration.test.ts` (`0095`: active, down back to inactive) | — |
| `packages/db/test/integration/db/call-log-inbound-migration.test.ts` (0069 and 0070: the campaign an inbound call is filed under and its source, the CHECK from every side, the backfill from the match with `updated_at` kept, the soft-phone call's link to the missed call, both indexes by definition, the invalid-index refusal, down then up; the pre-deploy path for a large table, the wrong-type refusal, the CHECK validated in 0070) | 9 |
| `packages/db/test/integration/db/softphone-migration.test.ts` | 16 |
| `packages/db/test/integration/db/unreachable-outcome-migration.test.ts` (0102: the carrier's cause columns, `unreachable` in four CHECKs, NOT VALID, down and up) | 5 |
| `packages/db/test/integration/db/one-station-per-agent-migration.test.ts` | 5 |
| `packages/db/test/integration/db/agent-session-client-kind-migration.test.ts` | 2 |
| `packages/db/test/integration/db/ingest-dedupe-column-migration.test.ts` | 3 |
| `packages/db/test/integration/db/ingest-dedupe-columns-migration.test.ts` | 6 |
| `packages/db/test/integration/db/compare-views-migration.test.ts` (0064: the columns, every CHECK both ways, one default per campaign, the tenant and campaign cascades, the listing indexes and their plans, the lock timeout, down then up) | 9 |
| `packages/db/test/integration/db/session-events-offline-index-migration.test.ts` (0065: the definition, a statement repeating its predicate uses it, the invalid-index refusal, down then up; the read's own statement on it: the server's `compare-offline-index.test.ts`) | 4 |
| `packages/db/test/integration/db/campaign-templates-migration.test.ts` (0067, campaign templates: the lock timeout in Up and Down, both tables as `campaign-templates.md` §4 declares them, versions deleted with their template, sections a JSON object, no based-on for an organisation template, one live default per scope with the organisation scope one scope too and an archived default not counted, the scope index, `agency_campaigns.template_source` nullable with no default, down then up) | ~10 |
| `packages/db/test/integration/db/campaign-templates-archived-index-migration.test.ts` (0068: the definition and comment, the Archived list of one account and its organisation on it, not a scan, the invalid-index refusal, down then up; the repository's own statement on it: the server's `campaign-template-list-index.test.ts`) | ~4 |
| `packages/db/test/integration/db/session-events-break-overrun-index-migration.test.ts` (0066: the definition and comment, a statement repeating its predicate uses it, the invalid-index refusal, down then up; the read's own statement on it: the server's `compare-break-overrun-index.test.ts`) | 4 |
| `packages/db/test/integration/db/promise-to-pay-migration.test.ts` (0041, 0044, 0045: the columns and CHECKs, NOT VALID then validated, no index under 0041's lock, 0045's index and its invalid-index refusal, down then up) | 10 |
| `packages/db/test/integration/db/ingest-check-and-skipped-migration.test.ts` (0042; the check's unique index holds pending, running and completed imports only) | 4 |
| `packages/db/test/integration/db/wrapup-redial-migration.test.ts` | 6 |
| `packages/db/test/integration/db/insights-foundation-migration.test.ts` | 8 |
| `packages/db/test/integration/db/insights-pacing-history-migration.test.ts` | 6 |
| `packages/db/test/integration/db/insights-rollup-migration.test.ts` | 8 |
| `packages/db/test/integration/db/insights-rollup-facets-migration.test.ts` | 3 |
| `packages/db/test/integration/db/audio-file-pcm-migration.test.ts` | ~4 |
| `packages/db/test/integration/db/dialer-analysis-migration.test.ts` | ~6 |
| `packages/db/test/integration/db/inbound-from-index-migration.test.ts` (0073: an account's inbound calls by caller; the definition, a number's keyset page of missed calls planned on it with no sort, the invalid-index refusal, down then up) | 4 |
| `packages/db/test/integration/db/abandonment-grace-rollup-migration.test.ts` (0074, the 3 s abandonment grace, AG1: every bucket the rollup holds marked for a rebuild and no rollup row changed; nothing marked on an empty rollup; down then up) | 2 |
| `packages/db/test/integration/db/abandonment-grace-setting-migration.test.ts` (0075 and 0076, AG2–AG3: both columns `INTEGER NOT NULL DEFAULT 3000`, the CHECKs both ways, the attempt CHECK NOT VALID after 0075 and validated by 0076, a row from before 0075 reading 3000, the pre-run DEPLOYMENT.md describes found and a wrong one refused, down then up) | 10 |
| `packages/db/test/integration/db/automation-rules-migrations.test.ts` (0079 and 0080, MV20–MV39: the lock timeouts; `automation_rules` `JSONB NOT NULL DEFAULT '[]'` and its CHECK both ways; the run log's defaults and its generated `run_<id>` key, the two de-dup keys, every CHECK, the claim's and campaign's indexes, the cascade, down then up; counted statically, the printed count in the PR) | ~10 |
| `packages/db/test/integration/db/action-run-safety-indexes-migration.test.ts` (0082, MV53, MV54: the lock timeouts; the per-contact cap's and the pace's partial indexes by definition, the plans that read them, down then up; the printed count in the PR) | — |
| `packages/db/test/integration/db/attempts-account-index-migration.test.ts` (0072: an account's dialler attempts by when they were created; the definition, an account's keyset page planned on it with no sort, the invalid-index refusal, down then up) | 4 |
| `packages/db/test/integration/db/gossip-trunks-migration.test.ts` (0128, docs/gossip.md: the provider row, `gossip_trunks` and its CHECKs, `phone_numbers.gossip_trunk_id`, down then up) | see the file |
| `packages/db/test/integration/db/gossip-recording-deletions.test.ts` (0129, GS11: each way a call goes lists its recording, no other carrier's; a late one; the waits; down then up) | see the file |
| `packages/db/test/integration/db/webrtc-call-analysis-projection.test.ts` | ~2 |
| `packages/db/test/integration/db/webrtc-call.repository.test.ts` | ~34 |
| `packages/db/test/integration/flows/dialer-analysis-dsar.test.ts` | ~1 |
| `packages/db/test/integration/flows/dialer-analysis-failure-paths.test.ts` | ~2 |
| `packages/db/test/integration/flows/dialer-analysis-gating.test.ts` | ~2 |
| `packages/db/test/integration/flows/dialer-analysis-lifecycle.test.ts` | ~1 |
| `packages/db/test/integration/flows/dialer-analysis-race.test.ts` | ~2 |
| `packages/db/test/integration/flows/dialer-analysis-recovery.test.ts` | ~2 |
| `packages/db/test/integration/scenarios/account-settings-concurrency.test.ts` | ~11 |
| `packages/db/test/integration/scenarios/announcement-lifecycle.test.ts` | ~1 |
| `packages/db/test/integration/scenarios/audio-file-announcement-fk.test.ts` | ~4 |
| `packages/db/test/integration/scenarios/audit-logging.test.ts` | ~14 |
| `packages/db/test/unit/agency/agency-campaign-agent.repository.test.ts` | 64 |
| `packages/db/test/unit/db/connection-ssl.test.ts` | 5 |
| `packages/db/test/unit/db/connection-session-timeouts.test.ts` (the connect hook's SQL: RESET for each timeout that is off, SET for the others, the name first, refusals; the pool's keepalive, name and hook options; the client 'error' listener warning once for a checked-out client and staying silent, without throwing, for an idle one) | 9 |
| `packages/db/test/unit/db/dialer-analysis-job-model.test.ts` | 2 |
| `packages/db/test/unit/db/dialer-analysis-models.test.ts` | 1 |
| `packages/db/test/unit/helpers/truncate-all.test.ts` | 6 |
| `packages/db/test/unit/test-db-guard.test.ts` | 7 |

## `packages/domain`

### `packages/domain/src/`

Pure dialer rules: abandonment predicate, automatic outcomes for unanswered calls (`auto-disposition.ts`, OD2, OD3: `isAutoDispositionOutcome` and `autoDispositionRefusal`, whether a code may be one, read by the server's validator and stamp and by the console's editor and validation), break manager, the customer-history search box's number rule (`customer-search-number.ts`: the raw text and the picked country to one E.164 or a refusal with its message; the console's preview and the server's search both run it, and the agent app's Dart port runs the same table, `packages/contracts/fixtures/agent/customer-search-numbers.json`), the Do Not Call list search's digit floors (`dnc-search.ts`: `dncSearchShortfall`, when typed text is too short to search and the words that say so; the server refuses by it and the console's DNC page checks it before it sends), a roster value read as money, a date, a number, a phone number or a yes / no (`context-facts.ts`, BE-6 and AS19: `parseMoneyFact`, `parseDateFact`, `parseNumberFact`, `parsePhoneFact`, `parseYesNoFact`, `parseContextFact`, the one rule behind `AgencyFactTile.value`, Indian grouping and day-first dates, never month first with numbers, `null` whenever not certain), a roster row's hero fields (`context-hero.ts`: `heroColumnsFor`, the contact panel's rule, used by the customer-history summary: the campaign's configured hero columns (with AS19's `context_display.facts`, the customer's name (the name role's column, else the name guess's) then the facts' columns, at most the name and four facts, `heroCapFor`; else `hero`), else the name / amount / identifier / place guess, else the first four columns with a value in the import's order, never a hidden column; with `facts` the configured list is final, R1, R2, S2; also the agent's own-contacts list, `configuredHeroNames`), the readings every roster-column rule shares (`context-columns.ts`, AS19 S13: `fold`, `asRecord`, `hiddenSet`, `contextValueText`, `isBlankContextValue`, `rowKey`, `declaredColumnType`), the customer's name and the line under it (`customer-name.ts`, AS19 S1, S2: `NAME_GUESS_COLUMNS` and `PLACE_GUESS_COLUMNS` matched ignoring case, spaces, `_`, `-` and `.` (`squashColumnName`), never a column `types` reads as a phone number, `guessNameColumn`, `guessPlaceColumn`, `customerNameFrom` (the `name` role's value, else the guess, never a fact's column), `customerPlaceFrom` (the `place` role's value, else without `facts` the guess); the server's panel, `matchName` and My day's call-later name, the console and, through its Dart port, the app all read it), the one phone rule for a phone fact (`fact-phone.ts`, AS19 R6, S3(a): `formatFactPhone` `+91 98765 43210`, `maskFactPhone` `98••• ••210`, `•••` under 7 digits; the console's `factPhone`, the server's own-contacts masking), the one builder of a chosen card's tiles (`fact-tiles.ts`, AS19 S6: `chosenFactTiles`, `factTypeOf`, `factTileRoleOfKey`; the server's panel and the console's side views), More details (`more-details.ts`, AS20: `moreDetailTiles`, the row's other columns minus `hidden`, `more_hidden`, the name, the place and the chosen facts, in `order`, then the import's column order, then the row's order, an old card's amount-due and due-date columns typed money and date; `looksLikePhoneNumber`, a loose reading of a phone number inside a short value (`9876543210.0`, `Mob: …`, two in a cell, `00` and STD forms, full-width digits), and `moreDetailTypeOf`, a value that holds one typed `phone` unless `types` declares one of the six; the server's panel and the console's Settings; not ported to Dart), the card's chosen facts and their script keys (`fact-fields.ts`, AS19: `scriptPlaceholdersFor`, a campaign's allowed `{key}`s, the legacy six without `facts`; `factKeyFromColumn`, `defaultFactLabel` and `uniqueFactLabels`, a new fact's key and unique name (S9); `legacyFactFields`, Settings' pre-fill for a campaign without `facts`, in the old card's order (S9: the amount due, the due date, then the other heroes); `placeholdersIn`, `unknownPlaceholdersIn` and `scriptPieces` over `SCRIPT_BRACED_SOURCE`, the one reading of a script's braces, for the server's write and the console's editor and fill), keyset cursor, the inbound route schedule (`inbound-schedule.ts`, docs/inbound.md: `inboundScheduleState`, open / closed / unresolvable at an instant in the route's zone with weekly hours (overnight stretches belong to their opening day), holidays (local date ranges, closed all day, a stretch opening on one does not run) and DST on the wall clock; `nextInboundOpening`, the exact first open instant at or after one, across gaps and repeated hours, bounded at a year and a week; the clock and date parsers the route validator uses), Plivo's number rule (`plivo-number.ts`: `plivoNumberToE164`, the number sync's and the inbound webhooks' one rule, a withheld caller null), promise to pay (`promise-to-pay.ts`, PT1–PT7: a promised date's and amount's rules, `validatePromiseFields`, the customer's today and the day's bounds in their zone, `promiseState`; read by the server's three outcome paths and the console's pad; ported by hand to the agent app's `lib/core/station/promise_rules.dart`), the wall clock in a zone (`zone-clock.ts`: `isUsableTimezone`, `localParts`, `instantForLocalTime`, and the one table of legacy zone names, `LEGACY_ZONE_ALIASES` / `currentZoneName`, which the server and the console map by; the repo's one reader, also read by `apps/server/src/agency/calling-hours.ts`), rates, retry campaign bounds and summary, success disposition, timers (and `elapsedSeconds`, the one spelling of a seat-time / latency measurement; the station liveness numbers, per client kind: `stationHeartbeatGraceMs`, `MOBILE_STATION_*`).

Talking style coaching (`docs/talking-style.md`): `talking-style.ts`, a barrel over `talking-style/` (`@magick-agency/domain/talking-style`), importing only the contract, `agent-compare` (whose rules it extends, TS2) and the zone clock: `measure.ts` (`measureTalk`, the measured facets of one transcript), `standardise.ts` (the call-mix bands merged and `standardisedDifference`), `verdict.ts` (`styleVerdict`, `styleStanding`), `link.ts` (`styleLink`, `bandedRateDifference`, `styleTalkShareBand` and `styleTalkShareBandOf`, the band from two percentiles the server reads in SQL), `findings.ts` (`styleFindings`, `styleCoverageApart`, `styleEligibleConversations`, `styleFacetStatus`), `pointers.ts` (`stylePointers`, `styleShortfall`), `cap.ts` (`styleCapAllowance`); `rateDifferenceInterval` lives in `agent-compare/wilson.ts`. Tests: `packages/domain/test/unit/talking-style/` (`cap`, `findings`, `leaf`, `link`, `measure`, `pointers`, `verdict`; mutation-checked).

Compare agents (`docs/compare-agents.md`): `agent-compare.ts`, a barrel over `agent-compare/` (`@magick-agency/domain/agent-compare`): `wilson.ts` (`wilsonInterval`, the 95% Wilson score interval every rate carries), `percentiles.ts` (`cohortPercentiles`, `percentileCont`: `percentile_cont`, the roster benchmark's method; the server's roster calls it too), `metrics.ts` (`compareOutcomeCodes`, `resolveCompareMetric(s)`: refs against a campaign's current catalog; `isCountableRef`, the trend rule; `compareValue`, one agent's figure and why it is withheld; `compareCohortMetric`, the band and pooled figure), `lens.ts` (`compareStartingLens`, `compareLensDefaults`, `COMPARE_LENS_LAYOUT`), `findings.ts` (`compareFindings`: §6's rules, guards, caps and order).

Automation rules (`docs/integrations.md` §6–§7, MV20–MV39): `auto-disposition.ts`'s `outcomeSuppresses` (whether an outcome's catalogue entry suppresses, read as the automatic outcomes read it; the runs' safety check, MV51); `automation-rules.ts` (`ruleFires`, whether a rule fires for an event: on, its trigger the event's kind and naming its code or outcome, the call type its, every condition holding; `conditionHolds`, the six ops on the two call facts and a roster column; `factValue` and `renderRuleAction`, the action with every variable filled in from the closed list of sources, or why not (`variable_unavailable`, `rule_invalid`); `rulesWithMissingCodes`, the rules naming codes a catalog lacks, `no_disposition` never missing; read by the server's enqueue and save check and by `campaign-templates.ts`'s fill-in, MV35), tested by `test/unit/agency/automation-rules.test.ts`.

Campaign templates (`docs/campaign-templates.md` §5): `campaign-templates.ts` (`builtinTemplateSections`, the built-in settings from the contract's column-default constants; `resolveTemplateSections`, CT2's chain and CT5's limits with their notes; `sectionsFromCampaign`, `diffSections`, `sectionSourcesForCreate`, and `normaliseSection` / `sameTemplateValue`, the one comparison; `accountOnlyPartsIn`, `sectionKeysSet`; the rules the server reuses rather than restating them (D13): `withBuiltinFields`, a set section's absent field is its built-in value, `configOfSections`, the flat config of complete sections, and `followedBy`, only an account template follows an organisation template; `sectionOfPath`, the section a campaign field path belongs to, by which the server marks a refused field's section and the template editor reads it back), tested by `test/unit/agency/campaign-templates.test.ts`.

Predictive dialling (`docs/predictive.md` §4, §8; phase 1, nothing wired into dialling but `powerPacing`): `predictive/` (imported by path, `@magick-agency/domain/predictive/<module>`): `pacing-strategy.ts` (`PacingStrategy`, `powerPacing`, `loneCampaignDials`), `predictive-pacing.ts` (`PredictivePacing`, PR11), `brake.ts` (PD8, PD9: `adjustBrake`, `checkBrake`, `brakeRatio`, the defaults of §5, PR6–PR10), `seeded-random.ts` (mulberry32), `simulator.ts` (`simulate`, `compare`: power and predictive on the same figures, seeds and dial draws), `figures.ts` (`CampaignFigures`), `estimates.ts` (the live estimates' window, `estimateCampaign`, the residual of a busy agent's time, `buildCampaignFigures`, PR12), `histogram-figures.ts` (figures from bucketed histograms, PR13), `no-agent-action.ts` (the no-agent action kinds, what each needs, whether it is abandoned; PD2, PD7).

Files: `abandonment-predicate.ts`, `agent-compare.ts` (and `agent-compare/`), `auto-disposition.ts`, `avatar-url.ts` (`allowedAvatarUrl`, the profile pictures kept and shown: https on Google's photo hosts only; the server's write and the console's avatar, docs/security.md SEC68, SEC75), `csv-formula-guard.ts` (SEC66), `automation-rules.ts`, `break-manager.ts`, `campaign-templates.ts`, `context-columns.ts`, `context-facts.ts`, `context-hero.ts`, `customer-name.ts`, `customer-search-number.ts`, `dnc-search.ts`, `fact-fields.ts`, `fact-phone.ts`, `fact-tiles.ts`, `inbound-schedule.ts`, `index.ts`, `keyset-cursor.ts`, `more-details.ts`, `plivo-number.ts`, `promise-to-pay.ts`, `rates.ts`, `unreachable-retry.ts` (`ownUnreachableRule`: an unset `unreachable` retry row follows the campaign's own busy / no-answer rule, SO2; read by the server's retry engine and the console; tested by `test/unit/agency/unreachable-retry.test.ts`), `retry-campaign-bounds.ts`, `retry-summary.ts`, `success-disposition.ts`, `timers.ts`, `zone-clock.ts`

| Test file | Cases |
|---|---|
| `packages/domain/test/unit/agent-compare/findings.test.ts` (§6: the Priya example both ways, leave-one-out, thin agents in the pool, smallest gap, praise, neutral, times, breaks, the six-agent guard, too few calls, caps and order, the cap in all as the input's `max` when given; mutation-checked) | — |
| `packages/domain/test/unit/agent-compare/lens.test.ts` (each lens's metrics and trend; Collections on Promises whenever the catalog records promises, else the Success rule) | 8 |
| `packages/domain/test/unit/agent-compare/metrics.test.ts` (each `withheld` reason; `isCountableRef`; mutation-checked) | 29 |
| `packages/domain/test/unit/agent-compare/percentiles.test.ts` (against Postgres `percentile_cont` values) | 7 |
| `packages/domain/test/unit/agent-compare/wilson.test.ts` | 15 |
| `packages/domain/test/unit/agency/abandonment-breach.test.ts` (the guardrail's pause rule and its single-abandon floor, read by the console's Resume warning, AW1–AW2) | ~11 |
| `packages/domain/test/unit/agency/abandonment-grace.test.ts` (AG1–AG5: the default 3 s and the 1–5 s range, the allowed values, the SQL reading the attempt's `bridge_grace_ms`, the in-process twin judging by the grace in its facts) | 4 |
| `packages/domain/test/unit/agency/auto-disposition.test.ts` | 5 |
| `packages/domain/test/unit/agency/automation-rules.test.ts` (MV22–MV27: each trigger fires on its own event only, `no_disposition`, a campaign rule with a condition never, switched off, the call type, malformed rules; every op on each fact, a contact field's text, number and absence, its own keys only; every fact's value; rendering from every source, a variable with no value never sent blank; `rulesWithMissingCodes`; counted statically, the printed count in the PR) | ~22 |
| `packages/domain/test/unit/agency/campaign-templates.test.ts` (campaign templates §5: the built-in settings, CT2's chain with a section won whole, the account's limits (CT5, CT15) and their notes, agent overrides without contact assignment (CT20), the account-only automations and the rules the filled-in outcomes cannot fire left out with a note (MV34, MV35), `sectionsFromCampaign`, `diffSections`, `sectionSourcesForCreate`, the one comparison, `sectionOfPath`) | ~97 |
| `packages/domain/test/unit/agency/break-manager.test.ts` (with BE-12's `breakOverrun`: past the limit in whole seconds, never at or under it or under a second over, never without a limit; BE-13: the break menu drops an icon the contract does not list) | 34 |
| `packages/domain/test/unit/agency/context-facts.test.ts` (BE-6: money and dates, a table of real values each way; AS19: numbers, phone numbers and yes / no, and the types held equal to the contract's) | 169 |
| `packages/domain/test/unit/agency/context-hero.test.ts` (with AS19's `facts`: the name role then the facts' columns, `hero` not read, the old rule unchanged without them; with no name role the name guess's column (S1), from the row or else from `hero` (R1), never a fact's; the cap the name and four facts (R2); `facts: []` and no name is the guessed name alone (S2); a column merely like a name (`Customer ID`, `Client`) never the name) | 22 |
| `packages/domain/test/unit/agency/customer-search-number.test.ts` | 48 |
| `packages/domain/test/unit/agency/dnc-search.test.ts` | 7 |
| `packages/domain/test/unit/agency/fact-fields.test.ts` (AS19: the allowed keys with and without `facts`, the default key and name, unique names, the editor's pre-fill in the old card's order, the braces' reading and the script's pieces) | 30 |
| `packages/domain/test/unit/agency/fact-rules.test.ts` (AS19 S5: every case of `packages/contracts/fixtures/agent/fact-rules.json`, the table the Dart port also passes but for the editor's and AS20's tables: the phone rule in full and masked, `scriptPieces`, `scriptPlaceholdersFor`, the name and place guess and `customerNameFrom` / `customerPlaceFrom`, `configuredHeroNames` / `heroColumnsFor` with facts, the value parse per type, `chosenFactTiles`, `uniqueFactLabels`, `legacyFactFields`; the guess never picks a phone-typed column; AS20: `more_detail_tiles` and `looks_like_phone`, the latter with spreadsheet, labelled, doubled, `00`, STD and full-width numbers and a remark that stays text) | 219 |
| `packages/domain/test/unit/agency/more-details.test.ts` (AS20: the cap of `AGENCY_MORE_DETAILS_MAX` in order, only sent columns counted, a hand-edited `more_hidden` read leniently, a stored type that is not one of the six no declaration, an old card's role columns typed as on the card; mutation-checked with the shared cases) | 5 |
| `packages/domain/test/unit/agency/elapsed-seconds.test.ts` | 3 |
| `packages/domain/test/unit/agency/inbound-schedule.test.ts` | 62 |
| `packages/domain/test/unit/agency/keyset-cursor.test.ts` | 9 |
| `packages/domain/test/unit/agency/plivo-number.test.ts` | 29 |
| `packages/domain/test/unit/avatar-url.test.ts` (the four hosts kept, case ignored; http, look-alike hosts, userinfo, a port, other schemes and junk refused, SEC75) | 19 |
| `packages/domain/test/unit/agency/retry-campaign-bounds.test.ts` | 4 |
| `packages/domain/test/unit/agency/retry-summary.test.ts` | 19 |
| `packages/domain/test/unit/agency/station-liveness-timers.test.ts` | 3 |
| `packages/domain/test/unit/agency/zone-clock.test.ts` (and the legacy zone table: each a current name, ignoring case, with the same clock) | 22 |
| `packages/domain/test/unit/predictive/pacing-strategy.test.ts` (power against the old law, a seeded property over 5,000 cases that also proves its draws reach every edge; mutation-checked) | — |
| `packages/domain/test/unit/predictive/predictive-pacing.test.ts` | — |
| `packages/domain/test/unit/predictive/brake.test.ts` (each PD8 and PD9 rule) | — |
| `packages/domain/test/unit/predictive/brake-properties.test.ts` (seeded: never above the ceiling or below 1, 1:1 under the minimum agents, 1:1 after a breach, nothing enforced before 50; mutation-checked) | — |
| `packages/domain/test/unit/predictive/simulator.test.ts` (determinism per seed, power never abandons, a 1.0 ceiling gives power's talk, the gain on a busy scenario, a non-finite setting read as its default, the leaf imports; mutation-checked) | — |
| `packages/domain/test/unit/predictive/estimates.test.ts` (the settle, the residual and its fallback, wrap-up in the handle samples, the minimum samples, the figures builder; mutation-checked) | — |
| `packages/domain/test/unit/predictive/histogram-figures.test.ts` | — |
| `packages/domain/test/unit/predictive/no-agent-action.test.ts` (the kinds, `static_audio` needs a clip and is abandoned, a leaf; mutation-checked) | — |

## `packages/observability`

### `packages/observability/src/`

Logger, log context, PII masking (`crypto.ts`), the log-side URL scrubber (`url-scrub.ts`, import-free so the OTel span hook can use it), OTel meter and metric instruments, `@Traced` and `withSpan`, the pg pool's connect-callback context binding (`trace-context.ts`, a subpath import; its test is `apps/server/test/unit/utils/trace-context.test.ts`, since this package has no SDK), service name and version.

Files: `crypto.ts`, `index.ts`, `log-context.ts`, `logger.ts`, `meter.ts`, `metric-instruments.ts`, `service.ts`, `trace-context.ts`, `tracing.ts`, `url-scrub.ts`, `version.ts`

| Test file | Cases |
|---|---|
| `packages/observability/test/logger.test.ts` | 5 |
| `packages/observability/test/metric-instruments.test.ts` (the settable gauge: every label set observed; `retire` reports once and goes) | 3 |
| `packages/observability/test/metrics-agency.test.ts` (with the `agency_listen_*` labels and the active gauge; with the `agency_predictive_*` gauges: null absent, snapshot replaced, the TTL) | 15 |
| `packages/observability/test/metrics-platform.test.ts` (the push senders' instruments and `trackPushSend`) | 3 |
| `packages/observability/test/tracing.test.ts` | 2 |

### `packages/observability/src/metrics/`

Metric declarations per module area: `platform`, `agency`, `voice`, `analysis`, `shared`.

Files: `agency.ts`, `analysis.ts`, `platform.ts`, `shared.ts`, `voice.ts`

_No dedicated test files._

## `packages/web-ui`

UI pieces shared by the console and super-admin, consumed as TypeScript source (decision B2; the
`exports` map points at `src/`): each app imports a module by path, e.g.
`@magick-agency/web-ui/components/Modal`. React, react-dom, react-router-dom and lucide-react are
peer dependencies, so both apps keep one instance of each. Not built on its own: each app's Vite build
compiles these files and their CSS modules. Has its own no-parent-brand scan (B17), since the apps'
scans cover only their own `src/`.

### `packages/web-ui/src/`

The error-message helpers and request-id marker (`errors.ts`), the one reading of an API error body
for both clients (`apiErrorBody.ts`: `parseApiErrorBody`, field-level `details` / `issues` before a
generic `message`), date and number formatting (`format.ts`), customer-facing carrier aliases
and, beside them, the vendors' own names that only super-admin's `operatorCarrierName` reads
(`telephonyProviders.ts`), a bounded `allSettled`-style fan-out (`concurrency.ts`:
`mapWithConcurrency`), the headers every API request carries (`clientHeaders.ts`: the originator and
`X-Client: <originator>/<version>`, the server's log context), and the stylesheet both apps'
`main.tsx` import (`global.css`: the non-colour tokens (fonts, layout sizes, the transition), the
tricolour, base elements, `.toast-container`; no colour token since B29), and the palette system in
`theme/` (B29, `docs/theming.md`): the token contract (`tokens.ts`: every colour token by purpose,
grouped, the agent station's state tokens `--st-<state>`, `-ink`, `-soft`, `-deep` among them, AS1),
one file per palette (`palettes/classic.ts`, `palettes/newsprint.ts`, plain data) and the registry
(`palettes/index.ts`, `DEFAULT_PALETTE_ID`), the derived values (`derive.ts`: radius scale, accent
glow, `withAlpha`, `shade`), the emitter (`css.ts`: `paletteCss`, `applyPalette`, which both apps'
`main.tsx` call before the first render), exported as `@magick-agency/web-ui/theme`, and the
pre-paint tags both apps' vite configs inline into `index.html` (`prepaint.ts`:
`prepaintTags`, `@magick-agency/web-ui/theme/prepaint`). `testing/colourScan.ts`
(`@magick-agency/web-ui/testing/colourScan`, test code only) is the colour-literal and fixed-radius
scanner the three web guards share (`docs/theming.md` §3).

Files: `apiErrorBody.ts`, `clientHeaders.ts`, `concurrency.ts`, `errors.ts`, `format.ts`, `global.css`, `telephonyProviders.ts`, `theme/index.ts`, `theme/tokens.ts`, `theme/derive.ts`, `theme/css.ts`, `theme/prepaint.ts`, `theme/palettes/index.ts`, `theme/palettes/classic.ts`, `theme/palettes/newsprint.ts`, `testing/colourScan.ts`

| Test file | Cases |
|---|---|
| `packages/web-ui/test/apiErrorBody.test.ts` | 14 |
| `packages/web-ui/test/clientHeaders.test.ts` | 1 |
| `packages/web-ui/test/concurrency.test.ts` | 9 |
| `packages/web-ui/test/customerErasure.test.ts` (an erasure's result in words) | — |
| `packages/web-ui/test/errors.test.ts` | 21 |
| `packages/web-ui/test/format.test.ts` | 50 |
| `packages/web-ui/test/noColourLiterals.test.ts` (no colour literal or fixed corner of 4px or more outside the palettes, the allow-list exact both ways; the shared scanner's own cases) | 19 |
| `packages/web-ui/test/noParentBrand.test.ts` | 4 |
| `packages/web-ui/test/telephonyProviders.test.ts` | 12 |
| `packages/web-ui/test/theme/palettes.test.ts` (every token in every palette and theme; AS1's band rules for every palette, classic's flow shortfalls listed; the registry; Newsprint's shape, series and Live floor's colours; plain data loaded by Node) | 37 |
| `packages/web-ui/test/theme/css.test.ts` (the emitted CSS, the glow, `withAlpha`, `global.css`, `applyPalette`) | 26 |
| `packages/web-ui/test/theme/contrast.test.ts` (the WCAG pairs per palette, classic's shortfalls exact; Newsprint none) | 3 |
| `packages/web-ui/test/theme/prepaint.test.ts` (the inlined palette and the theme script) | 10 |

### `packages/web-ui/src/components/`

The 15 components both apps used as byte-identical copies, each with its CSS module, and `AppVersion`, the release version at the foot of every sidebar in both apps, and inline in the agent nav and the station header (B24).

Files: `AppVersion.module.css`, `AppVersion.tsx`, `Breadcrumbs.module.css`, `Breadcrumbs.tsx`, `ConfirmDialog.module.css`, `ConfirmDialog.tsx`, `DataTable.module.css`, `DataTable.tsx`, `EmptyState.module.css`, `EmptyState.tsx`, `ErasureDncChoice.module.css`, `ErasureDncChoice.tsx`, `ErrorAlert.module.css`, `ErrorAlert.tsx`, `ErrorText.module.css`, `ErrorText.tsx`, `HelpTooltip.module.css`, `HelpTooltip.tsx`, `LiveDot.module.css`, `LiveDot.tsx`, `LoadingSpinner.module.css`, `LoadingSpinner.tsx`, `Modal.module.css`, `Modal.tsx`, `PageHeader.module.css`, `PageHeader.tsx`, `Pagination.module.css`, `Pagination.tsx`, `PasswordInput.module.css`, `PasswordInput.tsx` (a password field with an eye button that shows or hides it, hidden each time it mounts; every sign-in, invite and set or reset password field in both apps), `RequestId.module.css`, `RequestId.tsx`, `StatusBadge.module.css`, `StatusBadge.tsx`, `Toast.module.css`, `Toast.tsx`

Agent station (BE-13): `TileIcon.tsx`, the tile pictures: one lucide icon and a plain name (`TILE_ICONS`, `TILE_ICON_LABELS`) for each key of the contract's `AGENCY_TILE_ICONS` (repeated as `TILE_ICON_KEYS`, since this package does not import the contracts; the console's `TileIconPicker.test.tsx` fails when the two lists differ), `isTileIconKey`, and `<TileIcon icon>` (decorative, nothing for an unknown key). Campaign Settings' picker draws from it; the console's station should too, so a supervisor picks the picture agents see.

| Test file | Cases |
|---|---|
| `packages/web-ui/test/components/AppVersion.test.tsx` | 4 |
| `packages/web-ui/test/components/ConfirmDialog.test.tsx` | 12 |
| `packages/web-ui/test/components/DataTable.test.tsx` | 27 |
| `packages/web-ui/test/components/ErasureDncChoice.test.tsx` (the line for each state, tied to the box; SEC113) | — |
| `packages/web-ui/test/components/ErrorAlert.test.tsx` | 4 |
| `packages/web-ui/test/components/ErrorText.test.tsx` | 4 |
| `packages/web-ui/test/components/LiveDot.test.tsx` | 7 |
| `packages/web-ui/test/components/Pagination.test.tsx` | 28 |
| `packages/web-ui/test/components/PasswordInput.test.tsx` | — |
| `packages/web-ui/test/components/StatusBadge.test.tsx` | 15 |
| `packages/web-ui/test/components/Toast.test.tsx` | 4 |
| `packages/web-ui/test/components/dataTableAlignCss.test.ts` | 5 |

### `packages/web-ui/src/contexts/`

`ToastProvider` / `useToast` (memoised context value). `showToast` takes an optional action (`{ label, onClick }`), one button under the message that runs and dismisses.

Files: `ToastContext.tsx`

| Test file | Cases |
|---|---|
| `packages/web-ui/test/contexts/ToastContext.test.tsx` | 4 |

### `packages/web-ui/src/hooks/`

`useAsyncResource(fetcher, { initialData, errorMessage, enabled })`: `{ data, loading, error, reload }` where
only the latest load may write state; `enabled: false` makes no request, resets `data` to `initialData` and reports `loading` false (nothing is loading; true again from the first render it is enabled). A caller whose disabled state means "waiting for the scope" says `loading || !enabled` itself (the console's team, account and phone-number hooks). The super-admin list hooks and the console's team, account and
phone-number hooks use it. `useDialogFocus({ open, dialogRef, onEscape?, initialFocusRef? })` is the one
focus-in / Tab-trap / Escape / restore-focus implementation (`Modal`, `ConfirmDialog` and the console's
dialog hooks call it; `trapTab` is its edge-wrap, used by the console's mobile drawer).

Files: `useAsyncResource.ts`, `useDialogFocus.ts`

| Test file | Cases |
|---|---|
| `packages/web-ui/test/hooks/useAsyncResource.test.ts` | 8 |
| `packages/web-ui/test/hooks/useDialogFocus.test.tsx` | 4 |

`packages/web-ui/test/setup.ts` registers the RTL cleanup (no `globals: true`).

## `apps/console`

### `apps/console/src/`

App shell: `App.tsx` (routes, including the soft phone's `/dialer/phone` (which reads `agency_softphone_enabled` itself, for finish mode), `/agency/calls` (All calls, behind no flag of its own), `/agency/softphone` (only a redirect to it with the Soft phone chip on), `/agency/softphone/calls/:callId` and `/settings/softphone`, the last two behind `agency_softphone_enabled`, `/agency/campaigns/:id/manual-calls`, which only redirects to the campaign's Call log with the Soft phone chip on (CL11), and `/agency/campaigns/:id/calls/inbound/:callId`, the inbound Call page (docs/call-log.md §4); their gates are pinned by `softphoneVisibility.test.tsx` under `components/`), `main.tsx` (imports `@magick-agency/web-ui/global.css`), `config.ts` (API base, endpoints, originator). `App.tsx` mounts `UrlScopeProvider` and `ScopedRouter` (whose basename is the URL's `/t/:tenantId/a/:accountId` prefix) in place of `BrowserRouter`, and puts every signed-in route under the `ScopeGate` layout route; the public pages stay outside it (decision B26).

Files: `App.tsx`, `config.ts`, `main.tsx`, `vite-env.d.ts`

_No dedicated test files._

### `apps/console/src/analytics/`

PostHog wiring for the console. `events.ts` (`EventCatalog`) includes the soft phone's events: `agency_softphone_call_placed`, `agency_softphone_call_refused`, `agency_softphone_override_confirmed`, `agency_softphone_outcome_saved`, `agency_softphone_hangup`, `agency_softphone_dnc_marked` and `agency_softphone_switch` (`start`, `return` or `cancel_queued`, from the station and `/dialer/phone`), and floor assist's (LF39 (c), the app sending the same names by the same rules): `agency_help_raised`, `agency_help_cancelled`, `agency_help_answered`, `agency_help_expired`, `agency_help_refused`, `agency_supervisor_message_shown` and the supervisor's `agency_supervisor_message_sent`; `/dialer/phone` is one of the full-viewport pages `productSurface.test.tsx` lists. `redact.ts` takes the invite token out of every capture and swaps a scoped URL's prefix for `/t/:tenant/a/:account` (`normaliseUrlScope`), so a page is one path in PostHog rather than one per tenant and account.

Files: `ProductSurface.tsx`, `events.ts`, `posthog.ts`, `redact.ts`, `useProductSurface.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/analytics/autocaptureOptOut.test.ts` (posthog-js still honours `ph-no-capture`; the surfaces that rely on it still carry it, live listening's table and bar among them) | 10 |
| `apps/console/src/__tests__/analytics/events.test.ts` (the catalogue's emitters, LF39's Need help and message events among them, closed unions only) | 11 |
| `apps/console/src/__tests__/analytics/posthog.test.ts` | 23 |
| `apps/console/src/__tests__/analytics/productSurface.test.tsx` | 11 |
| `apps/console/src/__tests__/analytics/redact.test.ts` (with the listener socket's token) | 25 |

### `apps/console/src/api/`

API client (`client.ts`, auth headers) and one module per API family: accounts, agency, activity, campaigns, insights, spine, stats, auth, analysis profiles, calls, DNC, CSV export, feature flags, invites, notifications, phone numbers, soft phone, tenants, users. `agencyInsights.ts` is the campaign Insights tab's seven reads (`GET …/campaigns/:id/insights/*`, docs/insights.md), one function per section, ranges as half-open `[from, to)` instants. `softphone.ts` is the soft phone's routes (docs/softphone.md §6), all under `/proxy/agency/softphone` except the switch and return on a campaign session: bootstrap, session open, place / update / hang up / outcome / DNC for a manual call, the keyset call list (`manualCallQuery`) and detail, the recording blob, and settings. Refusals come back as typed results (`SoftphoneResult`, `parseSoftphoneRefusal`: the DNC, calling-hours, contact-in-flight, session-on-campaign and call-pending shapes, a generic one for the rest of the code union, and an unknown one) rather than exceptions; `agencySpine.ts` exports `recordingRefusal` for its recording fetch. Contact assignment (behind `agency_contact_assignment_enabled`): `agencyAssignment.ts` is the supervisor's operations, progress and history and the agent's reads of their own contacts, `agencyMyContacts.ts` the agent's two acts on them (retry the ones not reached, call one now). `customerHistory.ts` is customer history's four routes (docs/customer-history.md §2): search, timeline, export (the CSV's file name read from a plain, quoted or RFC 5987 `Content-Disposition`) and `getCustomerSearchOptions`. `reports.ts` is the reports surface (docs/reports.md): runs (create, keyset list, get, the per-format download URL then `window.location.assign`, retry) and subscriptions (list, create, patch, delete, run now); `REPORT_ERROR_MESSAGES` / `reportErrorMessage` give every report refusal code and `feature_disabled` British-English words.

Files: `abandonClips.ts` (the account's abandon clips, docs/predictive.md PR16: `listAbandonClips`, `uploadAbandonClip` resolving to a result with the refusal in words, the size refused before sending, `fetchAbandonClipBlobUrl` for a preview), `accounts.ts`, `agency.ts`, `agencyActivity.ts`, `agencyAssignment.ts` (also the late-callbacks hand-off's preview and commit, `previewLateCallbacks` and `commitLateCallbacks`, LF7, LF30), `agencyCampaigns.ts`, `agencyCarriers.ts`, `agencyFloor.ts` (Live floor's floor and promises reads, `GET /proxy/agency/floor` and `GET /proxy/agency/promises/summary`, B28b), `agencyFloorAssist.ts` (the Live floor's Phase 3 calls: a supervisor's message, `POST /proxy/agency/sessions/:id/messages`, LF5, LF29; the account's callbacks list, `GET /proxy/agency/callbacks`, LF22, LF32), `agencyHome.ts` (Home's board, `GET /proxy/agency/home`, B28a), `agencyInsights.ts`, `agencyMyContacts.ts`, `agencySpine.ts`, `agencyStats.ts`, `auth.ts`, `authHeaders.ts`, `blobAudio.ts`, `call-analysis-profiles.ts`, `calls.ts`, `client.ts`, `customerHistory.ts`, `inboundRecordings.ts`, `dnc.ts`, `error-analytics.ts`, `errorFamily.ts` (a read family's refusal code, whether Try again can help, its words, and the one network message; `compare.ts`'s `compareErrors`, `teamPerformance.ts`'s `teamErrors` and `reports.ts`'s code reader), `exportCsv.ts`, `feature-flags.ts`, `invites.ts`, `listenHistory.ts`, `myCalls.ts` (`GET /proxy/agency/my-calls`, the agent's own calls of every type) (the account's Listening history and its CSV, docs/listening.md §12), `notifications.ts`, `phone-numbers.ts`, `reports.ts`, `softphone.ts`, `tenantAccessSignal.ts` (tenant access: the hold's signals from the header and a 423, docs/tenant-access.md §8.2), `tenants.ts`, `users.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/api/abandonClips.test.ts` (the list's path; the multipart body, name first; each refusal in the console's words, a bare 413 as too large, the size refused before sending; the preview's path and blob URL) | 11 |
| `apps/console/src/__tests__/api/accounts.test.ts` | 3 |
| `apps/console/src/__tests__/api/agency-account-header.test.ts` | 30 |
| `apps/console/src/__tests__/api/agency-notes.test.ts` | 17 |
| `apps/console/src/__tests__/api/agency-redial.test.ts` | 1 |
| `apps/console/src/__tests__/api/agencyActivity.test.ts` | 8 |
| `apps/console/src/__tests__/api/agencyAssignment.test.ts` | 6 |
| `apps/console/src/__tests__/api/agencyCampaignRetry.test.ts` | 8 |
| `apps/console/src/__tests__/api/agencyCampaignList.test.ts` | 7 |
| `apps/console/src/__tests__/api/agencyCustomerFileUpload.test.ts` (the customer upload's refusals in the server's words, with when to try again; nginx's HTML 413) | 5 |
| `apps/console/src/__tests__/api/agencyMyAssignments.test.ts` | 6 |
| `apps/console/src/__tests__/api/agencySpine.test.ts` | 11 |
| `apps/console/src/__tests__/api/agencyStats.test.ts` | 38 |
| `apps/console/src/__tests__/api/call-analysis-profiles.api.test.ts` | 5 |
| `apps/console/src/__tests__/api/error-analytics.test.ts` | 5 |
| `apps/console/src/__tests__/api/exportCsv.test.ts` | 3 |
| `apps/console/src/__tests__/api/invites.test.ts` | 21 |
| `apps/console/src/__tests__/api/originator-header.test.ts` | 7 |
| `apps/console/src/__tests__/api/reports.test.ts` | 13 |
| `apps/console/src/__tests__/api/softphone.test.ts` | 15 |
| `apps/console/src/__tests__/api/stationDevice.test.ts` | 5 |
| `apps/console/src/__tests__/api/tenants.test.ts` | 6 |

### `apps/console/src/brand/`

Brand pack loading and types (decision B17), and the brand's overrides of the palette (B29: the
pack names its `palette`; optional `colors` and `style` are written into `<style id="brand-accent">`
after the palette's, `brandCss`), and `prepaint.ts`, the vite plugin that inlines the brand's palette
and the theme script into `index.html` (`docs/theming.md` §6).

Files: `index.ts`, `load-brand.ts`, `prepaint.ts`, `types.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/brand/prepaintPlugin.test.ts` (the brand's palette inlined; the page opening in the theme `ThemeContext` will render) | 2 |
| `apps/console/src/brand/index.test.ts` | 19 |
| `apps/console/src/brand/load-brand.test.ts` | 40 |

### `apps/console/src/components/`

UI components: `agency/` (station, state rail, wrap-up timer, campaign tabs, health strip and the rest of the agent and supervisor UI), `audio/`, `auth/` (route guards), `calls/` (call detail), `common/` (the console's own shared widgets: logo, page description, filters, copyable fields, `NavSectionLabel` (the one look of a navigation group label, NV1: the Settings hub, the campaign bar, the search's groups; `__tests__/components/navSectionLabel.test.ts`), `TabBar.module.css` (the underlined tab the section bars and the campaign bar compose), `GlobalSearch` (⌘K and the top bar's field: pages, Settings, campaigns, campaign settings sections and a phone number, from `utils/consoleSearch.ts`); the widgets both apps use are in `packages/web-ui`), `layout/` (the one console shell, decision B28: `ConsoleLayout` with the mobile drawer, `ConsoleShell` (the layout behind `AgentLanding`, off on `/agency`), `ConsoleSidebar` (context block, work sections, Settings, version), `ConsoleTopBar` (breadcrumb, the search field that opens `GlobalSearch`, `ProfileMenu`), `AgencyArea` (the `/agency` route's element: the section tab bar, `SectionTabs`, and the no-account notice), and the tenant and account switchers), `routing/` (`ScopedRouter`, the router over `UrlScopeContext`'s history with the scope prefix as its basename; `ScopeGate`, the layout route that scopes an unscoped signed-in URL to the active account and refuses a link to a tenant or account the viewer cannot open). The soft phone's own components are in `softphone/` (next entry). Its additions here: the station offers **Dial a number myself** under ⋮ More and as Start of day's "I dial the number" (SP7, docs/softphone.md §4.2; the redesign, `docs/agent-station.md`), and a switch queued behind a call shows as "Dial a number myself after this call" with its ✕; `HoldToConfirmButton` has `reserveReasonLine` so the action bars keep one height with and without a call, and `buttonClassName` for the station's 68 px Hold to end call (AS3); `CallDetailView` / `CallDetailSections` take `source` and `analysisSource` labels (Agent, AI) for the soft-phone call detail; `AgentNav` adds the Soft phone entry second (`useSoftphoneAvailable`: the flag on and `agency.softphone.dial`), a `header` variant, a `lockedReason` that turns the other entries into text while a call is unsettled, and a `leaveHint` (each link's description: the soft phone stays open); the console's Campaigns section adds the Soft-phone calls tab (`agency.supervise`) and Settings the Soft phone entry (`agency.softphone.dial`), and `CampaignTabs` the Soft-phone calls tab, each behind `agency_softphone_enabled`; `RequireFlag` reports a route that flag turns away (`trackFeatureGateUnavailable`), as it does for the other two agency flags. `softphoneVisibility.test.tsx` pins the nav, the sidebar, the campaign tab and the route gates with the flag on and off. Contact assignment's, behind `agency_contact_assignment_enabled`: `AgencyAssignmentDialog` (one assignment operation, previewed, then committed with the preview's token), `CampaignAssignmentProgress` (each agent's progress through their contacts under the campaign's Agents panel, each count a link to the roster), `MyContactsPanel` (the agent's own contacts on the campaign, a modal panel opened from the station's ⋮ More → My customers, its numbers by the campaign's `phone_display`, AS9); `AgencyRetryDialog` gains keep assignments.

Files: `agency/AbandonmentMeter.module.css`, `agency/AbandonmentMeter.tsx` (the abandonment meter on its fixed 0–10% scale: the builder and settings drag its ceiling line, Insights draws it read-only), `agency/AgencyAssignmentDialog.module.css`, `agency/AgencyAssignmentDialog.tsx`, `agency/AgencyRetryDialog.module.css`, `agency/AgencyRetryDialog.tsx`, `agency/AgentAccountMenu.module.css`, `agency/AgentAccountMenu.tsx` (the agent's own menu on the work picker, the `/dialer/*` pages and the soft phone, which have no console top bar: who is signed in, the organisation and account, switching either, the light or dark screen, and Sign out; switching and Sign out wait while a soft-phone call would be cut off, the screen choice does not; not on the station, whose way out is Finish work), `agency/AgentAnalyticsSection.module.css`, `agency/AgentAnalyticsSection.tsx`, `agency/AgentCallerIdControl.module.css`, `agency/AgentCallerIdControl.tsx` (one staffed agent's dedicated caller ID on the Agents tab's staffing list: the number or "Shared rotation", the stale flag, the picker with numbers another agent holds disabled and named, set and clear, refusals in words; with the contact-assignment flag off, only an agent who holds a number, with only its release), `agency/AgentAttemptsPanel.module.css`, `agency/AgentAttemptsPanel.tsx` (one person's dial history: the supervisor's per-agent view alone; it was also My calls until P5 of the call log, and its `{ kind: 'me' }` subject and the read of `/my-attempts` are removed), `agency/MyCallsList.module.css`, `agency/CallTypeChips.module.css`, `agency/CallTypeChips.tsx` (the All · Dialler · Soft phone · Inbound · To follow up chips, shared by the campaign Call log, All calls and My calls), `agency/MissedFollowUpCell.tsx` (a missed inbound row's Outcome cell: Called back, its status, Call back and Mark handled, for the Call log and My calls), `agency/MyCallsList.tsx` (the agent's My calls as one list, docs/call-log.md §7: the chips with To follow up first, the campaign and date filters, a row per call of any type with the number as it arrived from the server, Call back and Mark handled on a missed call, the callbacks due), `agency/AgentBucketChart.module.css`, `agency/AgentBucketChart.tsx`, `agency/AgentFloor.module.css`, `agency/AgentFloor.tsx`, `agency/AgentFloorDrawer.module.css`, `agency/AgentFloorDrawer.tsx`, `agency/AgentLanding.tsx`, `agency/AgentNav.module.css`, `agency/AgentNav.tsx`, `agency/AgentPerformancePanel.module.css`, `agency/AgentPerformancePanel.tsx`, `agency/AgentStation.module.css`, `agency/AgentSurfaceShell.module.css`, `agency/AgentSurfaceShell.tsx`, `agency/AttemptDispositionCell.module.css`, `agency/AttemptDispositionCell.tsx` (one attempt's outcome cell on the attempt lists: system code, write-up or placeholder, "on behalf", then the automatic outcome, secondary under a write-up), `agency/AutoDisposition.module.css`, `agency/AutoDisposition.tsx` (an attempt's automatic outcome for an unanswered call, OD1–OD8: a dashed pill tagged "(automatic)", secondary under a write-up), `agency/BestHours.tsx`, `agency/BestHoursMatrix.module.css`, `agency/BestHoursMatrix.tsx`, `agency/CampaignAgentAssignments.module.css`, `agency/CampaignAgentAssignments.tsx`, `agency/CampaignAssignmentProgress.module.css`, `agency/CampaignAssignmentProgress.tsx`, `agency/CampaignCarrierField.module.css`, `agency/CampaignCarrierField.tsx`, `agency/CampaignContribution.tsx`, `agency/CampaignHealthStrip.module.css`, `agency/CampaignHealthStrip.tsx`, `agency/CampaignHistoryLink.module.css`, `agency/CampaignHistoryLink.tsx` (the campaign header's History button, the activity trail, IN14), `agency/CampaignLineageStrip.module.css`, `agency/CampaignLineageStrip.tsx`, `agency/CampaignPerformance.module.css`, `agency/CampaignPerformance.tsx`, `agency/CampaignTabs.module.css`, `agency/CampaignTabs.tsx`, `agency/CompareTray.tsx`, `agency/ContributionTable.tsx`, `agency/CueSettings.module.css`, `agency/CueSettings.tsx`, `agency/DialerUnavailable.module.css`, `agency/DialerUnavailable.tsx`, `agency/FilterChip.tsx`, `agency/FiltersCard.tsx`, `agency/GoogleMark.tsx`, `agency/HoldToConfirmButton.module.css`, `agency/HoldToConfirmButton.tsx`, `agency/MultiSelectFilter.tsx`, `agency/MyContactsPanel.module.css`, `agency/MyContactsPanel.tsx`, `agency/NotesField.module.css`, `agency/NotesField.tsx`, `agency/RosterTable.module.css`, `agency/RosterTable.tsx`, `agency/RosterToolbar.tsx`, `agency/UnsavedChangesBar.module.css`, `agency/UnsavedChangesBar.tsx` (a form's Save in a bar stuck to the bottom of the view while anything is unsaved: count, Discard, Save changes; the campaign Settings page, across its four tabs; and `LeaveUnsavedDialog`, the "Leave without saving?" question, on Settings and New campaign), `agency/SpineListLayout.module.css`, `agency/StateRail.module.css`, `agency/SupervisorMessages.module.css`, `agency/SupervisorMessages.tsx` (floor assist's polite live region, LF25; the messages themselves are the station's banner), `agency/CueFlashBand.tsx` (the cue's visual channel in the band), `agency/StationEscape.tsx` (the soft phone page's way off, and `stationEscapePath`), `agency/station/Station.module.css` (the redesigned station's one stylesheet: the frame, the band per `[data-tone]`, cards, picture tiles, chips, dialogs, the 1060 px and 720 px steps, reduced motion), `agency/station/SideCall.tsx` (what the station's side views share with 04 and 05: End call held, Mute, Save faded until it can save, the time left before an unsaved call closes, Call is recorded; `SideFrameProps`, what the page hands a side view), `agency/station/SideView.module.css` (the side views' extra look: About this call, the number box and keypad, the choices, My recent calls, the ringing warning), `agency/station/StationClocks.tsx` (the station's counting leaves: time since an anchor, 09's next try, 10's kept call, 05's time-left ring), `agency/station/StationCustomer.tsx` (the customer card, 04c's Last calls, the note with Speak a note; AS19's chosen card: four across, the highlight first and two wide, a last row that is not full stretched, "—" for no value (its screen-reader text "<name>: not given", S11), `FitValue` shrinking a figure to 65 % before the ellipsis and measuring again on fonts and highlight (R11, S11), the hover card on hover or keyboard focus with the fact's name, full value and "From column: X", Escape from anywhere, kept inside the card's column), `agency/station/StationFrame.tsx` (top bar, band, banners after the controls in the DOM, body, footer; Need help; ⋮ More; `TimedBanner`, 02b's banner that goes after 6 s on one timer), `agency/station/StationJoinScreens.tsx` (the join refusals in the station's frame: work did not open, open on another list with its switch, the soft phone holds the session), `agency/station/StationScreens.tsx` (01's checks and work choice, 02's waiting card, My day and call-later list (rendered again only when a minute changes it, `nextCallLaterChange`), 07/08's break card, What to do, 09/12's cards, Which break?, Don't call again, the station dialog), `agency/station/StationScript.tsx` ("First, say this" on 03, "What to say" on 04 with N of M done and a speaker per line; a key with no value, on a chosen campaign, as "<label> not given" in the muted style, AS19 R5), `agency/station/SupervisorBanner.tsx` (the station's and the soft phone page's message, refusal and Need help notice banner, LF39), `agency/station/WhatHappened.tsx` (05: the outcome tiles by spec §6.2, read aloud, pay date and amount, Call when?, the `C` handle), `agency/station/stationIcons.tsx`, `agency/join/AddressMismatch.tsx`, `agency/join/AgencyJoin.module.css`, `agency/join/CredentialForm.tsx`, `agency/join/GuardedLink.tsx`, `agency/join/InviteJoinScreen.tsx`, `agency/join/JoinCardHeader.tsx`, `agency/join/Unavailable.tsx`, `agency/join/Unreachable.tsx`, `agency/join/joinDoor.ts`, `agency/join/joinPending.ts`, `agency/join/useInviteClaim.ts`, `agency/useAgentAnalyticsNav.ts`, `agency/useChartWidth.ts`, `audio/AudioWaveform.module.css`, `audio/AudioWaveform.tsx`, `auth/HomeRedirect.tsx`, `auth/RequireAuth.tsx`, `auth/RequireCapability.tsx`, `auth/RequireFlag.tsx`, `calls/CallDetailSections.tsx`, `calls/CallDetailView.tsx`, `common/AccountUnavailable.tsx`, `common/CapabilityUnavailable.tsx`, `common/ComingSoon.module.css`, `common/ComingSoon.tsx` (the one "Coming soon" mark: a badge, and a real disabled button described as coming soon, LF1), `common/CopyableField.module.css`, `common/CopyableField.tsx`, `common/DateRangeFilter.module.css`, `common/DateRangeFilter.tsx`, `common/FieldError.tsx`, `common/GlobalSearch.module.css`, `common/GlobalSearch.tsx`, `common/Kpi.module.css`, `common/Kpi.tsx` (one figure: Insights' panels and Home's Today so far), `common/Logo.tsx`, `common/PageDescription.module.css`, `common/PageDescription.tsx`, `common/PhoneFilterInput.module.css`, `common/PhoneFilterInput.tsx`, `common/SettingsEntryLink.module.css`, `common/SettingsEntryLink.tsx` (a work page's link to the Settings entry that shapes it, shown only to a reader who passes that entry's gate), `common/TabBar.module.css` (the underlined tab bar a section's tabs compose), `common/TruncatedId.module.css`, `common/TruncatedId.tsx`, `common/UserAvatar.module.css`, `common/UserAvatar.tsx` (the signed-in person's avatar: profile menu, station, Settings > Profile), `common/index.ts`, `layout/AccountSwitcher.tsx`, `layout/ContextSwitcher.module.css` (the tenant and account switchers' one stylesheet), `layout/AgencyArea.tsx`, `layout/ConsoleLayout.module.css`, `layout/ConsoleLayout.tsx`, `layout/ConsoleShell.tsx`, `layout/ConsoleSidebar.module.css`, `layout/ConsoleSidebar.tsx`, `layout/ConsoleTopBar.module.css`, `layout/ConsoleTopBar.tsx`, `layout/PageCrumbs.tsx` (a page naming itself in the top bar's breadcrumb, such as a campaign's name), `layout/ProfileMenu.module.css`, `layout/ProfileMenu.tsx`, `layout/SectionTabs.module.css`, `layout/SectionTabs.tsx`, `layout/SwitcherDropdown.module.css`, `layout/SwitcherDropdown.tsx`, `layout/TenantAccessBanner.tsx` (tenant access: the hold's banner, docs/tenant-access.md §8.2), `layout/TenantSwitcher.tsx`, `routing/ScopeGate.tsx`, `routing/ScopedRouter.tsx`

Agent station redesign, supervisor side (`docs/agent-station.md`): `layout/SupervisorAlerts.tsx` and `.module.css` (AS16: the account's open alerts on every page of the shell, rendered by `ConsoleLayout` between the top bar and the page, only for a reader `HOME_GATE` lets through; a banner of plain words ("Ravi needs help", "Ravi’s break is over by 6 min", "Ravi is disconnected for 2 min"), three listed and the rest counted, each a link to Live floor; the help chime once per new alert on the page, in the one set of heard alerts it shares with Live floor's chime, muted from the banner for this browser; on Live floor no banner, whose Needs you now has a row for each kind; its own polls re-render it alone), `agency/TileIconPicker.tsx` and `.module.css` (BE-13: an outcome's or a break reason's tile picture in campaign Settings, a button opening a radio grid of every picture in web-ui's `TileIcon` map and No picture; arrow keys, Escape and a click outside close it).

Campaign setup's presentation pieces (CS, `docs/campaign-setup.md` §2), with no campaign knowledge: `campaign-setup/` (`StepCards.tsx`, `SetupCard.tsx`, `AdvancedFold.tsx`, `ChoiceCardGroup.tsx`, `PillGroup.tsx`, `SentenceSelect.tsx`, `SwitchRow.tsx`, `StatusChip.tsx`, each with its `.module.css`, and `index.ts`). Tests: `__tests__/components/campaign-setup/`.

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/components/AccountSwitcher.test.tsx` | 7 |
| `apps/console/src/__tests__/components/AgencyArea.test.tsx` | 6 |
| `apps/console/src/__tests__/components/AgencyRetryDialog.keepAssignments.test.tsx` | 3 |
| `apps/console/src/__tests__/components/AgencyRetryDialog.test.tsx` | 31 |
| `apps/console/src/__tests__/components/AgentAccountMenu.test.tsx` | 8 |
| `apps/console/src/__tests__/components/AgentAnalyticsSection.test.tsx` | 89 |
| `apps/console/src/__tests__/components/AgentAttemptsPanel.test.tsx` (the attempts panel: the rows a call list cannot show, the three absences, keyset paging, the filters and the outcome-code filter) | 40 |
| `apps/console/src/__tests__/components/AgentBucketChart.test.tsx` | 15 |
| `apps/console/src/__tests__/components/AgentFloor.test.tsx` | 47 |
| `apps/console/src/__tests__/components/AgentCallerIdControl.test.tsx` | 27 |
| `apps/console/src/__tests__/components/AgentLanding.test.tsx` | 16 |
| `apps/console/src/__tests__/components/AgentPerformancePanel.test.tsx` | 14 |
| `apps/console/src/__tests__/components/AudioWaveform.test.tsx` | 9 |
| `apps/console/src/__tests__/components/BestHours.test.tsx` | 22 |
| `apps/console/src/__tests__/components/BestHoursMatrix.test.tsx` | 17 |
| `apps/console/src/__tests__/components/CallDetailSections.analysis.test.tsx` | 16 |
| `apps/console/src/__tests__/components/CallDetailView.test.tsx` (SEC80: an absolute recording URL never played or followed) | 23 |
| `apps/console/src/__tests__/components/CallFieldsForm.test.tsx` | 4 |
| `apps/console/src/__tests__/components/CallerIdPicker.test.tsx` | ~7 |
| `apps/console/src/__tests__/components/CampaignAssignmentProgress.test.tsx` | 5 |
| `apps/console/src/__tests__/components/AbandonmentCeiling.test.tsx` | 27 |
| `apps/console/src/__tests__/components/CampaignBehaviourSection.test.tsx` (and live findings, quiet, under the server's announced answer) | 17 |
| `apps/console/src/__tests__/components/CampaignContribution.test.tsx` | 42 |
| `apps/console/src/__tests__/components/CampaignHealthStrip.test.tsx` | 8 |
| `apps/console/src/__tests__/components/CampaignPerformance.test.tsx` | 26 |
| `apps/console/src/__tests__/components/ComingSoon.test.tsx` (the one Coming soon control: focusable and inert, a press that stops at it, Escape on hover and focus) | 6 |
| `apps/console/src/__tests__/components/CompareTray.test.tsx` | 21 |
| `apps/console/src/__tests__/components/ComposerSection.test.tsx` | 6 |
| `apps/console/src/__tests__/components/ConsoleLayout.mobileDrawer.test.tsx` | 10 |
| `apps/console/src/__tests__/components/ConsoleLayout.listen.test.tsx` (the shell's listen as wired: the bar under `<main>`, the listen across pages, ended with the socket and the audio context closed by an account switch and by leaving the shell) | 3 |
| `apps/console/src/__tests__/components/ConsoleShell.test.tsx` | 7 |
| `apps/console/src/__tests__/components/ConsoleSidebar.test.tsx` | 27 |
| `apps/console/src/__tests__/components/ContributionTable.test.tsx` | 18 |
| `apps/console/src/__tests__/components/CustomerFactsEditor.test.tsx` (BE-6: a role or type stored in another case is the list's column, one type key per column, an id of its own for each column's select and error, no "still reading" for a reader who cannot edit; AS19: the name and the line under it by the domain's guess, never a fact's column or a phone-typed one (S1, S2, S3(e)); adding facts from the latest upload only, a phone sample only as agents see it (R12), loading, failed and no upload told apart, a legacy card only once its columns are read, unique default names (S9), at most 4; each fact's name counter and errors, its kept key, one highlight first, moving by keys, buttons and drag, a missing column, "Put it back" with focus and its reason when disabled, one money fact for Full and Half) | 25 |
| `apps/console/src/__tests__/components/CustomerFactsEditorMoreDetails.test.tsx` (AS20, Settings: the latest upload's other columns, ticked off into `more_hidden`, Show all and Hide all, the sample as agents see it, the phone note and Text taking it back, "How each column is read" showing a More details column as More details does and keeping a Text chosen there, the note from any sample row with its select described by it, a fact leaving the list, reading and empty states, the server's refusal, read-only (with no columns read: what is turned off)) | 10 |
| `apps/console/src/__tests__/components/ScriptEditor.test.tsx` (AS19: keys tinted and unknown words underlined, the tint layer bounded and re-synced (S9); the `{` list by arrows, Enter, Tab, Esc and the pointer, filtered by key or name, its listbox aria and live state, never a combobox (S9); chips at the caret; an unknown key's fixes (add the column as a fact from the latest upload, the full-card sentence, put a removed fact back, another key, take it out); "As the agent reads it" formatted as the card, "<name> not given", a legacy campaign's empty value left out (R5)) | 17 |
| `apps/console/src/__tests__/components/StationCustomerCard.test.tsx` (AS19: the chosen card's tiles, highlight first and wide, the hover card on hover and focus, Escape from anywhere, the one phone rule on the tile, the card and the aria text, the fitted value measured again on fonts and highlight) | 34 |
| `apps/console/src/__tests__/components/StationMoreDetails.test.tsx` (AS20: the card's More details, the server's order minus the drawn tiles, a phone masked, a legacy card's tiles past its three kept; closed at first, a step per downward gesture while its end is in sight, one per gesture and one per pause (a trackpad burst one step), Page Down, the arrow and the space bar but not in a field, on a button or with Shift, nothing from a zoom, a field, a dialog or an inner box that still scrolls, a finger one step per touch, the end under a stuck footer not in sight, the listeners removed, Show all and Hide, Hide holding until Show all, a long list's stagger capped, plain text, the same call kept open (a changed value too) and another closed; mutation-checked) | 22 |
| `apps/console/src/__tests__/components/DialerUnavailable.test.tsx` | 3 |
| `apps/console/src/__tests__/components/DispositionOverrideGroup.test.tsx` | 4 |
| `apps/console/src/__tests__/components/OutcomeDispositionMap.test.tsx` | 13 |
| `apps/console/src/__tests__/components/PromiseToPay.test.tsx` (What happened?'s pay date row, Full and Half with no ₹, its date bounds, the refusal copy) | 11 |
| `apps/console/src/__tests__/components/GlobalSearchAccounts.test.tsx` | 7 |
| `apps/console/src/__tests__/components/GlobalSearchDnc.test.tsx` | 4 |
| `apps/console/src/__tests__/components/GovernanceGating.test.tsx` | 6 |
| `apps/console/src/__tests__/components/HoldToConfirmButton.test.tsx` | 44 |
| `apps/console/src/__tests__/components/HomeRedirect.test.tsx` | 8 |
| `apps/console/src/__tests__/components/InsightsHeadline.test.tsx` | ~26 |
| `apps/console/src/__tests__/components/InsightsSections.test.tsx` | 72 |
| `apps/console/src/__tests__/components/MyContactsPanel.test.tsx` (with §12's See calls: the new-tab link by id, its name and its visible note) | 35 |
| `apps/console/src/__tests__/components/NotesField.test.tsx` | 22 |
| `apps/console/src/__tests__/components/PageDescription.test.tsx` | 3 |
| `apps/console/src/__tests__/components/PhoneFilterInput.test.tsx` | 8 |
| `apps/console/src/__tests__/components/ProfileMenu.test.tsx` | 13 |
| `apps/console/src/__tests__/components/RequireAuth.returnPath.test.tsx` | 6 |
| `apps/console/src/__tests__/components/RequireCapability.settings.test.tsx` | 4 |
| `apps/console/src/__tests__/components/RequireFlag.test.tsx` | 11 |
| `apps/console/src/__tests__/components/RosterTable.test.tsx` | 49 |
| `apps/console/src/__tests__/components/SupervisorAlerts.test.tsx` (AS16: read at once and every 5 s for a supervisor with the dialer on, never for an agent or with the dialer off, paused while hidden, one read in flight, a 403 stopping it quietly; the banner's words and links, three and a count, gone when the alerts clear or reads have failed two periods, not on Live floor; the chime once per new id and never for the first read's, muted from the banner, on Live floor every kind it hears first and nothing new on leaving; one chime for the page with Live floor's (a request heard by either never chimed by the other, one raised just before Live floor opens chimed once, nothing open at the page's first read chimed); a toggle in one `useHelpChime` moving every one, and a chime mounted later agreeing where storage is blocked) | 18 |
| `apps/console/src/__tests__/components/SwitcherDropdown.test.tsx` | 12 |
| `apps/console/src/__tests__/components/TenantSwitcher.test.tsx` | 7 |
| `apps/console/src/__tests__/components/TileIconPicker.test.tsx` (BE-13: web-ui's map has exactly the contract's keys, each with a name; nothing drawn for an unknown key; the picker's options, current one checked and focused, a stray value as No picture, a pick and No picture, arrows, Escape and a click outside) | 8 |
| `apps/console/src/__tests__/components/agentSurfacesVersion.test.tsx` | 2 |
| `apps/console/src/__tests__/components/joinDoor.test.ts` | 12 |
| `apps/console/src/__tests__/components/layoutOverflowClipCss.test.ts` | 2 |
| `apps/console/src/__tests__/components/softphoneVisibility.test.tsx` | 14 |
| `apps/console/src/__tests__/components/switcherDropdownScrollCss.test.ts` | 4 |
| `apps/console/src/components/common/DateRangeFilter.test.tsx` | 25 |
| `apps/console/src/components/common/DateRangeFilter.timezone.test.tsx` | 1 |
| `apps/console/src/components/common/Logo.test.tsx` | 5 |
| `apps/console/src/__tests__/routing/appAllCallsRoute.test.tsx` (App's own `<Routes>`, the frame around it stood in for: `/agency/calls` opens All calls, and `/agency/softphone` lands on it with the Soft phone chip on and its query kept) | 2 |
| `apps/console/src/__tests__/routing/appRouteTable.test.ts` (the route table read from `App.tsx` with `routing/appRoutes.ts`, which `utils/navRouteGates.test.ts` also reads) | 14 |
| `apps/console/src/__tests__/routing/scopedRouting.test.tsx` | 37 |

Retrying a call's summary (docs/call-log.md §11, CL53–CL60): `agency/callLog/FailedSummariesNotice.tsx` (above the Call log and All calls: the count of summaries that could not be created, Try them again after a confirmation; only at `agency.supervise`, with the `agency_call_analysis` flag and `agency.analytics` on and something to retry; the count is read with web-ui's `useAsyncResource`, so one read for a campaign the page has left is dropped, and so are a retry's toast and an open confirmation once the page has moved on) with its `.module.css`; the client `api/analysisRetry.ts` (`retryCallAnalysis`, `getAnalysisFailures`, `retryFailedAnalyses`, each refusal's sentence); the attempt, inbound and soft-phone call pages pass `onRetryAnalysis` from `hooks/useRetryCallAnalysis.ts`, which gives it at `agency.supervise` only. The activity trail's words for the two audit actions are `utils/agencyActivityCopy.ts`'s. Tests: `__tests__/components/FailedSummariesNotice.test.tsx`, `__tests__/api/analysisRetry.test.ts` (the paths, every refusal's sentence through the real `apiFetch`), cases in `__tests__/utils/agencyActivityCopy.test.ts`, `__tests__/pages/AgencyAttemptCallPage.test.tsx`, `AgencyInboundCallPage.test.tsx`, `SoftphoneSupervisor.test.tsx`, `AgencyCampaignAttemptsPage.test.tsx` and `AllCallsPage.test.tsx`.

Export with fields on the campaign Call log (docs/call-log.md §10, CL43–CL52): `agency/callLog/ExportSplitButton.tsx` (Export CSV with the arrow's menu, "More export options"), `agency/callLog/ExportFieldsDialog.tsx` (the field list for the list's own query, the groups with Select all, the column preview, the ceiling note, Remember), each with its `.module.css`; the pure rules in `utils/agency/callExportFields.ts` (the one query builder the field list and the download share, a name from a key, a type in words, the display order the file follows, the remembered fields offered and what a Download stores, the unoffered ones kept, the ceiling note) and the remembered choice in `utils/agency/callExportFieldsStore.ts` (browser storage under user, tenant, account and campaign, every access guarded); the client `getCallExportFields` in `api/agencySpine.ts`. Tests: `__tests__/utils/callExportFields.test.ts`, `__tests__/components/ExportFieldsDialog.test.tsx` (fixture `__tests__/helpers/callExportFields.ts`), `__tests__/components/ExportSplitButton.test.tsx`, and cases in `__tests__/pages/AgencyCampaignAttemptsPage.test.tsx` and `AllCallsPage.test.tsx`.

### `apps/console/src/components/softphone/`

The soft phone's screen (docs/softphone.md §7), in the station's look (AS1, AS3). `SoftphoneScreen` (`StationSoftphone.tsx`) is the one screen both hosts mount on the same `useSoftphone` state and keys (`useSoftphoneShortcuts`), inside the station's frame and band; the host gives the top bar, the banners, the note on where customers who call us go, and its way out (bottom right while nothing is dialled, its reason bottom left while a call holds it). `StationSoftphone` is the campaign station's host (`break/soft_phone`, Back to my calls); `/dialer/phone` (`SoftphonePage`) is the other (the agent nav and Close soft phone). Dial a number is the number box, a big keypad and Call (faded with the reason, in the station's words, until it can dial), Save this call to and Call from (with `callFromHint`, DN4), the call details and My recent calls (each back into the box), with how the last call ended in a banner; Calling is the outbound customer card (the number dialled, and the roster contact's name and facts when it is on the work's list), the SP3 warning while ringing, Mute ring and End call held; On call adds Last calls, the note and the call details; What happened? is the station's `WhatHappened` tiles and follow-ups with Save bottom right and Don't call again asked first (`StopCallingDialog`). `OverrideDialog` is "Call anyway" for a number not to be called (SP1) or a closed calling window (SP2): what matched, and a 10–500 character note. `SoftphoneHeader.tsx` holds what the hosts say about leaving the soft phone and whether a call is recorded (`recordingDisclosed`). `CallFieldsForm` renders the account's call fields by declared type, required markers tied to the input. `useSoftphoneShortcuts` is the window keyboard: in Ready digits type and Enter calls; on a call `1`–`9` pick an outcome, `M`, `N`, `C`, `D` (Don't call again's question), `Ctrl`/`⌘`+`Enter`, and `E` twice to end the call; keys in a field or a focused `<select>` are ignored. The soft-phone calls lists that lived here (`SoftphoneCallsList`) are gone: the account's is All calls and the agent's is My calls (docs/call-log.md §7).

Files: `CallFieldsForm.tsx`, `OverrideDialog.tsx`, `SoftphoneHeader.tsx`, `SoftphoneView.module.css` (the call fields' and the override dialog's styles), `StationSoftphone.tsx`, `useSoftphoneShortcuts.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/components/SoftphoneScreen.test.tsx` (Ready and its keys, paste, Call from and its hint, refusals and overrides in the station's words, the call from `manual_call` frames, how the last call ended, one main button, Don't call again asked first, the time left, finish mode, keys on a focused select, the ringback, mute and reconnect; AS19 S3(b): a phone fact masked or whole by the call's campaign's own `phone_display`, the dialled number as typed; a Call back's dial names the missed call once and only while the pad holds its number) | 64 |

`SoftphoneScreen.test.tsx` drives the screen through `useSoftphone` (the harness, ringback, audio and clock stubs in `__tests__/helpers/softphoneHarness.tsx`; fixtures in `__tests__/helpers/softphone.ts`): Ready, refusals and overrides, the call from `manual_call` frames, the outcome window, finish mode, keys on a focused select, the ringback, mute and reconnect. `SoftphoneCallsList` is tested through `SoftphoneSupervisor.test.tsx` and `AgentAttemptsPage.softphone.test.tsx` (`pages/`); `StationSoftphone` through `AgentConsolePage.softphone.test.tsx` (the page with the station socket).

### `apps/console/src/components/listen/` (live call listening)

Live calls and the listening bar (`docs/listening.md` §9, "As built"). `LiveCallsTable` is the table on both Live calls pages (`pages/agency/live/LiveCallsPage.tsx` at `/agency/live`, `pages/agency/AgencyCampaignLiveCallsPage.tsx` at `/agency/campaigns/:id/calls/live`, the Calls tab's Live view beside `components/agency/CallsViews.tsx`'s "Summary | Live"): every column, sort, filters, row states, the number's Show/Hide, amber past twice each row's own AHT (`aht_seconds`), each row's "Open call" to the call's own page (`liveCallPagePath`, from `correlation_id`; none for an inbound call), read by `hooks/listen/useLiveCalls.ts` every 5 s while visible (overlapping reads land only in the order asked); the table and the bar are `ph-no-capture` (CH6). `ListenProvider` (mounted by `ConsoleLayout`, keyed by the account) owns the shell's one listen, the first-use confirmation, the refused grant's toast (a full call counted from its row), the refusal of a browser that cannot play sound, ending a listen with its reason when the flag or the permission goes here, and releasing the audio when a listen ends; `ListenBar` is docked under the shell's content and moves focus to itself on Listen and back to the row's Listen when it goes; `ListenedToBy` is "Listened to by" on the dialler and soft-phone call pages, a supervisor's reconnects merged into one listen (`utils/listen/listenVisits.ts`, `mergeListenVisits`: the history's 30 s rule, pure). The account's Listening history is `pages/agency/live/ListenHistoryPage.tsx` (`/agency/listening-history`: the columns, the filters, keyset paging, the CSV with its truncation, a 403 final and any other failure's Try again, `ph-no-capture`; `agency.supervise` alone, not behind the listening flag, LS19 as amended 2026-11-17) over `api/listenHistory.ts` and the pure rules in `utils/listen/listenHistory.ts`; Settings → Live call listening is `pages/settings/ListeningSettingsPage.tsx` (read-only, the two client flags, `LIVE_LISTEN_UNRECORDED_FLAG`); a campaign History's listen rows are worded in `utils/agencyActivityCopy.ts` and merged by `utils/listen/listenActivityRows.ts` (`mergeListenActivityRows`). The session is `utils/listen/listenSessionReducer.ts` (every state, pure) driven by `utils/listen/listenSessionController.ts` (grant, socket, ping, stop, reconnect within 15 s) through `hooks/listen/useListenSession.ts`; the wire is `utils/listen/listenFrames.ts`; the audio `utils/listen/listenPlayback.ts` (`ListenPlaybackEngine`) through `hooks/listen/useListenPlayback.ts` (mutes, the remembered volume); the table's rules `utils/listen/liveCallsTable.ts`, the words `utils/listen/listenCopy.ts`, the flag `utils/listen/liveListenFlag.ts`; the client `api/liveCalls.ts`; the agent's standing line `components/agency/StationListenNotice.tsx` (the "Monitoring and recording" info popover in the station's and the standalone soft phone's header, and `StationListenFirstNotice`, the one-time strip under either header until Got it, per agent and account in browser storage) and on `AgentHomePage`.

Files: `ListenBar.module.css`, `ListenBar.tsx`, `ListenProvider.tsx`, `ListenedToBy.module.css`, `ListenedToBy.tsx`, `LiveCallsTable.module.css`, `LiveCallsTable.tsx`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/utils/listen/listenFrames.test.ts` (the wire parser, every close code (1005, a shutdown's close with no `ended`, a drop, 4503 `access_unverified`), the `ended` reasons that end a session) | 40 |
| `apps/console/src/__tests__/utils/listen/listenSessionReducer.test.ts` (every transition: start, grant, ready, each way it ends, stale attempts, the 15 s window, the first attach's own 15 s, the three-failure bound across `ready`s and its fresh count after 10 s live, a listen withdrawn here (`revoked`, `turned_off`) and a re-grant refused `feature_disabled`, access that could not be checked (4503) and its Try again, Try again, the bar's flags) | 60 |
| `apps/console/src/__tests__/utils/listen/listenSessionController.test.ts` (grant → socket → ready, audio only while live, ping every 10 s, stop, supersede, destroy, reconnect with a fresh grant, a shutdown's close with no `ended` through masked and unanswered re-grants, the window, a first grant or socket that never answers, an unopenable socket, 4503 stopping with no reconnect until Try again) | 19 |
| `apps/console/src/__tests__/utils/listen/listenPlayback.test.ts` (the cushion, per-leg queues and decoders, a burst never overlapping one leg, meter before mute, volume, level, silence, blocked: frames dropped on a frozen clock with no resume per frame, no burst on "Turn sound on", an interruption stopping the queue, release, a refused context, reset, close; no microphone, at run time and in the source) | 24 |
| `apps/console/src/__tests__/utils/listen/liveCallsTable.test.ts` (sort, filters and the chosen agent or campaign kept on offer, Clear filters' rule, ended rows, amber, the listen target (a call with no number, from Live floor, named by its customer), "Open call" by origin and none for inbound, the words (a full call counted from the row, never the cap; "No name" and "Unknown caller"; "Updated just now"), the page's intro, a bare 503) | 26 |
| `apps/console/src/__tests__/api/liveCalls.test.ts` | 13 |
| `apps/console/src/__tests__/components/LiveCallsTable.test.tsx` (… Clear filters, a chosen agent kept after their call ends, "+N" past three listeners, no pill at zero, the `ph-no-capture` boundary, an older read answering late, a withheld number "Withheld" with no Show, a reveal answered `404 live_call_number_withheld`) | 33 |
| `apps/console/src/__tests__/components/ListenBar.test.tsx` (the confirmation, every bar state, Esc, mutes, the volume with storage blocked, the toast, a second listen, the account switch and unmount (socket and context closed), phone width, "Open call" by origin (none for inbound), Stop beside Connecting and Reconnecting, Connection lost's Close, the flag or the permission going here, a re-grant refused `feature_disabled`, a full call's toast, a shutdown's close with no `ended`; the audio released on Stop, supersede and revoke and resumed by Listen and Try again; no Web Audio refused; focus; the ended reason in the live region; "The call ended before you joined."; the `ph-no-capture` boundary; access that could not be checked (4503) with Try again at both widths and Dismiss; a withheld caller in the bar) | 60 |
| `apps/console/src/__tests__/components/listenBarWrapCss.test.ts` (the bar's stylesheet: the ended line neither clips nor keeps to one line, and at phone width the rows wrap rather than squeeze it) | 2 |
| `apps/console/src/__tests__/components/listenSurfaces.test.tsx` (the "Monitoring and recording" popover, the one-time notice (Got it, per agent and account, storage blocked), the join screen's line, "Listened to by" with reconnects merged and an open one "Listening now", "Summary \| Live") | 18 |
| `apps/console/src/__tests__/pages/LiveCallsPages.test.tsx` (both pages; a `503 listen_unavailable` keeps the rows and the poll) | 4 |
| `apps/console/src/__tests__/utils/listen/listenVisits.test.ts` (the merge: within the gap and exactly at it, overlaps once, the last to end, an open session, other listeners and calls, the gap given) | 12 |
| `apps/console/src/__tests__/utils/listen/listenActivityRows.test.ts` (a campaign History's listen rows: a reconnect merged into the newest end's row, a later visit apart, other supervisors and calls, a started row on a later page, an open listen, rows left alone) | 7 |
| `apps/console/src/__tests__/utils/listen/listenHistory.test.ts` (the filters as the query, the local day and its exclusive end, each column's words, every end reason's words, the link and none once the call's row is gone, the filter choices, the count and the truncation notice) | 15 |
| `apps/console/src/__tests__/utils/listen/listenHistory.timezone.test.ts` (the history's date range in the reader's zone: Asia/Kolkata, and Europe/London on the days the clocks go back and forward) | 4 |
| `apps/console/src/__tests__/api/listenHistory.test.ts` (the read's query, the CSV's filters, its truncation headers, a refusal thrown) | 6 |
| `apps/console/src/__tests__/pages/ListenHistoryPage.test.tsx` (the columns, "Withheld", no link for inbound or a purged call, "Listening now", `ph-no-capture`, the filters and Clear, a reversed range, paging, empty and filtered, loading, a 403 final, no "turned off" state, a 500 or 503 with Try again, below supervise, the CSV with the applied filters, cut short, refused, the route in `App.tsx` not behind the listening flag) | 22 |
| `apps/console/src/__tests__/pages/ListeningSettingsPage.test.tsx` (On with and without unrecorded calls, Off, never Off before the flags are read, Retry, below supervise) | 5 |

### `apps/console/src/components/agency/customers/`

Customer history (docs/customer-history.md §5). `CustomerSearchBox` is the box: country picker, the two helper lines, the live preview and the refusal from `packages/domain`'s `parseSearchNumber` (the server's rule), recent searches (`utils/customerSearchRecent.ts`, last five on this device, one list shared by every mounted box and across tabs, cleared by "Clear recent searches" and at sign-out), the country picker's default from `hooks/useCustomerSearchDefaultCallingCode.ts` (`GET /customers/options`, once per page load, +91 until it answers); the box, the search dialog and the results are `ph-no-capture`. The console's search (`GlobalSearch`, B28) offers "Calls to <number>" for a query the rule reads as a number and runs the box's own search (`hooks/useCustomerSearchRun.ts`); agents reach the same page at `/dialer/customers` from `AgentNav`. The page is `pages/agency/CustomerHistoryPage.tsx` (`/agency/customers`, and `AgentCustomerHistoryPage`): no number in its URL, only `{ searchId }` in history state and the answer in `utils/customerHistoryStore.ts`. `CustomerHistorySummary` (contacts per campaign chain, totals, DNC at every level, open items with an override's follow-up, the truncated-roster note), `CustomerTimelineFiltersBar` (refuses a reversed date range on the page), `CustomerTimeline` (one row per kind, wrap-up redials indented under their first call, Load more) and `CustomerCallLink` (the existing call page, switching account scope when the call is in another account; none without `call_page`). `isEmptyCustomerHistory` (in the page) is the empty-state rule; the agent app follows the same rule. Copy in `utils/customerHistoryCopy.ts` (the 429 words per request kind included); client `api/customerHistory.ts` (search, timeline, export with its filename parser, options). Since call log P6 (docs/call-log.md §8) `CustomerTimeline` has an inbound row (`InboundCallRow`, in the Call log's words through `inboundWhatHappened` and `followUpWords` of `utils/agency/callLog.ts`; `CustomerCallLink` opens the inbound Call page when the server gave one), the Channel filter offers inbound calls, the summary shows the calls received, and `formatWhen` writes AM / PM in capitals.

Files: `CustomerCallLink.tsx`, `CustomerEraseSection.tsx`, `CustomerHistory.module.css`, `CustomerHistorySummary.tsx`, `CustomerSearchBox.module.css`, `CustomerSearchBox.tsx`, `CustomerTimeline.tsx`, `CustomerTimelineFiltersBar.tsx`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/api/customerHistory.test.ts` | 12 |
| `apps/console/src/__tests__/components/CustomerSearchBox.test.tsx` | 29 |
| `apps/console/src/__tests__/pages/CustomerHistoryPage.test.tsx` | 45 |
| `apps/console/src/__tests__/utils/customerSearchRecent.test.ts` | 9 |

### `apps/console/src/components/agency/reports/`

Reports (docs/reports.md). `ExportReportDialog` is the one export dialog for every kind: the window (Last 7 days, Last 30 days, Previous week, Previous month or Custom, as local dates in the report's zone, `utils/reports/reportWindow.ts`, held to the contracts' `reportWindowProblem`), the zone (the browser's for agent and account reports; the campaign's, read-only, for a campaign report, RP3), PDF and Excel (at least one; `ReportFormatFields`, shared with the subscription form), "Email me when it's ready"; the 202 closes it with a toast whose "View report" opens the run; refusals stay inline. `ExportReportButton` is every entry point, gated by `mayExport` (the `agency_reports_enabled` flag, then `agency.supervise` for any subject, else the caller's own review only, RP5): Export agent review on the supervisor's agent record (`AgentAnalyticsSection`), Export my review on My performance, Export campaign report beside Print on the Insights toolbar, Export account report in the Analytics header and on the Exports page. `ReportStatusPill` (Preparing…, Ready, Failed, Expired), `ReportDownloads` (a fresh download URL per press), `ReportHistory` (keyset Load more, kind filter and "Only mine" for supervisors, pending rows polling themselves), `SubscriptionsPanel` and `SubscriptionFormDialog` (cadence daily / weekly on a day / monthly on the 1st–28th at a time, zone, formats, recipients from the account's supervisors up to `REPORT_SUBSCRIPTION_MAX_RECIPIENTS`; pause, resume, run now, delete behind an in-page confirmation). The pages are `pages/agency/ReportsPage.tsx` (`/agency/reports`, History and, for supervisors, Subscriptions) and `pages/agency/ReportRunPage.tsx` (`/agency/reports/:runId`, the "report ready" email's link), each also served to a dedicated agent at `/dialer/reports*` in `AgentSurfaceShell` (`AgentReportsPage`, `AgentReportRunPage`; the agency paths send them there). `hooks/useReportRun.ts` polls a run while it is pending (3 s after each new status, backing off to 30 s while the status stays put; nothing while the tab is hidden, one read when it comes back); `hooks/useReportsAccess.ts` is who may do what and where the pages live; copy in `utils/reports/reportCopy.ts`; the flag key in `utils/reports/reportsFlag.ts`. Navigation: the Reports section's Exports tab (the page is titled Exports: the list is Exports, one file is a report, and the "report ready" email's link says "Open the report in Exports") in the console sidebar (viewer and up), My reports in `AgentNav`, both flag-gated.

Files: `ExportReportButton.tsx`, `ExportReportDialog.tsx`, `ReportDownloads.tsx`, `ReportFormatFields.tsx`, `ReportHistory.tsx`, `ReportStatusPill.tsx`, `Reports.module.css`, `SubscriptionFormDialog.tsx`, `SubscriptionsPanel.tsx`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/components/ExportReportDialog.test.tsx` | 22 |
| `apps/console/src/__tests__/components/reportEntryPoints.test.tsx` | 24 |
| `apps/console/src/__tests__/components/SubscriptionsPanel.test.tsx` | 18 |
| `apps/console/src/__tests__/components/GlobalSearch.test.tsx` | 38 |
| `apps/console/src/__tests__/components/homeNavBadge.test.tsx` | 13 |
| `apps/console/src/__tests__/components/consoleTopBarAttention.test.tsx` (the phone menu button's dot for the Live floor and Callbacks badges) | 6 |
| `apps/console/src/__tests__/components/missedNavBadge.test.tsx` | 2 |
| `apps/console/src/__tests__/components/pageCrumbs.test.tsx` | 4 |
| `apps/console/src/__tests__/hooks/useReportRun.test.tsx` | 14 |
| `apps/console/src/__tests__/pages/ReportRunPage.test.tsx` | 10 |
| `apps/console/src/__tests__/pages/ReportsPage.test.tsx` | 11 |
| `apps/console/src/__tests__/utils/reportWindow.test.ts` | 17 |

### `apps/console/src/components/agency/campaignTemplates/` (campaign templates)

Campaign templates in the console (`docs/campaign-templates.md` §7), behind `agency_campaign_templates_enabled` (`utils/agency/campaignTemplates/templatesFlag.ts`). The Settings pages are `pages/settings/campaign-templates/` (`CampaignTemplatesPage`, `CampaignTemplateEditorPage`), for the account and, behind `Gate.organisationSeat`, the organisation. The account's list opens on `EffectiveStartCard` ("New campaigns in this account start from": the default chain's template or Built-in settings, each section's summary and source chip, from `GET /campaign-templates/effective`, read again after a default, archive or restore), then Templates / Archived (each view's rows shown only once its own list is read), with View on the organisation's rows. The editor is `TemplateEditorForm` (CS21: "About this template" with the name, description and Based on at the top, then the setup steps as `StepCards` tabs less Customers, `utils/agency/campaignTemplates/templateTabs.ts`, each tab's panel holding one `TemplateSectionCard` per shown section, a `SetupCard` whose header has "Use <what it follows>" or "Set in this template" as a `PillGroup`; a tab carries the needs-fixing mark and the unsaved dot by its sections; a slim sticky Discard and Save bar whose note brings forward the tab with a field to fix and focuses it; `readOnly` for an organisation template opened from an account's page: the same tabs with summaries and source chips, no choices, no bar), `TemplateSectionEditors` (each section's editor is the setup steps' own block: Purpose & buttons whole for the outcomes (`framed={false}`), `CallingHoursBlock`, `UnansweredRuleBlock` above the retry table, `WrapupRow`, `RecordingRows`, `AgentScreenRows` with the script editor on the legacy six keys, `scriptPlaceholdersFor(null)`, the break limits, abandonment, assignment and inbound blocks, and `CallerNumbersBlock`), `SectionDiffList`, `TemplateHistory` (version against version, name and Based on included), `NewTemplateDialog` and `CopyFromCampaignDialog` (a script using the card's facts left out and said, CT22), `ApplyToDraftsDialog` (CT16: only the sections the template sets, Numbers only when it sets numbers, a refused campaign's reasons from the refusal's details, a late answer after close dropped) and `SaveAsTemplateDialog`. New campaign's parts are `StartFromPanel` (CS17: a slim setup card above the step cards with the picker, its "Use this template" button, where the form came from and the notes; locked once the draft exists), `SectionSource` (CS18: a section's source chip and, once changed, its Reset; `sectionSourcesOf` gives one per section for the steps' `sectionSources` prop) and `BuilderScriptCard` (CS19: a template's script on Purpose & buttons under the buttons, read-only with Edit, or held back with its fix when the roster's card lacks its keys, CTC10) and the hooks below; campaign Settings' is `CampaignTemplateSource` (Started from, What's different from the template now without numbers the template leaves to the campaign, Save as template…). The template editor's recording section is Agents & timing's `RecordingRows`, as on the campaign pages (an account template's with the call summary row, through `TemplateSectionEditors`' `TemplateRecording`, which reads the profiles; an organisation template's with the record row only, CT5); New campaign's is filled from the template's recording section with the record flag (`useBuilderTemplate` carries the page's `recording` state). The hooks: `useStartFrom` (the templates and the default chain's fill-in for New campaign; `builtinEffective`, the built-in settings worked out locally), `useBuilderTemplate` (New campaign's whole use of a template: filling every step's form, including the agent screen and the break limits, each section's source and Reset, "Replace your changes?", the script and its fix, what the create sends), `useTemplateEditor` (the editor's state, checks, Discard and Save on the version it opened; `readOnly` by scope), `useTemplateEditorData` (the template, the organisation's templates and the one followed, with `inheritedError` and Retry when that cannot be read), `useTemplatesAccess` (who may use, manage and manage the organisation's, CT3), `useTemplateSectionKeys` (the sections a scope shows with the account's flags) and `useAccountCampaigns` (the account's campaigns for Copy and Apply). The client is `api/campaignTemplates.ts` (organisation writes without `X-Account-Id`); the one wire↔form mapping and the copy are `utils/agency/campaignTemplates/` (`templateForm.ts`: the form, its checks, `templateSectionsFromCampaign`; `templateTabs.ts`: which setup tab edits each section, CS21; `templateCopy.ts`: summaries, stamps, notes and refusals as sentences, `detailSentences`; `templatesFlag.ts`). The soft phone's Follow / Set is in `pages/settings/SoftphoneSettingsPage.tsx`; both Settings pages are in `navRouteGates.test.ts`, `consoleNav.test.ts` and `consoleSearch.test.ts`.

Files: `ApplyToDraftsDialog.tsx`, `CampaignTemplateSource.tsx`, `CampaignTemplates.module.css`, `CopyFromCampaignDialog.tsx`, `EffectiveStartCard.tsx`, `NewTemplateDialog.tsx`, `BuilderScriptCard.tsx`, `BuilderScriptCard.module.css`, `SaveAsTemplateDialog.tsx`, `SectionDiffList.tsx`, `SectionSource.tsx`, `SectionSource.module.css`, `StartFromPanel.tsx`, `StartFromPanel.module.css`, `TemplateEditorForm.tsx`, `TemplateHistory.tsx`, `TemplateSectionCard.tsx`, `TemplateSectionEditors.tsx`, `useAccountCampaigns.ts`, `useBuilderTemplate.ts`, `useStartFrom.ts`, `useTemplateEditor.ts`, `useTemplateEditorData.ts`, `useTemplateSectionKeys.ts`, `useTemplatesAccess.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/api/campaignTemplates.test.ts` (reads with the account; account writes with it and organisation writes without it; apply with it whatever the scope; a refusal's code and fields handed on) | ~4 |
| `apps/console/src/__tests__/pages/CampaignTemplatesSettings.test.tsx` (the list, the organisation's rows with View, each view's rows, "New campaigns in this account start from", default and archive; the editor: its step tabs (CS21: which appear for an account and an organisation template and read-only, each section's Use/Set on its tab, the needs-fixing and unsaved marks, a finding brought forward, the steps' own blocks editing and saving the sections), set and unset sections, save on the version opened, a script with `{amount_due}` (U1), the layout and the bar (U4), a marked section (U13), unset numbers (U8), an unreadable followed template (U9), the name's refusal, History with name and Based on; apply: sections set only, Numbers only when set, refusal details, a late answer dropped; New template and Copy from a campaign with a card script left out (CT22); the read-only view; who sees it) | — |
| `apps/console/src/__tests__/pages/CampaignTemplateEditor.organisation.test.tsx` (an organisation template on its two tabs, saved without the account header, with the version it opened) | ~1 |
| `apps/console/src/__tests__/utils/campaignTemplateTabs.test.ts` (every section on one tab, never Customers; the agent screen whole on Purpose & buttons; the tabs for an account and an organisation template) | — |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.templates.test.tsx` (New campaign with templates, CS17–CS20: Start from above the step cards, filled from the default; each section's chip and Reset at the block that edits it on its step, the unanswered calls with the buttons, the agent screen and the break limits; Purpose & buttons' rows started afresh by a Reset; switching with "Replace your changes?"; what the create sends; flag off and a failed read; step 3's starting points never called templates; the numbers picked on Name & number (CTC2); a late default read (CTC8); the roster upload's draft (CTC1); the built-in settings; a template's script under the buttons, and held there with the step marked and the saves waiting when the card cannot fill it (CTC10); the call summary profile a template sets: filled in, sent, changed, Reset, replaced, unavailable) | 34 |
| `apps/console/src/__tests__/components/SectionSource.test.tsx` (a section's chip in words, Reset only once changed and named by the section, nothing without a source; one piece per section, none without a template) | — |
| `apps/console/src/__tests__/components/CampaignTemplateSource.test.tsx` (Started from and its notes, What's different without numbers the template leaves unset and after a save (U7), Save as template new and replacing with its 409, a card script left out (CT22), archived, no record, flag off) | ~16 |
| `apps/console/src/__tests__/pages/SoftphoneSettingsPage.templates.test.tsx` (Follow and Set, the followed template or the built-in outcomes named, an older server, the save's answer kept, flag off) | ~7 |
| `apps/console/src/__tests__/utils/campaignTemplateForm.test.ts` (the form round trip, all 11 sections included; a section taken whole; an organisation template without the account's parts; the checks per set section; a template script's keys, the legacy six (U1); the words) | 16 |

### `apps/console/src/components/agency/compare/` (Compare agents)

Compare agents, Reports' tab for supervisors (docs/compare-agents.md §2, §5, §6), at `/agency/compare` behind `agency_compare_enabled` (`utils/agency/compare/compareFlag.ts`; the Reports section's Compare agents tab in `consoleNav.ts`, gated `agency.supervise`). The page is `pages/agency/CompareAgentsPage.tsx` (`CompareAgentsView` under the access checks): the campaign, the window (Today, This week, Last 7 days, Last 30 days or Custom, held to the reports' rule), the lens buttons, Metrics · N, the agent chips, Side by side, What stands out, the per-day trend, Where their day went and The numbers; the campaign's default view when the link names no metrics; an agent outside the window's cohort left out of the query and said so; the query asked only with the current window's options and once the picks settle (300 ms); the charts drawing only the picks the answer has; every refusal worded, with Try again only for a failure that can clear by itself (`compare_busy`, `compare_timed_out`, 429, 5xx, the network). The page holds the reads and the URL; it draws through `CompareFilters.tsx` (the campaign, the window and its dates, the lens buttons, Metrics · N), `CompareBoard.tsx` (the legend and the cards from Side by side to The numbers), `CompareCard.tsx` (a card named by its own heading) and `CompareReadError.tsx` (a failed read in words, Try again when it can clear by itself). `CompareCharts.tsx` draws the SVG at the measured width (`useChartWidth`): `MetricBars` (a bar per agent, the team's middle half as a band, its median as a line, a rate's Wilson whisker, words in place of a bar under the floor), `TrendChart` (a line per agent broken on days off, the team median dashed, end labels, the day-by-day table under it), `DaySplitBars` (100% of the logged-in time, waiting in grey). `CompareMetricPicker.tsx` holds the grouped built-ins (six at most, promise metrics only when the campaign records promises), the outcome sets on the page, `OutcomeSetBuilder` (one to five codes, an optional name, the direction from `defaultOutcomeSetBetter` until chosen) and the trend; `CompareAgentChips.tsx` (three at most, "few calls", "no longer active", a filter past twelve agents); `CompareFindings.tsx`; `CompareNumbers.tsx`; `CompareViews.tsx` (saved views: apply, save as, save changes, share, campaign default (only a view made for this campaign), delete, read-only for another supervisor's; a flag-only change leaves the page's metrics alone). The pure rules are `utils/agency/compare/`: `compareUrl.ts` (the URL state, the colour slots, the windows and Check a longer window), `compareShape.ts` (`resolveShape`: the lens, metrics and trend from the link, else the campaign's default view, else the lens, and the note of what could not be shown), `compareMetrics.ts` (the metric words and units, the picker's limits, `applyToCatalog` dropping and naming what a campaign can no longer show), `compareFindingsCopy.ts` (every finding's sentence, reason and next step, Not clear yet, the empty notes), `compareCharts.ts` (the charts' geometry). The page takes its campaigns and today from `useHeldCampaigns` and `useZoneToday`. The client is `api/compare.ts` (query, options, views; `COMPARE_ERROR_MESSAGES` for every refusal code, `compareErrors` from `errorFamily.ts`); `hooks/useCompareRead.ts` runs one read per key, cancelling the one it replaces, says which key the answer on screen is for, and keeps a key's last answer and last error while that key is read again; its `useSettledKey` settles the query and holds it while options load.

Files: `Compare.module.css`, `CompareAgentChips.tsx`, `CompareBoard.tsx`, `CompareCard.tsx`, `CompareCharts.tsx`, `CompareFilters.tsx`, `CompareFindings.tsx`, `CompareMetricPicker.tsx`, `CompareNumbers.tsx`, `CompareReadError.tsx`, `CompareViews.tsx`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/api/compare.test.ts` (each route's path, method, body and scope; words for every refusal code and `feature_disabled`; the window rule worded as the reports'; Try again only for busy, timed out, 429, 5xx and the network) | 13 |
| `apps/console/src/__tests__/utils/compareUrl.test.ts` (the URL round trip, the allow-list, the colour slots, the windows and Check a longer window) | 16 |
| `apps/console/src/__tests__/utils/compareShape.test.ts` (the lens's own metrics and trend, a link's metrics with what the campaign can't show named, the lens fallback for a link and for the default view, the default view only when the link names nothing and never once deleted, a trend that can't be counted per day) | 6 |
| `apps/console/src/__tests__/utils/compareMetrics.test.ts` (the metric words and units, an unknown count never written as 0, six metrics, five codes, promise metrics only with promise codes, a view's gone metrics and trend dropped and named with their own reasons, the lens fallback note) | 27 |
| `apps/console/src/__tests__/components/CompareNumbers.test.tsx` (The numbers worded by the server's `withheld` reason, the same words as the chart) | 2 |
| `apps/console/src/__tests__/utils/compareFindingsCopy.test.ts` (a sentence for every finding code and unit, the reasons (each flaggable metric's too-few reason), a likely range never rounded onto its baseline, an outcome set's label kept as written, every next step (the call-log links exactly as Insights builds them) and the listening ones hidden without listening rights, the house stand-in for an unresolved name, Not clear yet (a time by its ratio), the cohort-under-six note) | 26 |
| `apps/console/src/__tests__/utils/compareCharts.test.ts` (the bar, trend and day-split geometry: scale, band, whiskers, words under the floor, a line broken on days off, labels apart, percentages that add up to 100) | 23 |
| `apps/console/src/__tests__/components/CompareCharts.test.tsx` (the charts drawn from recorded real answers: withheld rows and the band kept apart, a degenerate band left out, the count scale's minimum, None due yet, trend end labels at each series' last point) | 6 |
| `apps/console/src/__tests__/components/CompareMetricPicker.test.tsx` (the picker's limits, the outcome-set builder's codes, name and direction, the trend choice, the agent chips' three-agent limit and marks) | 16 |
| `apps/console/src/__tests__/pages/CompareAgentsPage.test.tsx` (the gates, the URL in and out, the lens defaults, the default view, a dropped metric and the lens fallback note, the reads (held for a new window's options, one read per burst of picks, only the answer's agents drawn), the refusals and Try again, saving and changing a view (flags keep unsaved edits, campaign default only for this campaign's views), the lens buttons and heading levels, Today moving on at midnight) | 48 |
| `apps/console/src/__tests__/utils/currentZoneName.test.ts` (a legacy zone name mapped to its current one only when the browser knows it) | 2 |
| `apps/console/src/__tests__/utils/readerZone.timezone.test.ts` (the reader's zone under a real legacy `TZ`: sent by its current name) | 3 |

### `apps/console/src/components/agency/team/` (Team performance)

Team performance, Reports' first tab for supervisors (docs/team-performance.md §2), at `/agency/team-performance` behind `agency_team_performance_enabled` (`utils/agency/team/teamPerformanceFlag.ts`; the Reports section's Team performance tab in `consoleNav.ts`, gated `agency.supervise`). The page is `pages/agency/TeamPerformancePage.tsx` (`TeamPerformanceView` under the access checks): the window and the campaign in the URL, the picks not, Download Excel (the campaign or account report with the page's dates and only the workbook chosen, through `ExportReportButton`'s `initial`), the states (skeleton, "Updating…", no calls with the per-day chart kept, a failed read in words held while it is asked again, a failed quiet refresh said calmly, the picks disabled while the figures are another question's and cleared when the question changes, the stale note naming the figures' dates and campaign). It draws through `TeamFilters.tsx`, `TeamTiles.tsx` (five tiles in a `<dl>`; two to a row on a phone, an odd last one across both), `MainOutcomePerDayChart.tsx` (SVG columns at the measured width, a table of the numbers beside it), `OutcomeBreakdown.tsx` (one-colour bars, the footnote when the server's `main_outcome.bar_conversations` and the tile differ), `TeamAgentsTable.tsx` (one semantic table: sort pills, pick boxes, the median tick, Worth a look, the mixed scope's note (TP8), the figure boxes one width per column so the bars line up; below 640 px each row a card made by CSS from the same table, its roles kept) and `TeamReadError.tsx`. The pure rules are `utils/agency/team/`: `teamUrl.ts` (the URL state, Compare's windows, which windows read again on their own (`windowAutoRefreshes`), how far an answer runs (`answerRunsToNow`, TP11) and when a short window is read once more after its last day (`answerAwaitsFinalRead`), the picks, Compare picked's URL), `teamCopy.ts` (every sentence: labels, tile lines, the period, badges (`TeamBadge`), the per-day chart's summary (`trendSummary`), the footnote, the mixed note, the refresh failure, the errors), `teamSort.ts` (TP16; `rated`, a rate only where it is shown), `teamCharts.ts` (`trendAxis`, the per-day geometry, the bars, the inline scales). The page takes its campaigns and today from `useHeldCampaigns` and `useZoneToday`. The client is `api/teamPerformance.ts` (`teamErrors` from `errorFamily.ts`, Compare's retry rule); `hooks/useTeamPerformance.ts` builds on `useCompareRead` and reads again, quietly, a window that holds today and spans at most 7 days (never after a refusal that would only repeat, nor after a timeout, until the filters change or Try again; a return to the page reads again only once the answer is older than the server's cache), and once more, once per question, a short window whose answer ran to now when the page's today passes its end.

Files: `MainOutcomePerDayChart.tsx`, `OutcomeBreakdown.tsx`, `Team.module.css`, `TeamAgentsTable.tsx`, `TeamFilters.tsx`, `TeamReadError.tsx`, `TeamTiles.tsx`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/api/teamPerformance.test.ts` (the route's path and exactly the query the server validates, the scope headers, words for every refusal code, a 5xx without a code, the network and a plain 403, Try again only for busy and timed out) | — |
| `apps/console/src/__tests__/utils/teamPerformance.test.ts` (the URL, the picks, the copy, the sort, the chart geometry and its axis, the footnote's reasons; mutation-checked) | — |
| `apps/console/src/__tests__/utils/teamPerformance.timezone.test.ts` (in Kolkata: the zone sent by its current name, Today turning at local midnight, how far Today runs on the reader's clock) | — |
| `apps/console/src/__tests__/utils/teamAnswer.test.ts` (the answers the page is tested on, recorded from the real route (`helpers/teamRouteRecorded.ts`) and hand-made (`helpers/teamRecorded.ts`), held to the server's rules: sums, medians, Compare's values and findings with no cap in all, `mixed` only with promises, `bar_conversations` at most the main bars and equal to them with one campaign, the trend's span; mutation-checked) | — |
| `apps/console/src/__tests__/components/OutcomeBreakdown.test.tsx` (the outcome footnote compares the tile with the server's `main_outcome.bar_conversations`, never with the merged bars on the main codes; silent when they agree; mutation-checked) | — |
| `apps/console/src/__tests__/pages/TeamPerformancePage.test.tsx` (the gates, the URL in and out, the tiles, the charts, the table, the picks and Compare picked, the states and refusals, which windows refresh and after which failures (the 60 s timer faked, `useAtLocalMidnight` mocked), the quiet refresh failure and its Try again, the read once more after a short window's last day, how far the figures run decided from the answer, the picks while loading and cleared when the question changes, the stale note's campaign, the empty period's per-day chart, no read on return while the answer is within the server's cache, the table a tab stop only while it scrolls (with and without a `ResizeObserver`), Download Excel held to the campaign zone's today, the figure widths, the mixed note, each figure named for the phone layout; mutation-checked) | — |

### `apps/console/src/components/agency/coaching/` (talking style coaching)

Talking style coaching's supervisor side (docs/talking-style.md §8; D1: no agent's view in this release), behind `agency_talking_style_enabled` (`utils/coaching/coachingFlag.ts`; per tenant only, TS4). Reports' Coaching tab at `/agency/coaching` (`pages/agency/CoachingPage.tsx`, `CoachingView` under the access checks, gated `agency.supervise` in `consoleNav.ts`; its plans `/agency/coaching/plans` and `/agency/coaching/plans/:planId` are the tab's sub-pages): exactly two agents of one campaign on a result the supervisor chooses (no default, D4; one agent picked asks for a second, D6); the query asked only with the current window's options, both agents in its cohort and a result, once the picks settle; the states of §8.5 (call analysis off, calls not recorded, the first days with each agent's progress to 40, a cohort under six, a busy or timed-out read with the last figures kept and marked). The page reuses Compare agents' `CompareFilters` (with its `extra` slot for the Result menu and the Plans link), `CompareAgentChips` (`max` 2 and Coaching's own `hint`), `CompareCard`, `CompareReadError` (with Coaching's `errors` family), the `--cmp-agent-N` colours and `useCompareRead`; its own components draw the rest: `CoachingResultPicker.tsx` (Promises made, Success, an outcome set, higher is better), `CoachingHeadline.tsx` (Region D: the verdict's words, two bars on one axis with each likely range and the team dashed, the gap and its chip, the notes, Why this? in a side sheet, Check a longer window), `CoachingAlike.tsx` (Region E), `CoachingFacetChart.tsx` (Region F: a track per facet with the team's band and median and two dots with whiskers, the chips from the findings, a row opened with its counts, gap and link sentence, Show only where they differ), `CoachingPointers.tsx` (Regions G and H: the pointers with the catalog's words in three languages, evidence and contrast calls opening the call page at `?moment=`, Also worth a look and its grey line, What is working; §7.2's plain answer with Open in Compare agents), `StyleFeedback.tsx` (Right and Not right? on a cited line, TS24), `CoachingSheet.tsx` (the side sheet, `useDialogFocus`), `CoachingPlanSheet.tsx` (S4: focus pre-ticked from the pointers, three at most, aims, the review date 14 days on, a note of at most 500 characters, the calls to go through; no sharing), `CoachingPlanProgress.tsx` (S5: a chart per focus habit by week, hollow under the week's floor, the band and the aim, the progress chips) and `CallStylePanel.tsx` (S3, below). `pages/agency/CoachingPlansPage.tsx` lists the plans; `pages/agency/CoachingPlanPage.tsx` shows one with the result as context only and the review. `pages/settings/TalkingStyleSettingsPage.tsx` is Settings › Talking style (§8.12, read-only, its entry offered only with the flag on). The entries: "Compare talking style" on Compare agents with exactly two agents picked and on Team performance with two rows ticked (`TeamAgentsTable`'s `canCoach`), both through `coachingLinkFrom`. The call page's panel: `useCallTalkingStyle` turns the attempt and soft-phone details' `style` into `CallDetailView`'s `talkingStyle` (the panel under the summary, the transcript's Done and Missed tags, `?moment=` scrolled to and pulsed once); `CallDetailView` seeks `AudioWaveform` (`seekTo`) from the panel's time links and a turn's own time; the inbound call page passes none. The pure parts are `utils/coaching/`: `pointers.ts` (the pointer catalog, §7.3: every judged facet, English, Hindi in Latin letters and Hindi in Devanagari written by hand, D10), `copy.ts` (every sentence as a function of the server's codes and numbers; nothing decided here), `coachingUrl.ts` (the URL state over Compare's parameters plus `result`; links from other pages; Check a longer window), `coachingCharts.ts` (the geometry, drawn to scale). The client is `api/coaching.ts` (one function per route, `COACHING_ERROR_MESSAGES` for every refusal code, `coachingErrors` with Try again for busy and timed out only).

Files: `CallStylePanel.tsx`, `Coaching.module.css`, `CoachingAlike.tsx`, `CoachingFacetChart.tsx`, `CoachingHeadline.tsx`, `CoachingPlanProgress.tsx`, `CoachingPlanSheet.tsx`, `CoachingPointers.tsx`, `CoachingResultPicker.tsx`, `CoachingSheet.tsx`, `StyleFeedback.tsx`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/utils/coachingCopy.test.ts` (the banned causal words scanned out of `copy.ts` and `pointers.ts`, comments included; a pointer for every judged facet in all three languages, the Devanagari in Devanagari and no ₹; the headline for every verdict code, the rows, the gap's range the other way, the notes, the mix, the small cohort, Why this?'s steps from the verdict's `checks` (the 3.9-point example's size step failed) and its mix words naming soft-phone calls only when taken; the chips for every finding, the figures in their units, the four link sentences and the footnote; pointers, Also worth a look, What is working, the action bar, the first days; the panel's no-reading words and tags, the mood, the progress codes, a plan's status; every refusal's words and Try again; mutation-checked) | — |
| `apps/console/src/__tests__/utils/coachingUrl.test.ts` (the round trip, no result as none chosen, a result that cannot be compared on and a third agent dropped, the links from Compare and Team performance, swap, Check a longer window) | — |
| `apps/console/src/__tests__/utils/coachingCharts.test.ts` (the axes, the headline's bars, whiskers and team line to scale, a facet's band, median and two dots kept apart, the progress chart's weeks, hollow points, aim and band, the talk split; mutation-checked) | — |
| `apps/console/src/__tests__/pages/CoachingPage.test.tsx` (the flag and the supervisor gate, one agent asks for a second, no result asks for one and reads nothing, the query of exactly two on the chosen result and the URL, Promises made only with promises, an outcome set, swap, Plans (n), S1's regions, Why this?, the facet rows and the toggle, the pointers in three languages with evidence and a contrast call and no sharing, S2, nothing differs, the states of §8.5, the plan sheet's limits and save, its evidence sent without kind or attempt; lines withheld for the account's `analyze_calls` (no excerpts, no Not right?); the footnote on soft-phone and inbound calls; mutation-checked) | — |
| `apps/console/src/__tests__/pages/CoachingPlans.test.tsx` (the Plans list's statuses and the reader's zone sent, a plan's charts with hollow points, aim and chips, the result as context, the calls since, a review kept going and completed, a closed plan's charts; the evidence linked by attempt or by call; Settings › Talking style (the cap's clock, today's use and this account's) and its gates; mutation-checked) | — |
| `apps/console/src/__tests__/components/CallStylePanel.test.tsx` (hidden without `style` or with the flag off, the no-reading states, the transcript gone, the reading's figures and marks, a time link seeking the player and pulsing its turn, the tags and selecting a line, `?moment=` pulsed once, a turn's own time, Right and Not right? with its three choices, Escape, an earlier answer; mutation-checked) | — |

### `apps/console/src/components/agency/inbound/`

Inbound calls (docs/inbound.md §8.4), behind `agency_inbound_enabled` (`utils/inbound/inboundFlag.ts`).
`MissedCallsList.tsx`: To follow up / Handled, filters (dates, reason; for `agency.supervise`, who it
is assigned to), keyset paging, a DNC badge, Call back (`/dialer/phone` with the number and campaign
in history state, `utils/softphone/prefill.ts`, read by `SoftphonePage` and `useSoftphone`'s
`presetNumber`) and Mark handled; rows stack to labelled cards at phone width. Pages:
`pages/agency/MissedCallsPage.tsx` (`/agency/inbound/missed`; `AgentMissedCallsPage` at
`/dialer/missed` in `AgentSurfaceShell`, "Missed calls" in `AgentNav`), `pages/settings/InboundRoutesPage.tsx`
(`/settings/inbound`, the routes with delete) and `pages/settings/InboundRouteEditorPage.tsx`
(`/settings/inbound/new`, `/settings/inbound/:routeId`; a new route open Monday to Friday 09:00–17:30; the route's
warnings, live from the contract's `inboundRouteWarnings`, beside their fields, advisory; what each
clip slot plays without a recording, our standard recording's words quoted; the page holds the
draft, the loads and the save, its cards are in `pages/settings/inbound-route/`: `RouteHoursCards.tsx`
(opening hours, naming the zone, and holidays), `RouteClipsCard.tsx` (the clip slots, each with a
Play of what its choice means, `slotPreview`), `RouteRoutingCard.tsx` (their agent first and the
team), `fields.tsx` (`NumberField`, `RouteWarnings`, `ActionChoice`) and `RecordingPreview.tsx` (Play,
then the browser's player over a blob URL)) with `pages/settings/InboundRecordingsPanel.tsx`
(+ `InboundRecordings.module.css`: upload, the account's recordings with a Play and the routes
playing each, delete of one nothing uses; client `api/inboundRecordings.ts`, with
`fetchRecordingBlobUrl` for the previews). The form's rules are `utils/inbound/routeForm.ts`
(defaults, the midnight mapping, overnight stretches, client checks keyed by body path, the PATCH of
what changed, why a number cannot be chosen); copy and the Missed query in `utils/inbound/inboundCopy.ts`;
the client is `api/inbound.ts` (writes resolve to a refusal value, reads throw; every path in
`INBOUND_PATHS`). Navigation: Settings → Inbound routing (`agency.inbound.write`), the console sidebar's Inbound
section (Missed calls at the workspace floor, Summary for supervisors) and `AgentNav`.

P2 (docs/inbound.md §6): `InboundCallView.tsx`, the agent's inbound call in place on the station
(`AgentConsolePage`), in the station's look (AS1): the frame and band (Customer is calling, On
call, What happened?), the outbound customer card (`utils/agency/sideViewCustomer.ts`), About this
call (the number they called, the line, the wait, their work, their own agent, asked not to be
called), Last calls and the note, one main button bottom right (none while offered, End call held,
Save) and the station's tiles (`WhatHappened`), with `useInboundShortcuts.ts`; its state is
`hooks/useInboundCall.ts` (the call from the frame and the routes' answers, the reconnect's
reconciliation, notes autosave, the outcome, hang-up and DNC) and its pure rules
`utils/inbound/inboundCall.ts` (phase, `newerInboundCall`, the caller in words).
`CustomerWaitingPill.tsx` (the station's banner), `InboundQueueTiles.tsx` (the supervisor's
queue, `hooks/useInboundQueue.ts`, on the Campaigns page and Missed calls), `VoicemailPlayer.tsx`
(a Missed row's `voicemail_url`, fetched only from its own route). The notes autosave is
`hooks/useCallNotesAutosave.ts`, shared with the soft phone; the voicemail player and the route
editor's `RecordingPreview.tsx` share `hooks/useLazyBlobAudio.ts` over `api/blobAudio.ts`
(`fetchAudioBlobUrl`).

The final fix pass (docs/inbound.md §7, §8.4, §11): `MissedCallsList.tsx` gains a supervisor's
Reassign and "Former member" (copy in `utils/inbound/missedCopy.ts`, styles in
`MissedCalls.module.css`) and the reached label (fix pass round 2: **Reopen** on a handled row,
a closed row worded by its cause, `missedReasonLabel`, and one meaning of "Nobody free to answer",
`NOBODY_FREE_MEANING`, shared with the summary); `hooks/useMissedCallsCount.ts` (the badge's count,
one shared read per tab, polled while inbound is on, `refreshMissedCallsCount`) and
`hooks/useMissedCallsAccess.ts` (whether the caller gets Missed calls: the permission, and the flag
on or rows to read) drive the badges on the console sidebar's Inbound entry and in `AgentNav` and keep `MissedCallsPage`
readable with the flag off; `pages/agency/InboundSummaryPage.tsx` (`/agency/inbound/summary`,
ranges in `utils/inbound/inboundSummary.ts`); the floor's inbound wrap-up ("Close and make
available", `AgentFloorDrawer.tsx`, `owesInboundOutcome` and its copy in `utils/agencyAgentFloor.ts`; also offered
for an agent on a break who owes the outcome, round 2). The station's reducer holds `inboundCall` and `customerWaiting`;
`utils/agencyCues.ts` has the `inbound_ring` cue (`CueDispatcher.onInboundCall`).

Files: `CustomerWaitingPill.tsx` (+ `.module.css`), `Inbound.module.css`, `InboundCallView.tsx`, `InboundQueueTiles.tsx` (+ `.module.css`), `MissedCalls.module.css`, `MissedCallsList.tsx`, `VoicemailPlayer.tsx`, `useInboundShortcuts.ts`, `useMatchedComesToMe.ts` (AS8: whether a call-later booked for a matched inbound caller comes back to this agent, from the matched campaign's routing; the station's own campaign from its bootstrap, another read once from My contacts' summary, unread means "may")

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/pages/MissedCallsPage.test.tsx` (with the queue tiles and the voicemail player; the flag off with and without rows and what its notice says; reassign, a departed assignee, reached rows, Reopen, a closed row's cause, the guide's words, the badge re-read) | 29 |
| `apps/console/src/__tests__/pages/InboundSummaryPage.test.tsx` (the ranges, the tiles and agents, nobody free and lines busy apart, switched off and no route apart, no calls, a dash for no rate, the gates) | 10 |
| `apps/console/src/__tests__/hooks/useMissedCallsCount.test.tsx` (one shared read, the poll only with inbound on, one poll a minute for the tab, a mount reusing a poller's answer, the re-read, a failed read, another account, the badge text) | 8 |
| `apps/console/src/__tests__/components/missedNavBadge.test.tsx` (the badge in the agent's nav, the entry with the flag off; the console sidebar's in `ConsoleSidebar.test.tsx`) | 2 |
| `apps/console/src/__tests__/components/AgentFloorInboundWrapup.test.tsx` (the inbound wrap-up's label, Close and make available, its confirm and refusal; an agent on a break owing the outcome; the row's control) | 7 |
| `apps/console/src/__tests__/pages/InboundRoutes.test.tsx` | 11 |
| `apps/console/src/__tests__/pages/InboundRouteEditor.voicemail.test.tsx` (both actions offered, the voicemail saved; the route's warnings beside their fields, advisory; the hours' zone named, the sticky wait's own label, withheld/DNC callers hearing the busy message in opening hours) | 8 |
| `apps/console/src/__tests__/pages/InboundRecordings.test.tsx` (the recordings panel: listed with lengths and routes, delete only of one nothing uses or chose, upload and the selects offering it, refusals, the size limit, delete and the in-use reload, no storage; each message's Play of what its choice means, a new choice from Play again, the list's Play and a gone recording) | 11 |
| `apps/console/src/__tests__/api/inboundRecordings.test.ts` (the multipart body, name first; refusals read; the preview's paths, blob URL and refusals) | 9 |
| `apps/console/src/__tests__/utils/inboundRouteCopy.test.ts` (each slot's standard words, "Wait for their agent", "Nobody free to answer", recordings in words) | 6 |
| `apps/console/src/__tests__/pages/AgentConsolePage.inbound.test.tsx` (the caller on the offer in the station's look, no button until connected (AS11), the masked number (AS9), a withheld caller, one main button across offered / connected / owing, the band's timer and time left, hang-up, Save before a pick, notes, Don't call again asked first (the row, `D`, an outcome that stops calls), the early hang-up notice, restore after `ready`, the waiting pill; a call-later by the matched work's routing (AS8): strict or preferred comes to the agent, pool and an unread routing may go to another, a caller on no list is called back by the agent) | 20 |
| `apps/console/src/__tests__/hooks/useInboundCall.test.ts` (and round 2: a call closed with no outcome says its window ran out or a supervisor closed it; "already saved" after the window) | 24 |
| `apps/console/src/__tests__/components/InboundQueueTiles.test.tsx` (with "Open, but no one can take calls") | 7 |
| `apps/console/src/__tests__/api/inboundCalls.test.ts` (the call routes, the queue, reassign, the count and the summary, and the voicemail URL: never anywhere but its own route) | 14 |
| `apps/console/src/__tests__/utils/inboundCall.test.ts` | 8 |
| `apps/console/src/__tests__/utils/agencyStationReducer.inbound.test.ts` | 6 |
| `apps/console/src/__tests__/utils/agencyStationReducer.floorAssist.test.ts` (Need help's open request: the raise and cancel answers, `ready.help`, `help_answered` and `help_cleared` only for the request on screen, no re-open by a late answer, even one whose frames came first or whose raise failed after the server took it; an answer kept through the agent's cancel; a `ready.help` naming a request already cleared ignored; supervisor messages each id once, kept through `ready`, capped, LF24, LF25; the Need help presses LF39's scope counts: the raise in flight until it ends, the cancels pressed, capped) | 21 |
| `apps/console/src/__tests__/utils/inboundRouteForm.test.ts` | 12 |
| `apps/console/src/__tests__/utils/inboundCopy.test.ts` | 5 |

### `apps/console/src/contexts/`

React contexts: auth, tenant, theme and the rest (the toast context is in `packages/web-ui`). `AuthContext.tsx`'s invite-credential flow is in `authInvite.ts` (`useInviteJoin`, `useInviteCredentialFlow`) and its 6-hour cap check in `useSessionWatchdog.ts`; the context API is unchanged. `UrlScopeContext.tsx` owns the browser history and the tenant/account scope its URL carries, in two contexts: the scope (`useUrlScope`; `useUrlHistory` where the real history is required) changes only with the tenant or account, the location (`useUrlLocation`, for `ScopedRouter`) on every navigation. Its `go` is the one way between scopes (`force: true` passes every navigation blocker: `TenantContext`'s move off an account taken away). It wraps its history's `push`, `replace` and `go` once with the navigation blockers (`utils/navigationBlockers.ts`) and holds Back and Forward in its one listener against the same stack, measuring each step from where the browser really is, so a second Back before the page is put back is undone too (`useUnsavedChangesGuard`). `TenantContext` requires that provider, adopts the URL's tenant and account, reloads the console at the new account's home on a switch (`utils/pageLoad.ts`; a tenant switch resolves the tenant's first account first and loads its scope), and falls back to the saved choice in `localStorage` only on an unscoped URL or one the viewer cannot open, which it never saves.

Files: `AuthContext.tsx`, `FeatureFlagsContext.tsx`, `GovernanceContext.tsx`, `TenantAccessContext.tsx` (tenant access: `useTenantAccess`, docs/tenant-access.md §8.2), `TenantContext.tsx`, `ThemeContext.tsx`, `UrlScopeContext.tsx`, `authInvite.ts`, `themeChoice.ts` (the theme's storage key and default, read by `ThemeContext` and the pre-paint), `useSessionWatchdog.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/contexts/ThemeContext.test.tsx` (AS14: light unless the user chose dark; the old key ignored; only a choice stored) | 6 |
| `apps/console/src/__tests__/contexts/AuthContext.lazyInit.test.tsx` | 2 |
| `apps/console/src/__tests__/contexts/AuthContext.test.tsx` | 46 |
| `apps/console/src/__tests__/contexts/FeatureFlagsContext.test.tsx` | 16 |
| `apps/console/src/__tests__/contexts/GovernanceContext.test.tsx` | 6 |
| `apps/console/src/__tests__/contexts/TenantContext.test.tsx` | 35 |

### Tenant access in the console (`contexts/TenantAccessContext.tsx` and its parts)

What the console shows while the organisation's account is on hold (docs/tenant-access.md §8.2): `api/tenantAccessSignal.ts` (the pub-sub `apiFetch` feeds from every `x-tenant-access` header and every 423 `tenant_read_only`), `contexts/TenantAccessContext.tsx` (the one listener: the view from the session's `access`, one debounced session re-read on a signal that disagrees, the station frame shown at once until a read started after it lands, a re-read on focus while held, sign-out dropping both; `useTenantAccess`, failing open outside the provider), `components/layout/TenantAccessBanner.tsx` (the banner on the shell, the station and the `/dialer/*` pages), `utils/tenantAccessCopy.ts` (the fixed copy, `ON_HOLD_CONTROL_HINT`, `formatOnHoldSince`, `levelBlocksWrites`), `utils/tenantAccessFrame.ts` (the frame's view validated). The controls the hold turns off and the refusal copy live in their own components and copy files (the doc's §8.2 lists them).

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/api/tenantAccessSignal.test.ts` | — |
| `apps/console/src/__tests__/contexts/TenantAccessContext.test.tsx` | — |

### The organisation's dialling limits in the console (`contexts/DiallingLimitsContext.tsx`)

`DiallingLimitsProvider` and `useDiallingLimits` (docs/security.md SEC19b): the tenant's calling ceiling and highest pause limit, read once per tenant from `GET /proxy/agency/dialling-limits` (`api/callSettings.ts`, `getDiallingLimits`) the first time a screen asks; the platform's 8 AM–7 PM and 10% until then, outside the provider and on a failed read. Read by `CallingHoursBlock` (the ceiling note, `hoursPresets.ceilingNote`), `AbandonmentCeilingFields` and the meter (`abandonmentCeiling.ts`'s `maxPct`, `editableScaleMaxPct`), and the form checks of New campaign, campaign Settings, Agents & timing and the template editor (`ConfigCheckOptions.maxAbandonmentCeilingPct`).

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/contexts/DiallingLimitsContext.test.tsx` | — |
| `apps/console/src/__tests__/components/TenantAccessBanner.test.tsx` (with the "Paused: account on hold" badge) | — |
| `apps/console/src/__tests__/pages/AgentConsolePage.tenantAccess.test.tsx` | — |
| `apps/console/src/__tests__/components/ConsoleLayout.tenantAccess.test.tsx` (the banner in the shell) | — |
| `apps/console/src/__tests__/routing/appAgentFrameBanner.test.tsx` (the banner on every `/dialer/*` route) | — |
| `apps/console/src/__tests__/utils/tenantAccessCopy.test.ts` (the refusal copy and the activity log's auto-pause) | — |

### Numbers per account in the console (Settings › Phone numbers, the Caller IDs list)

`pages/settings/PhoneNumbersSettingsPage.tsx` lists the organisation's numbers, shared and
dedicated apart (AN9), for an Organisation admin on an organisation-wide seat; a failed accounts
read says so with Retry and keeps Edit closed. `pages/settings/phone-numbers/NumberAccountsModal.tsx`
is the edit: "All accounts" or "Only these accounts" with a default per account, the impact
warning (campaigns and the inbound route as links, opened under their own account), the inbound
route's choice (AN10, AN11); `numberAccounts.ts` its pure rules and copy. `hooks/useCallerIdStanding.ts`
reads a campaign's caller-ID standing (AN7) for `pages/agency/CallerIdPicker.tsx`, which shows a
stored number it may not dial with why and Remove. New campaign fills in the account's default on
its own carrier account only (`builderFlow.ts`, `accountDefaultCallerId`, AN8).

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/pages/PhoneNumbersSettingsPage.test.tsx` (the page and the edit panel) | 24 |
| `apps/console/src/__tests__/pages/numberAccounts.test.ts` | 7 |
| `apps/console/src/__tests__/api/accountScopedNumbers.test.tsx` (every picker reads the account's own list, AN5) | 8 |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsPage.carrier.test.tsx` (the standing in campaign Settings) | 19 |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.carrier.test.tsx` (the account default's fill) | 19 |

### `apps/console/src/hooks/`

React hooks for data loading and the station. `useTeam`, `useAccounts` and `usePhoneNumbers` sit on web-ui's `useAsyncResource` (its `enabled: false` waits for their scope, and each reports `loading` meanwhile itself); `useVisibleInterval` (visible-only, single-flight polling) and `useRefetchOnReturn` drive the campaign detail page, the campaigns home and the Insights tab; `useCampaignInsights` is the Insights tab's data (`useInsightsLive`: summary and allocation polled every 10 s while running, stopping or paused with calls finishing, readiness for a draft, uploads once; `useInsightsRange`: activity, trends and health, loaded after first paint and reloaded only on a range or bucket change or Refresh); `useDialogA11y` and `useModalFocus` are thin callers of web-ui's `useDialogFocus`. `useCustomerSearchDefaultCallingCode` is the customer-search country picker's default (docs/customer-history.md CH5): `GET /proxy/agency/customers/options` read at most once per page load, +91 while it loads and on any failure.

The soft phone (docs/softphone.md §7): `useSoftphone` is its state machine on a station connection the host owns (`/dialer/phone` or the switched campaign station). It never opens a socket or the microphone; it reads the host's `manual_call` frames, calls the soft-phone routes, and tells the host's audio which call is live. The call on screen is the newest copy from the frame, the HTTP answers and `GET /softphone/bootstrap` (re-read after every reconnect), compared by `newerCall` with the frame winning a tie. It owns the number, Call and its refusals (the override prompt for SP1 / SP2), the debounced call-details and notes saves, the outcome with the station's disposition rules plus `call_live` / `fields_required`, Mark DNC, hang-up and the ringback, and finish mode (`finishOnly`: the flag off per the host, the bootstrap's `softphone_enabled` or a `softphone_disabled` dial refusal; nothing can start a call, everything that finishes one stays). `useAgencyStation` accepts any `StationSocketBootstrap` (a soft-phone session has no campaign), keeps the last `manual_call` frame as `manualCall` (malformed frames are dropped with a diagnostic), and feeds `useStationUnloadGuard`'s new `busyRef` so a tab cannot close silently over a soft-phone call during `break`. `useBreakQueue` adds `requestSoftphone` (`POST /sessions/:id/softphone`, queued like a break) and `softphoneRejection`. `useFeatureFlagEnabled` reads one client flag and fails closed with no provider (`SOFTPHONE_FLAG`); `useStationMediaFormat` turns `agency_console_alaw8` into the station socket's format (`alaw8`, else `pcm16`). `useSoftphone` is tested through `SoftphoneScreen.test.tsx` (`components/softphone/`).

Call audio (`media=alaw8` by default, `pcm16` the fallback; `utils/agencyMedia.ts`): `useAgencyStation` names the format on every upgrade (`mediaFormat` option and result), reads binary as `ArrayBuffer`, sends A-law as binary and refuses a frame in the other format, and turns to `pcm16` for good on 1008 `invalid_media` or JSON `media` on an `alaw8` socket. `useAudioCapture` builds the one capture worklet in the socket's format and switches it in place (`setFormat`); `useAudioPlayback.playAlaw` decodes through `utils/alaw8/g711.js` into the same 16 kHz scheduler as `play`; `useAgencyAudio.sync` takes the station's `format`.

Files: `agencyStation/types.ts`, `useAbandonClips.ts` (a campaign's abandon clip picker: the account's clips and `upload_available`, read per account, an older read never landing over a newer one; `upload` adds the new clip at the top and resolves to the result), `useAccounts.ts`, `useAgencyAudio.ts`, `useAgencyCarriers.ts`, `useAgencyCues.ts`, `useAgencyNotes.ts`, `useAgentFloor.ts` (Live floor's floor read every 5 s on `usePolledRead`, B28b: from local midnight, one at a time, Retry and Make available's reload overtaking a tick's read in flight, stale after two failed periods, stopped by a 403 until Retry or a new scope or role), `useAssignmentModes.ts` (Live floor: each campaign's assignment mode, read once per campaign and status for the late-callbacks rows that could offer Give to free agents, LF30), `useHelpChime.ts` (Live floor: Need help's chime once per new request, silent at the first read, its per-browser setting, LF31), `useDailyRead.ts` (the polled "today" read Today so far and the promises share, on `usePolledRead`: today's window from local midnight, a minute's period, today's figures kept through a failed refresh, local midnight; a 403 stops it only when asked, until Retry), `useNow.ts` (`useNow`, the shared repainting clock, on a period and while active: the campaign floor's second, Live floor's 5 s risk clock and its cards' time in state; `usePageVisible`), `usePromisesToday.ts` (today's promises on `useDailyRead`, Today so far's window and minute, B28b, stopped by a 403 until Retry), `usePolledRead.ts` (the polling core under the floor and the daily reads: the scope with the role, one read at a time per scope with a read asked now (a new scope, midnight, `reload`) overtaking one in flight and an older answer never landing nor freeing the newer read's slot, the period, a return that reads only old figures, the last answer kept through failures (a reader's rule decides) and stale after N periods, the 403 stop when asked, the optional turn-of-day read), `useAtLocalMidnight.ts` (a timer to the viewer's next local midnight, so Today so far and the promises read the new day at once), `useAgencyStation.ts`, `useAgentAttempts.ts`, `useAgentCallerIds.ts` (one campaign's dedicated caller IDs, read behind `agency.supervise` whatever the contact-assignment flag, with set and clear), `useAgentPerformance.ts`, `useAgentRoster.ts`, `useAudioCapture.ts`, `useAudioPlayback.ts`, `useBestHours.ts`, `useBreakQueue.ts`, `useCallAnalysisProfiles.ts`, `useCallNotesAutosave.ts`, `useCampaignCrumbs.ts` (also remembers the campaign for search's recent campaigns, `useRememberCampaignVisit.ts`), `useCampaignTabBadges.ts` (the campaign tab bar's on-shift and overdue counts, one read per campaign every 30 s shared by every screen, which the detail page's poll keeps current), `useCampaignContribution.ts`, `useCampaignInsights.ts`, `useCustomerSearchDefaultCallingCode.ts`, `useCustomerSearchRun.ts` (the customer-history search, shared by `CustomerSearchBox` and `GlobalSearch`), `useDialActivityDisplay.ts` (late binding's hidden dials as the idle slot and the rail show them: `dial_activity` with a 4 s hold over the gap between dials, `DIAL_GAP_HOLD_MS`), `useDialogA11y.ts`, `useDoubleKey.ts` (`E` then `E` within `DOUBLE_KEY_MS`, the one keyboard gesture that ends a call, shared by `HoldToConfirmButton` and the station's `useRingingStop`: a held key's auto-repeat is not a second press; ignored in a text field, with a modifier, under `suspended` or when another handler took the key; Escape, the window losing focus and focus going into a text field call it off; tests in `__tests__/hooks/useDoubleKey.test.tsx`), `useDispositionSubmit.ts`, `useFeatureFlagEnabled.ts`, `useGateReaders.ts` (the flag and capability readers a navigation gate needs, failing closed outside their providers), `useHomeAcks.ts` (the signed-in reader's Home "Got it"s per user, tenant and account, in browser storage, shared by the page and the badges, forgotten in the tab at sign-out, B28a), `useHomeBoard.ts` (Home's one board read, shared by Home, the sidebar badge and the Campaigns page's Active cards per tenant, account and role, and its refreshes: every 10 s on Home and on the Campaigns page while a campaign is active, once a minute for the badge elsewhere; stale after two periods of failed reads, stopped by a 403, B28a), `useInboundCall.ts`, `useInboundQueue.ts`, `useMarkMissedHandled.ts` (Mark handled on a missed inbound row for the Call log and My calls: the refusal copy, the missed-calls badge refresh and the list's reload), `useKeepInViewport.ts` (nudges a top-bar popover back on screen before paint and on resize: the switchers), `useLatestRef.ts`, `useLazyBlobAudio.ts`, `useMediaQuery.ts`, `useModalFocus.ts`, `useMountedRef.ts`, `useNavGate.ts` (the one memoised input to every navigation gate: role, fail-closed readers and, when asked, the Missed-calls rule; the sidebar, top bar, tab bar, search, Settings, not-found), `usePermission.ts`, `usePhoneNumbers.ts`, `usePostHogIdentify.ts`, `useRedialCarry.ts`, `useRefetchOnReturn.ts`, `useRenderAt.ts` (one render at the next instant a leaf's words change, then none: 07 to 08, 02b's banner going, the call-later list's minutes), `useRepaintTick.ts`, `useRosterIngest.ts`, `useCustomerFileDrop.ts` (taking a customer file by drop or picker for New campaign and Add contacts: one at a time, the picker cleared after each pick so the same file can be tried again, CS7), `useSearchCampaigns.ts` (search's campaign list, kept per tenant and account for the session and read again in the background when over a minute old, cleared on sign-out, B28), `useServerClock.ts`, `useSoftphone.ts`, `useSpeech.ts` (AS13: read aloud with `speechSynthesis` in an `en-IN` voice where there is one, and `stop` for a screen change, and Speak a note with the browser's speech recognition, hidden where it has none), `useStationUnloadGuard.ts`, `useUnsavedChangesGuard.ts` (asks before leaving a page with unsaved edits, campaign Settings and New campaign: adds a blocker to the navigator's one stack (`utils/navigationBlockers.ts`), which holds in-app navigation and, in `UrlScopeContext`'s history listener, Back and Forward before the router hears them; `beforeunload`; the console has no data router, so no `useBlocker`), `useTeam.ts`, `useTodaySoFar.ts` (Home's one grouped read for today on `useDailyRead`, B28a), `useVisibleInterval.ts`, `useZoneToday.ts` (today in a zone for Compare agents and Team performance: turned each minute, on return and at local midnight), `useHeldCampaigns.ts` (the account's campaigns plus the archived one a Reports link holds, and a campaign's name by id), `useWrapupRedial.ts`

Agent station redesign, supervisor side: `useFloorAlerts.ts` (AS16: `GET /proxy/agency/floor/alerts` on `usePolledRead` every 5 s while the tab is visible, one read at a time, stopped by a 403, nothing once reads have failed for two periods; for `SupervisorAlerts`), `useCampaignColumns.ts` (BE-6: a campaign's customer-list columns for Settings' facts pickers, from its newest three completed imports' `context_columns`, its lineage root's too, read once by an editor once the campaign has loaded (no root and an unloaded root are the same read); `latest`, the newest import's columns only, "the latest upload" a fact is added from and checked against (AS19 S9); `loading`, `failed` (not the same as no upload) and `ready`, with `reload` to try again; not loading while disabled; and `useCampaignSampleRows`, a few customers' columns for the samples and the script's preview, cancelled when the page goes). `useHelpChime` keeps one set of heard alerts for the page (`heardFrom` in `utils/agency/floorAssist.ts`: the page's first read of a kind only notes it; after that a key no read has heard chimes once), shared by the shell's chime and Live floor's, so a help request chimes once whichever read sees it first (Need help keyed by session and `raised_at`, `helpChimeKey`); every mounted chime follows a toggle in any of them (the shell's and Live floor's are one setting, the page's choice read first so a chime mounted later agrees where storage is blocked).

`useCampaignStaffing.ts` (who can be picked to call on a campaign and who is, CS10; `applyStaffing` assigns and unassigns the difference with the campaign page's routes, and `staffingFailureMessage` says what it could not do; New campaign applies it after a save, Settings with its save bar). Tests: `__tests__/hooks/useCampaignStaffing.test.tsx`.

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/hooks/agencyStationWsUrl.test.ts` | 7 |
| `apps/console/src/__tests__/hooks/agentSurfacesStrictMode.test.tsx` | 9 |
| `apps/console/src/__tests__/hooks/tenantListHooks.test.tsx` | 6 |
| `apps/console/src/__tests__/hooks/useAgencyStation.alaw8.test.ts` | 19 |
| `apps/console/src/__tests__/hooks/useAgencyStation.manualCall.test.ts` | 5 |
| `apps/console/src/__tests__/hooks/useAgencyStation.media.test.ts` | 10 |
| `apps/console/src/__tests__/hooks/useAgencyStation.test.ts` | 84 |
| `apps/console/src/__tests__/hooks/useAgentFloor.test.tsx` (and Retry while a tick's read is in flight reads at once, the older answer never landing) | 11 |
| `apps/console/src/__tests__/hooks/useAgencyStation.dialActivity.test.ts` (the `dial_activity` frame: follows dials, cleared by `reserved`, restated by `ready`, a malformed or other-campaign frame dropped, the customer ringing in with the connector's real frames) | 8 |
| `apps/console/src/__tests__/hooks/useAgencyStation.ringback.test.ts` (AS25 through the station's frame handlers: `dial_activity`, `ready`, `reserved`, `bridged` before connect, `released`, a wrap-up redial, predictive, inbound and soft-phone calls) | 28 |
| `apps/console/src/__tests__/hooks/useDailyRead.test.tsx` (an older scope's answer never lands nor frees the newer read's slot; a 403 stops the asking only when asked; an answer with nothing honest to print) | 3 |
| `apps/console/src/__tests__/hooks/useDialActivityDisplay.test.ts` (the 4 s gap hold between hidden dials, dropped on `reserved` or leaving the waiting slot) | 8 |
| `apps/console/src/__tests__/hooks/useAudioCapture.test.ts` | 24 |
| `apps/console/src/__tests__/hooks/useAudioPlayback.alaw.test.ts` | 4 |
| `apps/console/src/__tests__/hooks/useAbandonClips.test.tsx` | 5 |
| `apps/console/src/__tests__/hooks/useCallAnalysisProfiles.test.tsx` | 9 |
| `apps/console/src/__tests__/hooks/useCampaignInsights.test.tsx` | 13 |
| `apps/console/src/__tests__/hooks/useCampaignSampleRows.test.tsx` (Settings' sample customers: the first three contacts' columns, nothing while disabled, no detail read once the page has gone, an older campaign's answer never landing) | 4 |
| `apps/console/src/__tests__/hooks/useDoubleKey.test.tsx` (the shared E then E: fires once inside the window, a held key's repeat ignored, text fields and Ctrl/Cmd/Alt ignored, Escape, blur and focus moving into a text field call it off, `suspended`, `enabled`, `resetKey`, element scope) | 18 |
| `apps/console/src/__tests__/hooks/useKeepInViewport.test.tsx` | 6 |
| `apps/console/src/__tests__/hooks/useMediaQuery.test.ts` | 3 |
| `apps/console/src/__tests__/hooks/useMountedRef.test.tsx` | 3 |
| `apps/console/src/__tests__/hooks/useNow.test.tsx` (moves on its period, stands still while inactive and reads the time at once on activation; the page's visibility) | 3 |
| `apps/console/src/__tests__/hooks/usePolledRead.test.tsx` (the overtaking read keeps its slot when the overtaken one answers; the midnight read only with `turnOfDay`; a failure after a refusal's Retry with nothing kept) | 3 |
| `apps/console/src/__tests__/hooks/usePromisesToday.test.tsx` | 6 |
| `apps/console/src/__tests__/hooks/useRepaintTick.test.ts` | 4 |
| `apps/console/src/__tests__/hooks/useServerClock.test.ts` | 16 |
| `apps/console/src/__tests__/hooks/useStationMediaFormat.test.ts` | 4 |
| `apps/console/src/__tests__/hooks/useTodaySoFar.test.tsx` | 6 |
| `apps/console/src/__tests__/hooks/useVisibleInterval.test.ts` | 7 |
| `apps/console/src/__tests__/hooks/useCompareRead.test.tsx` (a key's last error kept while that key is read again, cleared for a new key) | — |

### `apps/console/src/pages/`

The campaign's analytic tabs (decisions IN1, IN13, docs/insights.md) are `agency/campaign-detail/insights/`: `InsightsPanel`, mounted once by the detail page for Overview, Calls, Agents (under the floor and staffing), Callbacks and Health with a `view` prop, so the reads and the range survive moving between them (range bar kept in the URL as `?range=today|yesterday|7d` or `?from=&to=` days in the campaign zone and carried by the tab bar between those tabs, Refresh, Print after the tab's range reads have loaded, the as-of-now stamp; each tab loads only the range reads it shows, stickily), `InsightsHeadline` (one component per status; the draft checklist with a Fix link per check), `OverviewSection` (the six headline figures, each marked "now" or the range, the "Needs your attention" list and a card per detail tab), and one component per section (roster and progress, allocation, calls and outcomes, callbacks, overrides, agents, trends, health and compliance, recording and analysis), each table with a client-side CSV. `CampaignFacts` holds the meta line, `LifecyclePanel` and `CampaignHistory` (lifecycle and upload history, read once, on the Settings tab). `CampaignLandingRedirect` sends `/agency/campaigns/:id`, `…/performance` and `…/insights` to Overview for `agency.supervise` and to Agents for everyone else.

Pages: `agency/` (agent home and station, campaigns and their tabs, contacts, attempts, activity, analytics, performance, DNC, login and the agent join page), `auth/` (including `JoinPage.tsx`, the workspace invite claim page at `/join/:token`), `calls/`, `campaigns/` (campaign composer; `campaigns/agency/AssignmentFields.tsx` is the Assignment editor `CampaignBehaviourSection` shows while `agency_contact_assignment_enabled` is on), `settings/` (the Settings hub, decision B28: `SettingsLayout` with its "Find a setting" filter on `consoleSearch.ts`'s words, `SettingsIndexRedirect`, `useSettingsNav`, `ProfileSettingsPage`; analysis profiles, email notifications, soft phone, inbound routes), `LegacyAppRedirect.tsx` (an old `/app/<page>` URL to `/settings/<page>`), `AppHomeRedirect.tsx` (`/app`, the home decision), `team/`, `agency/CustomerHistoryPage.tsx` (customer history, `/agency/customers` and `/dialer/customers`; next to the components in `components/agency/customers/`), `accounts/` (the Accounts page at `/settings/accounts`: the tenant's accounts with their call limits, switching, and New account for a tenant-wide `account.create` seat, followed by a panel to invite the new account's supervisor).

The agent station (`agency/AgentConsolePage.tsx`, `/station`), redesigned (`docs/agent-station.md`, AS1–AS20; screens, copy and keys in `docs/agent-station/design-spec.md`): one screen per agent state. `utils/agency/stationView.ts` turns the agent state, the socket's connection state and a few client facts (the device checks, Finish work asked) into the screen (01 Start of day to 12 Open on another device), its band, its one main action bottom right, Need help (every working screen, BE-9; back to 04 and 05 for the session when an older server answers `help_not_on_call`) and ⋮ More; the page composes it from `components/agency/station/` over the unchanged flows (`useAgencyConsole`, join, hang-up, DNC, help, breaks, redial, notes, soft phone, inbound). Controls that do not belong to a state are hidden, not disabled, except Save before a tile is picked. The station's root does not repaint on a clock: its timers are leaves, and 07 becomes 08 by one render at the limit. Banners sit under the band on screen and after the controls in the DOM. The customer card (`utils/agency/stationCustomer.ts`) reads the typed facts (`attempt.facts`, BE-6: ₹ only on read `money`, "20 Nov" only on read `date`, a phone number by the one phone rule, everything else as uploaded; Full and Half read the `amount_due` fact), the 03b call-later tag (`attempt.callback`, BE-4) and the masked number (`phone_display`, AS9), and falls back to phase 0's name and place guesses from an older server. On a campaign that chose its facts (AS19, `context_display.facts` an array, R8) it is the chosen card: headed `facts.name` else "Customer" with the number under it (R9), each tile named `label ?? column`, the six types written as the station writes them (money, number, date, phone masked as set, yes / no), no Last call tile (R7); the On call side column is `clamp(320px, 36%, 420px)`. Under the full card, More details (AS20, `MoreDetails` in `components/agency/station/StationCustomer.tsx`): the server's `facts.more` minus the tiles drawn (`moreDetails`), closed at first, 4 rows (`MORE_DETAILS_STEP`) per downward gesture aimed at the page while its end is in sight, one per gesture (`MORE_DETAILS_GESTURE_GAP_MS`) and per `MORE_DETAILS_PAUSE_MS`, "Show all" / "Hide" (which holds), kept per call (by the attempt's id); the frame's footer (`StationFrame`'s `StationFoot`) stays at the bottom of a large enough window and sets the page's scroll padding to its height. The script (`utils/agency/stationScript.ts`, `components/agency/station/StationScript.tsx`, BE-8) is "First, say this" on 03 and the steps on 04 ("N of M done", a click marks a step and those before it, fresh each call, a speaker per line), filled by the contract's rule over the domain's `scriptPieces` (an unknown `{word}` kept; a missing value left out, or on a chosen campaign "<label> not given", skipped by Read aloud, AS19 R5). My day, the call-later list and Finish work's line (`pages/agency/station/useMyDay.ts`) read `GET /proxy/agency/my-day` (`api/agencyStats.ts` `getMyDay`) and fall back to today's my-stats and my-contacts on any error, as the app does; the third tile is Will pay, else Numbers dialled. Tile pictures are the supervisor's pick drawn with the shared `TileIcon` (`packages/web-ui`), the flag and label guesses only when none is sent (`utils/agency/stationTiles.ts`, `components/agency/station/stationIcons.tsx`). An inbound call (`components/agency/inbound/InboundCallView.tsx`) and the soft phone (`components/softphone/StationSoftphone.tsx`) render the station's frame and band themselves (`sideViewBand` in `stationView.ts`) with bodies in the station's look: the outbound customer card, Last calls, the note, the station's tiles and one main button bottom right (`components/agency/station/SideCall.tsx`, words in `utils/agency/sideViewCopy.ts`), with Finish work in ⋮ More while the soft phone is idle; the join screens are `components/agency/station/StationJoinScreens.tsx`. Every refusal, notice and save announcement is the station's own words keyed on the server's code (`stationCopy.ts`, AS15). Test helper `__tests__/helpers/agentReads.ts` reads the contract's agent read samples (`packages/contracts/fixtures/agent/reads.json`) so the station's tests run against the same my-day answers as the server and the app.

Settings › Calls (docs/call-log.md §5): `settings/CallsSettingsPage.tsx` (`/settings/calls`, `agency.calls.manage`; the switch "Every call must belong to a campaign", what it needs, the confirm before switching on, the count of calls filed under none; and `settings/CallingWindowSection.tsx`, the calling hours for calls with no campaign inside the organisation's ceiling, its rules and words in `utils/callSettings/accountCallingWindow.ts`, docs/security.md SEC19c), its words in `utils/callSettingsCopy.ts`, its client `api/callSettings.ts` (`putCallingWindow`). The same setting elsewhere in the console: the soft phone's "Save this call to (required)" (`hooks/useSoftphone.ts`, `components/softphone/StationSoftphone.tsx`, words in `utils/agency/sideViewCopy.ts`), "Filed under" with Change at the end of an inbound call (`hooks/useInboundCall.ts`'s `filing`, `components/agency/inbound/InboundCallView.tsx`), the route editor's "Campaign for unknown callers" (`settings/inbound-route/RouteUnknownCallersCard.tsx`, `utils/inbound/routeForm.ts`), the greyed untagged settings on Settings › Soft phone, and the Stop and Archive warnings (`hooks/useUnknownCallerRoutes.ts`, in `useCampaignLifecycle` and `useCampaignArchive`). Tests: `pages/CallsSettingsPage.test.tsx`, `api/callSettings.test.ts`, `utils/accountCallingWindow.test.ts`, and the suites named in docs/call-log.md §5.

Settings › Integrations (docs/integrations.md §4, MV17): `settings/IntegrationsSettingsPage.tsx` (`/settings/integrations`, `agency.integrations.manage`; `agency_automations_enabled` read by the page, off showing a link already made with Disconnect only, MV19: the key form (a password field, the shape checked first), the connected link's facts in plain words, Re-check, Replace key, Disconnect with its confirm, a failed link's words with Try again), its words in `utils/integrations/integrationsCopy.ts`, the flag in `utils/integrations/automationsFlag.ts`, the client in `api/integrations.ts`. Tested by `src/__tests__/pages/IntegrationsSettingsPage.test.tsx`; the entry and its search words by `navRouteGates.test.ts` and `consoleSearch.test.ts`.

A campaign's automation run log (docs/integrations.md §7, MV62): `pages/agency/AgencyCampaignAutomationsPage.tsx` (`/agency/campaigns/:id/automations`, the Automations tab: the runs newest first, the status and rule filters, Show more, the empty states, a line with the automations flag off), `components/agency/automations/AutomationRunsTable.tsx` (the table and the status chip, a word and an icon, never colour alone) and `CallAutomationRuns.tsx` (a call's runs on the attempt's Call page, read by `attempt_id`), with `AutomationRunsTable.module.css`; the words in `utils/integrations/automationRunsCopy.ts`; whether the tab is shown in `hooks/useCampaignAutomationsShown.ts` (the flag, else the shared one-row probe `useCampaignTabBadge('automationRuns')`); the client in `api/automationRuns.ts`, the types re-exported by `types/automation-runs.ts`. Tested by `src/__tests__/pages/AgencyCampaignAutomationsPage.test.tsx`, `src/__tests__/components/CallAutomationRuns.test.tsx`, `src/__tests__/utils/automationRunsCopy.test.ts` (the words for every reason in the contract's closed list, the generic line, the Details line), cases in `CampaignTabs.test.tsx` and `utils/agencyCampaignTabs.test.ts`; the route and its search words by `navRouteGates.test.ts` and `consoleSearch.test.ts`. "Needs attention" for the campaign's automations (MV180): `components/agency/automations/AutomationsNeedAttention.tsx`, in the strip under the campaign bar (`pages/agency/campaign-detail/useCampaignChrome.tsx`); tested by `src/__tests__/components/automations/AutomationsNeedAttention.test.tsx`.

The rule editor (docs/integrations.md MV85–MV95, campaign-setup.md CS22–CS25, campaign-templates.md CT24–CT26): in `components/agency/automations/`, `WhatsAppRuleEditor.tsx` (one rule: the number, the template with its language and why one cannot be sent, a row per text parameter from the server's catalogue for the rule's trigger, a roster column or fixed text, the example, Remove), `OutcomeWhatsAppRules.tsx` ("Then send WhatsApp" for one outcome, the gate's line `GateLine`, and `OtherAutomationRules`, the rules it does not edit, read-only), `UnansweredWhatsAppRules.tsx` (each unanswered outcome, under Purpose & buttons' Advanced), `TemplateAutomationsSection.tsx` (an account template's section), `AutomationRuleEditor.tsx` ("Then run automation": the automation picked from the linked account's list, its values by name, MV140–MV146) and `CampaignAutomationRules.tsx` (the campaign's own changes, under Agents & timing's Advanced and at the end of a template's section, MV145), `AfterEachCallRules.tsx` (the rules on any finished call, each a sentence with its on/off, MV176) and the parts of `AutomationRuleEditor.tsx`: `RuleConditionsEditor.tsx` ("Only if", MV177), `AutomationSummaryView.tsx` ("What it does" and its state, MV179) over `useAutomationDetail.ts`, `AutomationDetailsEditor.tsx` ("This campaign’s details", MV178) and `HowOftenField.tsx`, with `ColumnField.tsx`, `NumberField.tsx` and `AutomationRules.module.css`; `AutomationEditorContext.tsx` (`useAutomationEditor`: the flag, the link read, the two reads made once when an editor first asks; each page provides it around Purpose & buttons: `AgencyCampaignSettingsPage`, `CampaignBuilderPage`, `CampaignTemplateEditorPage`). The form rules in `utils/integrations/automationRuleForm.ts` (which rules are edited, a new rule, a template picked, the rules following the buttons, `automationRuleFindings`, `ruleFieldMessages`) and `utils/integrations/automationRuleWords.ts` (a read-only rule in words), `utils/integrations/automationConditions.ts` ("Only if": facts, operators, values, words) and `utils/integrations/automationDetails.ts` (the details, the warnings, how often); the rules are `CampaignConfigState.automationRules`, checked by `validateConfig` and sent by `buildConfigPayload` only with `automationRules: true` (MV93); the reads in `api/integrations.ts`. Tested by `src/__tests__/components/automations/RuleEditor.test.tsx`, `src/__tests__/components/automations/AutomationRuleEditor.test.tsx`, `src/__tests__/components/automations/AfterEachCallRules.test.tsx`, `src/__tests__/components/automations/TemplateAutomationsSection.test.tsx`, `src/__tests__/utils/automationDetails.test.ts`, `src/__tests__/utils/automationRuleForm.test.ts`, `src/__tests__/pages/AgencyCampaignSettingsPage.automations.test.tsx`, `src/__tests__/pages/CampaignBuilderPage.automations.test.tsx`, and cases in `campaignTemplateForm.test.ts` and `campaignTemplateTabs.test.ts`.

Soft-phone pages (docs/softphone.md §7; the supervisor's list and call detail are the next entry). `agency/SoftphonePage.tsx` is `/dialer/phone`, full-viewport and outside the console shell, gated like `/station` and reading `agency_softphone_enabled` itself (off: it rehydrates only an existing soft-phone session in this account, into finish mode, else is unavailable; a session in a sibling account of the tenant, which the server will not reopen here, can still be closed, with that session's account): it opens a soft-phone session (`break/soft_phone` from birth) through `agency/softphone/useSoftphoneSession.ts`, connects the station socket for it, warms playback and probes the microphone on the agent's first gesture, and renders `SoftphoneScreen` in the station's frame (its screens before that, opening, did not open, open in another account and still on the calls, in the station's frame and words too: `JoinFrame`, `SOFTPHONE_PAGE_COPY`); an agent live on a campaign is refused (`session_on_campaign`) and offered the switch on that session, sent with the session's account and, for a sibling account the console can switch to, followed by moving the console to that account and its station (otherwise the screen says where the session is and offers no switch); with the flag on, a soft-phone session open in a sibling account is refused (`session_on_softphone`) and the page offers to close it there with that account (`closeSoftphoneSession`) and open one here, or to move the console to that account. In the station, `agency/station/useStationSoftphone.ts` (SP7) decides when the station is on the soft phone (`break/soft_phone`, or after a reload `session.on_softphone` from the soft-phone bootstrap; whatever the flag map says, so the flag turned off leaves finish mode rather than an ordinary break) and owns Return to campaign (`POST /sessions/:id/softphone/return`, disabled with its reason while a call is live or owes its outcome); `AgentConsolePage` then renders `StationSoftphone` (the soft phone in the station's look) inside the station's frame and band, with Back to my calls bottom right and Finish work in ⋮ More, shows `SoftphoneJoinScreen` (`components/agency/station/StationJoinScreens.tsx`) for `session_on_softphone` (`useStationJoin`'s `onSoftphoneElsewhere`, with **Close the soft phone and start here**: `closeSoftphoneAndJoin` runs `agency/softphone/closeSoftphoneSession.ts`, which reads the soft-phone bootstrap and closes nothing while a call there is live or owes its outcome, then leaves that session with its own account, the refusal's `account_id`, and joins), and suspends the station's shortcuts (`useStationShortcuts`'s `suspended`); `useAgencyConsole` routes a manual call through the same audio `sync` (`audioTarget`) and exposes `pendingSoftphone`, `requestSoftphone` and `softphoneRejection` to the action bar. A campaign's soft-phone calls are in its Call log (`agency/AgencyCampaignAttemptsPage.tsx`, one list with type chips, CL11, docs/call-log.md), with the inbound calls filed under it and the To follow up view of its open missed calls (Mark handled and Call back on each row, a missed call and its call back lit together; §4 there); an inbound row opens `agency/AgencyInboundCallPage.tsx` (`/agency/campaigns/:id/calls/inbound/:callId`: the caller's path, the outcome or the follow-up, the voicemail, and the shared `CallDetailView`); `/agency/campaigns/:id/manual-calls` redirects there with the Soft phone chip on (`CampaignManualCallsRedirect`). `settings/SoftphoneSettingsPage.tsx` is Settings → Soft phone (`/settings/softphone`): the untagged outcome list, the call-fields editor (keys locked once saved), summary profile, recording and default caller ID, editable with `agency.softphone.manage` and read-only otherwise. `agency/AgentAttemptsPage.tsx` (My calls) lists the agent's soft-phone calls with their other calls under the Soft phone chip (`?view=softphone`, the old tab's URL, opens it), and `agency/DncPage.tsx` adds at a scope the operator chooses (every campaign, this account, one campaign; `agency/dnc/dncPageCopy.ts` holds its sentences, `utils/dncScopeWords.ts` the scope words every surface shares, DS1–DS7), and its copy says exactly what the soft phone checks, with an audited override (SP1), where `agency_softphone_enabled` is on. `agency/AgencyContactDetailPage.tsx` lists, below a roster contact's attempts, the soft-phone calls that matched it (`GET /softphone/calls?contact_id=`), where the flag is on and the caller holds `agency.supervise` (below it the list would hold only the caller's own calls).

Files: `AppHomeRedirect.tsx`, `LegacyAppRedirect.tsx`, `accounts/AccountsPage.module.css`, `accounts/AccountsPage.tsx`, `accounts/RenameAccountRow.tsx` (rename in place, AX1), `team/AccountSeatsPicker.tsx`, `team/MemberAccessModal.tsx` and `team/accountAccess.ts` (Account access and the several-account invite, AX4–AX10), `accounts/CreateAccountModal.tsx`, `accounts/NewAccountInvite.tsx` (after New account: invite the person who'll run it, into that account only, role starting on Supervisor), `agency/AgencyAnalyticsPage.module.css`, `agency/AgencyAnalyticsPage.tsx`, `agency/AgencyArchivedCampaignsPage.tsx` (Archived campaigns, AR1–AR7: the account's archived campaigns newest archived first, a page at a time, each opening its campaign, with Restore for `agency.campaigns.write`), `agency/AgencyAttemptCallPage.module.css`, `agency/AgencyAttemptCallPage.tsx`, `agency/AgencyCampaignActivityPage.module.css`, `agency/AgencyCampaignActivityPage.tsx`, `agency/AgencyCampaignAttemptsPage.module.css`, `agency/AgencyCampaignAttemptsPage.tsx`, `agency/AgencyCampaignContactsPage.module.css`, `agency/AgencyCampaignContactsPage.tsx`, `agency/AgencyCampaignDetailPage.module.css`, `agency/AgencyCampaignDetailPage.tsx`, `agency/AgencyCampaignRosterPage.module.css`, `agency/AgencyCampaignRosterPage.tsx`, `agency/AgencyCampaignSettingsPage.module.css`, `agency/AgencyCampaignSettingsPage.tsx`, `agency/AgencyCampaignStatusBadge.tsx`, `agency/AgencyCampaignsPage.module.css`, `agency/AgencyCampaignsPage.tsx`, `agency/AgencyContactDetailPage.module.css`, `agency/AgencyContactDetailPage.tsx`, `agency/AgencyHomeRedirect.tsx`, `agency/AgencyInboundCallPage.module.css`, `agency/AgencyInboundCallPage.tsx`, `agency/AgencyJoinPage.tsx`, `agency/AgencyLoginPage.module.css`, `agency/AgencyLoginPage.tsx`, `agency/AgentAttemptsPage.tsx` (`/dialer/attempts`, My calls: the agent's frame around `MyCallsList`), `agency/AllCallsPage.tsx` (`/agency/calls`, the account's All calls: the Call log's list, `CallLogList`, at the account's scope; and `SoftphoneCallsRedirect`, where `/agency/softphone` now lands), `agency/AgentConsolePage.tsx`, `agency/AgentHomePage.module.css`, `agency/AgentHomePage.tsx` (the agent's work picker at `/dialer`: the station's frame and band, one big tile per list with its status, call-laters today and one way in; the one-list redirect, the arrivals and the gates), `agency/AgentPerformancePage.module.css`, `agency/AgentPerformancePage.tsx`, `agency/CallerIdPicker.module.css`, `agency/CallerIdPicker.tsx`, `agency/CustomerHistoryPage.tsx`, `agency/DncPage.module.css`, `agency/DncPage.tsx`, `agency/CallbacksPage.module.css`, `agency/CallbacksPage.tsx` (Callbacks, LF1, LF22, LF32: the account's open callbacks from `GET /callbacks`, Overdue and Due later today tabs and a campaign filter in the URL, keyset Load more, never a number), `agency/HomePage.tsx` (Live floor, B28a and LF1: the header and campaign filter, the tiles, Needs you now, the campaign cards, the agents; the floor ranked once on one 5 s risk clock for the cards and the break rows), `agency/live-floor/AgentGrid.tsx` (a card per agent from the floor read, B28b: in the page's one ranking by the campaign floor's risk, memoised cards whose time in state alone ticks each second (not while the tab is hidden), Listen through the shell's listen, Make available through the campaign floor's drawer, Talk and Send reminder through the page's message dialog while floor assist is on, Join call coming soon (LF8); an agent asking for help first and red, "Needs help", LF28), `agency/live-floor/AgentsPanel.tsx` (the state chips, the grid's filter once the floor answers, the Need help chip while floor assist is on; each campaign's figures until then), `agency/live-floor/CampaignsPanel.tsx` (a card per active campaign with Pause and Resume, who paused it, and "N will pay"; a `FloorPane`), `agency/live-floor/FloorPane.tsx` (Needs you now's and Campaigns' card, LF40: the heading fixed, the body scrolling inside a fixed height except on a phone-width page, the faded edge and "N more below", which brings the first hidden item to the top), `agency/live-floor/LiveFloor.module.css`, `agency/live-floor/LiveFloorHeader.tsx` (the clock and the filter), `agency/live-floor/LiveFloorKpis.tsx` (the five tiles; Phase 2's `agents` and `willPay`, and late callbacks from `lateCallbacksFigure`), `agency/live-floor/LateCallbacksDialog.tsx` (Give late callbacks to free agents: preview, the question and receivers, commit, the stale preview confirmed again, the pool refusal, LF30), `agency/live-floor/MessageDialog.tsx` (Talk to agent and Send reminder: 1 to 500 characters with a counter, the refusals in words, LF29), `agency/live-floor/NeedsYouNow.tsx` (Home's attention rows as Live floor shows them, with Need help's Listen, Talk and I'm coming, Send reminder, Give to free agents and the chime's toggle, and a row for an agent disconnected past 20 s, BE-11; a `FloorPane`), `agency/live-floor/ComingToDesk.tsx` (BE-9's one-press answer to Need help on its row and card: "I am coming to your desk." through the supervisor-message route, a toast for sent or refused), `agency/SoftphonePage.tsx`, `agency/campaign-detail/CampaignDetailHeader.tsx`, `agency/campaign-detail/CampaignLandingRedirect.tsx`, `agency/campaign-detail/insights/ActivitySections.tsx`, `agency/campaign-detail/insights/AgentsSection.tsx`, `agency/campaign-detail/insights/AllocationSection.tsx`, `agency/campaign-detail/insights/CampaignFacts.tsx`, `agency/campaign-detail/insights/HealthSection.tsx`, `agency/campaign-detail/insights/Insights.module.css`, `agency/campaign-detail/insights/InsightsChart.tsx`, `agency/campaign-detail/insights/InsightsHeadline.tsx`, `agency/campaign-detail/insights/InsightsPanel.tsx`, `agency/campaign-detail/insights/InsightsParts.tsx`, `agency/campaign-detail/insights/OverviewSection.tsx`, `agency/campaign-detail/insights/RosterSection.tsx`, `agency/campaign-detail/insights/TrendsSection.tsx`, `agency/campaign-detail/insights/UploadsSection.tsx`, `agency/campaign-detail/useAgencyCampaignDetail.ts`, `agency/campaign-detail/useCampaignLifecycle.tsx` (the header's start, pause, resume and stop, with the Stop confirmation and the warning before Resume, AW1–AW3; shared by the Monitor tabs, Settings and Live floor's campaign cards), `agency/campaign-detail/useCampaignArchive.tsx` (the header's Archive, with its confirmation, and Restore, AR1–AR7), `agency/campaigns-home/ActiveCampaignCard.tsx`, `agency/campaigns-home/CampaignRow.tsx`, `agency/campaigns-home/GetStarted.tsx`, `agency/campaigns-home/Rules.tsx`, `agency/campaigns-home/useArchivedCampaigns.ts` (the Archived campaigns list, and the Campaigns page's count for its link to it), `agency/campaigns-home/useActiveCards.ts` (the Campaigns page's Active cards from Home's board, one read per refresh, B28a), `agency/campaigns-home/useCampaignsHome.ts`, `agency/station/useDncAction.ts`, `agency/station/useHangup.ts`, `agency/station/useRingingStop.ts` (`E` then `E` stops a call while it rings, with no button on Call coming, AS11; the keys are `hooks/useDoubleKey.ts`, as On a call's End call), `agency/station/useStationExit.ts`, `agency/station/useStationJoin.ts`, `agency/station/useStationShortcuts.ts`, `agency/station/useStationSoftphone.ts`, `agency/station/useStationHelp.ts` (Need help's raise and cancel and what the station says about the request, LF24; `refusal` in the station's own words), `agency/station/useDeviceChecks.ts` (Start of day's microphone probe, asked and let go at once, and the headset guess from the device labels, spec 01), `agency/station/useMyDay.ts` (My day, the call-later list and Finish work's line from `GET /proxy/agency/my-day`, falling back to today's `my-stats` and `my-contacts` on any error; read on join, each minute, at midnight and back on Ready), `agency/useAgencyConsole.ts`, `auth/JoinPage.tsx`, `auth/LoginPage.module.css`, `auth/VerifyEmailPage.tsx`, `calls/CallDetailPage.module.css`, `campaigns/agency/AbandonmentCeilingFields.tsx`, `campaigns/agency/AssignmentFields.tsx`, `campaigns/agency/BreakLimitsEditor.module.css`, `campaigns/agency/BreakLimitsEditor.tsx` (Settings › Agents' break limits, LF27), `campaigns/agency/CallingHoursFields.tsx`, `campaigns/agency/CampaignBehaviourSection.module.css`, `campaigns/agency/CampaignBehaviourSection.tsx`, `campaigns/agency/CampaignBuilderPage.module.css`, `campaigns/agency/CampaignBuilderPage.tsx` (New campaign on the four setup steps, CS1: the step cards, the current step only, the footer's block line with Go to, Save as draft, and on the last step the Ready line and Start campaign, which saves, staffs and starts, CS10, CS15), `campaigns/agency/ColumnMapper.module.css`, `campaigns/agency/ColumnMapper.tsx`, `campaigns/agency/DispositionCatalogEditor.tsx`, `campaigns/agency/IngestSummary.module.css`, `campaigns/agency/IngestSummary.tsx`, `campaigns/agency/OutcomeDispositionMap.tsx` (the builder's and settings' "Unanswered calls" editor: each unanswered outcome mapped to one of the campaign's outcomes, OD1–OD8; a mapping follows its catalog row through every code edit, `followCatalogEdit` in `utils/agencyCampaignConfigForm.ts`), `campaigns/agency/RetryPolicyTable.tsx`, `campaigns/agency/WrapupFields.tsx`, `campaigns/agency/builderErrors.ts` (which of New campaign's steps holds a config finding or a refused field, and what the footer says about it), `campaigns/agency/builderFlow.ts` (New campaign's walk over the setup steps, the Name & number gate, the default carrier), `campaigns/agency/configFieldErrors.tsx` (field errors keyed by body path, and `focusFirstFieldError` for "Fix" and "Show me"), `campaigns/components/ComposerSection.module.css`, `campaigns/components/ComposerSection.tsx`, `settings/AnalysisProfilesPage.module.css`, `settings/AnalysisProfilesPage.tsx`, `settings/ListeningSettingsPage.module.css`, `settings/ListeningSettingsPage.tsx`, `settings/NotificationSettingsPage.module.css`, `settings/NotificationSettingsPage.tsx`, `settings/ProfileSettingsPage.module.css`, `settings/ProfileSettingsPage.tsx`, `settings/SettingsIndexRedirect.tsx`, `settings/SettingsLayout.module.css`, `settings/SettingsLayout.tsx`, `settings/SoftphoneSettingsPage.module.css`, `settings/SoftphoneSettingsPage.tsx`, `settings/analysisProfileForm.ts`, `settings/useSettingsNav.ts`, `team/InviteModal.tsx`, `team/MemberActionsMenu.tsx`, `team/ResendInviteModal.tsx`, `team/TeamPage.module.css`, `team/TeamPage.tsx`, `team/inviteForm.tsx` (the invite request and its analytics, the role picker and the hand-off, shared by `InviteModal` and `NewAccountInvite`), `team/inviteScope.ts` (an invite's account: no default, "All accounts" only as a deliberate pick, an account-scoped inviter held to their own, or offered none when the page cannot tell which), `team/teamInvites.ts`, `team/teamRoles.ts`

Campaign Settings, agent station (`docs/agent-station.md`; `agency/AgencyCampaignSettingsPage.tsx`, the four setup tabs of `docs/campaign-setup.md`): the daily target (AS6) and the customer's number, Full number or Hidden number (`PHONE_DISPLAY_LABELS`, the activity log's words too, AS9), are switches on Agents & timing (`setup/AgentsTimingStep.tsx`, its rows `setup/AgentScreenRows.tsx`, which the template editor's agent screen uses too); the card is on Customers (`campaigns/agency/CustomerFactsEditor.tsx`: AS19's card, the name and the line under it, then up to 4 chosen facts (`context_display.facts`) each with its name (16 letters at most), its script key (kept on rename) and one highlight, reordered by drag, buttons or arrow keys, picked from the latest upload's columns with sample values (`useCampaignColumns`, `useCampaignSampleRows`), and the column types (six), then More details (AS20: the latest upload's other columns, each ticked shown or not into `more_hidden`, Show all and Hide all, its sample as agents see it and how it is read, a phone-looking column saying so); a campaign without `facts` opens with what agents see today (`legacyFactFields`, the old amount-due and due-date columns typed money and date, a guessed name written as `roles.name` on save); names matched ignoring case as the server matches them) and Script, on Purpose & buttons (`campaigns/agency/ScriptEditor.tsx`: BE-8's opening line and up to 12 steps, counters, AS19's per-campaign keys: tinted, a `{` list, chips at the caret, unknown keys underlined with their fixes, and "As the agent reads it" drawn with the station's own formatter); one stylesheet, `campaigns/agency/StationSettings.module.css`. Their rules are `utils/agency/stationSettings.ts`; each is sent only when it changed, its live findings hold Save, and a refusal lands on its field. Outcomes (`DispositionCatalogEditor`, `icons` on the campaign forms) and break reasons (`BreakLimitsEditor`, `icons`) take their tile picture (BE-13, `TileIconPicker`). New campaign's Purpose & buttons step offers the Collections set as its Payment reminder starting point (AS4, `utils/agency/collectionsStarter.ts`, `utils/campaignSetup/purposePresets.ts`), which replaces the outcomes on the form. New campaign's column mapper (`campaigns/agency/ColumnMapper.tsx`, rules in `utils/agencyColumnMapping.ts`) keeps "On the card" on New campaign only: its picks become the new campaign's first facts (unique default names and keys, the guessed name and line under it written as roles instead, with a note saying so), saved before the import (AS19); after that the card is edited in Settings.

Campaign setup (CS1–CS21, `docs/campaign-setup.md`): the four steps New campaign and a campaign's Settings share, controlled (state in, changes out), in `campaigns/agency/setup/`: `NameNumberStep.tsx` (step 1, the name, then `CallerNumbersBlock.tsx`: the carrier when there is a choice, the caller IDs as cards), `CustomersStep.tsx` (step 2, the upload of an Excel or CSV file by drop or picker, the check that starts itself when the phone column is sure, the chips, the duplicates chip's Change to Check duplicates on (CS49), the line after an import (CS8), the card's columns as switches; CS6–CS9; the sheet an Excel file was read from in `campaigns/agency/SheetNotice.tsx`, shared with Add contacts, CS7), `PurposeButtonsStep.tsx` (step 3, the starting points, the buttons as sentences, the agent's view, the full editor and the automatic outcomes under Advanced; CS2–CS4) with `OutcomeButtonList.tsx`, `OutcomeRuleEditor.tsx` and `AgentButtonsPreview.tsx`, `AgentsTimingStep.tsx` (step 4, who calls, the hours, the one "doesn't pick up" rule, the agent screen, Advanced; CS10–CS14) with `AgentPicker.tsx`, `CallingHoursBlock.tsx` (the hour presets or Custom, and the day pills), `UnansweredRuleBlock.tsx` (the one rule's sentence, or the differing rules with "Use one rule for all") and `AgentScreenRows.tsx` (`WrapupRow`, `RecordingRows`, `AgentScreenRows`: the agent screen's rows, one export per settings section), each step with its `.module.css`. The blocks that edit exactly one template section are exported so the template editor (CS21) edits each section with the same block, and `PurposeButtonsStep` takes `framed={false}` to sit inside a template section's card. Steps 1, 3 and 4 take `sectionSources` (`sectionSources.ts`, `SetupSectionSources`: a node per template section key) and place each at the heading of the block that edits that section (CS18); step 3 also takes `buttonsReplaced`, bumped when the page replaced the buttons, which starts its rows' own state afresh. Tests: `__tests__/pages/campaignSetup/{NameNumberStep,CustomersStep,PurposeButtonsStep,AgentsTimingStep,AgentPicker}.test.tsx`; New campaign's own are the `CampaignBuilderPage*` files below, which share `__tests__/pages/campaignBuilderFixtures.tsx`.

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/pages/AccountsPage.test.tsx` | 29 |
| `apps/console/src/__tests__/pages/AccountsPage.rename.test.tsx` (rename in place, AX1) | 13 |
| `apps/console/src/__tests__/pages/InviteModal.account.test.tsx` (with "Several accounts…", AX10, and the hand-off read from the seat the invitation was issued on) | 19 |
| `apps/console/src/__tests__/pages/MemberAccessModal.test.tsx` (Account access, AX4–AX9, AX14) | 19 |
| `apps/console/src/__tests__/pages/AgencyAnalyticsPage.test.tsx` | 23 |
| `apps/console/src/__tests__/pages/AgencyAttemptCallPage.test.tsx` (with Try again for supervisors only, docs/call-log.md §11) | 29 |
| `apps/console/src/__tests__/pages/AgencyCampaignActivityPage.test.tsx` | 51 |
| `apps/console/src/__tests__/pages/AgencyCampaignAttemptsPage.test.tsx` (the campaign Call log, docs/call-log.md: the rows a call list cannot show, the filters in the URL and the drill-downs' own links, the type chips and their counts, a row of each type, what a live and a finished campaign open on and the empty states, the soft-phone status filter, the old Soft-phone calls URL's redirect; the Inbound and To follow up chips, an inbound row answered and missed, Mark handled and Call back, a missed call and its call back lighting each other; every time with AM / PM in capitals, the date fields switched off under To follow up) | 103 |
| `apps/console/src/__tests__/pages/AgencyInboundCallPage.test.tsx` (the inbound Call page: who rang and why it is in this log, the caller's path in order, the outcome or the follow-up, the voicemail, the trail, Call back's prefill with and without the missed call's id, a purged call and one that is not this campaign's; every time with AM / PM in capitals) | 11 |
| `apps/console/src/__tests__/pages/AgencyCampaignContactsPage.test.tsx` (and check, review, Import N contacts, the downloads, the import compared with its check, IM1–IM3; the check's expiry, a check already imported followed to its import, the skipped download cut short, Import again after a failed or stopped import while the check is valid, analytics: a check is never a completed import, a failed check says so) | 42 |
| `apps/console/src/__tests__/pages/AgencyCampaignDetailPage.test.tsx` | 110 |
| `apps/console/src/__tests__/pages/AgencyCampaignRosterAssignment.test.tsx` | 14 |
| `apps/console/src/__tests__/pages/AgencyCampaignRosterPage.test.tsx` | 27 |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsAssignment.test.tsx` | 15 |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsPage.carrier.test.tsx` | ~7 |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsPage.test.tsx` | 111 |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsPage.station.test.tsx` (What agents see and Script, AS6, AS9, BE-6, BE-8, BE-13: nothing of the station sent when untouched, a target sent and cleared with `null`, held out of 1–2,000, its refusal on the field; both number previews and masked sent; the script's chips at the caret, counters, twelve steps, an unknown placeholder held, refusals on the opening and the step; the facts' columns from the newest completed imports, read once after the campaign loads (a retry campaign's one read naming its root), hidden ones left out, merged into the stored display, one column in two roles held, refusals on the role and the column, no list yet; outcome and break pictures picked, removed and sent, a refused picture on its row; AS19: the script held on a key the card lacks, "Add as a fact" saving card and script together, the sample read with "not given"; a legacy card pre-filled once the columns are read (loading, Try again), sending nothing until changed, saved as facts with the old roles dropped and their columns typed; Save held while a removed fact is in the script, "Put it back", a removal and its key in one save; the server's refusals on the role, the fact and its column, cleared when the facts move; focus and announcements after a fix (S9); the save's words "Saved. Agents see this when they next start work." (S8); AS20: a More details tick or type saved past a finding about the card, merged into the stored display with the campaign left on the old card and its script read as on it (R5), a change to the card still held) | 34 |
| `apps/console/src/__tests__/pages/AgencyCampaignSettingsPage.breakLimits.test.tsx` (Settings › Agents' break limits, LF27: the built-ins for a campaign with none, typed limits checked and holding Save, every other field kept, a cleared limit's key left out, nothing sent when no limit changed, the server's 400 on the row it names, a reserved entry) | 14 |
| `apps/console/src/__tests__/pages/AgencyCampaignsPage.test.tsx` | 40 |
| `apps/console/src/__tests__/pages/AgencyArchivedCampaignsPage.test.tsx` (AR1–AR7) | 11 |
| `apps/console/src/__tests__/hooks/useCampaignArchive.test.tsx` (AR1–AR7) | 5 |
| `apps/console/src/__tests__/pages/AgencyContactDetailPage.test.tsx` | 31 |
| `apps/console/src/__tests__/pages/AgencyHomeRedirect.test.tsx` | 7 |
| `apps/console/src/__tests__/pages/AgencyJoinPage.test.tsx` | 57 |
| `apps/console/src/__tests__/pages/AgencyLoginPage.test.tsx` (with the notice after `session_too_old`, SEC33) | 40 |
| `apps/console/src/__tests__/pages/AgentAttemptsPage.test.tsx` (My calls as one list, docs/call-log.md §7: the chips and what each asks for, the old `?view=softphone` URL, a hidden number shown as it arrived, no call page and Play only on a row marked playable, one recording at a time, To follow up's two parts and its empty words, with a campaign chosen too, Mark handled, Call back reading a hidden number's Missed row by its id only when pressed, the To follow up badge following the live Missed count; §12: the outcome filter offered, sent, refused and cleared, a customer's chip, its removal and focus, the way back, the refusals' one way out, the empty words opened from See calls) | 56 |
| `apps/console/src/__tests__/pages/AllCallsPage.test.tsx` (the account's All calls: the Campaign column, "No campaign" and "Before the rule", the Campaign filter, each row's own page, To follow up's words, no export, the floor, `/agency/softphone` landing on it) | 12 |
| `apps/console/src/__tests__/pages/AgentConsolePage.assignment.test.tsx` | 10 |
| `apps/console/src/__tests__/pages/AgentConsolePage.audio.test.tsx` | 54 |
| `apps/console/src/__tests__/pages/AgentConsolePage.dialActivity.test.tsx` (late binding's hidden dials on Ready and in the band, from the server's frame sequences: "Calling a customer…", the unanswered count, the gap hold, `reserved`, `ready`, paused, break, No calls right now, early binding unchanged) | 20 |
| `apps/console/src/__tests__/pages/AgentConsolePage.ringback.test.tsx` (AS25 on the page, under StrictMode: Go available unlocks the cue context the ring plays into, ring → connect, knocks → ring → connect, Call tones off) | 7 |
| `apps/console/src/__tests__/pages/AgentConsolePage.callbackDnc.test.tsx` | 31 |
| `apps/console/src/__tests__/pages/AgentConsolePage.cueVisual.test.tsx` | 24 |
| `apps/console/src/__tests__/pages/AgentConsolePage.redial.test.tsx` | 38 |
| `apps/console/src/__tests__/pages/AgentConsolePage.renders.test.tsx` | 7 |
| `apps/console/src/__tests__/pages/AgentConsolePage.retry.test.tsx` | 9 |
| `apps/console/src/__tests__/pages/AgentConsolePage.softphone.test.tsx` (with the soft phone in the station's look: the keypad and Call faded with its reason, the customer's card while calling, the ringing warning, End call held, On call, What happened?'s tiles and Save's reasons, Don't call again asked first) | 37 |
| `apps/console/src/__tests__/pages/AgentConsolePage.stationExit.test.tsx` | 43 |
| `apps/console/src/__tests__/pages/AgentConsolePage.test.tsx` (one state, one screen; the keyboard path through a whole call; focus once per call; the hang-up, the refusal, the missed release, the queued break, 12 and 10) | 42 |
| `apps/console/src/__tests__/pages/AgentConsolePage.screens.test.tsx` (the redesign's screens the older files do not reach: Start of day's checks and 01b, Enter as the main action, My day from my-day and its fallback, the call-later list and Finish work's line, the tiles and follow-up, Save before a tile is picked, Save & take break, Which break?'s limits, read aloud and Speak a note, 04's card; 03 and 04 with typed facts, the call-later tag, the masked number and the script; 04 with AS19's chosen facts and "not given" in What to say; the supervisor's tile pictures drawn with the shared `TileIcon`) | 26 |
| `apps/console/src/__tests__/pages/AgentConsolePage.review.test.tsx` (the console station review's fixes: a refused break said on Which break? by its code, by Take break and by Save & take break, which then saves nothing; `E` `E` while a call rings and on a call; `A` and Need help on Start of day and 01b; the supervisor's hold after Save; 05d's red ring and banner; the call cut by the internet; 08's static spoken subtitle; `R`; the queued break's ✕ failing or finding the break started; Which break? closing for a call; Read aloud off a live call and stopped on a screen change; My calls masking from ⋮ More) | 24 |
| `apps/console/src/__tests__/components/stationTimers.test.tsx` (02b's banner goes after 6 s on one timer and leaves none; the call-later list renders again only when a minute changes it; 07's break clock a quiet dash, marked empty, until the break's start is known) | 5 |
| `apps/console/src/__tests__/components/stationContrast.test.ts` (05d's red ring on its white pill at 4.5:1 or more in both themes of every palette, from the tokens, each a plain hex; the script's "not given" pill likewise, AS19 S10) | 2 |
| `apps/console/src/__tests__/components/stateColoursCss.test.ts` (one state, one colour, AS1, LF42: Live floor's chip dots, and the Agents tab, the occupancy bar, Insights' Now column and the handled-call cost taking the same token per state; chart bars and their swatches `accent-fill`) | 11 |
| `apps/console/src/__tests__/components/templateSourceChipsCss.test.ts` (Review's section source chips told apart, the campaign's not in the template's accent, none in the live colour) | 3 |
| `apps/console/src/__tests__/pages/AgentConsolePage.floorAssist.test.tsx` (floor assist on the station, LF24–LF26: Need help offered, raised, cancelled, every refusal, restored from `ready.help`, answered and cleared only for its own `raised_at`; supervisor messages as text, announced politely, never taking focus, one at a time under the band with the rest counted and after the call controls in the DOM; the polite region never clobbered, the same words said again, one region through a move to an inbound call; no "cancelled" for an answered request; the break against its limit, 07 and 08; LF39's events: `surface` and `on_call` by the screen (a campaign call ringing, bridged, owing its outcome; inbound offered and connected), messages once per id) | 43 |
| `apps/console/src/__tests__/pages/SoftphonePage.floorAssist.test.tsx` (LF39 (a): Need help and supervisors' messages on `/dialer/phone`, behind the flag: raise, cancel, answered, expired, restored on reconnect, refusals; messages once per id with `on_call`) | 13 |
| `apps/console/src/__tests__/pages/useStationHelp.telemetry.test.tsx` (LF39 (c), through the real reducer: each Need help event once per request across reconnects, slow replies, a cancel won or lost, a failed raise, an older request's expiry before a new raise's reply; nothing for `session_ended`; no names or ids; frames in one render, the 60 s window and the press under a real clock offset; only the request's own failure refused, a token failure `network`) | 54 |
| `apps/console/src/__tests__/pages/AgentHomePage.test.tsx` (the redirect, arrivals, refusals and gates; the tiles: call-laters from my-day, no way into a stopped list, the keyboard, no jargon) | 35 |
| `apps/console/src/__tests__/pages/AgentPerformancePage.test.tsx` | 51 |
| `apps/console/src/__tests__/pages/AnalysisProfilesPage.test.tsx` | 9 |
| `apps/console/src/__tests__/pages/AppHomeRedirect.test.tsx` | 5 |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.carrier.test.tsx` (the carrier beside the numbers: shown only with a choice, sent in full, the numbers filtered by it, locked once the draft exists, a refusal said in words on Name & number) | — |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.config.test.tsx` (the editors under Purpose & buttons and Agents & timing and what Save as draft sends: the outcome editor, wrap-up, the abandonment limit, the retry table, the hours, the agent screen and break limits, recording and the call summary with their refusals, and the Payment reminder starting point (the Collections set, AS4)) | 60 |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.findings.test.tsx` (a setting that holds the save: on its field live, on its step card, beside Save with Show me or Go to, held back while Name & number is incomplete; a server refusal sent to the step with its field) | — |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.flow.test.tsx` (the header and Cancel, the four step cards and the Name & number gate, the footer from step to step and on a phone, focus and the step analytics, the double-drop lock, the leave guard) | — |
| `apps/console/src/__tests__/pages/CampaignBuilderPage.test.tsx` (Customers and the draft: the check that starts itself, Add N customers and the draft it creates, a failed check or import and the retry, the card’s columns saved before the import, the mapper and the summary as composed, the draft notes and the leave dialog; staffing on save, the Ready line, and Start: its order, its refusals and a staffing failure) | 51 |
| `apps/console/src/__tests__/pages/ColumnMapper.dedupe.test.tsx` (Check duplicates on; opened from the duplicates chip, CS49) | 18 |
| `apps/console/src/__tests__/pages/ColumnMapper.card.test.tsx` (AS19: "On the card" on New campaign only, its picks as the first facts) | 3 |
| `apps/console/src/__tests__/pages/DncPage.test.tsx` (the add's stated scope, the scope filter, what a removal un-blocks and what still blocks it where; DS1–DS7) | 42 |
| `apps/console/src/__tests__/pages/InsightsPanel.test.tsx` | 24 |
| `apps/console/src/__tests__/pages/JoinPage.test.tsx` | 43 |
| `apps/console/src/__tests__/pages/NotificationSettingsPage.test.tsx` | 22 |
| `apps/console/src/__tests__/pages/RecordingSection.test.tsx` (SEC80: every recording fetched through the API) | 7 |
| `apps/console/src/__tests__/pages/SettingsHub.test.tsx` | 37 |
| `apps/console/src/__tests__/pages/SoftphonePage.audio.test.tsx` | 5 |
| `apps/console/src/__tests__/pages/SoftphonePage.test.tsx` (its screens before the soft phone opens in the station's frame, with no jargon and no server sentence) | 32 |
| `apps/console/src/__tests__/pages/SoftphoneSettingsPage.test.tsx` | 8 |
| `apps/console/src/__tests__/pages/TeamPage.a11y.test.tsx` | 1 |
| `apps/console/src/__tests__/pages/TeamPage.accountLabel.test.ts` | 3 |
| `apps/console/src/__tests__/pages/TeamPage.actionErrors.test.tsx` | 5 |
| `apps/console/src/__tests__/pages/TeamPage.actionsMenu.test.tsx` (with Account access, AX4) | 19 |
| `apps/console/src/__tests__/pages/TeamPage.analytics.test.tsx` | 2 |
| `apps/console/src/__tests__/pages/TeamPage.inviteHandoff.test.tsx` | 33 |
| `apps/console/src/__tests__/pages/TeamPage.resendInvite.test.tsx` | 46 |
| `apps/console/src/__tests__/pages/TranscriptSection.test.tsx` | 7 |
| `apps/console/src/__tests__/pages/VerifyEmailPage.returnPath.test.tsx` | 6 |
| `apps/console/src/__tests__/pages/agencyRoutes.test.tsx` | 14 |
| `apps/console/src/__tests__/pages/dialerEntryRoutes.test.tsx` | 15 |
| `apps/console/src/__tests__/pages/joinRoutes.test.tsx` | 6 |
| `apps/console/src/__tests__/pages/useAgencyConsole.cues.test.ts` | 17 |
| `apps/console/src/__tests__/pages/useAgencyConsole.test.ts` | 12 |
| `apps/console/src/__tests__/pages/useAgencyConsole.wrapup.test.ts` | 16 |

### `apps/console/src/pages/agency/softphone/`

A soft-phone call's page and the session hook `/dialer/phone` opens with (docs/softphone.md §7). `SoftphoneCallDetailPage` is `/agency/softphone/calls/:callId`, behind `agency_softphone_enabled` on top of the `/agency` subtree's gates: the call view with the outcome, who saved it, the agent's call details and any override note; its trail goes back through All calls. The account's list of soft-phone calls is All calls (`pages/agency/AllCallsPage.tsx`, docs/call-log.md §7) since 2026-11-22; `/agency/softphone` redirects there with the Soft phone chip on.

Files: `SoftphoneCallDetailPage.tsx`, `closeSoftphoneSession.ts`, `useSoftphoneSession.ts`

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/pages/SoftphoneSupervisor.test.tsx` (a soft-phone call's page) | 5 |
| `apps/console/src/__tests__/pages/HomePage.test.tsx` (and a card's stale Pause or Resume reading the board at once; the grouped calling-hours Got it held per campaign across the filter; Needs you now and Campaigns in their scroll panes, every row and campaign counted) | 56 |
| `apps/console/src/__tests__/pages/HomePage.assist.test.tsx` (Live floor's Phase 3: Need help's row, red card and chip, the chime once per new request, muted and without storage, Talk and Send reminder and each refusal; Need help raised with no call said as it was raised on the row and the card, I'm coming in one press from either and its refusal (BE-9); a dropped screen past 20 s a row, its card saying for how long (BE-11); Give to free agents previewed then committed, only the plan's receivers counted and named, never on pool, a stale preview confirmed again, nothing while the flags are off; Needs you now not re-rendered by a floor read that only moves the server clock, Listen on the latest one; `agency_supervisor_message_sent` with its `kind` for Talk, Send reminder and I'm coming, nothing on a refusal (LF39)) | 29 |
| `apps/console/src/__tests__/pages/HomePage.floor.test.tsx` (Live floor's Phase 2: the cards ranked and filtered, Listen, Make available and its drawer read from each floor, Join coming soon and no Talk or Send reminder with floor assist off, the fallback, Retry after a refusal, the server's clock, breaks over the limit off the badge and their Got it, a break crossing the limit on its card and in Needs you now together, an equal read re-rendering no card, an open Need help read again re-rendering none, Agents working, Will pay, who paused; a call being put through as Call coming in its own colours and chip, the chip kept with nobody in it, LF42) | 29 |
| `apps/console/src/__tests__/pages/FloorPane.test.tsx` (Live floor's two panes: the heading outside the scroll box, "N more below" counted and counting down as it scrolls, the reveal bringing the first hidden item to the top and focusing it or the box, less motion jumping) | 8 |
| `apps/console/src/__tests__/pages/CallbacksPage.test.tsx` (the account's list: rows with no number, tabs and filter in the URL, Load more with each row once, a late answer dropped, empty (naming a campaign the board does not), error and refusal) | 13 |
| `apps/console/src/__tests__/pages/InboundRecordings.test.tsx` | 11 |
| `apps/console/src/__tests__/pages/InboundRouteEditor.voicemail.test.tsx` | 8 |

### `apps/console/src/types/`

Type re-exports of `@magick-agency/contracts` for console modules; `softphone.ts` re-exports the soft phone's wire types (`api/agency/softphone.ts` in contracts).

Files: `agency-activity.ts`, `agency-call-log.ts`, `agency-campaign.ts`, `agency-insights.ts`, `agency-spine.ts`, `agency-stats.ts`, `agency.ts`, `auth.ts`, `call-analysis-profile.ts`, `call.ts`, `dnc.ts`, `feature-flags.ts`, `invite.ts`, `notifications.ts`, `phone-number.ts`, `softphone.ts`, `team.ts`, `webrtc-call.ts`

_No dedicated test files._

### `apps/console/src/utils/`

Pure UI helpers: permissions, vocabulary, the campaign carrier choice (`agencyCarriers.ts`: options named by alias plus the account's label, never a vendor name; which caller IDs belong to the chosen carrier account; the copy for a carrier pause, one table keyed by the contract's `CarrierAccountPauseReason` that Insights, the Activity trail and the health strip all read, or a credential that is not active), wrap-up, disposition submit, cue preferences, transcript preferences, the Insights range and more. The soft phone's own helpers are in `softphone/` (next entry); here `agencyAgentSurfaces.ts` adds `SOFTPHONE_SURFACE` and `agentSurfacesFor` (the fourth agent screen, kept out of the fixed `AGENT_SURFACES`), `agencyCampaignTabs.ts` the Soft-phone calls screen (the campaign Call log with its Soft phone chip on, CL11) with a `flag` that `canOpenCampaignScreen` checks, and `agencyStationReducer.ts` the `manualCall` slot and its `manual_call` action. `format/` is the one rendering of counts, percentages and plurals (`number.ts`, display locale `en-IN`), durations (`duration.ts`: live timers floor, aggregates round), dates with cached formatters (`date.ts`), a named zone's wall clock (`zone.ts`) and calling days (`weekdays.ts`). `agency/` holds `metrics.ts` (`ratio`, `ratePct`, `stateShares`, `ON_SHIFT_STATES`) and the pieces the large agency modules were split into — `agentWindows`, `buckets`, `agentReadouts`, `roster/`, `overview/`, `config/` — each re-exported by its original module so import paths are unchanged. `agency/insights/` is the Insights tab's pure layer: every rate (`rates.ts`: null on a zero denominator, withheld below 25 as "Not enough calls yet", decision IN5), the range in the campaign zone and in the URL (`range.ts`), every drill-down link (`links.ts`), the CSV builder (`csv.ts`, RFC 4180), the polling rule (`polling.ts`), its copy (`copy.ts`) and the Overview's rules (`overview.ts`: the "Needs your attention" list and the detail tabs' teaser lines, IN13). Customer history's words are `customerHistoryCopy.ts`, its last answer held in memory `customerHistoryStore.ts`, and the box's recent searches `customerSearchRecent.ts` (one list for every mounted box, a `storage` event for other tabs). Contact assignment's words are `agencyAssignmentCopy.ts` (the supervisor's side) and `agencyMyContactsCopy.ts` (the agent's own-contact refusals, retry blocks and when Call and Retry not reached are offered); `agencyAssignmentOps.ts` is the roster's assignment tools as pure functions (each operation's form, its wire shape, the row selection).

Files: `agencyCustomerFile.ts` (the customer upload's shared words and rules, CS7: the picker's accept list and label, the sheet notice, the busy line, a refusal's words with the 413 a proxy writes, the download name), `accountCreateAccess.ts` (who may create accounts: the `account.create` role on a tenant-wide seat, the server's rule), `consoleNav.ts` (the console's navigation model, B28: the work sections and their tabs, Take calls (the link out to `/dialer`), the Settings entries and where `/settings` opens, each with its gate, the active entry, the breadcrumb and the phone's back crumb, `/app` → `/settings` and the analytics product per path; `navRouteGates.test.ts` checks every offer against its route for every role and flag, and that every path offered is a route `App.tsx` itself declares), `consoleSearch.ts` (what the console's search finds and the Settings hub's "Find a setting" filters, B28: pages from `consoleNav.ts`'s tabs, Settings entries with the words people type, campaigns, each campaign's own pages (its tabs, History and Soft-phone calls, found by their old names too), the campaign Settings sections its page has, Customer history and a phone number, each under its destination's gate), `navigationBlockers.ts` (the one stack of navigation blockers per navigator, wrapping its `push`, `replace` and `go` once: `useUnsavedChangesGuard` adds to it, `UrlScopeProvider` asks it about Back and Forward, and `force` passes it), `recentCampaigns.ts` (search's recent campaigns: five per tenant and account in this browser's storage, cleared on sign-out), `agency/agentReadouts.ts`, `agency/abandonmentCeiling.ts`, `agency/resumeWarning.ts` (the warning before Resume and the header's line on a guardrail pause, AW1–AW3: when it asks, by the guardrail's own rule from the domain, and its words), `agency/agentWindows.ts`, `agency/buckets.ts`, `agency/myCalls.ts` (My calls' rules, docs/call-log.md §7: the chip in the URL and the old `?view=softphone`, the chips, each row's words, a callback's due line, the empty words), `agency/callLog.ts` (All calls' paths, words and empty states beside the campaign Call log's rules, docs/call-log.md: the chip, the soft-phone status and every-date in the URL, the dates a campaign opens on, which chips show (Inbound and To follow up among them), What happened's inbound choices, the empty states, how a row of each type reads, a missed call's follow-up and the pair it makes with its call back), `agency/inboundCallPage.ts` (the inbound Call page's words: the headline, the caller's path line by line, the outcome and follow-up cards), `alaw8/g711.js` (+ `g711.d.ts`; plain JS, run by the capture worklet as source text: G.711 A-law and the half-band 16 ⇄ 8 kHz filters, checked against the agent app's cross-language checksums), `agency/config/callingWindow.ts`, `agency/config/configConstants.ts`, `agency/config/configValidate.ts`, `agency/home.ts` (Home's rules, B28a: the attention list in LF9's order (`HOME_RANKS`) (each campaign's stall and the Overview's rules over the board), what the badge counts, the information group, the floor rows, today's totals and success rate), `agency/homeAcks.ts` (Home's "Got it" rules, B28a: until it gets worse or the viewer's next local midnight), `agency/liveFloorAgents.ts` (Live floor's agents, B28b: a floor row on the campaign floor's rules, each against its own campaign's thresholds, the cards' order (an agent asking for help first, LF28), the chips, breaks over their reason's limit or 30 minutes as Needs you now rows (off the sidebar badge, LF33), Need help rows (`helpItems`, LF28), Agents working from the floor, Will pay summed exactly and said in lakh and crore with no currency), `agency/liveFloor.ts` (Live floor's rules, LF1: the campaign filter, the tiles, the grouped calling-hours row, the campaign cards, the agents' chips, the Callbacks page's summary and badge words), `agency/floorAssist.ts` (floor assist on Live floor, LF28–LF31: a message's length and refusals, Send reminder's words, Need help's keys and "how long ago", the chime's per-browser setting), `agency/helpChime.ts` (Need help's two-note chime on its own audio context, in the cue sink's envelope (`playCueTones`) and unlock, silent where the browser refuses, LF31), `agency/lateCallbacks.ts` (when Give to free agents is offered and its words, LF30), `agency/paneOverflow.ts` (a Live floor pane's items out of sight below its scroll box and "N more below", LF40), `agency/accountCallbacks.ts` (the Callbacks page's words over `GET /callbacks`, LF32, and a campaign's link to it: `campaignCallbacksHref`, `callbacksListCovers` (active campaigns only), `campaignCallbacksTab`), `agency/insights/copy.ts`, `agency/insights/csv.ts`, `agency/insights/links.ts`, `agency/insights/overview.ts` (the Overview's attention rules, `attentionFrom`, which Home lists too, and the tab cards), `agency/insights/polling.ts`, `agency/insights/range.ts`, `agency/insights/rates.ts`, `agency/metrics.ts`, `agency/overview/figure.ts`, `agency/overview/lifecycle.ts`, `agency/overview/pulse.ts` (the campaigns home's list-worked bar, over Home's board), `agency/reservedBreakReason.ts`, `agency/breakLimits.ts` (a break's limit for the station's countdown, and the Settings editor's model of `break_reasons`, LF26, LF27), `agency/floorAssistFlag.ts` (`FLOOR_ASSIST_FLAG`, LF11), `agency/helpTelemetry.ts` (`HelpTelemetry`: the Need help events once per request from the station's frames and answers, LF39 (c)), `agency/stationHelp.ts` (where Need help may be raised, its button's words and a message's signature, LF24, LF25; what the agent reads about a request is `stationCopy.ts`'s), `agency/stationView.ts` (the redesigned station's view model: agent state, connection and a few client facts in, one screen (01–12), its band, one main action, Need help and ⋮ More out, AS1; optional inputs where new data slots in), `agency/stationCopy.ts` (the station's own words keyed on codes, AS15, why work did not open included), `agency/agentHome.ts` (the agent's work picker, `AgentHomePage`: each list's tile, its status in plain words, the call-later line and the band for each screen, AS1, AS15), `agency/sideViewCopy.ts` (the side views' own words: an inbound call's About this call, the dial pad, Save's blocks, Don't call again's reach; `SOFTPHONE_PAGE_COPY`, `/dialer/phone`'s screens before the soft phone opens), `agency/sideViewCustomer.ts` (the customer card and Last calls for an inbound caller and a soft-phone call, by `stationCustomer.ts`'s rules: the name and place by the domain's `customerNameFrom` / `customerPlaceFrom` (AS19 S1; on a legacy campaign a name the rule cannot find by the card's guess from before AS19), the chosen tiles by `chosenFactTiles` (S6); an inbound caller's phone facts by the station's `phone_display`, a soft-phone call's by its tagged campaign's own, S3(b)), `agency/stationFormat.ts` (₹ with Indian grouping, "20 Nov", "3:00 PM", "0:25", "1h 52m"; `phoneForDisplay`, the one number format for every station screen and panel and campaign Settings' preview, the app's `stationPhone`: `+91 98765 43321` or `98••• ••321`, AS9; `groupedNumber` `1,25,000` and `factDay` `20 Nov` / `20 Nov 2027` for AS19's facts; `factPhone`, a phone fact by the domain's one phone rule, `fact-phone.ts`, R6, S3(a)), `agency/stationTiles.ts` (outcome tile layout by spec §6.2; outcome and break pictures: the supervisor's pick as a shared `TileIcon` key, else guessed from the flags and labels), `agency/stationCustomer.ts` (the customer card and Last calls: typed facts first, the call-later tag, the number by `phoneForDisplay`, phase 0's guesses from an older server, shown as written; AS19: `factsChosen` (R8), `chosenTilesInOrder`, `tileName` (`label ?? column`), `factDisplay` (a fact's text as the tile, the hover card and the script write it, "—" for no value; Settings' samples and preview use it too, R12), `fitFontSize` and `FIT_MIN_SCALE`, `factPopPlacement`, `chosenSpans` (the four-across grid), `chosenFactsFromContext` (a side view's chosen card from a roster row); AS20: `moreDetails` (the server's `facts.more` minus the tiles drawn, written by `factDisplay`), `MORE_DETAILS_STEP`, `MORE_DETAILS_PAUSE_MS`, `MORE_DETAILS_GESTURE_GAP_MS`, `nextMoreShown`), `agency/stationScript.ts` (the script's keys filled by the contract's rule over the domain's `scriptPieces`, BE-8, AS19: the campaign's allowed keys, a fact key from the tile carrying it (an older server's role tile by role), written as the card writes it; `{ kind: 'missing' }` "<label> not given" on a chosen campaign only, R5; the spoken line without it, spaces tidied), `agency/stationDevices.ts` (01's microphone and headset checks, the pure half), `agency/roster/benchmark.ts`, `agency/roster/cells.ts`, `agency/roster/columns.ts`, `agency/roster/notes.ts`, `agency/systemDisposition.ts`, `agencyActivityCopy.ts`, `agencyAgentFloor.ts`, `agencyAgentCallerIdCopy.ts` (dedicated caller ID copy: refusals, the all-dedicated warning, the settings page's `caller_id_dedicated` message, the My contacts line), `agencyAgentPerformance.ts`, `agencyAgentRoster.ts`, `agencyAgentSurfaces.ts`, `agencyAssignmentCopy.ts`, `agencyAssignmentEntry.ts`, `agencyAssignmentOps.ts`, `agencyAttemptFilters.ts`, `agencyAudioCopy.ts`, `agencyBestHours.ts`, `agencyCampaignArchive.ts` (archived campaigns, AR1–AR7: which may be archived, "Archived on … by …", the confirm's and the refused Start's words), `agencyCampaignConfigForm.ts`, `agencyCampaignContribution.ts`, `agencyCampaignControls.ts`, `agencyCampaignLineage.ts`, `agencyCampaignPerformance.ts`, `agencyCampaignRecording.ts`, `agencyCampaignTabs.ts`, `agencyCampaignsFilterParam.ts` (the Campaigns page's `?status=` filter), `agencyCampaignsHome.ts`, `agencyCarriers.ts`, `agencyCatalogSync.ts`, `agencyClock.ts`, `agencyColumnMapping.ts`, `agencyCompareTray.ts`, `agencyContext.ts`, `agencyCuePrefs.ts`, `agencyCues.ts`, `agencyDiagnostics.ts`, `agencyDispositionForm.ts`, `agencyDispositionSubmit.ts`, `agencyDncCopy.ts`, `agencyErrors.ts`, `agencyHealthStrip.ts`, `agencyIngestSummary.ts`, `agencyInviteJoinCopy.ts`, `agencyJoinConflict.ts`, `agencyLiveSession.ts`, `agencyMedia.ts`, `agencyMyContactsCopy.ts`, `agencyNotes.ts`, `agencyPadGate.ts`, `agencyPersona.ts`, `agencyPriorAttempts.ts`, `agencyRedialCopy.ts`, `agencyRetrySelector.ts`, `agencyRingback.ts` (AS25: the station's ringback while the agent's own power dial rings, and its Web Audio sink), `agencyRosterFilters.ts`, `agencySpineCopy.ts`, `agencyStaleResponse.ts`, `agencyStationExit.ts`, `agencyStationIdle.ts`, `agencyStationLiveness.ts`, `agencyStationReducer.ts`, `agencyStationWsUrl.ts`, `agencyStatsConsumers.ts`, `agencyWebAudioCueSink.ts`, `agencyWrapup.ts`, `audio-worklet-processor.ts`, `badgeText.ts` (a sidebar badge's count text, "99+" past 99), `browserStorage.ts` (`localStorage` or undefined where it throws), `campaignSettingsChanges.ts` (which settings differ between the campaign Settings form as saved and as on screen: the unsaved-changes bar's count), `campaignSettingsSections.ts` (the campaign Settings page's sections: anchor ids, labels and search keywords, IN14; `campaignSettingsSectionsFor`, which sections a campaign's page has, read by the page and by search), `customerHistoryCopy.ts`, `customerHistoryStore.ts`, `customerSearchRecent.ts`, `format/date.ts`, `format/duration.ts`, `format/number.ts`, `format/weekdays.ts`, `format/zone.ts`, `initials.ts` (the one initials rule every avatar uses), `inviteJoin.ts`, `invitedTenant.ts`, `keyboardTarget.ts`, `pageLoad.ts` (the full page load a tenant or account switch does), `permissions.ts`, `phone.ts`, `poll-backoff.ts`, `returnPath.ts`, `session.ts`, `sessionRefusal.ts`, `settingsLastVisited.ts` (the Settings page this viewer opened last, per user in `localStorage`, every access wrapped), `snake-case.ts`, `stationDevice.ts` (this page load's station device id and the discarded-page test, OS3/OS4), `switcherFocus.ts`, `switcherSearch.ts`, `tenantAccessCopy.ts` (tenant access: the fixed copy, `formatOnHoldSince`, `levelBlocksWrites`, docs/tenant-access.md §8), `tenantAccessFrame.ts` (the station frame's view validated), `transcript-prefs.ts`, `urlScope.ts` (parse, build and strip the `/t/:tenantId/a/:accountId` prefix; which pages stay unscoped is `isUnscopedPagePath` in `returnPath.ts`), `vocabulary.ts`

Agent station redesign, supervisor side: `agency/stationSettings.ts` (campaign Settings' daily target, number display, script and customer facts, AS6, AS9, AS19, BE-6, BE-8: the form read from a campaign (`factsFormOf`, a legacy campaign's pre-fill by the domain's `legacyFactFields` in the old card's order with its role columns read as money and a date, R10, S9; `isLegacyDisplay`), the name and place columns a guess resolves to (`nameColumnOf`, `placeColumnOf`, written as `roles.name` / `roles.place` on save, R1, S2), each rule the server's write applies keyed by its field path (`context_display.facts.<i>.<part>`, the server's sentences: at most 4 facts, a missing column, a phone-typed name or place (S3(e)), the stored script's lost keys), the script's allowed keys (`scriptPlaceholdersFor`) and `scriptErrors`, `replaceToken` for an unknown key's fix, the payload of only what changed with the facts merged into the stored `context_display`, the columns offered (the newest import's for a new fact, S9), column names matched ignoring case (`sameColumn`, `columnNamed`, `columnType`, one type key per column), `CONTEXT_TYPE_LABELS` for the six types, the mask preview, the caret insert; AS20: `FactsForm.moreHidden`, `moreShown`, `withMoreShown`, `withMoreAll`, `moreTypeOf` (from every sample) and `withMoreType` (a chosen type kept, Text included), `moreDetailsDisplayPayload` (a change to More details alone, its ticks or a More details column's type, merges only `more_hidden`, `order` and those columns' `types`, in the roster's spelling; `stationPlan`'s `cardSent` and `moreTyped`, from the card's columns; `stationErrors` judges the card only when it is sent), `order` extended with the latest upload's new columns), `agency/floorAlerts.ts` (AS16: an alert in plain words, minutes over and minutes disconnected counted to the read's `as_of`, unknown kinds left out, each alert's chime key), `agency/collectionsStarter.ts` (AS4: the Collections set as fresh outcomes, put in place of the form's, automatic outcomes to a missing code dropped, and its labels in a sentence for the offer, `collectionsStarterNames`). `agency/liveFloorAgents.ts` adds what an agent was doing in words (`helpDetail` from the request's `state_at_raise`, BE-9), how long a screen has been down (`disconnectedWords`, BE-11) and the disconnected Needs you now rows (`disconnectedItems`, ranked `disconnected` in `home.ts`); `agency/floorAssist.ts` the chime's shared keys (`helpChimeKey`, `helpKeys`, `heardFrom`) and `COMING_TO_DESK_TEXT`; `agencyActivityCopy.ts` names every patchable campaign setting (`CONFIG_FIELD_LABEL`, held to the server's `CAMPAIGN_PATCHABLE_COLUMNS` by its test) and `phone_display` as Full number or Hidden number (`PHONE_DISPLAY_LABELS` in `stationSettings.ts`). `agencyAgentFloor.ts` says a dropped screen in plain words on the Agents tab and in the drawer ("Disconnected", `disconnectedWords` with `disconnected_since` where the row carries it, `FloorAgentRow`). `agency/breakLimits.ts` adds a reason's picture (`withBreakIcon`, compared by `sameBreakLimits`, a refusal's row by `breakReasonsFieldCode`); `campaignSettingsSections.ts` adds `agent-screen` and `script`.

Campaign setup's rules (CS, `docs/campaign-setup.md`), pure, in `campaignSetup/`: `setupSteps.ts` (the four steps, their stable ids, titles and subtitles; `setupStepOfField`, the step a finding's field is on, for New campaign's steps and Settings' tabs alike), `ingestChips.ts` (step 2: when the phone column is sure, the chips, the duplicates chip's words and its Change (CS49), `customersContinue`, the footer's action), `cardColumns.ts` (the card's switches, CS9), `purposePresets.ts` (step 3's starting points), `outcomeRule.ts` (a button's rule as a sentence, CS3), `ruleOptions.ts` (what the rule sentences share: `RuleOption`, `delayLabel` and `optionsOf`, a select's options with a loaded value kept), `hoursPresets.ts`, `unansweredRule.ts` and `agentsTiming.ts` (step 4: the hours, the one rule, the staffing line, the Ready line and what lives under Advanced). `agencyCampaignControls.ts` also holds `lifecycleRefusalMessage`, a refused start, pause, resume or stop in words, shared by the campaign header and New campaign's Start. Tests: `__tests__/utils/campaignSetup/`.

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/utils/agencyActionErrorCodes.test.ts` | 5 |
| `apps/console/src/__tests__/utils/agencyActivityCopy.test.ts` | 110 |
| `apps/console/src/__tests__/utils/agencyOutcomeDispositions.test.ts` | 27 |
| `apps/console/src/__tests__/utils/agencyAgentCallerIdCopy.test.ts` | 7 |
| `apps/console/src/__tests__/utils/agencyAgentFloor.test.ts` (and the long-break risk on the reason's limit, never on the soft phone, LF33; `reserved` named "Call coming", LF42) | 73 |
| `apps/console/src/__tests__/utils/agencyAgentPerformance.test.ts` | 73 |
| `apps/console/src/__tests__/utils/agencyAssignmentCopy.test.ts` (with the agent's My customers words: never the server's sentence, no station jargon) | 24 |
| `apps/console/src/__tests__/utils/agencyAssignmentOps.test.ts` | 21 |
| `apps/console/src/__tests__/utils/agencyCampaignConfigAssignment.test.ts` | 19 |
| `apps/console/src/__tests__/utils/agencyCarriers.test.ts` | ~6 |
| `apps/console/src/__tests__/utils/agencyCustomerFile.test.ts` (CS7: the accept list, the download name, the sheet notice's count, first five names and the sheet named, a 413's words) | 12 |
| `apps/console/src/__tests__/utils/agencyReservedBreakReason.test.ts` | 2 |
| `apps/console/src/__tests__/utils/agencyBreakLimits.test.ts` (`breakLimitFor`, never a reserved reason, none before the bootstrap; the editor's model: built-ins, the 1–240 rule, the payload keeping every field, one setting, the 400's row; a reason's picture set and removed, a change, the refused row by sent index) | 17 |
| `apps/console/src/__tests__/utils/agencyStationHelp.test.ts` (Need help's raisable states and the message's signature; who answered and every refusal are `stationCopy.ts`'s words) | 2 |
| `apps/console/src/__tests__/utils/agencyAgentRoster.test.ts` | 82 |
| `apps/console/src/__tests__/utils/agencyAgentSurfaces.test.ts` (the work picker is My work) | 9 |
| `apps/console/src/__tests__/utils/agencyAssignmentEntry.test.ts` | 19 |
| `apps/console/src/__tests__/utils/agencyAttemptFilters.test.ts` | 30 |
| `apps/console/src/__tests__/utils/agencyAttemptRange.timezone.test.ts` | 6 |
| `apps/console/src/__tests__/utils/agencyBestHours.test.ts` | 45 |
| `apps/console/src/__tests__/utils/agencyCampaignConfigForm.test.ts` | 93 |
| `apps/console/src/__tests__/utils/abandonmentCeiling.test.ts` | 38 |
| `apps/console/src/__tests__/utils/abandonmentGrace.test.ts` (AG2: the 1–5 s choices, the words, the field's error) | 3 |
| `apps/console/src/__tests__/utils/agencyCampaignContribution.test.ts` | 54 |
| `apps/console/src/__tests__/utils/agencyCampaignControls.test.ts` | 10 |
| `apps/console/src/__tests__/utils/resumeWarning.test.ts` (the warning before Resume and the header's line on a guardrail pause, AW1–AW3) | 25 |
| `apps/console/src/__tests__/utils/agencyCampaignArchive.test.ts` (AR1–AR7) | 10 |
| `apps/console/src/__tests__/utils/agencyCampaignLineage.test.ts` | 11 |
| `apps/console/src/__tests__/utils/agencyCampaignOverview.test.ts` | 33 |
| `apps/console/src/__tests__/utils/agencyCampaignPerformance.test.ts` | 65 |
| `apps/console/src/__tests__/utils/agencyCampaignRecording.test.ts` | 35 |
| `apps/console/src/__tests__/utils/agencyCampaignTabs.test.ts` | 33 |
| `apps/console/src/__tests__/utils/callLog.test.ts` (the campaign Call log's rules: the chip, every-date marker and soft-phone status in the URL, the dates a live and a finished campaign open on, which chips show, the count line, the empty states, the old URL's redirect, how a row of each type reads; the Inbound and To follow up chips, What happened's inbound choices, how an inbound row reads, a missed call's follow-up, a missed call and its call back; All calls' paths, the old Soft-phone calls URL, the unfiled calls' link, the account's empty words) | 49 |
| `apps/console/src/__tests__/utils/myCalls.test.ts` (My calls' rules: the chip in the URL, the chips, a row's words for each type, a hidden number kept as it arrived, a callback's due line; §12: the outcome and customer filters in the URL, the chip's words, the refused filter) | 18 |
| `apps/console/src/__tests__/api/myCalls.test.ts` (My calls' read as sent: each option under the server's own key, `AGENCY_MY_CALLS_QUERY_PARAMS`, and nothing it was not asked for) | 2 |
| `apps/console/src/__tests__/utils/inboundCallPage.test.ts` (the inbound Call page's words, docs/call-log.md §4: the title and headline, the caller's path line by line for an answered and a missed call, the outcome and follow-up cards, the header facts) | 9 |
| `apps/console/src/__tests__/utils/agencyCampaignsHome.test.ts` | ~22 |
| `apps/console/src/__tests__/utils/agencyCatalogSync.test.ts` | 30 |
| `apps/console/src/__tests__/utils/agencyClock.test.ts` | 20 |
| `apps/console/src/__tests__/utils/agencyColumnMapping.test.ts` (the column mapper's rules; AS19: the "On the card" picks in the operator's order as the new campaign's facts, the guessed name and line under it written as roles and left off the facts (S2), the note when a pick became one (S9), unique 16-letter names and keys, a re-roled column dropped; AS20: the kept columns written as `order` in the file's order) | 69 |
| `apps/console/src/__tests__/utils/agencyCompareTray.test.ts` | 23 |
| `apps/console/src/__tests__/utils/agencyContext.test.ts` (the contact panel's reading of `context_display`; with AS19's facts the name and all four facts pinned (R2)) | 16 |
| `apps/console/src/__tests__/utils/agencyCuePrefs.test.ts` | 6 |
| `apps/console/src/__tests__/utils/agencyCues.test.ts` (with the inbound chime, and the get-ready hold of AS23) | 43 |
| `apps/console/src/__tests__/utils/agencyRingback.test.ts` (AS25: the station's ringback controller and its Web Audio sink: start once, stop at once, late and early binding, Call tones off, volume 0, predictive, a rehydrate, the attempt a `released` is for, inbound and soft-phone calls, the 4 ms fade inside the cue lead, the graph taken apart) | 44 |
| `apps/console/src/__tests__/utils/agencyDiagnostics.test.ts` | 4 |
| `apps/console/src/__tests__/utils/agencyDispositionForm.test.ts` | 26 |
| `apps/console/src/__tests__/utils/agencyDispositionSubmit.test.ts` | 36 |
| `apps/console/src/__tests__/utils/agencyDncCopy.test.ts` | 20 |
| `apps/console/src/__tests__/utils/dncScopeWords.test.ts` (the scope words everywhere, and who may reach every campaign; DS3, DS7) | 6 |
| `apps/console/src/__tests__/utils/agencyErrors.test.ts` (with `isSessionGone`) | 8 |
| `apps/console/src/__tests__/utils/agencyHealthStrip.test.ts` | 28 |
| `apps/console/src/__tests__/utils/agencyIngestSummary.test.ts` | 38 |
| `apps/console/src/__tests__/utils/agencyInviteJoinCopy.test.ts` | 28 |
| `apps/console/src/__tests__/utils/agencyJoinConflict.test.ts` (the conflict's parse and the mid-call rule; the words are `stationCopy.ts`'s) | 12 |
| `apps/console/src/__tests__/utils/agencyLiveSession.test.ts` | 19 |
| `apps/console/src/__tests__/utils/agencyMedia.test.ts` | 27 |
| `apps/console/src/__tests__/utils/agencyNotes.test.ts` | 43 |
| `apps/console/src/__tests__/utils/agencyPadGate.test.ts` | 11 |
| `apps/console/src/__tests__/utils/agencyPermissionMirror.test.ts` | 13 |
| `apps/console/src/__tests__/utils/agencyPersona.test.ts` | 23 |
| `apps/console/src/__tests__/utils/agencyPriorAttempts.test.ts` | 13 |
| `apps/console/src/__tests__/utils/agencyRedialCopy.test.ts` (the redial refusal codes; the words are `stationCopy.ts`'s) | 2 |
| `apps/console/src/__tests__/utils/agencyRetrySelector.test.ts` | 48 |
| `apps/console/src/__tests__/utils/agencyRosterFilters.test.ts` | 13 |
| `apps/console/src/__tests__/utils/agencyShellBoundary.test.ts` | 4 |
| `apps/console/src/__tests__/utils/agencySpineCopy.test.ts` | 13 |
| `apps/console/src/__tests__/utils/agencyStaleResponse.test.ts` | 18 |
| `apps/console/src/__tests__/utils/agencyStationExit.test.ts` (the landing arrival) | 8 |
| `apps/console/src/__tests__/utils/agencyStationIdle.test.ts` (`stationAgentLabel` and `parseDialActivity`) | 16 |
| `apps/console/src/__tests__/utils/agencyStationLiveness.test.ts` | 8 |
| `apps/console/src/__tests__/utils/agencyStationQueue.test.ts` | 7 |
| `apps/console/src/__tests__/utils/agencyStationReducer.test.ts` (with `dialActivity`) | 32 |
| `apps/console/src/__tests__/utils/stationView.test.ts` (one screen per input, the bands, one main action per screen, Need help on every working screen (BE-9), ⋮ More's items by screen, the band over an inbound call and the soft phone) | 57 |
| `apps/console/src/__tests__/utils/stationParts.test.ts` (₹ and dates, the tile layout and pictures (the supervisor's pick first), the customer card from typed facts and from guesses, the call-later tag, the masked number, Last calls, my-day's shapes and the fallback list, the script's placeholders, the device checks, the release and help words, the `en-IN` voice; a promised amount with no ₹ (PT5)) | 29 |
| `apps/console/src/__tests__/utils/agentHome.test.ts` (the work picker: each status in plain words, which lists open, the call-later line, the bands, no jargon) | 20 |
| `apps/console/src/__tests__/utils/sideViewCopy.test.ts` (the side views' words never use spec §6.6's jargon or "route", "soft phone", "inbound", "outcome"; Save's blocks; the customer card for an inbound caller, a withheld one and a soft-phone call, a legacy caller named by the guess from before AS19 when the rule finds none; the hooks' lines too: every soft-phone and inbound refusal code, the pad, Save and announcement words, the override dialog, how a call ended, the way out; never the server's sentence) | 30 |
| `apps/console/src/__tests__/utils/stationCopy.test.ts` (the station's words never use spec §6.6's jargon, and spell the British way; every refusal line for every server code, the microphone, inbound and save lines included; why work did not open, by code then status, and the switch's three failures; Need help's, the break's and the soft phone switch's and return's lines) | 22 |
| `apps/console/src/__tests__/utils/agencyStatsConsumers.test.ts` | 41 |
| `apps/console/src/__tests__/utils/agencyWrapup.test.ts` | 35 |
| `apps/console/src/__tests__/utils/agentPermissions.test.ts` | 25 |
| `apps/console/src/__tests__/utils/agentWindows.timezone.test.ts` | 8 |
| `apps/console/src/__tests__/utils/alaw8/g711.test.ts` | 39 |
| `apps/console/src/__tests__/utils/audio-worklet-processor.test.ts` | 16 |
| `apps/console/src/__tests__/utils/build-splitting.test.ts` | 2 |
| `apps/console/src/__tests__/utils/builderErrors.test.ts` (the findings counted by step, the footer’s block line; which step a finding is on is `campaignSetup/setupSteps.test.ts`) | — |
| `apps/console/src/__tests__/utils/focusFirstFieldError.test.ts` (where Fix, Go to and Show me land: live findings first, into a group, a page's own error markup) | 4 |
| `apps/console/src/__tests__/utils/builderFlow.test.ts` | — |
| `apps/console/src/__tests__/utils/consoleNav.test.ts` | 82 |
| `apps/console/src/__tests__/utils/format.test.ts` (with `upperDayPeriod` and `formatCallTimestamp`, the Call log's AM / PM in capitals) | 20 |
| `apps/console/src/__tests__/utils/insightsDrilldowns.test.tsx` | 81 |
| `apps/console/src/__tests__/utils/insightsHelpers.test.ts` | 23 |
| `apps/console/src/__tests__/utils/insightsOverview.test.ts` | 16 |
| `apps/console/src/__tests__/utils/insightsRange.timezone.test.ts` | 17 |
| `apps/console/src/__tests__/utils/inviteJoin.test.ts` | 8 |
| `apps/console/src/__tests__/utils/invitedTenant.test.ts` | 7 |
| `apps/console/src/__tests__/utils/keyboardTarget.test.ts` | 13 |
| `apps/console/src/__tests__/utils/paneOverflow.test.ts` (a Live floor pane's items out of sight below, and "N more below") | 6 |
| `apps/console/src/__tests__/utils/permissions.test.ts` (with `account.update` and `user.manage_access`, AX1, AX4) | 53 |
| `apps/console/src/__tests__/utils/pageLoad.test.ts` | 1 |
| `apps/console/src/__tests__/utils/phone.test.ts` | 7 |
| `apps/console/src/__tests__/utils/poll-backoff.test.ts` | 13 |
| `apps/console/src/__tests__/utils/returnPath.test.ts` | 81 |
| `apps/console/src/__tests__/utils/returnPath.scoped.test.ts` | 20 |
| `apps/console/src/__tests__/utils/sessionRefusal.test.ts` | 5 |
| `apps/console/src/__tests__/utils/switcherFocus.test.ts` | 4 |
| `apps/console/src/__tests__/utils/switcherSearch.test.ts` | 6 |
| `apps/console/src/__tests__/utils/systemDisposition.test.ts` | 4 |
| `apps/console/src/__tests__/utils/urlScope.test.ts` | 26 |
| `apps/console/src/__tests__/utils/vocabulary.analysis.test.ts` | 23 |
| `apps/console/src/__tests__/utils/vocabulary.test.ts` | 16 |

### `apps/console/src/utils/softphone/`

The soft phone's pure rules (docs/softphone.md §7). `callState.ts` reads a manual call: `softphonePhase` (the rail's five states from one row), `isCallLive` / `isCallUnsettled`, `newerCall` (the one rule for the newest copy, the `manual_call` frame winning a tie; the station reducer's `manual_call` action uses it), `callEndSummary` (how a call ended, in the station's words) and `contactName` (the contact's name by the domain's one rule over the tagged campaign's `context_display`, AS19 S1; on a legacy campaign the card's guess from before AS19 when the rule finds none). `audioTarget.ts` tells `useAgencyAudio.sync` what to do for a station carrying an attempt or a manual call: arm the microphone when dialling starts (`queued`) and open the uplink only on `bridged_at`. `phoneInput.ts` is the number field: key presses, typing (`normaliseTypedNumber`: a leading trunk `0` dropped beside the country-code chip, `00` as `+`), `normalisePastedNumber` (`+91`, `00`, a trunk `0`, a bracketed `(0)` after a country code, spaces, `tel:`), `dialBlockReason` and display formatting; the server normalises to E.164, so nothing here guesses a country for a bare national number. `callFields.ts` is call-field values and the client half of `fields_invalid` (only keys of the rendered set, typed as the set says; a required field may be empty until the outcome is saved). `overrides.ts` describes the DNC (SP1) and calling-hours (SP2) refusals for the override dialog (entry scope, reason and date; window, timezone, next opening) and checks the 10–500 character note (`withOverride`, `overrideNoteBlock`). `refusalCopy.ts` is a `Record` over the whole refusal code union in the station's words (AS15), so a new contract code without copy fails the type check, and a code the console does not know gets a safe line of ours, never the server's sentence; `refusalCopy`'s `status` context (the station's switch and Return to campaign) words `dial_failed` as a status that did not change, not a call that was not placed. `ringback.ts` (`RingbackTone`) makes the ringback in the browser (400 + 450 Hz, ring-ring) from `ringing` until `answered`, `bridged`, `ended` or Mute. `callLabels.ts` names a listed call's outcome from the catalog it was saved against (`disposition_source`), where it was logged, and when (`recentCallWhen`: Today, Yesterday or a date, with the time). `fieldSettings.ts` is the Settings call-fields editor (at most 20, snake_case keys up to 50 characters, unique, a `choice` needs options; a saved field's key is locked) and `settingsForm.ts` the Settings draft, its `PUT /settings` payload and the client half of `settings_invalid`, the outcome list held to the campaign builder's catalog rules.

Files: `audioTarget.ts`, `callFields.ts`, `callLabels.ts`, `callState.ts`, `fieldSettings.ts`, `overrides.ts`, `phoneInput.ts`, `refusalCopy.ts`, `ringback.ts`, `settingsForm.ts`, `softphoneFlag.ts` (`SOFTPHONE_FLAG`, read by the navigation tables and re-exported by `hooks/useFeatureFlagEnabled.ts`)

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/utils/softphoneCallState.test.ts` (the soft phone's call state; the contact's name by the domain's one rule, the `name` role first (AS19 S1), on a legacy campaign the card's guess from before AS19 when the rule finds none, never beyond the rule on a chosen one) | 17 |
| `apps/console/src/__tests__/utils/softphoneFields.test.ts` | 17 |
| `apps/console/src/__tests__/utils/softphoneOverrides.timezone.test.ts` | 5 |
| `apps/console/src/__tests__/utils/softphonePhoneInput.test.ts` | 31 |
| `apps/console/src/__tests__/utils/softphoneCallLabels.test.ts` | 6 |
| `apps/console/src/__tests__/utils/softphoneRingback.test.ts` | 4 |
| `apps/console/src/__tests__/utils/agencyHome.test.ts` | 55 |
| `apps/console/src/__tests__/utils/homeAcks.test.ts` | 8 |
| `apps/console/src/__tests__/utils/liveFloor.test.ts` (with a call being put through counted as Call coming, LF42) | 28 |
| `apps/console/src/__tests__/utils/liveFloorAgents.test.ts` (and Need help's rows, order and chip, break rows on the reason's limit, LF28, LF33; Call coming's card, its line and clock, the agent still working, LF42) | 37 |
| `apps/console/src/__tests__/utils/floorAssist.test.ts` (messages and their refusals, Send reminder's words, Need help's keys, the chime's setting without storage, its silence and one play at most waiting on a suspended context, the hand-off's offer and words (its receivers the plan's, not every free agent), the Callbacks page's words and paging, a campaign's link to it) | 26 |
| `apps/console/src/__tests__/utils/campaignSettingsSections.test.ts` | 7 |
| `apps/console/src/__tests__/utils/stationSettings.test.ts` (the station's campaign settings, AS6, AS9, AS19, BE-6, BE-8: read from the campaign, malformed as unset; the target's 1–2,000 and `null`; the mask; the script's keys per campaign, bounds by code point, 12 steps, the server's words for an unknown key, the trimmed payload, the caret insert and swapping a word; the facts' two-roles and hidden rules, the merge into the stored display, Text as no entry, the offered columns; a legacy card's pre-fill in the old card's order with its role columns as money and a date (R10, S9); the name and place guess (S1, S2); a new fact's unique name and key, Full and Half's key, one highlight first, the list's refusals, a phone-typed name or place refused (S3(e)); the changes counted, only changed settings sent, only changed ones judged) | 53 |
| `apps/console/src/__tests__/utils/stationSettingsMoreDetails.test.ts` (AS20: `more_hidden` read and written once per column in the roster's spelling, the stored `order` followed by the upload's new columns, a tick or a More details column's type alone merging only More details into the stored display (an old card left as it is; a fact's, the guessed name's, or any type while the columns are unknown still the card's), a save of More details alone not held by a finding about the card, the type More details reads from every sample, a chosen type (Text included) kept; mutation-checked) | 13 |
| `apps/console/src/__tests__/utils/stationChosenFacts.test.ts` (AS19: chosen by the display's `facts` alone, the six value formats, "—" and raw, the one phone rule's shared table (`helpers/phoneRule.ts`), the name from `facts.name` only, a legacy side view's place line from before AS19 (a `Branch` column the place, not a tile), the script fill by key with "not given" on chosen campaigns only, read aloud without it) | 62 |
| `apps/console/src/__tests__/utils/floorAlerts.test.ts` (AS16: each kind in words, minutes over and minutes disconnected on the server's clock, the fallback name, unknown kinds left out, each alert's chime key) | 6 |
| `apps/console/src/__tests__/utils/consoleSearch.test.ts` | 92 |

`softphoneCallState.test.ts` also covers the station reducer's `manual_call` action (`utils/agencyStationReducer.ts`); `softphoneFields.test.ts` covers `callFields`, `fieldSettings`, `settingsForm`, the override note and `refusalCopy`. The Soft-phone calls list's Status choices, stats strip and filter draft went with the list; the call log's Status choices are `CALL_LOG_STATUS_OPTIONS` in `utils/agency/callLog.ts`.

### Cross-cutting tests (`apps/console`)

Scenario, flow, guard and setup tests that span several modules.

| Test file | Cases |
|---|---|
| `apps/console/src/__tests__/AuthContext.session.test.tsx` | 8 |
| `apps/console/src/__tests__/agencyBucketDates.timezone.test.tsx` | 8 |
| `apps/console/src/__tests__/analysisProfileForm.test.ts` | 15 |
| `apps/console/src/__tests__/branding/noAiVendor.test.ts` (no AI vendor or model name in shipped source) | 2 |
| `apps/console/src/__tests__/branding/noParentBrand.test.ts` | 5 |
| `apps/console/src/__tests__/client.test.ts` | 28 |
| `apps/console/src/__tests__/colourLiterals.test.ts` (B29: no colour literal in shipped source but the allow-list, exact both ways with reasons; no fixed corner of 4px or more; scanned once per run) | 7 |
| `apps/console/src/__tests__/devProxyPrefixes.test.ts` | 2 |
| `apps/console/src/__tests__/registration/agency-login-registration.test.ts` | 13 |
| `apps/console/src/__tests__/registration/analysis-profiles-registration.test.tsx` | 3 |
| `apps/console/src/__tests__/session.test.ts` | 9 |
| `apps/console/src/__tests__/snake-case.test.ts` | 19 |

## `apps/super-admin`

### `apps/super-admin/src/`

App shell: `App.tsx`, `main.tsx` (imports `@magick-agency/web-ui/global.css`; applies the theme before the first render), `config.ts`, `brand.ts`, `theme.ts` (AS14: light unless the operator chose dark, the choice alone stored under `magick-agency-super-admin-theme-choice`, storage that throws read as no choice; `useTheme` behind the sidebar's Dark theme switch).

Also `prepaint.ts` (the vite plugin inlining `DEFAULT_PALETTE_ID`'s palette and the theme script into
`index.html`, `docs/theming.md` §6) and `themeChoice.ts` (the theme's storage key and default, read
by `theme.ts` and the pre-paint).

Files: `App.tsx`, `brand.ts`, `config.ts`, `main.tsx`, `prepaint.ts`, `theme.ts`, `themeChoice.ts`, `vite-env.d.ts`

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/prepaint.test.ts` (the palette inlined; the script opening in `initialTheme()`'s theme for every stored state) | 2 |
| `apps/super-admin/src/__tests__/theme.test.tsx` (AS14: light with no choice and nothing stored, the saved choice kept, an odd value or throwing storage as none, the sidebar switch turning dark on and off and saving each) | 5 |

### `apps/super-admin/src/api/`

`saFetch` and the super-admin API module (JWT in `sessionStorage`); error bodies are read by `parseApiErrorBody` from `packages/web-ui`, as in the console.

Files: `saRoutes.ts`, `super-admin.ts`

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/api/saFetch.test.ts` | 36 |
| `apps/super-admin/src/__tests__/api/saRoutes.test.ts` | 65 |

### `apps/super-admin/src/components/`

Auth guard, the super-admin's own shared widgets (`StatCard`, `AdvancedSection`, logo; the rest are in `packages/web-ui`), layout, and super-admin components (tenant feature flags, settings, members and the rest). A flag's row follows the catalog alone (`feature-flags/flagUtils.ts`): where it cannot be set at the selected scope it is greyed and says where it can (`lockedScopeWords`: "Set for the whole tenant only"; on the global registry "Per tenant only.", with "Cannot be rolled out in bulk." when its policy bars one); an agency number flag's dialog takes its range from the contract's `AGENCY_NUMBER_FLAG_RANGES` (`numericBoundsFor`); a flag that needs another (the contract's `AGENCY_FLAG_REQUIRES`) says so on the tenant tab while that one resolves off ("Call analysis is off for this tenant. Talking style needs it.").

Files: `auth/RequireSuperAdmin.tsx`, `common/AdvancedSection.module.css`, `common/AdvancedSection.tsx`, `common/Logo.tsx`, `common/StatCard.module.css`, `common/StatCard.tsx`, `common/index.ts`, `layout/SuperAdminLayout.module.css`, `layout/SuperAdminLayout.tsx`, `layout/SuperAdminSidebar.module.css`, `layout/SuperAdminSidebar.tsx`, `super-admin/TenantFeatureFlags.module.css`, `super-admin/TenantFeatureFlags.tsx`, `super-admin/TenantPicker.module.css`, `super-admin/TenantPicker.tsx`, `super-admin/feature-flags/BooleanFlagCell.tsx`, `super-admin/feature-flags/BulkRolloutModal.tsx`, `super-admin/feature-flags/ConfirmDialog.tsx`, `super-admin/feature-flags/FlagDialog.tsx`, `super-admin/feature-flags/FlagPolicyWarning.tsx`, `super-admin/feature-flags/NumberFlagDialog.tsx`, `super-admin/feature-flags/NumericFlagCell.tsx`, `super-admin/feature-flags/OverrideReasonDialog.tsx`, `super-admin/feature-flags/TriStateControl.tsx`, `super-admin/feature-flags/featureFlags.module.css`, `super-admin/feature-flags/flagUtils.ts`

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/components/BulkRolloutModal.test.tsx` | 14 |
| `apps/super-admin/src/__tests__/components/ConfirmDialog.test.tsx` | 4 |
| `apps/super-admin/src/__tests__/components/FlagDialog.test.tsx` | 10 |
| `apps/super-admin/src/__tests__/components/Logo.test.tsx` | 3 |
| `apps/super-admin/src/__tests__/components/OverrideReasonDialog.test.tsx` | 6 |
| `apps/super-admin/src/__tests__/components/SuperAdminLayout.changePassword.test.tsx` (a wrong current password: shown inline, still signed in, SEC54) | 1 |
| `apps/super-admin/src/__tests__/components/SuperAdminSidebar.version.test.tsx` | 2 |
| `apps/super-admin/src/__tests__/components/TalkingStyleFlags.test.tsx` (the three talking style flags as the catalog serves them: greyed with "Set for the whole tenant only" at Account scope, the policy warning and the reason, the number flags' contract ranges, "Per tenant only. Cannot be rolled out in bulk." with no bulk action on the global page, the dependency hint while call analysis resolves off; all from `scopes`, `policy` and the contract's tables, never the key; mutation-checked) | — |
| `apps/super-admin/src/__tests__/components/TenantFeatureFlags.test.tsx` | 45 |
| `apps/super-admin/src/__tests__/components/TenantPicker.test.tsx` | 16 |
| `apps/super-admin/src/__tests__/components/TriStateControl.test.tsx` | 12 |
| `apps/super-admin/src/__tests__/components/flagUtils.test.ts` | 9 |

### `apps/super-admin/src/contexts/`

Super-admin auth context (memoised value; the toast context is in `packages/web-ui`).

Files: `SuperAdminContext.tsx`

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/contexts/SuperAdminContext.test.tsx` | 13 |

### `apps/super-admin/src/hooks/`

Data-loading hooks. The tenant, user and admin lists are thin wrappers over `useAsyncResource` from `packages/web-ui`.

Files: `useCountUp.ts`, `useSuperAdminAdmins.ts`, `useSuperAdminAudit.ts`, `useSuperAdminTenant.ts`, `useSuperAdminTenants.ts`, `useSuperAdminUsageCounts.ts`, `useSuperAdminUsers.ts`

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/hooks/useSuperAdminLists.test.ts` | 6 |
| `apps/super-admin/src/__tests__/hooks/useSuperAdminTenant.test.ts` | 3 |
| `apps/super-admin/src/__tests__/hooks/useSuperAdminUsageCounts.test.ts` | 15 |

### `apps/super-admin/src/pages/`

Login, and the super-admin pages: tenants and tenant detail, users, admins, phone numbers, feature flags, usage, audit. The tenant detail page's Service and Members tabs, its account settings panel and its New account modal are in `super-admin/tenant-detail/`; the phone numbers page's create and edit modals and its bulk selection hook are in `super-admin/phone-numbers/`. The telephony credentials page (tenants' own carrier accounts, B18–B22) adds, rotates, verifies, disables, enables and revokes credentials, and offers "Sync numbers" on an active one with a summary of what changed (added, reactivated, retired, unchanged, skipped, conflicts with reasons). Its expanded row has an Inbound calls section (`super-admin/telephony-credentials/CredentialInboundSection.tsx`: enable, check health, Re-point, disable, with confirmations, and the credential's numbers with their links); the phone numbers page badges a linked number and offers Link / Unlink on a synced one (`super-admin/phone-numbers/PhoneNumberInboundPanel.tsx`), docs/inbound.md §8.1. Carriers are named "Alias (Vendor)" on every super-admin screen through `utils/carrierName.ts` (`operatorCarrierName`, PL16), held by `__tests__/branding/carrierNames.test.ts`; `__tests__/branding/britishSpelling.test.ts` in each web UI holds the copy to British English; each app's branding guards share one source scanner (`__tests__/branding/sourceScan.ts`: the shipped files, and a comment stripper that keeps strings whole). Phone numbers (docs/carriers.md CR6, CR7, CR11): Add number offers a carrier with a service account or with tenant numbers added by hand, with an Account picker on the latter; `phone-numbers/PhoneNumberPinDialog.tsx` moves a service-account number onto an active account of its carrier, once, each refusal in words; a pinned number shows its account; Sync numbers and the inbound controls show only where the carrier's capabilities allow them.

Files: `auth/SuperAdminLoginPage.module.css`, `auth/SuperAdminLoginPage.tsx`, `super-admin/SAAdminsPage.module.css`, `super-admin/SAAdminsPage.tsx`, `super-admin/SAAuditPage.module.css`, `super-admin/SAAuditPage.tsx`, `super-admin/SAFeatureFlagsPage.module.css`, `super-admin/SAFeatureFlagsPage.tsx`, `super-admin/phone-numbers/PhoneNumberCreateModal.tsx`, `super-admin/phone-numbers/PhoneNumberEditModal.tsx`, `super-admin/phone-numbers/PhoneNumberInboundPanel.tsx`, `super-admin/phone-numbers/PhoneNumberTrunkDialog.tsx`, `super-admin/phone-numbers/usePhoneNumberBulk.ts`, `super-admin/SAGossipTrunksPage.module.css`, `super-admin/SAGossipTrunksPage.tsx`, `super-admin/gossip-trunks/TrunkFormModal.tsx` (the SIP trunks page, docs/gossip.md §2, §3), `super-admin/SAPhoneNumbersPage.module.css`, `super-admin/SAPhoneNumbersPage.tsx`, `super-admin/SATelephonyCredentialsPage.module.css`, `super-admin/SATelephonyCredentialsPage.tsx`, `super-admin/telephony-credentials/CredentialInboundSection.tsx`, `super-admin/SATenantDetailPage.module.css`, `super-admin/SATenantDetailPage.tsx`, `super-admin/tenant-access/SATenantAccessTab.tsx`, `super-admin/tenant-access/TenantAccessForm.tsx`, `super-admin/tenant-access/TenantAccessImpact.tsx`, `super-admin/tenant-access/tenantAccessCopy.ts` (tenant access: the tenant page's Access tab, docs/tenant-access.md §8.1), `super-admin/tenant-detail/AccountSettingsPanel.tsx`, `super-admin/tenant-detail/carrierAllocationGaps.ts`, `super-admin/tenant-detail/CreateAccountModal.tsx`, `super-admin/tenant-detail/TenantMembersTab.tsx`, `super-admin/tenant-detail/TenantServiceTab.tsx`, `super-admin/SATenantsPage.module.css`, `super-admin/SATenantsPage.tsx`, `super-admin/SAUsagePage.module.css`, `super-admin/SAUsagePage.tsx`, `super-admin/SAUsersPage.module.css`, `super-admin/SAUsersPage.tsx`

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/pages/SAAuditPage.test.tsx` | 1 |
| `apps/super-admin/src/__tests__/pages/SAFeatureFlagsPage.test.tsx` (with a policy flag that has a global scope: no reason dialog for a global On, the global Off kept, not in the bulk rollout) | 37 |
| `apps/super-admin/src/__tests__/pages/CredentialInboundSection.test.tsx` | 23 |
| `apps/super-admin/src/__tests__/pages/PhoneNumberInboundPanel.test.tsx` | 9 |
| `apps/super-admin/src/__tests__/pages/SAGossipTrunksPage.test.tsx` (the list and its status in words, the form, on and off, delete, Send again, not configured) | see the file |
| `apps/super-admin/src/__tests__/pages/SAPhoneNumbersPage.test.tsx` (with "Used by", `super-admin/phone-numbers/UsedByCell.tsx`, AN13) | 55 |
| `apps/super-admin/src/__tests__/pages/SATelephonyCredentialsPage.test.tsx` | 36 |
| `apps/super-admin/src/__tests__/pages/SATenantDetailPage.createAccount.test.tsx` | 9 |
| `apps/super-admin/src/__tests__/pages/SATenantDetailPage.new.test.tsx` | 21 |
| `apps/super-admin/src/__tests__/pages/SATenantDetailPage.test.tsx` | 16 |
| `apps/super-admin/src/__tests__/pages/SATenantsPage.test.tsx` | 4 |
| `apps/super-admin/src/__tests__/pages/SATenantAccessTab.test.tsx` (tenant access: the Access tab, hold, Save changes and restore, the 400 and 404; the list's On hold chip is in `SATenantsPage.test.tsx`) | — |
| `apps/super-admin/src/__tests__/pages/tenantAccessCopy.test.ts` (the reason pre-fill, the agent message's modes, the impact sentences) | — |
| `apps/super-admin/src/__tests__/pages/SAUsagePage.test.tsx` | 23 |
| `apps/super-admin/src/__tests__/pages/SAUsersPage.test.tsx` | 9 |
| `apps/super-admin/src/__tests__/pages/TenantMembersTab.test.tsx` | 4 |

### `apps/super-admin/src/utils/`

Helpers (error and format helpers are in `packages/web-ui`). `inviteEmailNotice.ts` turns the `invite_email` that tenant create and add-user answer into the note or warning the pages show. `operatorCopy.ts` is the credential and number pages' refusal lookup (`refusalCopy`, `CARRIER_REFUSAL`) and their `formatDateTime`. `carrierModes.ts` reads what a carrier supports from the provider lists (service account, tenant accounts, where tenant numbers come from, inbound; an older server's `takes_tenant_credentials` alone read as before) and names the active accounts a number may go on (`activeAccountChoices`); Add number, Move to a tenant's account, Phone numbers and the credentials page use it (docs/carriers.md CR6, CR11). `operatorCopy.ts`'s `refusalCopy` reads a refusal's code from `details.code` or `details.error`.

Files: `carrierModes.ts`, `inviteEmailNotice.ts`, `localDayBounds.ts`, `operatorCopy.ts`, `saStatus.ts`, `strictInteger.ts`, `tenant-search.ts`, `trunkStatus.ts` (a SIP trunk's and the edge's state in plain words)

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/utils/inviteEmailNotice.test.ts` | 5 |
| `apps/super-admin/src/__tests__/utils/tenant-search.test.ts` | 13 |

### Cross-cutting tests (`apps/super-admin`)

Scenario, flow, guard and setup tests that span several modules.

| Test file | Cases |
|---|---|
| `apps/super-admin/src/__tests__/App.test.tsx` | 4 |
| `apps/super-admin/src/__tests__/branding/brandAssets.test.ts` | 5 |
| `apps/super-admin/src/__tests__/branding/noParentBrand.test.ts` | 5 |
| `apps/super-admin/src/__tests__/noColourLiterals.test.ts` (B29: no colour literal and no fixed corner of 4px or more; an empty allow-list) | 7 |
| `apps/super-admin/src/__tests__/saStatus.test.ts` | 21 |

## `apps/report-renderer`

Report PDFs and workbooks from a dataset (RP15, [`reports.md`](reports.md)); depends only on the
contracts and rendering libraries, never on the database, the server or the clock. Runs as a
Lambda (SQS, `index.handler`) or in the server's process under `AGENCY_REPORTS_RENDERER=inline`.
Rules and gotchas: `apps/report-renderer/CLAUDE.md`.

### `apps/report-renderer/src/`

`index.ts` (the public entry, free of Lambda-only imports), `render-run.ts` (`renderRun`: reads and
checks the dataset (`parseDataset`, `dataset_version`), renders each requested format, writes
`report.pdf` / `report.xlsx` under the message's prefix and returns the callback; a failure is a
`status: 'failed'` result with a `ReportRendererFailureCode`, never a throw), `io.ts` (`RendererIO`
and the gzipped-NDJSON detail reader), `errors.ts` (`RenderFailure`), `signature.ts` (the callback's
HMAC, as `packages/contracts` defines it), `rates.ts` (the rates and figures the PDF and the
workbook both print: the agent's rates, `campaignFigures` / `accountFigures` (first dials, answered
and abandoned, the three rates, handle time), `campaignSoftphoneFigures` (the soft phone's figures
and All calls, and whether the campaign report shows them at all, SR8), `recordingShare`,
`rosterSuccessReportable`, derived once so the files cannot disagree), `definitions.ts` (`DEFINITION_KEYS`: the definition keys each
kind carries, mirroring the server's `datasets/definitions.ts`; the workbook's lookup is typed by
kind, so a key the kind never carries fails `tsc`), `version.ts` (`RENDERER_VERSION`).

Files: `definitions.ts`, `errors.ts`, `index.ts`, `io.ts`, `rates.ts`, `render-run.ts`, `signature.ts`, `version.ts`

| Test file | Cases |
|---|---|
| `apps/report-renderer/test/render-run.test.ts` | 8 |
| `apps/report-renderer/test/fixtures.test.ts` | 6 |
| `apps/report-renderer/test/definitions.test.ts` | 3 |

### `apps/report-renderer/src/format/`

Numbers in `en-IN`, British dates and times, durations and percentages, all in the dataset's zone.

Files: `index.ts`

| Test file | Cases |
|---|---|
| `apps/report-renderer/test/format.test.ts` | 8 |

### `apps/report-renderer/src/pdf/`

The PDF path: `render-pdf.tsx` (`renderReportHtml`: the kind's template through
`renderToStaticMarkup`; `renderPdf`: headless Chromium through `puppeteer-core`, A4 with the header
and "Page X of Y" footer, every request but `data:` and `about:` blocked), `templates/` (`agent.tsx`,
`campaign.tsx`, `account.tsx`), `components.tsx` and `charts.tsx` (tables, tiles, static SVG charts at
the 688 px content width), `styles.ts`, `fonts.ts` (IBM Plex embedded as data URIs:
`REPORT_RENDERER_FONTS_DIR`, a `fonts/` directory beside the module, then the `@fontsource`
packages), `chrome.ts` (`findChrome`, `launchBrowser`).

Files: `charts.tsx`, `chrome.ts`, `components.tsx`, `fonts.ts`, `render-pdf.tsx`, `styles.ts`, `templates/account.tsx`, `templates/agent.tsx`, `templates/campaign.tsx`

| Test file | Cases |
|---|---|
| `apps/report-renderer/test/templates.test.ts` | 24 |
| `apps/report-renderer/test/pdf.test.ts` | 9 (8 need a Chrome; the ninth fails in CI without one) |
| `apps/report-renderer/test/chrome.test.ts` | 2 |
| `apps/report-renderer/test/preview.test.ts` | 1 (opt-in, `REPORT_PREVIEW_DIR`) |

### `apps/report-renderer/src/xlsx/`

The workbook: exceljs' streaming `WorkbookWriter` (`workbook.ts`: summary sheets, then each detail
sheet streamed from its NDJSON file with the RP12 truncation note on its first row, sheet names made
unique; `sheet.ts`: one typed table to a streaming worksheet, a frozen header, dataset units
converted to Excel's, widths, Excel's sheet-name rules).

Files: `sheet.ts`, `workbook.ts`

| Test file | Cases |
|---|---|
| `apps/report-renderer/test/workbook.test.ts` | 20 |
| `apps/report-renderer/test/workbook-memory.test.ts` | 1 |

### `apps/report-renderer/src/lambda/` and the Lambda entry

`src/lambda.ts` (the SQS handler: one record at a time, `renderRun` over S3, the signed callback; an
undeliverable callback is a batch item failure, a final refusal is logged and not redelivered),
`lambda/callback.ts` (three tries with backoff, each signed afresh and bounded by 15 s; a 4xx other
than 408 and 429 is final), `lambda/s3-io.ts` (`RendererIO` over `@aws-sdk/client-s3`, one
`PutObject` per file), `lambda/chromium.ts` (the `@sparticuz/chromium` layer, imported by file URL
from `/opt/nodejs/node_modules`). `scripts/build-lambda.mjs` bundles `index.mjs` and `fonts/` into
`dist/report-renderer-lambda.zip`. `chromium-layer.json` is the layer `aws/terraform` publishes: the
`@sparticuz/chromium` version and its x64 layer zip's SHA-256.

Files: `lambda.ts`, `lambda/callback.ts`, `lambda/chromium.ts`, `lambda/s3-io.ts`; `scripts/build-lambda.mjs`; `chromium-layer.json`

| Test file | Cases |
|---|---|
| `apps/report-renderer/test/lambda.test.ts` | 13 |
| `apps/report-renderer/test/build-lambda.test.ts` | 2 |
| `apps/report-renderer/test/chromium-layer.test.ts` | 1 |

## `apps/e2e`

The golden end-to-end suite ([`e2e.md`](e2e.md)): Playwright over the real server and the built
UIs, with every vendor simulated. On demand only (`pnpm e2e`, the manual `e2e.yml` workflow).
Rules and gotchas: `apps/e2e/CLAUDE.md`.

### `apps/e2e/src/`

`run.ts` (the one command: infra, a fresh database, the UI builds, the first super-admin, the
simulator, the server and the edge, then Playwright, then teardown; `--stack` keeps it up),
`env.ts` (ports, the target guards, the server's whole environment, the UI build settings),
`infra.ts` (Postgres and Redis: already up, docker compose or local binaries; the run's lock on its
database; recreate and migrate the database), `edge.ts` (static `dist/` and the API prefixes, nginx's routing),
`server-preload.mjs` (the server process's `fetch`: fixed vendor hosts to the simulator; any other
outside host refused on `fetch` and on `node:http`/`https`).

Files: `edge.ts`, `env.ts`, `infra.ts`, `run.ts`, `server-preload.mjs`

### `apps/e2e/src/sim/`

The simulator: `index.ts` (one HTTP server for every vendor and the `/_sim/*` control API),
`voicelink.ts`, `plivo.ts` and `twilio.ts` (the server's carrier mocks, driven by `personas.ts`: what a
customer does, picked by the number's last two digits), `firebase-auth.ts` (identitytoolkit and
securetoken for the browser SDK and firebase-admin's emulator-mode lookups), `s3.ts`, `vendors.ts`
(the Mailjet mailbox, recordings, the OpenAI-compatible and Gemini endpoints, and a vendor's faults),
`integrations*.ts` (MagickVoice's v1 API), `audio.ts` (whether a frame carries sound, for the carrier
side and the station page alike).

Files: `audio.ts`, `firebase-auth.ts`, `index.ts`, `integrations-events.ts`, `integrations-messaging.ts`,
`integrations-wire.ts`, `integrations.ts`, `personas.ts`, `plivo.ts`, `s3.ts`, `twilio.ts`, `vendors.ts`,
`voicelink.ts`

Unit tests, in `apps/e2e/test/`: `firebase-auth.test.ts`, `integrations-events-sim.test.ts`,
`integrations-sim.test.ts`, `personas-and-guards.test.ts`, `plivo-sim.test.ts`, `s3.test.ts`,
`totp.test.ts`, `vendors-and-twilio-sim.test.ts`

### `apps/e2e/src/fixtures/`, `src/pages/`, `specs/`

`fixtures/test.ts` (the suite's `test`: identity routing, `world`, `supervisorApi`,
`newUserPage`, `signIn`, `scoped`, and every live call hung up after each test), `fixtures/world.ts`
(a tenant per test over the super-admin API), `fixtures/console-api.ts` (the console API as a seeded
user: a running campaign in seconds, `phoneWithPersona`), `fixtures/sim-client.ts` (the control API),
`fixtures/super-admin-session.ts` (the super-admin with the run's own sign-in), `fixtures/totp.ts`
(its two-step codes), `fixtures/carriers.ts` (a tenant's Plivo or Twilio account, an inbound line),
`fixtures/worked-calls.ts` (calls worked to an outcome), `fixtures/call-analysis.ts`,
`fixtures/automations.ts`, `fixtures/predictive.ts`, `fixtures/dates.ts`. Page helpers:
`pages/station.ts`, `pages/campaign.ts`, `pages/super-admin.ts`. The specs and what each checks:
[`e2e.md`](e2e.md) §4.

## `apps/mobile`

The agent app (Flutter, Android and iOS); how it works is in [`mobile.md`](mobile.md). Dart
tests run with `flutter test` from `apps/mobile` (each package's from its own folder). Counts are
static counts of `test(` / `testWidgets(` calls on 2026-11-01, marked `~`: a loop of cases counts
as one, so they undercount. The files the soft phone added or changed were re-counted the same way
after it (`softphone_controller_test.dart` counts its `softphoneTest(` helper), and the files inbound
calls added or changed on 2026-11-10. The Kotlin tests of `agent_audio` and of the app's
ring run from `apps/mobile/android` (`./gradlew :agent_audio:testDebugUnitTest`,
`./gradlew :app:testDevDebugUnitTest`); CI runs both after the debug Android build. The files Mode B
added (2026-11-12) are counted the same static way. The files the palettes added (2026-12-19), and
`station_contrast_test.dart`, show the count `flutter test` printed, unmarked.

### `apps/mobile/lib/` (`main.dart`, `app/`, `ui/`)

Start-up (`main.dart`: client identity and Firebase, each failure logged and survived), the
root widget, the router (the gate's redirect, then the station's, which holds a live or owed
soft-phone call on its screen), the tab shell (the Phone tab at index 1 where the soft phone is
available), the splash, the theme (its colours generated from the web palettes into
`app/theme/palettes.g.dart` by `tooling/palette-dart.mjs`, the station's state colours, `StateTokens`,
among them; `palette.dart` picks the palette; light until the agent picks dark, AS14; B29,
`docs/theming.md` §7), and shared widgets.

Files: `main.dart`, `app/app.dart`, `app/providers.dart`, `app/router.dart`, `app/routes.dart`, `app/shell.dart` (`ShellContent`: a supervisor's message over the tab, one row while the keyboard is up, the test harnesses' shell using it too; `ShellBody`: each tab built with the `MediaQuery` the shell's `Scaffold` gives its body, so the keyboard is made room for once), `app/splash_screen.dart`, `app/theme/app_theme.dart`, `app/theme/palette.dart`, `app/theme/palettes.g.dart` (generated), `app/theme/tokens.dart`, `ui/primitives.dart`, `ui/keyboard.dart` (whether the on-screen keyboard is up, read from the window, over 100 dp; `RevealWhileTyping`, a note brought into view with its label and save status while typing (the line being typed alone when they cannot all fit), and `KeepTypingInView`, again when its scrolling column gets shorter)

| Test file | Cases |
|---|---|
| `apps/mobile/test/app/shell_test.dart` (with the Missed badge on My calls; light by default; with the on-screen keyboard the real `AppShell`'s tab ends at the keyboard's top as it slides up, and no gesture-bar inset is left under the tab bar) | ~30 |
| `apps/mobile/test/app/softphone_navigation_test.dart` (with floor assist's message seam and the call-arriving seam plugged in) | 32 |
| `apps/mobile/test/app/supervisor_message_banner_test.dart` (LF36: the banner above every tab and over a call, never a dialog; the sender and time, "Show N more messages" as a 48 dp button opening every queued message oldest first, each Dismiss by id, Dismiss all (a button's own flags, its label), the same button reading Show less, a new one joining the open list, closed again with one left; with no bound given at most a third of a 360×800 window, the list scrolling inside, 200% text open; each said once, one queued at mount too, nothing said again on a dismissal, opening or closing the list, both ways: announced where the platform takes it (iOS, no live region) and by the banner's one-pixel live region where it does not (Android, heard by the embedding's rule; the same words in a new message said again); plain text, 48 dp; a 500-character message at 200% text; focus: the one button keeps it opening and closing and says expanded, a dismissed message's focus to the next Dismiss else the one before, the list closing by itself keeps focus in the banner, with nothing in it focused nothing takes focus; each Dismiss names whose message; LF36 decided 2026-11-26: Dismiss all leaves "3 messages dismissed" and a 48 dp Undo (its label, said once, politely, both ways, not again as the keyboard moves, one row), Undo in the window bringing them back oldest first with the list open as it was and nothing said again (shut if a call arrived in the window), no Undo dismissing each by id through the seam when the window ends (6 s; 12 s with a screen reader) and not before, a message arriving in the window shown with Undo under it, both ways (Undo puts the others back before it; no Undo dismisses only the others), a second Dismiss all sending the first, the banner going sending one pending, focus to Undo and then the button from the keyboard and none taken by a tap; See all with the keyboard up (48 dp, its label, its words or "All 3", one row): the note lets go of focus, `TextInput.hide`, the list open once the keyboard is down, focus to the button when pressed from a keyboard, Undo's line one row with the keyboard up; the open list closing as a campaign call comes and as it connects and on an inbound offer, not for wrap-up or waiting, nothing dismissed, focus in the list to the button and never taken from elsewhere, not reopening after the keyboard; a message arriving while open scrolled into view (animated, at once with reduced motion, never under a finger), no focus moved, said once both ways) | 43 |
| `apps/mobile/test/app/supervisor_message_room_test.dart` (LF36's room, in the real shell with the app's fonts: at most about a third of the room under the status bar (never under one 64 dp row), no overflow and a stated least height for the tab, on 360×640, 360×800 and 411×917 with and without a 300–330 dp keyboard, 800×360 with and without a 180 dp keyboard, 100% and 200% text, twenty messages or a 500-character one; one 64 dp row on any phone while the keyboard is up; no room for the list: no toggle, with the keyboard up standing up a 48 dp "See all N" inside the one row, none of its words cut short (the message keeping at least half the row beside it), on a phone on its side, keyboard up or down, "Turn your phone upright to see all N messages", words and not a button, the list there once upright; See all whole at 320, 360 and 411 dp × 100%, 150% and 200% text × 3 and 20 messages (no paragraph exceeding its lines, "See all N", "All N" or its icon alone, its label the whole sentence, 48 dp, one row, the message at least half the row); on its side with the keyboard up no See all and, upright later, the list still shut; See all pressed then turned on its side, the wish gone, upright again still shut; and in a short window standing up (split screen) "· N more messages"; the keyboard closing the open list on the testers' phone and opening it again as it goes; one message at 64 dp with no See all; Undo's line after Dismiss all within a third and one row with the keyboard up, its Undo 48 dp, on 360×640, 360×800 and 411×917 at 100% and 200%) | 47 |
| `apps/mobile/test/app/splash_screen_test.dart` | ~2 |
| `apps/mobile/test/app/theme_errors_test.dart` (a field's error and counter, and the time picker's under `errorTextAsDanger`, in `danger`, every palette and theme) | 6 |
| `apps/mobile/test/app/colour_literals_test.dart` (the matcher both ways; no colour literal in `lib/` outside the theme but the Google "G") | 3 |
| `apps/mobile/test/core/foundation_test.dart` | ~20 |

### `apps/mobile/lib/core/` (`api/`, `auth/`, `flags/`, `session/`, `telemetry/`, `env.dart`)

The API client and its typed errors, the app gate (version check → Firebase user → session →
accounts → ready), Firebase and Google auth behind `AuthService`, account choice and phone-only
preferences, build-time config, the masked in-memory log, and telemetry: PostHog behind
`TelemetrySink`, the log's warnings and errors forwarded masked and capped, the call events with the
phone's own audio counts, and the gate's identity (`mobile.md`, "Telemetry"); the client-exposed feature
flags per workspace (`flags/feature_flags.dart`), failing closed, which gate a surface, never the
station core (a failed read is read again on return to the app).

Files: `env.dart`, `api/api_client.dart`, `api/api_error.dart`, `api/client_identity.dart`, `auth/app_gate.dart`, `auth/auth_copy.dart`, `auth/auth_providers.dart`, `auth/auth_service.dart`, `auth/fake_auth_service.dart`, `auth/firebase_auth_service.dart`, `auth/firebase_token_source.dart`, `flags/feature_flags.dart`, `session/account_choice.dart`, `session/local_preferences.dart`, `session/session_api.dart`, `session/session_store.dart`, `telemetry/call_telemetry.dart`, `telemetry/floor_assist_telemetry.dart` (`FloorAssistTelemetry`: the Need help and message events, once per `raised_at`, LF39 (c)), `telemetry/gate_telemetry.dart`, `telemetry/log.dart`, `telemetry/posthog_sink.dart`, `telemetry/telemetry.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/core/api/api_client_test.dart` | ~14 |
| `apps/mobile/test/core/auth/app_gate_test.dart` | ~51 |
| `apps/mobile/test/core/auth/auth_copy_test.dart` | ~5 |
| `apps/mobile/test/core/auth/firebase_auth_service_test.dart` | ~4 |
| `apps/mobile/test/core/auth/firebase_token_source_test.dart` | ~4 |
| `apps/mobile/test/core/flags/feature_flags_test.dart` | ~5 |
| `apps/mobile/test/core/session/account_choice_test.dart` | ~8 |
| `apps/mobile/test/core/session/local_preferences_test.dart` | ~1 |
| `apps/mobile/test/core/session/session_api_test.dart` | ~6 |
| `apps/mobile/test/core/telemetry/call_telemetry_test.dart` (each inbound offer's own funnel, a re-offer after a requeue, a let-go copy's `retired` end) | ~15 |
| `apps/mobile/test/core/telemetry/gate_telemetry_test.dart` | ~3 |
| `apps/mobile/test/core/telemetry/posthog_sink_test.dart` | ~4 |
| `apps/mobile/test/core/telemetry/softphone_dial_events_test.dart` (with `entry` and `surface`) | ~7 |
| `apps/mobile/test/core/telemetry/station_call_events_test.dart` | ~3 |
| `apps/mobile/test/core/telemetry/telemetry_test.dart` | ~13 |

### `apps/mobile/lib/core/` (`station/`, `audio/`, `lifecycle/`, `speech/`)

The station core behind the screens' seam (`station_view.dart`): the reducer mirrored from the
console, server clock, liveness, the socket and its transport, the controller and view mapper,
notes autosave; audio orchestration by phase; the foreground rules (`device_away`), wake lock and
local notifications. The controller hosts a campaign station or a soft-phone session
(`hosted_session.dart`: `HostedSession`, `StationHost`, `stationHostProvider`), implements the soft
phone's host actions, and closes a soft-phone session without closing over its call
(`close_softphone.dart`, a port of the console's `closeSoftphoneSession`). After a reconnect it
checks a soft-phone call it still holds against the server itself (the bootstrap, with backoff), so
a call that ended while the socket was down lets go of ringback, CallKit and the hold, and it
carries a failed system hang-up to the soft phone (`SoftphoneHostView.hangupFailure`). Floor assist
(`floor_assist.dart`, `mobile.md` "Floor assist"): `FloorAssistState`, the agent's Need help matched
by `raised_at` and a supervisor's messages queued once per id, fed by the controller from `ready.help`,
`help_answered`, `help_cleared`, `supervisor_message` and the help routes' answers (it also owns LF39's
"in scope", `holds`, with the raise in flight and the cancels pressed; `HelpRefusal`, one reading of a refused
raise or cancel for both the station's words and `agency_help_refused`'s code); `StationView.help`,
the messages on `StationHost.messages` (`supervisorMessagesProvider`); a call arriving on `StationHost.callArrival`
(`callArrivalProvider`: `callArrivalOf` over the campaign view, a call coming or offered and again as it connects,
and the mapper's `softphoneCallArrivalOf`, a soft-phone call once it connects), for the banner to close its open
list (LF36, decided 2026-11-26); `caps=inbound,floor_assist`. It holds an
inbound call beside the campaign's (`StationState.inbound`, `newerInboundCall`, the let-go copies
remembered, `inboundOnScreen`; the phase follows it, `effectiveState`), declares `caps=inbound` on
the socket, chimes once per offer, checks a held inbound call after a reconnect
(`GET /inbound/calls/:id`, with backoff) and routes the station's actions to it
([`mobile.md`](mobile.md), "Inbound calls"). `call_autosave.dart` (`CallAutosave`) is the debounced
notes save of a soft-phone or inbound call (`manual:<id>`, `inbound:<id>`): kept on the phone until
sent, re-armed by a refused outcome (`outcomeRefused`), flushed on leave (`flushNow`). Test
helper: `controller_harness.dart`.

Files: `station/call_autosave.dart`, `station/close_softphone.dart`, `station/contact_context.dart` (a contact's columns for the panel and Details, the hero rule and its cap from `agency_wire`, AS19 R2; `customerNameOf`, the domain's one name rule, and `callerNameOf`, an inbound caller's or soft-phone contact's name with a legacy campaign's guess from before AS19 when the rule finds none, S1), `station/disposition_rules.dart`, `station/floor_assist.dart`, `station/hosted_session.dart`, `station/liveness.dart`, `station/notes_autosave.dart`, `station/server_clock.dart`, `station/station_api.dart`, `station/station_controller.dart`, `station/station_copy.dart`, `station/station_deps.dart`, `station/station_device.dart`, `station/station_signals.dart`, `station/station_socket.dart`, `station/station_state.dart`, `station/station_transport.dart`, `station/station_view.dart` (with AS19's `FactsView.chosen`, a tile's `label`, `key` and `highlight`, the script's keys and their names), `station/station_view_mapper.dart` (chosen-ness from the bootstrap's `context_display.facts`, R8; a phone-typed hero hidden on a masked campaign, S3; an inbound caller's chosen card, S3(c)), `station/script_fill.dart` (BE-8, AS19: `fillScriptRuns` over `agency_wire`'s `scriptPieces`, a key's value or, on a chosen campaign, a `NotGivenRun` "<name> not given" (R5); `spokenScript`, the line read aloud without it, cleaned up as the console does, R13), `speech/read_aloud.dart` (read aloud, AS13), `audio/audio_engine.dart`, `audio/audio_orchestrator.dart`, `audio/fake_audio_engine.dart`, `lifecycle/app_lifecycle.dart`, `lifecycle/lifecycle_policy.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/core/audio/audio_orchestration_test.dart` (with AS25: a ring turning off ahead of a call's start, arm and uplink; the waiting ring) | 35 |
| `apps/mobile/test/core/lifecycle/lifecycle_test.dart` | ~23 |
| `apps/mobile/test/core/station/call_autosave_test.dart` (restored text kept over the server's older copy, `outcomeRefused`, `flushNow`) | ~6 |
| `apps/mobile/test/core/station/clock_and_liveness_test.dart` | ~18 |
| `apps/mobile/test/core/station/contact_and_copy_test.dart` (with the release, join, presence, save, redial and Don't call again lines in the station's words, keyed on codes, AS15; a contact's name by the domain's one rule, and on a legacy campaign the card's guess from before AS19 when the rule finds none, AS19 S1) | 38 |
| `apps/mobile/test/core/station/station_controller_test.dart` (with refusals never in the server's sentence, `readyCount`, `callsStopped`, Don't call again on What happened?) | 76 |
| `apps/mobile/test/core/station/station_facts_chosen_test.dart` (AS19 through the real station core with the contract's `bootstrap_facts_chosen` and `reserved_facts_chosen`: chosen by the bootstrap's `facts`, `[]` still chosen, a chosen call with no panel, labelled tiles without `facts` read as before; the script's keys and their names from the bootstrap; the hero cap the name and 4 facts (R2); an inbound caller matched on a chosen or a legacy campaign: its name by the rule, a legacy caller by the guess from before AS19, the chosen card, a phone-typed column hidden in the hero fields and Details on a masked station (S1, S3); CallKit's name as the card heads it; AS20: More details reach the view; the place's column by the domain's rule, listed first in Details) | 21 |
| `apps/mobile/test/core/station/station_device_test.dart` | 4 |
| `apps/mobile/test/core/station/station_dial_activity_test.dart` (late binding's hidden dials through the controller, from the server's frame sequences: ringing, the unanswered count, the 4 s gap hold, `reserved`, `ready`, a dropped socket, paused, break, an inbound caller's cancel, another campaign's frame, early binding unchanged, the timer on dispose, a mid-ring reconnect's real `ready`, "Available for" kept across hidden dials) | 23 |
| `apps/mobile/test/core/station/softphone_host_test.dart` | ~41 |
| `apps/mobile/test/core/station/station_inbound_test.dart` (an inbound call through the core from the contract's frames, in the server's frame order: offer to settled, the chime once per offer, why a call left, the reconnect check and its refusals, "Your customer is waiting", `device_away` queued, the actions and their refusals, a let-go copy kept gone, the notes on a refused outcome and on leaving) | ~31 |
| `apps/mobile/test/core/station/station_queue_test.dart` (with `assignsContacts`, AS8) | 12 |
| `apps/mobile/test/core/station/station_reducer_test.dart` (with the inbound phase) | ~32 |
| `apps/mobile/test/core/station/station_redial_test.dart` | ~27 |
| `apps/mobile/test/core/station/station_socket_test.dart` (with `caps=inbound,floor_assist`, `floor_assist` alone while a ring must not be answered) | ~31 |
| `apps/mobile/test/core/station/station_floor_assist_test.dart` (LF34–LF38: `FloorAssistState` pure, a request matched by `raised_at`, each cleared reason's notice, a null name's words, `ready`'s restatement, a stale `ready.help` for a request seen to end (shown or not) ignored, a raise in flight whose request ends before its reply, a cancel that lost the race to an answer (its frames before, around and after the cancel's `help: null`: who answered is said), the expiry's minutes from `agencyHelpExpiryMs`, messages once per id, bounded; the refusals' words; through the controller from the server's frames and the help routes: the capability, raise, answer by a listen and by a message (then raised again), cancel, a cancel that lost the race (`help_answered` before the reply, `help_cleared` too, both after it), expiry, a late frame for another request, a slow raise reply after the answer and `help_cleared` (with and without a reconnect's `ready` between), `help_cleared` with nothing shown then a `ready` still naming it, `ready.help`, every refusal of the raise and the cancel, messages on the shell's seam for a campaign and a soft-phone session, forgotten on leave; a call arriving on the shell's seam (LF36, decided 2026-11-26), from the server's frames: a campaign call as it comes and as it connects, keyed by its attempt, nothing for wrap-up; an inbound call offered and connected, nothing while its outcome is owed; a soft-phone call only once it connects; a break's limit by its code, none on a reserved code) | 38 |
| `apps/mobile/test/core/station/station_floor_assist_events_test.dart` (LF39: the Phone tab's help through `sessionHelpProvider`; each Need help event once per request, in the server's real orders only; `on_call` on the soft phone; the message vibration once per id and per burst, gated by Vibration; `wait_bucket` under a real clock offset; the 60 s in-flight window; inbound `on_call` while offered and connected; the press on the server-aligned clock; every cancel remembered; an unreadable reply refused `other`, an offline token `network`) | 34 |
| `apps/mobile/test/core/station/station_get_ready_tone_test.dart` (AS23: a campaign call's get-ready tone, the engine's chime, once per attempt on `reserved`, in the server's frame orders only: early binding, back to back, a reconnect onto a bridged call or during the ring, Sounds off; AS24: a campaign's tones off silences it but not the inbound chime) | 9 |
| `apps/mobile/test/core/station/station_ringback_test.dart` (AS25: the waiting ring in the server's frame orders only: late binding's hidden dial, consecutive dials, off ahead of `startCall`/arm/uplink, early binding after the chime, a resync never rings, predictive, Call tones off, Sounds off at once, the late-bound rule) | 28 |
| `apps/mobile/test/core/station/station_agent_station_test.dart` (stream F's fields through the real core from the contract's samples: the script, the masked number and tile pictures on the bootstrap, a booked call-later and the typed facts on `reserved` and after `bridged`; none of them from an older server; an older server's `help_not_on_call` off a call narrowing Need help) | 5 |
| `apps/mobile/test/core/speech/read_aloud_test.dart` (read aloud on `flutter_tts`'s channel, faked: `en-IN` where there is one, a stop before each read, nothing for nothing, a refusing engine swallowed; Android's `{text, focus}` form; `canSpeak`: an engine (Android) and a language) | 9 |
| `apps/mobile/test/core/telemetry/log_print_test.dart` (a burst of log lines inside `fakeAsync` leaves no timer: `test/flutter_test_config.dart` prints synchronously) | 1 |
| `apps/mobile/test/core/station/station_away_ring_test.dart` (Mode B: `away_ring` asked and its 409 fallback, the parked socket and the away notification, the return, why ringing stopped, `resumeForRing` warm and cold, `reportBound` and `reportEnded`) | ~13 |

### `apps/mobile/lib/core/access/` (tenant access)

How the app shows an organisation's account on hold (docs/tenant-access.md §8.3): `tenant_access.dart` (`tenantAccessProvider`, `tenantOnHoldProvider`, `TenantAccessSync` keeping the session's `access` current from the station frame, the `x-tenant-access` header and a 423, the header grammar mirrored from the contract), `tenant_access_copy.dart` (`TenantAccessCopy`, the fixed line and the since format). The session's map is `SessionAccessStore` in `core/session/session_store.dart`, memory only; a 423 is read by `ApiHttpError.isTenantReadOnly` and `onHoldRefusal` (`core/api/api_error.dart`) and reported by `ApiClient.onTenantAccess`; the banner is `TenantAccessBanner` in `features/station/parts/banners.dart`.

Files: `tenant_access.dart`, `tenant_access_copy.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/core/access/tenant_access_test.dart` | — |
| `apps/mobile/test/core/station/station_tenant_access_test.dart` | — |
| `apps/mobile/test/features/station/station_tenant_access_test.dart` | — |
| `apps/mobile/test/features/softphone/phone_tenant_access_test.dart` | — |
| `apps/mobile/test/features/campaigns/campaigns_tenant_access_test.dart` | — |
| `apps/mobile/test/features/missed/missed_calls_screen_test.dart` (group "the account on hold") | — |
| `apps/mobile/test/features/contacts/my_contacts_screen_test.dart` (group "the account on hold") | — |

### `apps/mobile/lib/core/inbound/`

The inbound call's domain ([`mobile.md`](mobile.md), "Inbound calls"): the API client for the
call routes under `/proxy/agency/inbound/calls/:id` (`GET`, notes `PATCH`, hangup, disposition,
DNC; every refusal a typed `InboundRefusal`), the call's rules (`newerInboundCall`, a port of the
console's, and the predicates the station reads) and every sentence it says in the console's
British English. Test helper: `inbound_fixtures.dart` (calls built from `fixtures/agent/inbound.json`
and `station.json`).

Files: `inbound_call_api.dart`, `inbound_call_rules.dart`, `inbound_copy.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/core/inbound/inbound_call_api_test.dart` (with the refusals, rules, notices and notifications in the station's words, an unknown code's safe line never the server's sentence, AS15) | 10 |
| `apps/mobile/test/core/inbound/inbound_call_rules_test.dart` | ~19 |

### `apps/mobile/lib/core/ring/` (with `features/ring/` and the Me card)

Mode B's Flutter side ([`mobile.md`](mobile.md), "Ringing while away (Mode B)", "The ring channel
(Mode B)"): `ring_channel.dart` (the `magick_agency/ring` MethodChannel seam, never throwing; the
checklist and the native events), `push_device_api.dart` (`/proxy/agency/push-devices/:deviceId`),
`ring_registration.dart` (register on a ready gate, a new token and every return; opt-in; the test
ring; the sign-out `DELETE`), `ring_rules.dart` (`ringAvailable`, `isMissedRing`,
`inferRingOffReason`), `ring_answer_coordinator.dart` (`pendingAnswer` / `ringAnswered` → accept →
`resumeForRing`, one retry, the missed ring), `station_ring.dart` (the station's side), the copy,
the telemetry and `ring_overrides.dart` (the providers the app wires). `features/ring/ring_notice_banner.dart`
is the shell's notice; `features/settings/ring_settings_card.dart` the Me card. Test helpers:
`fake_ring_channel.dart`, `ring_harness.dart`.

Files: `push_device_api.dart`, `ring_answer_coordinator.dart`, `ring_channel.dart`, `ring_copy.dart`, `ring_overrides.dart`, `ring_registration.dart`, `ring_rules.dart`, `ring_telemetry.dart`, `station_ring.dart`, `../../features/ring/ring_notice_banner.dart`, `../../features/settings/ring_settings_card.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/core/ring/ring_answer_coordinator_test.dart` | ~8 |
| `apps/mobile/test/core/ring/ring_registration_test.dart` | ~10 |
| `apps/mobile/test/core/ring/ring_rules_test.dart` | ~11 |
| `apps/mobile/test/features/ring/ring_notice_banner_test.dart` | ~1 |
| `apps/mobile/test/features/settings/ring_settings_card_test.dart` | ~5 |

### `apps/mobile/android/app/` (Mode B's native ring)

`src/main/kotlin/com/magickagency/agent/ring/` ([`mobile.md`](mobile.md), "Ringing while away (Mode
B)"): FCM without a Flutter plugin (`RingMessagingService`), the pure `RingStateMachine`,
`RingPush.kt` (the parser and the contract's timings, `RingWire`), `RingRequests.kt` (the
token-only requests) and `RingCopy.kt` (copy and checklist rules), all JVM-tested; the adapters
`RingCoordinator`, `RingTelecom` (the self-managed calling account and `RingConnectionService`),
`RingNotifications` (the CallStyle and away notifications, the intents), `RingActionReceiver` (the
Decline broadcast, in `RingMessagingService.kt`),
`RingActivity` (the lock-screen ring), `RingApi`, `RingSettings` (the checklist), `RingStore` and
`RingChannel`; `MainActivity.kt` registers the channel and shows over the lock screen while an
answered ring is live. `build.gradle.kts` writes the Firebase and `API_ORIGIN` defines into string
resources and runs the JVM tests (`./gradlew :app:testDevDebugUnitTest`, in CI's `mobile.yml`).
Counts are `@Test` methods; all 80 passed on a JVM with `kotlinc` (2026-11-12), never yet under
Gradle.

Files: `MainActivity.kt`, `ring/RingActivity.kt`, `ring/RingApi.kt`, `ring/RingChannel.kt`, `ring/RingCoordinator.kt`, `ring/RingCopy.kt`, `ring/RingMessagingService.kt`, `ring/RingNotifications.kt`, `ring/RingPush.kt`, `ring/RingRequests.kt`, `ring/RingSettings.kt`, `ring/RingStateMachine.kt`, `ring/RingStore.kt`, `ring/RingTelecom.kt`

| Test file | Cases |
|---|---|
| `apps/mobile/android/app/src/test/kotlin/com/magickagency/agent/ring/RingCopyTest.kt` | 4 |
| `apps/mobile/android/app/src/test/kotlin/com/magickagency/agent/ring/RingPushParserTest.kt` | 14 |
| `apps/mobile/android/app/src/test/kotlin/com/magickagency/agent/ring/RingRequestsTest.kt` | 9 |
| `apps/mobile/android/app/src/test/kotlin/com/magickagency/agent/ring/RingStateMachineTest.kt` | 53 |

### `apps/mobile/lib/core/softphone/`

The soft phone's call domain ([`mobile.md`](mobile.md), "The soft phone"): the API client for
every soft-phone route (scoped to the session's account; the dial never retried), the host seam
(`softphone_host.dart`: what the soft phone reads of the hosted session and may ask of it) and the
UI seam (`softphone_view.dart`: `SoftphoneView`, `SoftphoneActions`, the Phone tab's screen states
and availability), and `SoftphoneController`, a port of the console's `useSoftphone`, per
workspace (`softphoneOverrides`). Pure helpers with the console's tables: call state and labels,
phone input, call fields, overrides, refusal copy, and the debounced autosave (`manual:<id>`, on
the station's `CallAutosave`). `SoftphoneController.callBack` takes a Missed call's Call back: it
fills the pad and focuses Call, never dials, and waits at most 5 minutes for a soft phone that can
take it.
`hosted_here.dart` remembers, per workspace, the session this phone hosts, so only that one resumes
on its own.
Test helpers: `manual_calls.dart` (rows shared with the console's tests), `fake_softphone_host.dart`.

Files: `call_fields.dart`, `call_labels.dart`, `call_state.dart`, `hosted_here.dart`, `manual_autosave.dart`, `overrides.dart`, `phone_input.dart`, `refusal_copy.dart`, `softphone_api.dart`, `softphone_controller.dart`, `softphone_copy.dart`, `softphone_host.dart`, `softphone_view.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/core/softphone/call_fields_test.dart` | ~10 |
| `apps/mobile/test/core/softphone/call_labels_test.dart` | ~12 |
| `apps/mobile/test/core/softphone/call_state_test.dart` (with the contact's name by the domain's rule, a legacy campaign's by the guess from before AS19, AS19 S1) | 19 |
| `apps/mobile/test/core/softphone/manual_autosave_test.dart` | ~9 |
| `apps/mobile/test/core/softphone/overrides_test.dart` | ~11 |
| `apps/mobile/test/core/softphone/phone_input_test.dart` | ~20 |
| `apps/mobile/test/core/softphone/refusal_copy_test.dart` | ~9 |
| `apps/mobile/test/core/softphone/softphone_api_test.dart` | ~15 |
| `apps/mobile/test/core/softphone/softphone_controller_test.dart` (with Call back and a refused outcome's notes; AS19: the contact's name by the `name` role (S1) and the chosen card for the compact card (S4), a phone-typed column hidden or whole by the tagged campaign's own `phone_display` (S3(b)); a Call back's dial names the missed call it answers, CL15) | 133 |
| `apps/mobile/test/core/softphone/softphone_seams_test.dart` | ~14 |

### `apps/mobile/lib/features/` (`auth/`, `join/`, `accounts/`, `campaigns/`, `settings/`)

Sign-in, email verification, no-membership and update-required screens; the invite page and its
controller; the account picker and switcher; the campaign list (per workspace); the Me tab and
email preferences (per workspace).

Files: `auth/auth_widgets.dart`, `auth/no_membership_screen.dart`, `auth/sign_in_screen.dart`, `auth/update_required_screen.dart`, `auth/verify_email_screen.dart`, `join/invite_controller.dart`, `join/invite_copy.dart`, `join/invite_screen.dart`, `accounts/account_picker_screen.dart`, `accounts/account_switcher.dart`, `campaigns/assignment_entry.dart`, `campaigns/campaigns_providers.dart`, `campaigns/campaigns_screen.dart`, `settings/me_screen.dart`, `settings/notification_preferences.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/auth/auth_screens_test.dart` | ~13 |
| `apps/mobile/test/features/join/invite_controller_test.dart` | ~22 |
| `apps/mobile/test/features/join/invite_redirect_test.dart` | ~5 |
| `apps/mobile/test/features/join/invite_screen_test.dart` | ~13 |
| `apps/mobile/test/features/accounts/account_picker_test.dart` | ~8 |
| `apps/mobile/test/features/campaigns/campaigns_screen_test.dart` (with each list's status in the console's words) | 21 |
| `apps/mobile/test/features/settings/me_screen_test.dart` | ~18 |

### `apps/mobile/lib/features/` (`performance/`, `calls/`)

My performance (windows, readouts, the bucket chart, stale-while-revalidate) and My calls (one
list of the agent's calls of every type from `GET /proxy/agency/my-calls`, docs/call-log.md §7:
chips with To follow up first, a card per call, keyset pages, Call back and Mark handled on a
missed call, the callbacks due; the Missed calls list, `features/missed/` below, opens from To
follow up); all keyed by `agentWorkspaceProvider`. Test helper: `calls/support.dart`.

Files: `performance/agent_workspace.dart`, `performance/campaign_names.dart`, `performance/logic/bucket_series.dart`, `performance/logic/en_in_format.dart`, `performance/logic/performance_view.dart`, `performance/logic/readouts.dart`, `performance/logic/stats_windows.dart`, `performance/performance_api.dart`, `performance/performance_controller.dart`, `performance/performance_screen.dart`, `performance/widgets/bucket_chart.dart`, `calls/calls_screen.dart`, `calls/logic/attempt_copy.dart` (the outcome and state labels, word for word the contract's), `calls/logic/debouncer.dart`, `calls/my_calls_controller.dart`, `calls/my_calls_copy.dart`, `calls/widgets/my_call_card.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/performance/agent_workspace_test.dart` | ~1 |
| `apps/mobile/test/features/performance/bucket_chart_test.dart` | ~5 |
| `apps/mobile/test/features/performance/bucket_series_test.dart` | ~13 |
| `apps/mobile/test/features/performance/performance_controller_test.dart` | ~13 |
| `apps/mobile/test/features/performance/performance_screen_test.dart` | ~9 |
| `apps/mobile/test/features/performance/readouts_test.dart` | ~21 |
| `apps/mobile/test/features/performance/stats_windows_test.dart` | ~16 |
| `apps/mobile/test/features/calls/attempt_copy_test.dart` (the outcome and state labels against the contract's) | 3 |
| `apps/mobile/test/features/calls/calls_screen_test.dart` (My calls on screen: the chips and the badge, a card per type, a hidden number shown as it arrived, To follow up and the callbacks due, Mark handled, Call back reading the number only when pressed, 200% text) | 14 |
| `apps/mobile/test/features/calls/my_calls_controller_test.dart` (the chip and the cursor, a page a newer chip overtook, more and its retry, the workspace, Mark handled, the To follow up badge following the Missed badge, the Missed row behind a Call back, read by its id) | 15 |
| `apps/mobile/test/features/calls/my_calls_copy_test.dart` (the cards' words) | 9 |
| `apps/mobile/test/features/calls/debouncer_test.dart` | ~2 |


### `apps/mobile/lib/features/contacts/`

My contacts on one campaign (contact assignment, behind `agency_contact_assignment_enabled`): the
agent's counts, "Retry not reached", their contacts keyset-paged with a bucket filter and a number
search, and a Call on each contact they may call now; reachable from the station's waiting screen
and the on-duty campaign's card, when the join bootstrap offers it (not `pool`, or agent retry on). The own-contact routes (`my_contacts_api.dart`), the controller (the
filters' only way in, restarting from the first page), every sentence it says with an exhaustive
`switch` per vocabulary (`my_contacts_copy.dart`), and the screen. Test helper: `support.dart`.

Files: `my_contacts_api.dart`, `my_contacts_controller.dart`, `my_contacts_copy.dart`, `my_contacts_screen.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/contacts/my_contacts_controller_test.dart` | ~31 |
| `apps/mobile/test/features/contacts/my_contacts_copy_test.dart` | ~8 |
| `apps/mobile/test/features/contacts/my_contacts_screen_test.dart` (with a contact's number masked from its `phone_display`, on screen and in the Call button's label, AS9) | 17 |

### `apps/mobile/lib/features/customers/`

Customer history in the agent app (docs/customer-history.md §5): the search icon on My calls opens the search screen (country picker starting on `GET /customers/options`'s default, `customerSearchDefaultCodeProvider`, +91 while it loads or after a failed read, which is read again when the box next opens; helper text, preview and refusals from `agency_wire`'s port of the number rule, empty and too-short only on Search; recent searches in `KeyValueStore`, cleared on every route to the signed-out state by `core/auth/app_gate.dart`), then the history screen (a copy button in the app bar; the summary with the follow-up and the truncated-roster note; the channel and connected-only chips and a "Filters (N)" sheet for campaign, days, outcome, outcome code and agent; the timeline with redial chains and Load more; the console's empty-state rule; never a call page, and no CSV export, CH13). Routes `/calls/customer` and `/calls/customer/results`; the number lives only in the controller, never in a path. The routes (`customer_history_api.dart`: search, timeline, options), the controller (filters, generation counter, dropped on an account or user change), copy, recent searches and the two screens. Test helper: `support.dart`. Not yet run under Flutter (see "Not verified yet"). Since call log P6 (docs/call-log.md §8) the timeline has an "Inbound call" entry (`inboundHappenedLine`, `inboundAgentLine`, `inboundFollowUpLine` in `customer_history_copy.dart`), an Inbound calls chip, and the calls received in the totals card.

Files: `customer_history_api.dart`, `customer_history_controller.dart`, `customer_history_copy.dart`, `customer_history_screen.dart`, `customer_search_screen.dart`, `recent_searches.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/customers/customer_history_controller_test.dart` | ~21 |
| `apps/mobile/test/features/customers/customer_history_screens_test.dart` | ~31 |

### `apps/mobile/lib/features/missed/`

Missed calls, a segment of My calls ([`mobile.md`](mobile.md), "Missed calls"; inbound.md §7,
§8.4): the routes (`missed_calls_api.dart`: the list with `assignee=me`, the count, Mark handled,
Reopen), the count's controller (polled every 60 s in the foreground while inbound is on, read
again when a call settles on this phone, `missedCallsSettledProvider`; the badge, "100+" past the
cap) and the access seam the shell and My calls read (`missed_access.dart`, hidden by default,
plugged in by `main.dart`), the list's controller (To follow up / Handled, the reason filter,
keyset pages of 50, Mark handled and Reopen, re-read on entering with rows a minute old or a
settle since; a generation per workspace), every sentence in the console's British English
(`missed_calls_copy.dart`), the rows and the list, and Call back (`call_back.dart`: the number and
the matched campaign handed to `SoftphoneActions.callBack`, then the pad). Test helper:
`support.dart`.

Files: `call_back.dart`, `missed_access.dart`, `missed_call_tile.dart`, `missed_calls_api.dart`, `missed_calls_controller.dart`, `missed_calls_copy.dart`, `missed_calls_list.dart`, `missed_count_controller.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/missed/missed_calls_api_test.dart` | ~9 |
| `apps/mobile/test/features/missed/missed_calls_controller_test.dart` | ~19 |
| `apps/mobile/test/features/missed/missed_calls_copy_test.dart` | ~3 |
| `apps/mobile/test/features/missed/missed_calls_screen_test.dart` (the rows, Call back through the real soft phone, the segment and its badge on My calls, the flag-off notice, Mark handled and Reopen, kept fresh mid-shift) | ~18 |
| `apps/mobile/test/features/missed/missed_call_tile_test.dart` (the caller's number never cut short at 360 dp, at 1× and 2× text, with every reason and the DNC badge, with the app's real fonts loaded; the Call back labels) | ~34 |
| `apps/mobile/test/features/missed/missed_count_controller_test.dart` (the visibility rule, when the count is read, the poll, a settle, a workspace change) | ~16 |

### `apps/mobile/lib/features/` (`preflight/`, `station/`)

Pre-flight (pure grading apart from the device measurements) and the station screens, rebuilt to the
agent station redesign ([`agent-station.md`](agent-station.md), phase 0 on today's data, 2026-11-20):
one screen per state (`StationStage`, `station_screen.dart`), each a `StationPage`
(`parts/layouts.dart`: the top bar, the state's band, the content, the pinned actions, `StationActionArea`: at most 45% of the page, the refusal at its top, the actions scrolling inside it with the main one kept in view, the keyboard up included). The top bar
(`parts/top_bar.dart`: the agent and the work, `NeedHelpButton` (AS5, on a call and while finishing
one; "Help asked · 0:42", pressed again cancels; offline it says to call the supervisor to the desk),
`MoreButton` (⋮ More: My customers, Dial a number myself, Monitoring and recording, Sound with the
dark screen switch, Finish work; only Sound on a call)); the band (`widgets/state_band.dart`,
`StateBand` in a `StationTone`'s colours, `StateTokens` in `app/theme/tokens.dart`; one row, its title and clock, under a `CompactBand` while the keyboard is up on a shorter page); the buttons
(`widgets/action_buttons.dart`: `MainActionButton` 64 dp, go / stop / rest, `SecondaryActionButton`,
`QuietActionButton`) and Slide to end call (`widgets/slide_to_confirm.dart`, AS3). The pre-flight is
Start of day (01, 01b: the checks as tiles, `WorkCard`'s today's work and How will you work?, Start work,
whose press the station acts on once open, `startWorkIntentProvider`); `parts/idle_views.dart` holds
Start of day after the join, Ready and No calls right now (My day, `MyDayCard`; the call-later list,
`CallLaterCard`), On break and Break over, Paused (`device_away`); `parts/ringing_view.dart` Call coming
(`CustomerCard`, no button, AS11) and `LastCallsCard`; `parts/on_call_view.dart` On call (04c, Mute,
Speaker); `parts/wrapup_view.dart` What happened? (`OutcomeTiles` with More past nine, `FollowUpRow`
and `showFollowUpSheet` with the call-later line it is given, `SpeakNoteButton`, Save & take break,
Call again; the soft phone's What happened? uses the same `OutcomeTiles`, with `readAloud` off while the call is live); `parts/on_call_view.dart`'s
`DontCallAgainRow` on On call and What happened? when the list has no stop tile; `parts/sheets.dart` Which break?,
Finish work and the Don't call again confirm (`confirmSheet`); `parts/link_screens.dart` Internet
problem (09) and Open on another device (12); `parts/call_band.dart` the call's band (Call problem, 10).
The reads beside the live view are `station_reads.dart` (`stationMyDayReadProvider`,
`GET /proxy/agency/my-day`; `stationMyDayProvider` and `stationCallLaterProvider` read it, and fall
back to `/my-stats` and `/my-contacts?bucket=callback` on an older server; all scoped to the signed-in
agent, `agentWorkspaceProvider`, a 401 handed to the gate, not retried between reads;
`StationReadsRefresher` reads them on join, every `ready` frame (`StationView.readyCount`), each saved
outcome, back on Ready, every 60 s while Ready and just past the day's end; `watchComesToMe` and
`watchInboundComesToMe` with `matchedAssignsContactsProvider` say who makes a call-later, AS8). Phases 1–2's fields: the script cards (`parts/script_cards.dart`, "First, say this" and
"What to say", filled by `core/station/script_fill.dart`), the customer card's facts (AS19's chosen facts in `parts/fact_grid.dart`: `FactGrid`, 2 × 2 with the highlight
first across the row, a lone last tile the full width, stacked at large text, figures shrinking to 65 % before they are cut, press and hold for `showFactSheet`
(the fact's name, full value and "From column: X", closed only when the call changes, S12); their words in `logic/facts.dart`: `cardFactTiles`,
`factTilesInOrder` (the legacy order), `factText` by type with the one phone rule, `firstFactLine` for the compact card, S4; AS20's More details
in `parts/more_details_card.dart`, `MoreDetailsCard`, opened a step per push down by `StationScrollPush` (`parts/layouts.dart`), its rows by
`moreDetailTiles` and Details' list by `detailsOtherFields`), call-later tag
and masked number (`parts/ringing_view.dart`, `logic/format.dart`'s `stationPhone`, `formatRupees`),
the supervisor's tile pictures (`widgets/tile_pictures.dart`) and read aloud
(`widgets/read_aloud_button.dart` on `core/speech/read_aloud.dart`, `flutter_tts`, AS13).
A supervisor's message banner the shell shows over every tab (`supervisor_message_banner.dart`, LF36: one message or the
open list, "See all N" with the keyboard up ("All N" or its icon at large text), "Turn your phone upright…" on its side, said through a live region of its own on Android, Dismiss all held for Undo before it
reaches the seam, the list closing as a call arrives and scrolling to a new message);
the inbound call's offer, call and What happened? (`parts/inbound_views.dart`, reading only
`StationView.inbound`; the matched campaign's chosen card (`FactGrid`) or its hero fields, a nameless caller "Customer" on a chosen campaign, phone facts hidden by the station's number setting, AS19 S3(c), S4; the outcome with the outbound screen's tiles, follow-up and Save), and the banners above every layout ("Your customer is waiting", why the last
inbound call left).

Files: `preflight/device_preflight_checks.dart`, `preflight/preflight_checks.dart`, `preflight/preflight_copy.dart`, `preflight/preflight_screen.dart`, and `station/` (`station_screen.dart`, `station_providers.dart`, `station_reads.dart`, `station_copy.dart`, `supervisor_message_banner.dart`, `logic/*`, `parts/*`, `widgets/*`)

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/preflight/device_preflight_checks_test.dart` | ~15 |
| `apps/mobile/test/features/preflight/preflight_screen_test.dart` (Start of day: the tiles, 01b's band, steps and fix where Start work was, Start work's press handed to the station; the join screens in the station's words, as the console's `StationJoinScreens`) | 22 |
| `apps/mobile/test/features/station/station_a11y_test.dart` (Slide to end call: short slides, one fire, haptics, a call ending under it, none on Call coming, the screen reader's confirm; announcements; 200% text; the call-arrival and connect buzzes only while Me → Vibration is on, LF39) | 17 |
| `apps/mobile/test/features/station/station_contrast_test.dart` (generated per palette in the registry and theme: the registry and the active palette, the radius scale, the one known shortfall still short; every label and solid ground opaque, status and live on their tints, the fills' labels, each `StationTone`'s band ink and deep on card and tint, go and stop) | 141 |
| `apps/mobile/test/features/station/station_floor_assist_test.dart` (LF35, LF38: Need help in the top bar behind the flag, on every working screen (on calls only after an older server's `help_not_on_call`), asking, "Help asked · 0:42" ticking and cancelling, only the status a live region (never the ticking age), Cancel's semantics, open between calls without a new raise, the answer's notice as a live region and its dismiss, Need help pressed again after a message answered it, a refusal apart from the action error, 48 dp and its hint, 200% text; the break against its limit: left rounded up (never "0:00 left"), Break over in red-orange with how late, none without a limit or on a reserved code, 200% text; a supervisor's open list of messages over the station in the app's shell closing as a call comes and as it connects, not in wrap-up, nothing dismissed) | 22 |
| `apps/mobile/test/features/station/station_copy_jargon_test.dart` (AS15, spec §6.6: every literal of `StationCopy`, `InboundCopy`, `FloorAssistCopy` and `PreflightCopy`, read from the source, and the soft phone's What happened? lines with the shared block and promise lines, say none of the jargon list in `test/support/station_jargon.dart`) | 6 |
| `apps/mobile/test/features/station/station_dial_activity_test.dart` (Ready's "Dialling a customer…", the count line, ringing over No calls right now, stopped calls unchanged, the live region only while dialling, 200% text) | 7 |
| `apps/mobile/test/features/station/station_keyboard_test.dart` (the keyboard up in the app's shell structure, sliding up in steps, with a status bar, a gesture bar and the app's fonts: What happened? (an outcome that needs a note; Time is over with Call again · 2 left), On call, an inbound call and its outcome, at 411×917 with a 330 dp keyboard, 360×800 and 360×640 with 300 dp, 1× and 2× text, with and without three supervisor's messages (the app's own `ShellContent`): the page ends at the keyboard's top, the banner one row with a whole 48 dp "See all 3" ("All 3" at 2×, its label the whole sentence), the note keeps real room with its label, save status and line being typed in view (on 360×640, "Note (needed)" at 2× and under a message at 2× or with a refusal, only the line being typed), the main action whole and tappable (under a message at 360×640 and 2×, its top 64 dp or more), the actions within their share, the band's title and clock in view but on the shortest page; a refusal arriving while typing shows its first line with the main action and the note still in view; back in place as the keyboard goes down; an inbound hang-up failure under the keyboard; the band whole on a tall page, one row on a shorter one (the testers' phone under a message, 360×800), scrolling on the shortest, whole for a hardware keyboard's strip; keyboard down at 360×640 and 2×, What happened?'s three buttons whole and tappable; the actions' scroll bar drawn only while some are out of view; a follow-up sheet ending at the keyboard; the soft phone's notes label in view at the three sizes) | 66 |
| `apps/mobile/test/features/station/station_link_test.dart` (Internet problem and Call problem, Try again now only once the retries gave up, Need help offline, another device, work ended) | ~12 |
| `apps/mobile/test/features/station/station_listen_notice_test.dart` (the standing line, docs/listening.md LS2: Monitoring and recording under ⋮ More and on both soft-phone surfaces behind the client flag, `FeatureFlags.liveListenEnabled`; Start of day's line; the one-time notice until Got it, per agent and account, on a call too; 200% text) | 15 |
| `apps/mobile/test/features/station/station_logic_test.dart` (with the console's break-chip and Save & take break words) | 24 |
| `apps/mobile/test/features/station/station_modals_test.dart` (sheets and dialogs that close with their call, and only then, not on a phase change (AS19 S12); Save & take break; Finish work with no line; Details without the attempt or the caller ID) | 24 |
| `apps/mobile/test/features/station/station_inbound_test.dart` (the inbound screens: the server's `reserved` before the offer, the offer, on the call, What happened? in the station's look (tiles, follow-up, Don't call again row, Save faded until ready), the call-later line by the matched campaign's routing (AS8), the caller's number masked on every screen and aloud (AS9), the banners, 360×640 at 200% text) | 24 |
| `apps/mobile/test/features/station/station_nothing_due_test.dart` (No calls right now and its reason, calls stopped by `campaign_state.reason`; My customers in ⋮ More) | 11 |
| `apps/mobile/test/features/station/station_phases_test.dart` (every screen of the redesign, AS1–AS15; who makes a call-later on pool and on strict, AS8; Finish work's first call-later still to come; the Don't call again row and More past nine on What happened?) | 70 |
| `apps/mobile/test/features/station/station_promise_test.dart` (the pay date in the follow-up sheet, its summary row, Full and Half from the typed amount due with no ₹, the follow-up's "We will call again on") | 8 |
| `apps/mobile/test/features/station/station_redesign_test.dart` (which screen a state is, Start work in one press, the my-day read and its fallback to `/my-stats` and My contacts, when it is read again (join, ready frames, saves, Ready, 60 s, the day's end), scoped to the signed-in agent, a 401 to the gate, the matched campaign's routing, pictures and Call when? chips) | 19 |
| `apps/mobile/test/features/station/station_wire_screens_test.dart` (phases 1–2 on screen: the facts on the card, also while a countdown runs, ₹ and dates, the call-later tag, the masked number, the script cards (On call: the script, not Last calls), read aloud (never once the call is live, stopped on every screen change, hidden without a voice), the supervisor's pictures; the formats) | 20 |
| `apps/mobile/test/features/station/station_card_facts_test.dart` (AS19: the chosen card, 2 × 2, highlight across the row first, a lone last tile full width, no Last call tile, "—" and raw trimmed, the six formats, the one phone rule's shared table, press and hold's sheet and semantics, closed only when the call changes, "Customer" with no name, the number before the place, the interruption card's name, Details with the name and four facts (R2), the script's keys and "not given" on chosen campaigns only, read aloud cleaned up as the console does) | 52 |
| `apps/mobile/test/features/station/station_more_details_test.dart` (AS20: the rows minus the card's tiles on both cards, none from an older server, Details from the server's More details; the card closed at first, a push down opening a step while its end is on screen, one per drag and one per pause, nothing off screen, Show all and Hide, a push after Hide opening nothing (held on the next screen too), the toggle's open state for a screen reader, the header fitting 320 px at 200% text, only Call coming and On call taking a push on a page that fits, Mute and Speaker above it at large text On call, Details with the line under the name first, picked by the column the place is read from (not its value: Branch: Pune before City: Pune, a place over 100 characters in full, nothing without a place), the rows' fade-in 0 to 180 ms as the console, a hidden phone, On call keeping Call coming's step, another call closed) | 21 |
| `apps/mobile/test/features/station/station_inbound_card_test.dart` (AS19 S3(c), S4: a chosen campaign's caller gets the chosen card's grid, a legacy one the hero fields; a phone fact hidden on the card and in its sheet when the station hides numbers; a nameless caller "Customer" over the number, the first fact with a value and the place (the console's compact line, S4); the call's summary by type; Details kept open as the caller connects, S12) | 7 |
| `apps/mobile/test/features/station/station_redial_test.dart` (Call again · N left, hidden when spent) | 12 |
| `apps/mobile/test/features/station/station_softphone_test.dart` (Dial a number myself in ⋮ More and in Which break?; Need help on the station's soft phone, AS5) | 31 |

### `apps/mobile/lib/features/softphone/`

The Phone tab (`PhoneScreen`: closed, opening, active, live on a campaign, open in another account,
off, off and stranded, error) and `SoftphonePanel(surface:)`, one scrolling column for the Phone tab
and the station switched to the soft phone: the rail, the number field and pad, Log to and Call
from, recent calls, the roster contact, call details, notes, the controls, hold-to-hang-up, the
outcome pad and countdown, the DNC and override sheets, the finish notice. It reads only the
soft-phone UI seam. Test helper: `softphone_harness.dart`.

Files: `phone_screen.dart`, `softphone_copy.dart`, `softphone_panel.dart`, `parts/*` (`call_controls`, `call_fields_form`, `contact_section`, `dial_pad`, `dnc_sheet`, `finish_notice`, `modal_guard`, `notes_section`, `number_field`, `outcome_section`, `override_sheet`, `recent_calls`, `session_cards`, `setup_section`, `status_band`)

| Test file | Cases |
|---|---|
| `apps/mobile/test/features/softphone/phone_screen_test.dart` | ~30 |
| `apps/mobile/test/features/softphone/softphone_a11y_test.dart` | ~18 |
| `apps/mobile/test/features/softphone/softphone_need_help_test.dart` (LF39 (a): Need help on the Phone tab: raise, cancel, notice, error, expired, offline, offered again and raising once after a message answered it (ready and on a call), 360 wide at 200% text) | 8 |
| `apps/mobile/test/features/softphone/softphone_panel_test.dart` (with What happened? in the station's look and words: the tiles, no badges, no speaker while the call is live, Call when? and who makes the call; a chosen campaign's nameless contact "Customer", the number (hidden as the call's campaign says) and the first fact, AS19 S4) | 61 |

### `apps/mobile/packages/agency_wire/`

Hand-written Dart types for the API and the station frames, the soft phone's included
(`softphone.dart`; refusals as typed `ErrorBody` accessors) and contact assignment's agent side
(`assignment.dart`: their own contacts, agent retry, the per-contact call and their refusals),
customer history (`customer_history.dart`: the search, timeline and options shapes, an unknown
timeline kind kept as `CustomerTimelineUnknownEntry`, `CustomerHistoryOpenOverride.followUpAt`,
`CustomerHistorySummary.contactsTruncated`, `CustomerSearchOptionsResponse`), the search box's
number rule (`customer_search_number.dart`, a port of `packages/domain/src/customer-search-number.ts`
held to the same table) and inbound calls (`inbound.dart`: `InboundCall` with its route, sticky,
match and catalog, the call routes' bodies and answers, the Missed list's row, query, page and
count, the inbound refusals; the `inbound_call` and `customer_waiting` frames in `station.dart`,
the inbound vocabularies and `StationCapability` in `enums.dart`), checked against
`packages/contracts` fixtures and literal unions.

Mode B: `push_devices.dart` (the push device, its status and bodies, the ring push, the ring-off, push-failure and away-ring codes), the ring fields of `InboundCall`, `ReservedBreakCode.awayRing`, the ring refusals and `ErrorBody.awayRingCode`.

Floor assist (LF34): `floor_assist.dart` (`SessionHelp`, `HelpResponse`, `HelpAnswerHow`, `HelpClearedReason`, `FloorAssistErrorCode`), the three frames in `station.dart` (`SupervisorMessageFrame`, `HelpAnsweredFrame`, `HelpClearedFrame`), `ReadyFrame.help` (read leniently), `StationCapability.floorAssist`, `ErrorBody.floorAssistCode`, `BreakReason.limitMinutes` (none outside 1–240 whole minutes) and `FeatureFlags.floorAssistEnabled`, decoded from `station.json` and `floor-assist.json`.

The agent station redesign (docs/agent-station.md): `agent_station.dart` (`TileIcon` with `tryFromWire`, an unknown icon read as none; `PhoneDisplay`; `AttemptCallback`; `ContextRole`, `ContextFieldType` (AS19's `number`, `phone`, `yesNo` added), `FactTileRole`, `ContextRoles`, `CustomerFacts`, `FactTile` (AS19's `label`, `key`, `highlight` and `name`, `label ?? column`), `FactField` (AS19, read leniently); `AgentScript`, `ScriptPlaceholder`, `scriptFixedPlaceholders`, `ScriptPiece` (`ScriptText`, `ScriptKey`, `ScriptUnknown`) and `scriptPieces`, the domain's one reading of braces; `MyDay`, `MyDayQuery`, `MyDayTarget`, `MyCallLater`, `MyCallLaterRow`), wired into `Disposition.icon`, `BreakReason.icon`, `ContextDisplay.roles` / `.types` / `.facts` (with `configuredHeroes` and `scriptPlaceholders`, the domain's rules), `SessionBootstrap.script` / `.phoneDisplay`, `ReservedAttempt.callback` / `.facts` (AS20: `CustomerFacts.more`, null from an older server, a bad entry skipped) and `SessionHelp.stateAtRaise`, each read leniently. `fillScriptPlaceholders` and `CustomerFacts.tileForKey` were removed (AS19 S12). The card's rules, the domain's own in Dart, held to `packages/contracts/fixtures/agent/fact-rules.json` (AS19 S5): `fact_rules.dart` (the shared readings of `context-columns.ts`; the name and place guess, `customerNameFrom` and `customerPlaceFrom`, S1, S2; `heroCapFor`, `configuredHeroNames`, `heroColumnsFor`, R1, R2; `formatFactPhone`, `maskFactPhone`, R6, S3; `factTypeOf` and `chosenFactTiles`, S6) and `context_facts.dart` (the parse rule of `context-facts.ts` for all six types, for the cards the app builds from a contact's columns).

Files: `lib/src/actions.dart`, `lib/src/agent_station.dart`, `lib/src/assignment.dart`, `lib/src/context_facts.dart`, `lib/src/customer_history.dart`, `lib/src/customer_search_number.dart`, `lib/src/enums.dart`, `lib/src/equality.dart`, `lib/src/errors.dart`, `lib/src/fact_rules.dart`, `lib/src/floor_assist.dart`, `lib/src/inbound.dart`, `lib/src/json.dart`, `lib/src/my_calls.dart` (My calls: `MyCallRow`, `MyCallsPage`, the query, a callback's due line), `lib/src/platform.dart`, `lib/src/reads.dart`, `lib/src/session.dart`, `lib/src/softphone.dart`, `lib/src/station.dart`, `lib/src/push_devices.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/packages/agency_wire/test/actions_test.dart` | ~22 |
| `apps/mobile/packages/agency_wire/test/agent_station_test.dart` (the agent station's additions decoded from the fixtures, an older server's payload reading as none, an unknown icon, display or source, an unreadable tag, facts or script read as absent, AS19's facts, tile names and keys, the script's pieces and keys per campaign, My day; AS20: `more` decoded in order, null from an older server, a bad entry skipped) | 24 |
| `apps/mobile/packages/agency_wire/test/assignment_test.dart` | ~19 |
| `apps/mobile/packages/agency_wire/test/customer_history_test.dart` | ~18 |
| `apps/mobile/packages/agency_wire/test/customer_search_number_test.dart` | ~8 (one runs every row of the shared table) |
| `apps/mobile/packages/agency_wire/test/decode_budget_test.dart` | ~2 |
| `apps/mobile/packages/agency_wire/test/fact_rules_test.dart` (AS19 S5: every case of `fact-rules.json`, as the domain's `fact-rules.test.ts` runs them: the phone rule, the parse rule, `scriptPieces`, `scriptPlaceholders`, `configuredHeroes`, `heroColumnsFor`, the name and place guess, `customerNameFrom` and the place, `chosenFactTiles`; not the editor's tables or AS20's, which the domain alone runs) | 171 |
| `apps/mobile/packages/agency_wire/test/fixtures_test.dart` | 229 |
| `apps/mobile/packages/agency_wire/test/inbound_test.dart` (`inbound.json` and the inbound frames of `station.json` decoded, the predicates, the refusals, the Missed shapes) | ~33 |
| `apps/mobile/packages/agency_wire/test/literals_test.dart` (with `help_expiry_ms` pinned to `agencyHelpExpiryMs`, and the agent station's ten vocabularies, AS19's fixed placeholders included) | 187 |
| `apps/mobile/packages/agency_wire/test/platform_test.dart` (with floor assist's flag key) | ~15 |
| `apps/mobile/packages/agency_wire/test/my_calls_test.dart` (My calls' page from the contract's fixtures: every type, a masked number kept as it arrived, the pair, To follow up and the callbacks, a row with no `phone_masked` refused) | 12 |
| `apps/mobile/packages/agency_wire/test/reads_test.dart` | ~11 |
| `apps/mobile/packages/agency_wire/test/session_test.dart` (with break limits, an infinite one dropped) | ~20 |
| `apps/mobile/packages/agency_wire/test/softphone_test.dart` (with each campaign's own `phone_display`, absent or unknown as full, AS19 S3(b); the create request's `callback_of_inbound_call_id`) | 32 |
| `apps/mobile/packages/agency_wire/test/station_test.dart` (with floor assist's frames, `ready.help`, the help answers and refusals, the capability) | 71 |
| `apps/mobile/packages/agency_wire/test/station_device_test.dart` | 4 |
| `apps/mobile/packages/agency_wire/test/push_devices_test.dart` (`fixtures/agent/push.json` decoded, the vocabularies, an unknown value kept) | ~14 |

### `apps/mobile/packages/agent_audio/`

The native voice engine as a Flutter plugin: the Dart API and reference models (A-law codec,
half-band filter, jitter buffer, loopback, the soft phone's ringback tone, the inbound chime), with
the Kotlin (`android/`) and Swift (`ios/`) engines, the Android on-duty service and iOS CallKit.
Kotlin tests on 2026-12-19, as Gradle printed them: 60, `RingbackTest.kt` 23 of them (the shared
golden vectors in `test/support/ringback_vectors.dart`, and the plugin's `EngineSlot`: the ringback
request is applied when an engine starts, never to a loopback, kept across a restart and cleared on
stop; since AS25 the playout-only ring while waiting, `RingbackPlayer`: played alone only while prepared
with no call set up, stopped before an arm and on stop, nothing alone after a refused arm, a dead player replaced on the next ask and restarted at most once per ring). `ChimeTest.kt` (2026-11-10, 8 `@Test` methods: the vectors in
`test/support/chime_vectors.dart`, played once frame by frame, mixed into playout saturating, a
restart while playing, and through `EngineSlot` a chime asked for before the engine runs, played
once, dropped by stop, never on a loopback) passed offline on a JVM during review. The Mobile workflow runs them
(`./gradlew :agent_audio:testDebugUnitTest`).

Files: `lib/agent_audio.dart`, `lib/reference.dart`, `lib/src/agent_audio.dart`, `lib/src/codec/alaw.dart`, `lib/src/codec/half_band.dart`, `lib/src/events.dart`, `lib/src/jitter/jitter_buffer.dart`, `lib/src/loopback.dart`, `lib/src/tone/chime.dart`, `lib/src/tone/ringback.dart`, `lib/src/types.dart`, `lib/src/util.dart`

| Test file | Cases |
|---|---|
| `apps/mobile/packages/agent_audio/test/agent_audio_test.dart` (with `playChime`) | ~28 |
| `apps/mobile/packages/agent_audio/test/alaw_test.dart` | ~6 |
| `apps/mobile/packages/agent_audio/test/chime_test.dart` (the console's `inbound_ring` against the shared vectors, at 8 and 16 kHz) | ~6 |
| `apps/mobile/packages/agent_audio/test/events_test.dart` | ~9 |
| `apps/mobile/packages/agent_audio/test/half_band_test.dart` | ~10 |
| `apps/mobile/packages/agent_audio/test/jitter_buffer_test.dart` | ~16 |
| `apps/mobile/packages/agent_audio/test/loopback_test.dart` | ~6 |
| `apps/mobile/packages/agent_audio/test/ringback_test.dart` | ~9 |
| `apps/mobile/packages/agent_audio/test/types_test.dart` | ~6 |
