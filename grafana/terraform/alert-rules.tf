###############################################################################
# magick-agency alert rules
#
# magick-agency is one Fastify process (single replica) carrying four module
# areas: platform (identity, invites, notifications), agency (campaigns,
# pacing, DNC), voice (WebRTC bridge, carrier webhooks, concurrency, rate
# limiting) and analysis. It reports under its own service_name
# (var.agency_service_name_regex: magick-agency, magick-agency-Staging,
# magick-agency-Dedicated).
#
# Every expression selects ${local.agency} and nothing else
# (grafana/scripts/validate-alerts.test.mjs pins it).
#
# The new-series guard. Sparse counters (mail, invite claims, child exits) are created by
# their first failure, and increase() over a series with no earlier sample
# reads 0, so the first failure ever would never fire. The guard adds a second
# arm, `(x unless x offset W) and on (service_name) group by (service_name)
# (nodejs_eventloop_utilization_ratio offset W)`: a series that did not exist W
# ago counts with its current value, but only when the service itself was
# already reporting W ago, so a restart does not fire on every fresh series.
#
# Transition. Through the pilot and the rollback window (docs/decisions.md,
# open item 8) a tenant lives in exactly one system at a time, so these rules
# and the previous platform's own alerts never fire for the same campaign.
#
# No rule, and why:
#   * Billing (docs/decisions.md S6): no attempt batches, settlement or
#     settlement fan-out. The validators red if agency ever declares one of
#     those series.
#   * DNC sync and outbox (docs/decisions.md B8): the pre-dial gate reads the
#     dnc_entries table directly, so there is no sync gauge and no outbox
#     metric.
#   * API keys (docs/decisions.md #5) and purchased-concurrency sync: neither
#     exists here.
#   * Notification sends: notification_sends_total is declared
#     (metrics/platform.ts) but nothing increments it, so a rule over it could
#     never fire.
#   * The Grafana Cloud stack itself (discarded samples, usage): that watches
#     the stack, not a service, and is managed outside this repo.
#   * Known coverage gaps (../README.md): no api_requests_total /
#     api_request_duration_seconds, no call_dial_failures_total, no
#     webhook_signature_rejected_total, no media_stream_connect_timeouts_total
#     and no DNC registry metric, so no 5xx-ratio, latency, dial-failure,
#     carrier-signature, media-timeout or DNC-write rule.
#   * Carrier dial refusals: carrier_dial_refusals_total has a dashboard panel and
#     no rule until it has a production baseline, except its kind="api_refused"
#     (agy-carrier-api-refused): a tenant account that takes its login and refuses
#     every dial, which nothing else reports to an operator. Our own SIP edge has
#     its own counter and rule (agy-gossip-dials-refused).
###############################################################################

locals {
  agency_groups = {
    "agency-dialer" = [
      {
        uid  = "agy-dnc-unavailable"
        name = "Agency campaign halted — DNC registry unreadable"
        # The pre-dial gate fails CLOSED: when it
        # cannot confirm a number is not on the Do-Not-Call list it halts the
        # whole campaign rather than dial unchecked. Under B8 (docs/decisions.md) that check
        # is one indexed read of the dnc_entries table (DncRegistry.check), and
        # it answers `unavailable` only when that read throws — Postgres, not
        # Redis. A halted campaign places no calls and looks idle, not broken,
        # which is why this is critical. sum BY campaign_id so the instance names the
        # campaign; window 5m under the 10m `for`.
        expr          = "sum by (service_name, campaign_id) (rate(agency_predial_gate_total{gate=\"dnc_unavailable\",${local.agency}}[5m]))"
        op            = "gt"
        threshold     = 0
        for           = "10m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Agency campaign halted — cannot read the DNC registry"
        description   = "agency_predial_gate_total{gate=\"dnc_unavailable\"} has been advancing for 10m on {{ $labels.service_name }} (campaign_id={{ $labels.campaign_id }}). The pre-dial gate could not read the dnc_entries table, so it is refusing to dial — correctly: a wrongly-dialled DNC number is a regulatory event, a paused campaign is not. In magick-agency the DNC check is a direct Postgres read (there is no Redis DNC set), so this is the database: pool exhaustion, a timeout, or Postgres down. Check agency's Postgres and its pool; the caught error is logged under component=agency-dnc-registry, and each halted tick as 'Agency pre-dial gate halted the tick'. Every tick re-checks, so the campaign resumes on its own once the read succeeds; the supervisor's health strip shows the same stall meanwhile."
      },
      {
        uid  = "agy-pacing-share-starved"
        name = "A running campaign is starved of its account's slots"
        # Several running campaigns of one account split its max_concurrent_calls in the pacing
        # round, fewest live calls first (MC1-MC7, docs/decisions.md). The withheld counter alone
        # measures CONTENTION (every campaign whose demand exceeded what it got while the account
        # had headroom; a busy campaign above an equal share is withheld routinely). Withheld at
        # 0 in use is the starvation signal: a campaign with NO live call is first in line, so it
        # means its tick reports after its account's split closed (MC2: it then gets 0), more
        # campaigns tie at 0 live than the account has lines, or the split is wrong. The slot
        # gauges carry a series only while the campaign reports demand to a contended split, so
        # a campaign alone on its account, or not reporting demand, cannot match. Withheld
        # within every 5m window AND at 0 in use, held for 10m
        # (strictly longer than the rate window), is ~10-15 minutes of a campaign with demand
        # that placed no call. A sparse counter under rate(), not increase(): the condition is
        # sustained, so missing the first increment costs nothing. The `and` keeps only campaigns
        # whose in-use gauge exists and reads 0 (max BY campaign); a campaign that stops being
        # withheld resolves. Warns, never critical: the account still dials up to its limit
        # through the others.
        expr          = "sum by (service_name, campaign_id) (rate(agency_pacing_share_withheld_total{${local.agency}}[5m])) and on (service_name, campaign_id) (max by (service_name, campaign_id) (agency_campaign_slots_in_use{${local.agency}}) == 0)"
        op            = "gt"
        threshold     = 0
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A running campaign has been withheld its account's slots for 10 minutes with no live call"
        description   = "agency_pacing_share_withheld_total has kept advancing for campaign_id={{ $labels.campaign_id }} on {{ $labels.service_name }} for 10m while agency_campaign_slots_in_use for it stayed at 0: the pacing round split its account's max_concurrent_calls between the account's running campaigns and gave this one nothing, although the account had headroom and the campaign had demand. The withheld counter alone only measures contention; withheld at 0 in use is starvation, because the fewest-live-calls-first rule (MC1, docs/decisions.md) serves a campaign with no live call first. Its ready agents wait while the account's other campaigns dial. Confirm on the dashboard's Pacing Share panels (this campaign's allocated never above its in use, another campaign's allocated rising). Then check whether the account runs more campaigns than it has lines (max_concurrent_calls; the console's campaign card then reads 'N campaigns share M lines'): campaigns tied at 0 live calls take turns, so one is always waiting, and this can fire with the share working as designed. If so, raise the account's limit or have the supervisors run no more campaigns at once than the account has lines. Otherwise read the pacing logs for this campaign_id: a tick that misses the 1 s wait but reports while its account's split is open still gets the leftover, but one that reports only after the split closed (at the latest the 5 s deadline, MC2) gets 0 and waits for the next split, so a tick whose reads are always that slow starves (a 'Pacing split open past its deadline' warning for the account points the same way; so does 'A pacing tick has held granted dials with no progress past the bound' for a dial hung in the carrier); file it with the campaign and account ids. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-predictive-abandoned-near-target"
        name = "A predictive campaign's abandoned rate today is near its target"
        # Predictive dialling (docs/predictive.md PD8): the brake holds a campaign's abandoned
        # calls today over its answered calls under its target (2% by default), dropping it to 1:1
        # once over; the 24-hour guardrail (abandonment_ceiling_pct, 3% by default) pauses it as
        # the last line of defence. At 80% of the target the brake has not acted yet, and a
        # supervisor can still look (agents short, a wrap-up running long) before the campaign
        # drops to 1:1 or is paused. Both gauges are the pacing leader's, published only for
        # predictive campaigns and refreshed every 15 s; one leader per campaign, but a failover
        # can publish two for a minute, so max BY campaign (the metric file's note). The day's
        # gauge is absent until 50 calls were answered today (no data, OK): the brake's own gate
        # for its day rule (PD8), so the first few answers of a day (1 abandoned of 3 is 33%) never
        # fire it. A ratio, not `a > 0.8 * b`: the threshold is then the 0.8, and the target is
        # never 0 (the setting is above 0). Warns: the brake and the guardrail act on their own.
        expr          = "max by (service_name, tenant_id, campaign_id) (agency_predictive_day_abandoned_pct{${local.agency}}) / max by (service_name, tenant_id, campaign_id) (agency_predictive_target_abandoned_pct{${local.agency}})"
        op            = "gt"
        threshold     = 0.8
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A predictive campaign's abandoned rate today has been above 80% of its target for 10 minutes"
        description   = "agency_predictive_day_abandoned_pct for campaign_id={{ $labels.campaign_id }} (tenant_id={{ $labels.tenant_id }}) on {{ $labels.service_name }} has been above 80% of its agency_predictive_target_abandoned_pct for 10m: today's abandoned calls over answered calls are approaching the rate the brake aims for. Over the target the brake drops the campaign to 1:1 until the rate recovers (PD8), and at the campaign's pause limit (abandonment_ceiling_pct, 3% by default) the 24-hour guardrail pauses it. Open the dashboard's Predictive: engine row for this campaign: the ratio, the agent picks at the answer (none_free rising means customers answer with no agent free), the abandoned calls with no agent free and the answer-to-agent and bind latencies (a pick past its deadline inside the grace is counted no_agent_available; station_lost and bind_failed are a picked agent's station failing). Usual causes: fewer agents than the ratio was set for (agents on breaks or leaving), wrap-ups running long, or a target set too close to what the list's answer rate allows. A supervisor can lower the campaign's ceiling, or pause it and move it to power dialling (the mode changes only while paused); nothing needs doing for the brake or the guardrail, which act on their own. Runbook: docs/operations.md, 'Alert runbooks'."
      },
    ]

    # ── Insights: the rollup job and the pacing history ──────────────────
    #
    # Both are reporting, not dialling: a stale or holed Insights page costs no call, so these
    # only warn. The rollup job (apps/server/src/agency/insights-rollup-job.ts)
    # runs in the main process only, one pass every AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS (15s),
    # batches of AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE (200), batching for at most half an interval.
    # Its gauges exist only once a pass has finished (no series before the job starts), and the
    # failure and pacing-history counters only once something failed, so on a healthy idle
    # deployment every rule here reads no data (OK) or 0. The thresholds assume the default
    # interval; re-derive them if it is raised.
    "insights" = [
      {
        uid  = "agy-insights-rollup-failing"
        name = "Insights rollup batches failing"
        # A failed batch rolls back (its marks stay dirty), counts once and ends the pass, so a
        # persistent failure counts one per pass: ~60 in 15m. 10+ in 15m (threshold 9.5, N-0.5)
        # is a sixth of the passes failing, or 2.5 minutes of consecutive passes: past a
        # Postgres blip or a lock timeout, which the next pass retries and nobody sees. A poison
        # bucket (one that fails its recompute every time) is claimed first in every batch
        # (oldest first) and fails every pass, so it reads ~60. Sparse counter: new-series guard.
        expr          = "sum by (service_name) (((agency_insights_rollup_failures_total{${local.agency}} unless agency_insights_rollup_failures_total{${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(agency_insights_rollup_failures_total{${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 9.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The insights rollup keeps failing — the Insights page is going stale"
        description   = "agency_insights_rollup_failures_total advanced by 10+ in 15m on {{ $labels.service_name }}. Each failure is a rollup batch rolled back with its dirty marks kept, so the range sections of the Insights page (calls, outcomes, trends, caller IDs, recording) stop moving and the page shows \"updating\" until a batch commits. Dialling is unaffected. Read the error in the logs: component=agency-insights-rollup, 'Insights rollup batch failed'. A Postgres error (connection, pool timeout, lock) is the database: check agency's Postgres and its pool. The same SQL error on every pass after a deploy is a recompute bug or a poison bucket (the claim is oldest first, so one bad bucket blocks the whole backlog): find the oldest row of agency_insights_rollup_dirty and fix or report it; the marks stay dirty, so nothing is lost and the job catches up on its own once batches commit. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-insights-rollup-behind"
        name = "Insights rollup falling behind"
        # The gauge is the oldest dirty mark's age after each pass, 0 when the backlog is empty.
        # A healthy job's worst after-pass age, at the default 15s interval and batch 200: one
        # interval for a mark made just after a claim (15s), plus a long pass (half an interval
        # of batching, 7.5s, plus one batch's worst case, 10s: the histogram's top bucket; 8.1s
        # measured on a 1M-attempt campaign, docs/insights.md "At scale"), plus the tick that
        # pass made the timer skip (15s): ~48s. The same 1M-attempt backfill drained in 62s.
        # 120s (8 intervals) is 2.5x that ceiling and about twice the backfill; for 10m means
        # nothing older than two minutes was drained for ~12 minutes. A gauge, so no window and
        # no guard; max BY service_name, one job per deployment.
        expr          = "max by (service_name) (agency_insights_rollup_oldest_dirty_seconds{${local.agency}})"
        op            = "gt"
        threshold     = 120
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The insights rollup is more than 2 minutes behind for 10 minutes"
        description   = "agency_insights_rollup_oldest_dirty_seconds has been above 120s for 10m on {{ $labels.service_name }}: the oldest dirty insights bucket has waited more than 8 rollup intervals, so the Insights page's range sections are behind the attempts table and the page says \"updating\". Read agency_insights_rollup_dirty_buckets beside it (the dashboard's Insights Rollup panels). Failures rising too: follow agy-insights-rollup-failing. Backlog shrinking and batches completing: the job is working off a backfill or a burst (the migration that marks every bucket, a large reaper or disposition rewrite) and clears on its own; a backfill drains about 200 buckets per batch, several batches per 15s pass. Backlog growing with fast batches: more marks arrive than half an interval of batching drains; raise AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE. Slow batches (p95 near 10s): Postgres is slow; check its load and agency_insights_rollup_recompute_seconds. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-insights-rollup-stalled"
        name = "Insights rollup has stopped completing batches"
        # The backlog gauge is set only when a pass finishes, so a pass that never finishes (a
        # batch waiting on a lock: the server sets no statement_timeout) freezes it at its last
        # value, often 0, and agy-insights-rollup-behind cannot see it. Every committed batch
        # observes the histogram, the empty one that ends an idle pass included, so a running
        # job adds at least one count per pass (~0.067/s at 15s). Below 0.001/s over 10m, for
        # 5m, is no batch for 15 minutes. A job that has not started, or has failed every batch
        # since it started, has no series (no data, OK; the failing rule covers the second); a
        # fresh series has one sample for its first minute, and rate() of one sample is empty.
        expr          = "sum by (service_name) (rate(agency_insights_rollup_recompute_seconds_count{${local.agency}}[10m]))"
        op            = "lt"
        threshold     = 0.001
        for           = "5m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The insights rollup has completed no batch for 15 minutes"
        description   = "agency_insights_rollup_recompute_seconds_count has not advanced for ~15m on {{ $labels.service_name }}, although the job completed batches before: a rollup pass started and has not finished (the job runs one pass at a time, so every later tick is skipped), and the backlog gauges are frozen at their last value. The Insights page's range sections stop moving. Dialling is unaffected. If agy-insights-rollup-failing fires too, follow that one. Otherwise a batch is blocked: in agency's Postgres, look in pg_stat_activity for a long-running statement on agency_insights_rollup_dirty or agency_insights_rollup_buckets and what it waits on (a lock held by another transaction, an exhausted pool). Cancelling the blocked statement rolls its batch back and the next pass retries it; a restart does the same. The main-process log line 'Insights rollup job started' shows when the job last started. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-pacing-history-write-failures"
        name = "Pacing history writes failing"
        # The leader flushes every 15s (path="batch"); a failed flush is kept and resent, so one
        # costs nothing. The events outside the tick are one upsert each (path="direct") and a
        # failure loses that event. 5+ in 15m (threshold 4.5) is over a minute of consecutive
        # failed flushes, or five lost events. BY path, so the instance says which. Sparse
        # counter: new-series guard.
        expr          = "sum by (service_name, path) (((agency_pacing_history_write_failures_total{${local.agency}} unless agency_pacing_history_write_failures_total{${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(agency_pacing_history_write_failures_total{${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 4.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Pacing history is failing to write to Postgres"
        description   = "agency_pacing_history_write_failures_total{path=\"{{ $labels.path }}\"} advanced by 5+ in 15m on {{ $labels.service_name }}. path=batch: the pacing leader's 15s flush to agency_campaign_pacing_minutes is failing; the minutes are kept in memory and resent, but past 10,000 unwritten campaign-minutes the oldest are dropped (agy-pacing-history-dropped). path=direct: the single-row writes outside the tick (a wrap-up redial refused at the limit, an our-fault retirement) are failing, and each failure is an event the Insights page's pacing history never shows. Dialling is unaffected: a failed write never fails a tick or a request. Read the error in the logs ('Pacing history flush failed' or 'Pacing history write failed'); it is almost always agency's Postgres or its pool. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-pacing-history-dropped"
        name = "Pacing history minutes dropped"
        # Any drop: each one is a campaign-minute of history lost for good. It needs the pending
        # cap (10,000 campaign-minutes) full, which takes minutes to hours of failed flushes, so
        # it never fires on a blip. Threshold 0 over a 15m window, for 0s (not the window, the
        # validators pin that). Sparse counter: new-series guard.
        expr          = "sum by (service_name) (((agency_pacing_history_dropped_total{${local.agency}} unless agency_pacing_history_dropped_total{${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(agency_pacing_history_dropped_total{${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Pacing history is being dropped — the Insights stall history has holes"
        description   = "agency_pacing_history_dropped_total advanced in the last 15m on {{ $labels.service_name }}: the pacing leader held more than 10,000 unwritten campaign-minutes (its flushes kept failing) and dropped the oldest. Those minutes are gone from agency_campaign_pacing_minutes for good, so the Insights page's pacing and stall history has gaps for that period; nothing re-derives them. agy-pacing-history-write-failures (path=batch) has been firing before this: fix the write first (agency's Postgres), and the drops stop with it. The WARN 'Pacing history over its pending cap' gives how many were dropped. Tell the affected supervisors that the pacing history of that window is incomplete. Runbook: docs/operations.md, 'Alert runbooks'."
      },
    ]

    # ── Reports: assembly, the renderer and its signed callback (docs/reports.md) ──
    #
    # Reporting, not dialling: a late or failed report costs no call, so these only warn
    # (never critical). The pipeline runs in the main process only: the assembler builds a run's
    # dataset, the renderer (the report-renderer Lambda behind SQS, or in process) writes the
    # files and calls back, and the reports tick (every AGENCY_REPORTS_TICK_INTERVAL_MS, 60s)
    # sets the pending gauges, re-sends a run with no callback after
    # AGENCY_REPORTS_RENDER_TIMEOUT_MS (15m), up to AGENCY_REPORTS_MAX_ATTEMPTS (3), and fails it
    # `render_timed_out` after that. The run and callback counters exist only once a run
    # finished or a callback arrived, so on a deployment without reports these read no data (OK).
    "reports" = [
      {
        uid  = "agy-reports-pending-too-long"
        name = "Report runs stuck pending"
        # The tick's gauge: the age of the oldest run still queued, assembling or rendering, 0
        # with none. A healthy run is ready in a minute or two (assembly seconds, a render well
        # under the Lambda's 300s); one lost render message adds the 15m re-send. Above 900s for
        # 10m is a run 25+ minutes old: past one re-send, so something is stuck, not slow. A
        # gauge, so no window and no guard; max BY service_name, one tick per deployment.
        expr          = "max by (service_name) (agency_reports_oldest_pending_seconds{${local.agency}})"
        op            = "gt"
        threshold     = 900
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A report has been pending for more than 25 minutes"
        description   = "agency_reports_oldest_pending_seconds has been above 900s for 10m on {{ $labels.service_name }}: a report run has stayed queued, assembling or rendering for 25+ minutes, and its requester sees it spinning on the Reports page. Read agency_reports_pending_runs by status on the dashboard's Reports panels. Mostly `queued` or `assembling`: the assembler is not getting through (the server's logs for the run id; a slow or failing screen read is agency's Postgres). Mostly `rendering`: the renderer is not calling back. With AGENCY_REPORTS_RENDERER=sqs, check the report-jobs queue and its dead-letter queue in CloudWatch (ApproximateNumberOfMessagesVisible, ApproximateAgeOfOldestMessage) and the report-renderer Lambda's logs (/aws/lambda/<name_prefix>-<environment>-report-renderer): errors or timeouts there, or messages piling up in the DLQ, are the renderer; an empty queue with runs rendering is a send that never reached SQS (the server's sqs:SendMessage, AGENCY_REPORTS_SQS_QUEUE_URL) or a callback that never reached the server (AGENCY_REPORTS_CALLBACK_BASE_URL, agy-reports-callback-bad-signature). The tick re-sends a silent run up to AGENCY_REPORTS_MAX_ATTEMPTS and then fails it `render_timed_out`, so the gauge falls on its own once the cause is fixed; the run row's status and error say where each one stopped. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-reports-failing"
        name = "Report runs failing"
        # Terminal failures only (status="failed"; a re-sent attempt is not a failure until the
        # last). One failed run is a user's bad luck and the "Run again" button; 4+ in an hour
        # (threshold 3.5, N-0.5: increase() extrapolates) is a pattern: the renderer, its layer
        # or the dataset version, an assembly bug, or the queue's dead letters after a bad deploy.
        # Summed over kind: one kind failing every time still crosses it. Sparse counter:
        # new-series guard.
        expr          = "sum by (service_name) (((agency_reports_runs_total{status=\"failed\",${local.agency}} unless agency_reports_runs_total{status=\"failed\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(agency_reports_runs_total{status=\"failed\",${local.agency}}[1h]))"
        op            = "gt"
        threshold     = 3.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Report runs are failing"
        description   = "agency_reports_runs_total{status=\"failed\"} advanced by 4+ in the last hour on {{ $labels.service_name }}. Each one is a report that ended without files; its requester sees the failure on the Reports page. The run row's error.code says which stage failed: assembly_failed or subject_unavailable is the server's assembly (the server's logs for the run id; usually agency's Postgres, or a subject deleted since the request); dataset_unreadable, dataset_version_unsupported, render_failed or upload_failed is the renderer (the report-renderer Lambda's logs in CloudWatch, its DLQ; dataset_version_unsupported after a deploy means the server went out before the renderer, aws/README.md 'Deploy order'); render_timed_out is a renderer that never called back (follow agy-reports-pending-too-long). Read the counter by kind on the dashboard's Reports panels to see whether one kind fails alone. Once the cause is fixed, users re-run with 'Run again'; scheduled reports send the next period as usual. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-reports-callback-bad-signature"
        name = "Report render callbacks refused for a bad signature"
        # Any refused signature: the renderer and the server share AGENCY_REPORTS_CALLBACK_SECRET,
        # so after a correct deploy this never happens. A mismatch refuses every callback (each
        # run then times out and fails), and an unsigned caller is someone else at the webhook.
        # Threshold 0 over a 15m window, for 0s (not the window, the validators pin that). Sparse
        # counter: new-series guard.
        expr          = "sum by (service_name) (((agency_reports_callbacks_total{result=\"bad_signature\",${local.agency}} unless agency_reports_callbacks_total{result=\"bad_signature\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(agency_reports_callbacks_total{result=\"bad_signature\",${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The server is refusing report render callbacks for a bad signature"
        description   = "agency_reports_callbacks_total{result=\"bad_signature\"} advanced in the last 15m on {{ $labels.service_name }}: POST /webhooks/reports/rendered was refused (401) because its HMAC did not verify, or its timestamp was more than 300s from the server's clock. If renders are failing or pending too (agy-reports-failing with render_timed_out, agy-reports-pending-too-long), the renderer signs with a different secret than the server checks: AGENCY_REPORTS_CALLBACK_SECRET in the server's env (or, mid-rotation, AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS) must be the secret the report-renderer Lambda signs with, which aws/terraform keeps in SSM (the command in terraform output reports_callback_secret_env_command prints its lines, and reports_callback_secret_signing_sha256 is the hash of the one the Lambda signs with; rotation order: aws/README.md, 'Rotating the callback secret'), or a clock is off by minutes. Every refused callback leaves its run rendering until the tick re-sends and finally fails it, so fix the secret first, then let users 'Run again'. If reports are otherwise fine, something other than the renderer is posting to the webhook: read the access logs for the caller's address. Runbook: docs/operations.md, 'Alert runbooks'."
      },
    ]

    # ── Inbound calls (docs/inbound.md; runbooks in docs/operations.md, "Alert runbooks") ──
    #
    # Thresholds are for a pilot: a handful of tenants, tens of calls an hour. Each is stated in
    # its rule; re-read them against the pilot's first weeks, as agy-error-log-volume. The
    # answer webhook's results (agency_inbound_answer_seconds, by result), the calls' outcomes
    # (agency_inbound_calls_total), the queue (agency_inbound_queue_waiting,
    # agency_inbound_offers_total) and the two operations gauges the monitor sets
    # (telephony/credentials/inbound-monitor.ts): agency_inbound_connect_available at boot and
    # agency_inbound_applications every 15 minutes.
    "inbound" = [
      {
        uid  = "agy-inbound-answer-fallback"
        name = "Inbound callers are being told to try again"
        # The answer webhook answered with the fallback message (it failed) or ran past its 4s
        # budget (timed_out): each is a caller told "we cannot take your call, try again shortly",
        # with no Missed row and no callback. One is a blip; 2+ in an hour (threshold 1.5, N-0.5)
        # is a pattern. Histogram _count: sparse, so the new-series guard.
        expr          = "sum by (service_name) (((agency_inbound_answer_seconds_count{result=~\"fallback|timed_out\",${local.agency}} unless agency_inbound_answer_seconds_count{result=~\"fallback|timed_out\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(agency_inbound_answer_seconds_count{result=~\"fallback|timed_out\",${local.agency}}[1h]))"
        op            = "gt"
        threshold     = 1.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Inbound calls are being answered with the fallback message"
        description   = "agency_inbound_answer_seconds_count{result=~\"fallback|timed_out\"} advanced by 2+ in the last hour on {{ $labels.service_name }}. Each one is a customer who rang a linked number and was told to try again shortly: no queue, no Missed row, no callback. timed_out: the answer took longer than its 4s budget (INBOUND_ANSWER_BUDGET_MS), almost always agency's Postgres (the answer reads the route, the caller's contact and writes the call in one transaction) or Redis (the stream slot); read the 'Inbound answer over its budget' error logs and agency_inbound_answer_seconds p95 (agy-inbound-answer-slow). fallback: the answer threw; the 'Inbound Plivo callback failed' or 'Inbound Twilio callback failed' error log carries the cause. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-answer-refused"
        name = "Inbound answer callbacks are being refused"
        # A refused answer is a hangup: a signature, token or nonce that did not verify, or a
        # callback that is not an arriving call. A misconfigured Application (a Re-point whose
        # commit failed, URLs edited in the carrier's console: Plivo's or Twilio's) refuses every
        # call; a probe refuses a few.
        # 5+ in 15m (threshold 4.5). Sparse: the new-series guard.
        expr          = "sum by (service_name) (((agency_inbound_answer_seconds_count{result=\"refused\",${local.agency}} unless agency_inbound_answer_seconds_count{result=\"refused\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(agency_inbound_answer_seconds_count{result=\"refused\",${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 4.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Inbound calls are being hung up at the answer"
        description   = "agency_inbound_answer_seconds_count{result=\"refused\"} advanced by 5+ in 15m on {{ $labels.service_name }}: answer callbacks whose purpose token or signature (Plivo: V3 signature and nonce; Twilio: X-Twilio-Signature) did not verify were answered with a hangup. If agy-inbound-application-broken fires too, a tenant's inbound app (Plivo's Application, Twilio's TwiML App) no longer carries the token this server stored (edited in the carrier's console, or a Re-point that did not commit): Re-point it from the super-admin credential page. If every app is healthy, something else is posting to /api/v1/webhooks/plivo/inbound-answer or /api/v1/webhooks/twilio/inbound-answer: read the warn logs of component=plivo-inbound-webhooks or component=twilio-inbound-webhooks for the credential id. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-calls-failed"
        name = "Inbound calls are ending failed"
        # outcome="failed": the call was answered but never got its media (no stream within the
        # media deadline), or its answer ran out of budget after writing. 3+ in an hour
        # (threshold 2.5). Sparse: the new-series guard.
        expr          = "sum by (service_name) (((agency_inbound_calls_total{outcome=\"failed\",${local.agency}} unless agency_inbound_calls_total{outcome=\"failed\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(agency_inbound_calls_total{outcome=\"failed\",${local.agency}}[1h]))"
        op            = "gt"
        threshold     = 2.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Inbound calls are failing"
        description   = "agency_inbound_calls_total{outcome=\"failed\"} advanced by 3+ in the last hour on {{ $labels.service_name }}. A failed inbound call was answered but its caller heard nothing useful: the carrier never opened our media stream (a stream URL the carrier cannot reach: PLIVO_WEBHOOK_BASE_URL or TWILIO_WEBHOOK_BASE_URL, TLS, a proxy in front of /api/v1/webrtc-call), the stream slot was refused, or the answer ran out of its budget after writing the call (agy-inbound-answer-fallback). Find the calls: agency_inbound_calls with outcome 'failed' and their agency_calls leg (error_code says which). Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-unanswered-share"
        name = "Most inbound callers in open hours reach nobody"
        # Of the calls that came in while their route was open (answered, overflow,
        # overflow_no_capacity, abandoned_in_queue, voicemail), the share that reached nobody
        # (overflow, overflow_no_capacity, abandoned_in_queue) over an hour, above half, with a
        # floor of 10 such calls (a quiet hour's two callers prove nothing). Ratio of rates, as
        # agy-firebase-auth-rejected; the floor is an `and` filter.
        expr          = "(sum by (service_name) (rate(agency_inbound_calls_total{outcome=~\"overflow|overflow_no_capacity|abandoned_in_queue\",${local.agency}}[1h])) / sum by (service_name) (rate(agency_inbound_calls_total{outcome=~\"answered|overflow|overflow_no_capacity|abandoned_in_queue|voicemail\",${local.agency}}[1h]))) and on (service_name) (sum by (service_name) (increase(agency_inbound_calls_total{outcome=~\"answered|overflow|overflow_no_capacity|abandoned_in_queue|voicemail\",${local.agency}}[1h])) >= 10)"
        op            = "gt"
        threshold     = 0.5
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "More than half of inbound callers in open hours reach nobody"
        description   = "Over the last hour on {{ $labels.service_name }}, more than half of the inbound calls that came in while their route was open (at least 10) ended overflow (nobody free before the route's maximum wait), overflow_no_capacity (over the route's max_concurrent, or no stream capacity) or abandoned_in_queue (the caller hung up waiting). Each one is a Missed row someone must call back. Usually staffing, not a fault: too few agents on the inbound pool, or a route's limits too low; read the dashboard's Inbound row (callers waiting, offers by result, wait time) and the queue tiles in the console. A fault looks different: offers ending station_lost or lease_lost, or agy-inbound-callers-unserved and agy-inbound-connect-unavailable firing. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-answer-slow"
        name = "Inbound answers are slow"
        # p95 of the answer webhook over 15m above 2s, half its 4s budget (Plivo's and Twilio's own
        # answer-URL timeouts are not verified: P0, TW30), with a floor of 5 answers in the window.
        expr          = "histogram_quantile(0.95, sum by (service_name, le) (rate(agency_inbound_answer_seconds_bucket{${local.agency}}[15m]))) and on (service_name) (sum by (service_name) (increase(agency_inbound_answer_seconds_count{${local.agency}}[15m])) >= 5)"
        op            = "gt"
        threshold     = 2
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The inbound answer p95 is above 2 seconds"
        description   = "The 95th percentile of agency_inbound_answer_seconds has been above 2s for 15m on {{ $labels.service_name }} (at least 5 answers in the window). The answer has a 4s budget, past which the caller is told to try again (agy-inbound-answer-fallback); the carriers' own answer-URL timeouts (Plivo's, Twilio's) are not verified yet, so slow answers may already be failing at the carrier. The answer is Postgres work (the route, the caller's contact, one transaction writing the call) and a Redis slot: check agency's Postgres latency and pool, and Redis. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-callers-unserved"
        name = "Inbound callers are waiting and nobody is offered them"
        # Callers have waited for 15m (the gauge above 0 all along) and not one offer was made
        # in the last 10m. A route's maximum wait is 2 minutes by default, so a queue that never
        # empties with no offers means nobody is being put through at all. The offers counter is
        # an `unless` filter, so a deployment that never offered reads as no offers.
        expr          = "sum by (service_name) (agency_inbound_queue_waiting{${local.agency}}) unless on (service_name) (sum by (service_name) (increase(agency_inbound_offers_total{${local.agency}}[10m])) > 0)"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Inbound callers are waiting with no offers for 15 minutes"
        description   = "agency_inbound_queue_waiting has been above 0 for 15m on {{ $labels.service_name }} with no agency_inbound_offers_total in the last 10m: callers are queueing and no agent is offered any of them, so every one waits out the route's maximum wait and becomes a Missed row. Either nobody who could take the calls is logged in to the route's pool on the console (every agent on a break, on a phone, or outside the pool), or the connector is stuck: read the console's queue tiles, then the server's logs for component=agency-inbound-connector. With media workers on nobody is ever put through (agy-inbound-connect-unavailable). Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-connect-unavailable"
        name = "Inbound is enabled but agents cannot be connected"
        # The connect gauge reads 0 (MEDIA_WORKERS above 0, set at boot) while some credential has
        # inbound enabled (the health gauge counts them): every open route's caller hears the
        # call-back message and nobody is put through (IB8). A deployment with media workers and no
        # inbound does not fire.
        expr          = "(1 - max by (service_name) (agency_inbound_connect_available{${local.agency}})) and on (service_name) (sum by (service_name) (agency_inbound_applications{${local.agency}}) > 0)"
        op            = "gt"
        threshold     = 0
        for           = "5m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Inbound callers cannot be put through to agents: media workers are on"
        description   = "agency_inbound_connect_available is 0 on {{ $labels.service_name }} while a credential has inbound enabled: the server runs with MEDIA_WORKERS above 0, and inbound callers are put through to agents only in one process (decision IB8). Every caller to an open route is answered and told 'we'll call you back'; nobody is connected. Set MEDIA_WORKERS=0 and redeploy (DEPLOYMENT.md: it is an invariant while any credential has inbound enabled), or, if the workers are needed, disable inbound on the credentials first. The super-admin credential page says the same. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-application-broken"
        name = "A tenant's inbound Application no longer matches"
        # The scheduled health check (every 15m) found an Application whose URLs or token are not
        # the stored ones (url_mismatch), or no Application at all (app_missing): its calls are
        # refused with a hangup until a super-admin re-points it. A gauge, so no guard.
        expr          = "max by (service_name) (agency_inbound_applications{health=~\"url_mismatch|app_missing\",${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "5m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "An inbound Application is broken: its callers are hung up"
        description   = "The scheduled inbound health check on {{ $labels.service_name }} found a credential's inbound app (Plivo's Application, Twilio's TwiML App) changed (url_mismatch) or gone (app_missing). Calls to that tenant's linked numbers are refused with a hangup (url_mismatch) or never reach us (app_missing) until it is fixed. Find the credential in the warn log 'Inbound Application does not match what is stored' (credentialId, tenantId, the mismatched URLs), open it on the super-admin Telephony Credentials page, Check health, then Re-point (it recreates a missing Application and moves the linked numbers onto it). The gauge falls on the next pass, within 15 minutes. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-application-unchecked"
        name = "A tenant's inbound Application cannot be checked"
        # unreachable (the carrier did not answer) or failed (the carrier refused the credential, or its
        # secret cannot be opened) on three passes in a row (45m).
        expr          = "max by (service_name) (agency_inbound_applications{health=~\"unreachable|failed\",${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "45m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "An inbound Application has not been checkable for 45 minutes"
        description   = "The scheduled inbound health check on {{ $labels.service_name }} could not check a credential's Application for 45 minutes: unreachable (the carrier, Plivo or Twilio, did not answer: their status page, our egress) or failed (the carrier refused the tenant's stored credentials, so the tenant rotated or closed the account; or the secret cannot be opened, agy-credential-keyring-missing-keys). A credential the carrier refuses still answers its calls with the closed message while its signature verifies, but cannot be re-pointed. The warn logs 'Inbound Application health check refused for a credential' name it (credentialId, code); rotate its secret on the super-admin page. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-numbers-on-trunk"
        name = "Numbers linked to inbound are on a SIP trunk"
        # The scheduled health check (every 15m) found linked numbers that the tenant attached to a
        # SIP trunk on their Twilio account (TW33): Twilio cleared the number's App when the trunk
        # was set, so their calls go to the trunk and none reach us, with no error anywhere. A
        # gauge set each pass (0 when no check could ask), so no guard; 20m is one pass and a
        # margin.
        expr          = "max by (service_name) (agency_inbound_numbers_on_trunk{${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "20m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Numbers linked to inbound are attached to a SIP trunk: their calls do not reach us"
        description   = "The scheduled inbound health check on {{ $labels.service_name }} found linked numbers attached to a SIP trunk on the tenant's Twilio account (TW33): Twilio took them off our inbound TwiML App when the trunk was set, so their callers reach the tenant's trunk, not our agents, and nothing else says so. Find them in the warn log 'Numbers linked to inbound are attached to a SIP trunk' (credentialId, tenantId, numbers), or Check health on the credential's super-admin page (it names them). Ask the tenant which they want. If the trunk is meant to take the calls: Unlink each number on the super-admin page (it stays on its trunk; nothing is written at Twilio). If our agents are meant to take them: the tenant takes each number off the trunk in Twilio's console (that leaves it on no App), then Re-point the credential on the super-admin page: it puts each linked number found off our App back on it, and says which. The gauge falls on the next pass, within 15 minutes. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-numbers-off-app"
        name = "Numbers linked to inbound are off the inbound app"
        # The scheduled health check (every 15m) found linked numbers, not on a SIP trunk, that are
        # on no inbound app or another one at the carrier (Plivo or Twilio): moved in the carrier's
        # console, or taken off a Twilio trunk (which leaves a number on no App). Their calls go
        # elsewhere, or nowhere, and none reach us, with no error anywhere. A gauge set each pass
        # (0 when no check could ask), so no guard; 20m is one pass and a margin.
        expr          = "max by (service_name) (agency_inbound_numbers_off_app{${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "20m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Numbers linked to inbound are off the inbound app: their calls do not reach us"
        description   = "The scheduled inbound health check on {{ $labels.service_name }} found linked numbers that are on no inbound app, or on another one, on the tenant's carrier account (Plivo's Application, Twilio's TwiML App), and not on a SIP trunk: someone moved them in the carrier's console, or the tenant took them off a Twilio trunk. Their callers reach whatever the number now points at (or nothing), not our agents, and nothing else says so. Find them in the warn log 'Numbers linked to inbound are not on the inbound app' (credentialId, tenantId, numbers), or Check health on the credential's super-admin page (it names them). Ask the tenant whether the move was meant. If our agents are meant to take the calls: Re-point the credential on the super-admin page; it puts each linked number found off our app back on it and says which (a number on a SIP trunk is left there). If not: Unlink each number (Unlink puts it back on the app it was on before it was linked). The gauge falls on the next pass, within 15 minutes. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
      {
        uid  = "agy-inbound-ring-push-failed"
        name = "Rings to away agents' phones are failing to send"
        # Mode B (docs/inbound.md "Ringing an away phone"): of the rings to away agents' phones over
        # 15m, the share that ended push_failed (the carrier refused the push, or the sender has no
        # credentials), above 20 %, with a floor of 5 rings (a quiet window's single failure proves
        # nothing). Ratio of rates, the floor an `and` filter, as agy-inbound-unanswered-share.
        expr          = "(sum by (service_name) (rate(agency_inbound_rings_total{result=\"push_failed\",${local.agency}}[15m])) / sum by (service_name) (rate(agency_inbound_rings_total{${local.agency}}[15m]))) and on (service_name) (sum by (service_name) (increase(agency_inbound_rings_total{${local.agency}}[15m])) >= 5)"
        op            = "gt"
        threshold     = 0.2
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "More than 20% of rings to away phones fail to send"
        description   = "Over the last 15m on {{ $labels.service_name }}, more than a fifth of the rings to away agents' phones (at least 5) ended push_failed: the push never reached the carrier or the carrier refused it, so the caller went back to the queue (a failed push is never a missed ring: an unregistered token revokes the device and ends that agent's ringing; any other failure leaves the agent ringable and pauses all ringing for 10 s, so an outage does not walk a caller through every phone). Read agency_push_sends_total by result on the dashboard's Mode B row: unconfigured (PUSH_FCM_SERVICE_ACCOUNT_JSON_B64 missing or unreadable after a deploy), unavailable or rate_limited (FCM's status; our egress to fcm.googleapis.com and oauth2.googleapis.com), invalid (a token or payload FCM rejects), unregistered (phones reinstalled or signed out: each revokes its device). The info logs 'Push not delivered' name the device row. Runbook: docs/operations.md, 'Alert runbooks', inbound."
      },
    ]

    # ── Live call listening (docs/listening.md; runbooks in docs/operations.md, "Alert runbooks") ──
    #
    # A supervisor listening in to a call in progress, forked from our own bridge in the process
    # that owns the call. The promise these rules watch: a slow, failing or dropped listener never
    # affects the agent's or the customer's audio. The tap runs after the relay's write, so what it
    # costs a call is event-loop time before that call's NEXT frame: the loop's delay while listens
    # are open says whether the promise holds (the load check, docs/listening.md §10, measured it
    # there and saw nothing in the relay's dwell, which excludes the tap by construction); the rest
    # say when listeners are dropped, refused or losing frames. Thresholds are for a pilot (5-6
    # supervisors, 100 calls at peak): re-read them against its first weeks, as agy-error-log-volume.
    # Every series is per process with media workers on, so each rule sums or maxes by
    # service_name. All warn (Slack): none of them is a call lost.
    "listen" = [
      {
        uid  = "agy-listen-loop-delay"
        name = "The event loop is slow while supervisors are listening"
        # nodejs_eventloop_delay_p99_seconds (runtime-node, 10 ms resolution: ~10-15 ms at a busy
        # idle) above 40 ms, two 20 ms frame intervals, for 10m while agency_listen_sessions_active
        # says listens are open: every bridged frame on the process waits that long behind other
        # work. Far below agy-event-loop-delay-p99's 500 ms, because with listeners open the question
        # is earlier: is listening part of it. Both series max/sum by service_name (a per-process
        # pairing would keep `instance`, which no grouping may), so the delay may be another
        # process's than the listens': the description says how to tell.
        expr          = "max by (service_name) (nodejs_eventloop_delay_p99_seconds{${local.agency}}) and on (service_name) (sum by (service_name) (agency_listen_sessions_active{${local.agency}}) > 0)"
        op            = "gt"
        threshold     = 0.04
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Event-loop delay p99 has been above 40 ms for 10m while supervisors were listening"
        description   = "nodejs_eventloop_delay_p99_seconds has been above 40 ms (two 20 ms media frames) for 10m on {{ $labels.service_name }} while agency_listen_sessions_active was above 0: every bridged frame on the slow process waits behind other work, so agents and customers start to hear late or broken audio. The listener tap runs after the relay's write and costs only loop time before each call's next frame (the load check put 20 listeners on 100 calls at about +0.07 of loop utilisation and no measurable delay, docs/listening.md §10), so a delay this high is not its expected price. Read the dashboard: nodejs_eventloop_delay_p99_seconds and nodejs_eventloop_utilization_ratio per process beside Listen Sessions Open. If the delay rose as listens opened and falls as they end, on the process that holds them (the media worker with MEDIA_WORKERS >= 1), set agency_live_listen_enabled off for the tenants listening (their listens end at the next re-check, at most AGENCY_LISTEN_RECHECK_MS) and file it with both graphs. If it did not, it is the process itself: calls per process (MEDIA_WORKERS), CPU on the host, a long synchronous span in traces, the heap (agy-event-loop-delay-p99's runbook). Runbook: docs/operations.md, 'Alert runbooks', listening."
      },
      {
        uid  = "agy-listen-backlog-closes"
        name = "Supervisors' listener sockets are being closed for not reading"
        # A listener socket whose unsent backlog passed the hard cap (256 KiB, about 16 s of both
        # legs), or whose every frame has been dropped at the soft limit (48 KiB) for 10 s, is
        # closed 4408 send_backlog, which ends that supervisor's listen. One is a bad network; 3+
        # in 15m (threshold 2.5, N-0.5) is a pattern. Sparse counter: the new-series guard.
        expr          = "sum by (service_name) (((websocket_send_backpressure_total{socket=\"listener\",action=\"closed\",${local.agency}} unless websocket_send_backpressure_total{socket=\"listener\",action=\"closed\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(websocket_send_backpressure_total{socket=\"listener\",action=\"closed\",${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 2.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Listener sockets are being closed because supervisors' browsers stopped reading"
        description   = "websocket_send_backpressure_total{socket=\"listener\",action=\"closed\"} advanced by 3+ in 15m on {{ $labels.service_name }}: supervisors' listener sockets fell so far behind (their unsent audio passed the 256 KiB cap, or every frame for 10 s was dropped at the 48 KiB soft limit) that the server closed them (send_backlog), ending each listen. The calls themselves were not affected: back-pressure reads only the listener's socket. The console reconnects for 15 s, so a supervisor sees 'Reconnecting…' and, if it keeps failing, 'Connection lost'. Usually the supervisors' network (a VPN, a congested office link) or a browser tab starved of CPU; media_dropped on the same counter is the early warning. If every listener is affected at once, look at our egress and the proxy in front of /proxy/agency/listen. Runbook: docs/operations.md, 'Alert runbooks', listening."
      },
      {
        uid  = "agy-listen-grants-server-limit"
        name = "Listens are being refused at the per-process limit"
        # A grant refused listen_limit_server: the process that owns the call already carries
        # AGENCY_LISTEN_MAX_PER_PROCESS (20) listeners. At the pilot's 5-6 supervisors this should
        # never happen; any refusal in 15m (threshold 0.5) says the limit, the supervisors or the
        # sessions' cleanup is wrong. Sparse counter: the new-series guard.
        expr          = "sum by (service_name) (((agency_listen_grants_total{result=\"listen_limit_server\",${local.agency}} unless agency_listen_grants_total{result=\"listen_limit_server\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(agency_listen_grants_total{result=\"listen_limit_server\",${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 0.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A supervisor was refused a listen: the server's listener limit is reached"
        description   = "agency_listen_grants_total{result=\"listen_limit_server\"} advanced in the last 15m on {{ $labels.service_name }}: a supervisor pressed Listen and was refused because the process that owns the call already carries AGENCY_LISTEN_MAX_PER_PROCESS listeners (20 by default). Compare agency_listen_sessions_active on the dashboard's Live call listening row with the supervisors actually listening (the console's Live calls page shows each call's listeners). If the gauge is far above them, sessions are not being closed (read agency_listen_sessions_ended_total by reason, and the open rows of agency_listen_sessions for this replica): file it. If it matches, more supervisors listen at once than the limit allows: raise AGENCY_LISTEN_MAX_PER_PROCESS with care (each listener costs loop time on the process relaying its call, a pcm16 agent's leg an encode per frame; watch agy-listen-loop-delay) or spread calls over media workers. Runbook: docs/operations.md, 'Alert runbooks', listening."
      },
      {
        uid  = "agy-listen-tap-errors"
        name = "The listener tap keeps failing frames"
        # Any tap error rate sustained for 10m (rate over 5m, strictly shorter than the pending
        # period). A sparse counter under rate(), not increase(): the condition is sustained, so
        # missing the first increment costs nothing. A failed frame is dropped for its listeners
        # only; 50 in a row detach the tap (tap_error) and the call carries on.
        expr          = "sum by (service_name) (rate(agency_listen_tap_errors_total{${local.agency}}[5m]))"
        op            = "gt"
        threshold     = 0
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The listener tap has been failing frames for 10 minutes"
        description   = "agency_listen_tap_errors_total has kept advancing for 10m on {{ $labels.service_name }}: the listener tap is failing to decode, encode or frame audio for listeners, failing to send to one, or failing to open for a listener. Each failure drops that frame for the listeners only (never the call's own audio); 50 in a row detach the tap and end its listens tap_error, so supervisors hear gaps or lose the listen. Read the dashboard's Tap Errors by Stage: decode or encode on one carrier is a codec fault (a transcoded customer leg), frame an agent's audio the tap cannot cut into 20 ms frames, send a listener socket throwing, open the bridge throwing as a listen starts (every such listen is refused 1011; component=agency-listen-socket, 'Opening the listen tap threw'). The tap's logs carry one line per tap per 10 s with the call and listen ids (component=listen-tap). The calls are not affected; if supervisors cannot listen at all, set agency_live_listen_enabled off for the tenant while it is fixed. Runbook: docs/operations.md, 'Alert runbooks', listening."
      },
    ]

    # ── Live floor: Need help (docs/decisions.md LF4) ─────────────────────
    #
    # An agent pressed Need help on a call or in wrap-up and no supervisor answered it (a listen or
    # a message) in 15 minutes (AGENCY_HELP_EXPIRY_MS): the request expired. Each request is counted
    # once, by the process that ended it (the primary's sweep for an expiry), so the sum is per
    # deployment. Warns only: a customer was on the line and the supervisors did not respond, a
    # people problem the floor's lead must hear about, not an outage.
    "floor" = [
      {
        uid  = "agy-help-unanswered"
        name = "Need help requests are expiring unanswered"
        # Any expiry in 30m (threshold 0.5): one agent left asking for 15 minutes is worth a word.
        # Sparse counter: the new-series guard.
        expr          = "sum by (service_name) (((agency_help_requests_cleared_total{reason=\"expired\",${local.agency}} unless agency_help_requests_cleared_total{reason=\"expired\",${local.agency}} offset 30m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 30m)) or increase(agency_help_requests_cleared_total{reason=\"expired\",${local.agency}}[30m]))"
        op            = "gt"
        threshold     = 0.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "An agent's Need help went 15 minutes without a supervisor answering"
        description   = "agency_help_requests_cleared_total{reason=\"expired\"} advanced in the last 30m on {{ $labels.service_name }}: an agent asked for help (from any state of their station: on a call, in wrap-up, Ready or on a break; agency_help_requests_raised_total's state label says which) and no supervisor listened in or sent them a message within 15 minutes, so the request expired. The calls are not affected. Find who: the audit log's 'Agent's request for help expired unanswered' rows (action agency_session.help_expired, filed under the session, with its campaign) and the 'Agent asked for help' row before each. Then ask why nobody answered: no supervisor of the account had a console page open (Need help reaches supervisors on every console page through the alerts read, GET /proxy/agency/floor/alerts, polled every 5 s, with a banner and a chime, and on Live floor's cards), the chime was muted in that browser, or the account's supervisors were all busy. Compare agency_help_requests_raised_total, the other reasons of agency_help_requests_cleared_total and agency_help_answer_seconds in Explore for the floor's usual response (there is no dashboard panel yet). If supervisors say they never saw the request, check the alerts read is answering (GET /proxy/agency/floor/alerts: 200 with the request among its help alerts) and that agency_floor_assist_enabled is on for the account (while it is off the read drops help alerts). Runbook: docs/operations.md, 'Alert runbooks', the Live floor."
      },
      {
        uid  = "agy-station-drops-burst"
        name = "Many agents of one tenant lost their station at once"
        # Agent station BE-11: agency_station_disconnects_total counts a station that closed while its
        # agent was working (never a break, a take-over or a Leave), by tenant (the dialer's label
        # convention: no account label; the floor's disconnected alerts name the account), 20 s after
        # the drop with its outcome: `lost` when no station of the session had attached again by
        # then (the floor's own "gone", the supervisors' disconnected alert), `returned` when one
        # had. Only `lost` counts here: a blip the agent came back from in seconds (most drops, and
        # all of a hidden tab's old heartbeat cuts) is not an outage. Five or more lost in 5m for one
        # tenant is a network, proxy or deployment problem, not agents walking away one by one.
        # Sparse counter: the new-series guard, by tenant.
        expr          = "sum by (service_name, tenant_id) (((agency_station_disconnects_total{outcome=\"lost\",${local.agency}} unless agency_station_disconnects_total{outcome=\"lost\",${local.agency}} offset 5m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 5m)) or increase(agency_station_disconnects_total{outcome=\"lost\",${local.agency}}[5m]))"
        op            = "gt"
        threshold     = 4.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Five or more working agents of one tenant lost their station for 20 s or more within 5 minutes"
        description   = "agency_station_disconnects_total{outcome=\"lost\"} advanced by 5 or more in 5m for tenant_id={{ $labels.tenant_id }} on {{ $labels.service_name }}: that many agents' stations (console tabs or phones) closed while they were available, reserved, on a call or in wrap-up, and had not come back 20 s later (a drop is counted then; one back sooner is outcome=\"returned\" and does not count here). One agent's drop is their wifi; many at once is shared: the office network or its proxy, our ingress or load balancer, a deploy that restarted the server, or the app crashing on a release. Supervisors already see each agent gone 20 s or more as a disconnected alert on every console page (GET /proxy/agency/floor/alerts). Check the client_kind and state labels in Explore (web or mobile; on_call means live customers were affected: the deferred hang-up holds a dropped call for its grace, then ends it), the returned outcome beside it (many blips at once is the same shared cause, recovering), agency_station_reconnect_seconds for when they came back, the server's restarts and the ingress logs at that time. Runbook: docs/operations.md, 'Alert runbooks', the Live floor."
      },
    ]

    # ── Analysis: post-call transcription and analysis ───────────────────
    #
    # Analysis is reporting, not dialling: a refused vendor costs no call, so this warns
    # (never critical). The worker's breaker (apps/server/src/core/
    # vendor-rate-limit-breaker.ts) pauses claims after a vendor refusal the AI layer reads as
    # a rate limit (any vendor's 429; Gemini's RESOURCE_EXHAUSTED at any status, so a 402
    # "prepayment credits are depleted" too; Anthropic's 402 billing_error) for 30 s, doubling to
    # a 15-minute cap, and probes
    # one job after each pause; the gauge is its run of consecutive pauses with no job
    # completed, 0 again as soon as one completes.
    "analysis" = [
      {
        uid  = "agy-analysis-vendor-refusing"
        name = "The AI vendor keeps refusing call analysis"
        # A short per-minute limit reads 1-3 and falls back to 0. The 8th consecutive pause
        # (PERSISTENT_RATE_LIMIT_PAUSES; validate-alerts.test.mjs pins threshold = it - 0.5)
        # comes ~45 minutes after the first (30 s + 1 + 2 + 4 + 8 + 15 + 15 min, ±20 %) with
        # every probe refused: an exhausted quota or a billing stop (a 429 with a PerDay/FreeTier
        # quota id, OpenAI's insufficient_quota, Gemini's 402 for depleted prepaid credits,
        # which names no quota id, or Anthropic's enforced_spend_limit_reached or 402
        # billing_error), which waiting does not fix. Only the primary analysis provider's
        # refusals count: a rate-limited fallback (POST_CALL_ANALYSIS_FALLBACK_PROVIDER) never
        # reaches the breaker (analysis.service.ts, bothProvidersFailed).
        # The worker logs that same opening at ERROR. The gauge holds its value between pauses,
        # so no window and no `for`. Each analysis process publishes its own and only zeroes it
        # when a job of its own completes, so a process the vendor's recovery never reached (the
        # queue drained by another) would hold 8 for good: the `and` keeps the rule to
        # deployments that paused within 25m (a refusing vendor pauses some process at least
        # every ~18 min). An `and` filter needs no new-series guard. A restart resets the count.
        expr          = "max by (service_name) (dialer_analysis_rate_limit_consecutive_pauses{${local.agency}}) and on (service_name) (sum by (service_name) (increase(dialer_analysis_rate_limit_pauses_total{${local.agency}}[25m])) > 0)"
        op            = "gt"
        threshold     = 7.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The AI vendor has refused every call analysis for ~45 minutes"
        description   = "dialer_analysis_rate_limit_consecutive_pauses reached 8 on {{ $labels.service_name }}: the analysis worker has paused 8 times in a row on a vendor refusal it treats as a rate limit (HTTP 429, Gemini's RESOURCE_EXHAUSTED at any status, such as a 402 when prepaid credits run out, or Anthropic's 402 billing_error) and no job has completed for ~45 minutes, so no call is being transcribed or analysed. Dialling is unaffected, and nothing is lost: jobs are requeued without using an attempt and the backlog (dialer_analysis_queue_depth{status=\"queued\"}) drains once the vendor accepts again. Read the worker's ERROR 'AI vendor keeps refusing dialer analysis' (component=dialer-analysis-worker): stage says which call was refused (transcribe or analyze, each with its own key), vendor the provider, and vendorStatus, vendorCode, quotaIds, vendorReason and vendorRetryAfterSeconds why. vendorStatus 402 with no quotaIds (Gemini, 'prepayment credits are depleted') is a billing stop: top up the prepaid credits or fix billing in Google AI Studio for the key's project. vendorStatus 402 with vendorCode billing_error (Anthropic) is a billing stop, and enforced_spend_limit_reached (Anthropic) the organisation's monthly spend limit: fix billing or raise the limit in the Anthropic Console. A PerDay or FreeTier quota id (Gemini) or insufficient_quota (OpenAI) is a quota or billing stop: raise the quota or enable billing on the key's project. For any of these, you can instead set another key and recreate the server (transcribe: DIALER_TRANSCRIBE_API_KEY, else GEMINI_API_KEY, or for Sarvam DIALER_TRANSCRIBE_SARVAM_API_KEY, else SARVAM_API_KEY; analyze: POST_CALL_ANALYSIS_API_KEY, else OPENAI_API_KEY, GEMINI_API_KEY or ANTHROPIC_API_KEY by provider, POST_CALL_ANALYSIS_AZURE_API_KEY for Azure). vendor is always the primary analysis provider or the transcriber: a fallback provider (POST_CALL_ANALYSIS_FALLBACK_PROVIDER) is never asked on a rate limit, and its own rate limits pause nothing, so they never raise this alert; they show as rate_limited in a failed or retried job's error_message, and its key is POST_CALL_ANALYSIS_FALLBACK_API_KEY, else the shared key of its provider. A daily quota otherwise resets at the vendor's day boundary (midnight Pacific for Gemini). A PerMinute quota id refusing 8 single probes in a row is not traffic (one probe goes out per 12-18 minutes): the key's limit for that model is 0, or something else shares the project's quota. Each process logs INFO 'AI vendor accepted dialer analysis again' when a job of its own completes. Runbook: docs/operations.md, 'Alert runbooks', analysis."
      },
    ]

    # ── Talking style coaching: the reading that rides on the analysis (docs/talking-style.md §10.7) ──
    #
    # Coaching, not dialling: warnings only. The counters exist once a tenant has the flag on and
    # a call was read, so on a deployment without one these read no data (OK).
    "talking_style" = [
      {
        uid  = "agy-style-failures-high"
        name = "Talking style readings failing"
        # failed over every reading written (scored, no_speakers, failed), over 30m, held 30m:
        # a share, so no new-series guard (a first failure moves it only with readings beside it).
        expr          = "sum by (service_name) (rate(agency_style_calls_total{status=\"failed\",${local.agency}}[30m])) / sum by (service_name) (rate(agency_style_calls_total{status=~\"scored|no_speakers|failed\",${local.agency}}[30m]))"
        op            = "gt"
        threshold     = 0.1
        for           = "30m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "More than 10% of talking style readings are failing"
        description   = "agency_style_calls_total{status=\"failed\"} has been over 10% of the readings written for 30m on {{ $labels.service_name }}: the model's style object could not be used (missing, not an object, or not stored), so those calls show no talking style. The analysis itself completed for every one of them: summaries are unaffected. Read the warnings 'Talking style reading could not be built' and 'could not be stored' (component=talking-style-writer). A new model or provider (POST_CALL_ANALYSIS_MODEL, POST_CALL_ANALYSIS_PROVIDER) that ignores the strict schema is the usual cause; a database error in the writer is the other. Runbook: docs/operations.md, 'Talking style coaching'."
      },
      {
        uid  = "agy-style-moments-dropped"
        name = "Talking style citing lines that are not there"
        # dropped over dropped plus stored, 30m, held 30m: a share of cited lines (TS18).
        expr          = "sum by (service_name) (rate(agency_style_moments_dropped_total{${local.agency}}[30m])) / (sum by (service_name) (rate(agency_style_moments_dropped_total{${local.agency}}[30m])) + sum by (service_name) (rate(agency_style_moments_stored_total{${local.agency}}[30m])))"
        op            = "gt"
        threshold     = 0.05
        for           = "30m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "More than 5% of talking style citations are being dropped"
        description   = "agency_style_moments_dropped_total has been over 5% of the cited lines for 30m on {{ $labels.service_name }}: the model cites turns that are not in the transcript (out_of_range), that are not the speaker the checklist names (wrong_speaker), gives a yes or no with no line (uncited), or counts that cannot be right (inconsistent). Each dropped item reads as not read for its call, so the figures thin out but stay honest. Read the reason label in Explore. The checklist (apps/server/src/analysis/style-rubric.ts) needs a look against the model in use: a change of wording is a new checklist version, never an edit. Runbook: docs/operations.md, 'Talking style coaching'."
      },
      {
        uid  = "agy-style-cap-reached-3-days"
        name = "A tenant at its talking style cap three days running"
        # Calls capped with the whole day's cap taken (reason="full"; a spread or not-yet-open
        # allowance is the cap working, not too low) in each of the last three days for one tenant:
        # the first day carries the new-series guard (header); the other two are `and` filters.
        expr          = "sum by (service_name, tenant_id) (((agency_style_cap_reached_total{reason=\"full\",${local.agency}} unless agency_style_cap_reached_total{reason=\"full\",${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(agency_style_cap_reached_total{reason=\"full\",${local.agency}}[1d])) and on (service_name, tenant_id) (sum by (service_name, tenant_id) (increase(agency_style_cap_reached_total{reason=\"full\",${local.agency}}[1d] offset 1d)) > 0) and on (service_name, tenant_id) (sum by (service_name, tenant_id) (increase(agency_style_cap_reached_total{reason=\"full\",${local.agency}}[1d] offset 2d)) > 0)"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A tenant has hit its talking style daily cap three days running"
        description   = "agency_style_cap_reached_total{reason=\"full\",tenant_id=\"{{ $labels.tenant_id }}\"} rose on each of the last three days on {{ $labels.service_name }}: the tenant took its whole day's cap (agency_talking_style_daily_cap, default 200, spread over 8:00 AM to 9:00 PM India time, the one cap clock per tenant) and later calls are stored capped. Calls capped only by the spread through the day (reason spread or before_day) are the cap working and do not count here. Nothing is broken; the Coaching page shows the capped days, and thin coverage makes comparisons 'Not clear yet'. Decide with the tenant: raise agency_talking_style_daily_cap (more calls read, more model tokens), or lower agency_talking_style_sample_percent to spread the reading more thinly. Runbook: docs/operations.md, 'Talking style coaching'."
      },
    ]

    # ── Per-tenant usage (SEC130, docs/security.md §7) ──
    #
    # Unusual spend: a tenant whose last 24 hours are more than three times its usual day (the
    # mean of the seven days before), and at least three times the rule's floor, so a quiet tenant
    # waking up or a brand-new one does not fire on a handful. A stolen login dialling abroad, a
    # runaway campaign or a vendor loop shows here a day before the invoice. The last 24 hours are
    # one guarded total (the new-series guard, header), and that same total is what is compared,
    # and what stands in for a tenant with no week before (`* 0`, so the floor decides): a new
    # tenant's first sample counts on both sides. (A bare increase() on the compared side read a new
    # tenant first scraped at 301 emails and then flat as 0, and never fired; the validators now
    # refuse a guarded series read again without its guard.) The counters are labelled by tenant
    # only (bounded by the tenant count). Warnings only: a planned ramp-up fires once, the day it
    # happens.
    #
    # No rule yet for calls to international or premium destinations: no metric counts them
    # (a destination-prefix counter, agency_destination_refused_total or
    # agency_international_dial_total, would be its source; docs/security.md §7, SEC130).
    "tenant-usage" = [
      {
        uid           = "agy-tenant-dials-unusual"
        name          = "A tenant dialled far more than its usual day"
        expr          = "sum by (service_name, tenant_id) (((tenant_usage_dials_total{${local.agency}} unless tenant_usage_dials_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_dials_total{${local.agency}}[1d])) > 3 * clamp_min((sum by (service_name, tenant_id) (increase(tenant_usage_dials_total{${local.agency}}[7d] offset 1d)) / 7) or (sum by (service_name, tenant_id) (((tenant_usage_dials_total{${local.agency}} unless tenant_usage_dials_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_dials_total{${local.agency}}[1d])) * 0), 1000)"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Tenant {{ $labels.tenant_id }}: dials in the last 24 hours over three times its usual day"
        description   = "tenant_usage_dials_total for tenant_id={{ $labels.tenant_id }} on {{ $labels.service_name }} counted {{ $value }} dials in the last 24 hours (outbound legs the carrier accepted, from campaigns, the soft phone and callbacks): more than three times the tenant's daily mean over the seven days before, and over 3,000 (three times the floor of 1,000). Check the tenant's running campaigns and who placed soft phone calls (the Call log, All calls), and the sign-ins on its users. A planned ramp-up is fine; otherwise pause its campaigns, and a super-admin can put the tenant on hold (read-only) while you look. Runbook: docs/operations.md, 'Unusual tenant usage'."
      },
      {
        uid           = "agy-tenant-talk-unusual"
        name          = "A tenant talked far more than its usual day"
        expr          = "sum by (service_name, tenant_id) (((tenant_usage_talk_seconds_total{${local.agency}} unless tenant_usage_talk_seconds_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_talk_seconds_total{${local.agency}}[1d])) > 3 * clamp_min((sum by (service_name, tenant_id) (increase(tenant_usage_talk_seconds_total{${local.agency}}[7d] offset 1d)) / 7) or (sum by (service_name, tenant_id) (((tenant_usage_talk_seconds_total{${local.agency}} unless tenant_usage_talk_seconds_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_talk_seconds_total{${local.agency}}[1d])) * 0), 36000)"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Tenant {{ $labels.tenant_id }}: talk seconds in the last 24 hours over three times its usual day"
        description   = "tenant_usage_talk_seconds_total for tenant_id={{ $labels.tenant_id }} on {{ $labels.service_name }} counted {{ $value }} talk seconds in the last 24 hours (talk time of ended calls, which carriers bill): more than three times the tenant's daily mean over the seven days before, and over 108,000 (three times the floor of 36,000 (10 hours)). Check the tenant's calls by length in the Call log: a few very long calls (a line left open, a call to a premium number) look different from many ordinary ones. Pause its campaigns, or have a super-admin put the tenant on hold, while you look. Runbook: docs/operations.md, 'Unusual tenant usage'."
      },
      {
        uid           = "agy-tenant-ai-tokens-unusual"
        name          = "A tenant used far more AI tokens than its usual day"
        expr          = "sum by (service_name, tenant_id) (((tenant_usage_ai_tokens_total{${local.agency}} unless tenant_usage_ai_tokens_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_ai_tokens_total{${local.agency}}[1d])) > 3 * clamp_min((sum by (service_name, tenant_id) (increase(tenant_usage_ai_tokens_total{${local.agency}}[7d] offset 1d)) / 7) or (sum by (service_name, tenant_id) (((tenant_usage_ai_tokens_total{${local.agency}} unless tenant_usage_ai_tokens_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_ai_tokens_total{${local.agency}}[1d])) * 0), 2000000)"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Tenant {{ $labels.tenant_id }}: AI tokens in the last 24 hours over three times its usual day"
        description   = "tenant_usage_ai_tokens_total for tenant_id={{ $labels.tenant_id }} on {{ $labels.service_name }} counted {{ $value }} AI tokens in the last 24 hours (prompt and output tokens of stored post-call analyses): more than three times the tenant's daily mean over the seven days before, and over 6,000,000 (three times the floor of 2,000,000). A tenant that turned on audio analysis, a longer checklist or talking style for more calls spends more per call; many more calls analysed follows its dialling. To cap the spend, lower its talking style daily cap or sample, or turn analysis off for its campaigns. Runbook: docs/operations.md, 'Unusual tenant usage'."
      },
      {
        uid           = "agy-tenant-transcription-unusual"
        name          = "A tenant transcribed far more audio than its usual day"
        expr          = "sum by (service_name, tenant_id) (((tenant_usage_transcription_seconds_total{${local.agency}} unless tenant_usage_transcription_seconds_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_transcription_seconds_total{${local.agency}}[1d])) > 3 * clamp_min((sum by (service_name, tenant_id) (increase(tenant_usage_transcription_seconds_total{${local.agency}}[7d] offset 1d)) / 7) or (sum by (service_name, tenant_id) (((tenant_usage_transcription_seconds_total{${local.agency}} unless tenant_usage_transcription_seconds_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_transcription_seconds_total{${local.agency}}[1d])) * 0), 36000)"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Tenant {{ $labels.tenant_id }}: transcribed seconds in the last 24 hours over three times its usual day"
        description   = "tenant_usage_transcription_seconds_total for tenant_id={{ $labels.tenant_id }} on {{ $labels.service_name }} counted {{ $value }} transcribed seconds in the last 24 hours (seconds of call audio transcribed): more than three times the tenant's daily mean over the seven days before, and over 108,000 (three times the floor of 36,000 (10 hours)). This follows talk time: read it with agy-tenant-talk-unusual. On its own it is retries of the same calls (the analysis jobs' attempts) or recording turned on for more campaigns. Runbook: docs/operations.md, 'Unusual tenant usage'."
      },
      {
        uid           = "agy-tenant-emails-unusual"
        name          = "A tenant sent far more email than its usual day"
        expr          = "sum by (service_name, tenant_id) (((tenant_usage_emails_total{${local.agency}} unless tenant_usage_emails_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_emails_total{${local.agency}}[1d])) > 3 * clamp_min((sum by (service_name, tenant_id) (increase(tenant_usage_emails_total{${local.agency}}[7d] offset 1d)) / 7) or (sum by (service_name, tenant_id) (((tenant_usage_emails_total{${local.agency}} unless tenant_usage_emails_total{${local.agency}} offset 1d) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1d)) or increase(tenant_usage_emails_total{${local.agency}}[1d])) * 0), 100)"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Tenant {{ $labels.tenant_id }}: emails in the last 24 hours over three times its usual day"
        description   = "tenant_usage_emails_total for tenant_id={{ $labels.tenant_id }} on {{ $labels.service_name }} counted {{ $value }} emails in the last 24 hours (email recipients Mailjet accepted for it: invites, campaign completion and report ready): more than three times the tenant's daily mean over the seven days before, and over 300 (three times the floor of 100). Many invites from one tenant can be a stolen admin login inviting addresses it does not own: check its audit log for user.invited and its admins' sign-ins. Many report or completion mails follow subscriptions and campaign churn. Runbook: docs/operations.md, 'Unusual tenant usage'."
      },
    ]

    "processes" = [
      {
        uid  = "agy-cluster-child-crash"
        name = "A media or analysis worker process crashed"
        # Unexpected exits only (`expected="false"`): a clean exit 0 after the primary asked
        # for it is not a crash; a worker that dies of a signal or exits non-zero during the
        # primary's own shutdown is, and is reaped like one. It warns, never critical: a
        # stop was under way anyway, but the worker lost its graceful drain. The supervisor
        # records the series at zero when it starts (primeChildExits), so increase() sees the
        # first crash; the new-series guard (header) covers a crash before that zero's first
        # export (60s).
        expr          = "sum by (service_name, role) (((cluster_child_exits_total{expected=\"false\",${local.agency}} unless cluster_child_exits_total{expected=\"false\",${local.agency}} offset 10m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 10m)) or increase(cluster_child_exits_total{expected=\"false\",${local.agency}}[10m]))"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A server child process exited unexpectedly"
        description   = "cluster_child_exits_total{expected=\"false\"} rose on {{ $labels.service_name }} (role={{ $labels.role }}). A media worker crash ends the live calls of the agents it held (about 1/MEDIA_WORKERS of the floor): the primary reaps its slot (attempts ended `orphaned`, contacts requeued, agents written offline) and re-forks it, and the agents reconnect in `break`. An analysis crash leaves its jobs to the stale recovery. More than WORKER_CRASH_LOOP_MAX media exits of one slot in 5 minutes makes the primary exit and the container restart. A crash while the primary is stopping counts too (anything but exit 0 after the shutdown request): its slot is reaped before the stop goes on, and nothing restarts. Read the logs around the exit (component=child-supervisor) for the code or signal; an OOM kill shows as SIGKILL: check MEDIA_WORKER_HEAP_MB against the host's RAM. Design: docs/scaling.md §6."
      },
    ]

    "concurrency" = [
      {
        uid  = "agy-telephony-lease-release-failure"
        name = "Telephony concurrency lease release failing"
        # A RATE, not any occurrence; `partial` folded in, `noop` deliberately
        # excluded; not grouped by `source`. The release code is
        # apps/server/src/core/telephony-release.ts.
        expr          = "sum by (service_name) (rate(telephony_lease_release_total{outcome=~\"failure|partial\",${local.agency}}[10m]))"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Telephony concurrency leases are failing to release"
        description   = "telephony_lease_release_total{outcome=~\"failure|partial\"} has been non-zero for 15m on {{ $labels.service_name }}. Either Redis is rejecting the atomic lease release (`failure`) or a release deleted only one of the call's 2-3 leases and parked the rest (`partial`). Check which outcome is firing first — they have different causes. Either way the global/account/provider concurrency counters are over-reporting, so the dialer's admissible concurrency is drifting DOWN: dials get refused while capacity sits idle. `failure` is a Redis-write failure — check agency's Redis first. Break down by `source` to see which teardown path is affected. Recovery: the self-heal sweep (CONCURRENCY_RECONCILE_INTERVAL_MS, default 5m) rebuilds each counter from its live lock keys once the locks TTL-expire. If `failure` is flat and `partial` is the one firing, Redis is healthy and the cause is a key mismatch between the composite release (core/provider-concurrency-guard.ts) and the individual guards, or a wrong tenant/account reaching teardown. Uneven TTL expiry looks identical and is benign."
      },
      {
        uid  = "agy-telephony-lease-release-fallback"
        name = "Telephony lease release stuck on the slow path"
        # A latched-degraded guard
        # never returns to Redis for the life of the process, and a sustained
        # `fallback` majority is its only outside symptom.
        expr          = "sum by (service_name) (rate(telephony_lease_release_total{outcome=\"fallback\",${local.agency}}[15m])) / clamp_min(sum by (service_name) (rate(telephony_lease_release_total{${local.agency}}[15m])), 0.001)"
        op            = "gt"
        threshold     = 0.5
        for           = "30m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Most telephony lease releases are taking the per-scope fallback"
        description   = "More than 50% of telephony lease releases on {{ $labels.service_name }} have used the per-scope fallback for 30m instead of the single atomic transaction. The likely cause is a concurrency guard latched into degraded mode after a Redis failure — that latch never resets, so the process keeps accounting concurrency in a local counter. Restart the process once Redis is healthy. Search the logs for 'Atomic telephony lease release declined' and read `declineReason`: `degraded_guard` = the above; `no_provider` = a session reached teardown with no telephony provider stamped, a code bug worth a ticket; `missing_core_guard`/`no_release_all` = a wiring problem at boot. Calls are unaffected — this is a capacity-accounting alert, not a call-failure one."
      },
    ]

    # ── Tenant carrier credentials (docs/decisions.md B19-B20) ───────────
    #
    # The main process's credential housekeeping (apps/server/src/bootstrap/voice.ts,
    # startCredentialHousekeeping) checks the keyring and sweeps at boot, then hourly. Both
    # series exist from boot (the gauge once the first check answers; the sweep counter is
    # recorded at zero for both results), and carry no credential, tenant or key id: the
    # ERROR/WARN logs name them.
    "carrier-credentials" = [
      {
        uid  = "agy-credential-keyring-missing-keys"
        name = "Carrier credentials, MagickVoice keys or SIP trunk passwords sealed under a master key the keyring does not hold"
        # A gauge set at boot and after each hourly sweep, so no window and no guard; max BY
        # service_name (one main process per deployment). It changes only on a restart or a
        # pass, so a firing instance is a configuration fact, not a blip: for 0s. Pages: every
        # call on those tenants' credentials fails closed, and so do the hangups and webhook
        # checks of calls already pinned to them (B20: never a fallback to another account).
        expr          = "max by (service_name) (telephony_credential_missing_key_ids{${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Stored carrier credentials, MagickVoice keys or SIP trunk passwords cannot be opened: their master key is missing from the keyring"
        description   = "telephony_credential_missing_key_ids is {{ $value }} on {{ $labels.service_name }}: tenant carrier credential secrets (Plivo, Twilio, VoiceLink tenant accounts, B19), accounts' MagickVoice integration keys (MV5) or SIP trunk passwords (docs/gossip.md GS6) are sealed under master key ids that TELEPHONY_CREDENTIAL_KEYS does not hold, so they cannot be opened. Every call on an affected credential fails closed (no fallback to the service's VoiceLink account, B20): campaigns pinned to it place no calls, and the hangups and webhook signature checks of its calls already in flight fail too. An affected MagickVoice link cannot be checked (Re-check marks it failed, key_unreadable) and sends no automation (its runs are tried again with the backoff, then fail integration_key_unreadable, or integration_link_failed once a re-check has marked the link failed). A trunk whose password does not open keeps what the SIP edge already has, and has nothing after the edge restarts. The service's own VoiceLink calls are unaffected. The main-process ERROR 'Telephony credential secrets, MagickVoice keys or SIP trunk passwords are sealed under keys missing from TELEPHONY_CREDENTIAL_KEYS' (component telephony bootstrap) names the missing ids (kekIds). Almost always a deploy that dropped or renamed a keyring entry: restore the missing id:key pairs to TELEPHONY_CREDENTIAL_KEYS (from the keyring backup, kept apart from the database) and restart; the gauge reads 0 at the next boot. If a key is truly lost, its secrets never open again: a super-admin rotates each affected credential's secret (the Telephony Credentials screen), which reseals it under TELEPHONY_CREDENTIAL_ACTIVE_KEY, and an account admin pastes a key for each affected MagickVoice link with Replace key (Settings › Integrations), which seals it under the active key; a trunk's password is entered again on the SIP Trunks screen. No keyring configured at all (TELEPHONY_CREDENTIAL_KEYS unset) with credentials or links stored reads every stored key id as missing. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-credential-sweep-failing"
        name = "Carrier credential sweeps failing"
        # One sweep an hour (and one at boot), so a 3h window holds ~3 passes. One failure is
        # retried an hour later and costs a shred or prune an hour late; 2+ failed in 3h
        # (threshold 1.5, N-0.5) is the sweep failing persistently. Recorded at zero at boot
        # (primeTelephonyCredentialSweeps); the new-series guard covers a failure before that
        # zero's first export. Warns (Slack): nothing dials on a revoked credential either way,
        # but its secrets outlive the retention B20 promises.
        expr          = "sum by (service_name) (((telephony_credential_sweeps_total{result=\"failed\",${local.agency}} unless telephony_credential_sweeps_total{result=\"failed\",${local.agency}} offset 3h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 3h)) or increase(telephony_credential_sweeps_total{result=\"failed\",${local.agency}}[3h]))"
        op            = "gt"
        threshold     = 1.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "The carrier credential sweep keeps failing"
        description   = "telephony_credential_sweeps_total{result=\"failed\"} advanced by 2+ in 3h on {{ $labels.service_name }}: the hourly sweep that shreds revoked carrier credentials once their calls have ended (2 h after the last one) and drops secret versions past the 24 h rotation grace is failing. Nothing dials on a revoked credential either way, but its sealed secrets stay in telephony_credential_secrets past the retention B20 promises until a sweep succeeds. Read the main-process WARN 'Telephony credential sweep failed' for the error: it is almost always agency's Postgres or its pool (the sweep is a few reads and row-locked updates on telephony_credentials, telephony_credential_secrets and the calls pinned to them). A lock wait on a credential row being revoked or rotated clears on its own. The sweep is idempotent and the next hourly pass catches up once it succeeds; a restart also runs one at boot. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-carrier-api-refused"
        name = "A tenant carrier account takes its login but refuses its dials"
        # kind="api_refused" (docs/carriers.md CR4): the carrier accepted a fresh login, then
        # refused the dial request itself with 401 (VoiceLink's add_lead on a tenant's account;
        # counted once per dial in its adapter). One is a token another process's login retired;
        # an account whose API access was withdrawn refuses every dial. The breaker pauses each
        # campaign after 10 in a row (carrier_refusing_calls), but a resumed campaign, the
        # account's other campaigns and soft-phone calls go on failing, and nothing marks the
        # credential. 5+ in 15m by provider (threshold 4.5, N-0.5) is past any token race, and a
        # campaign that trips the breaker reaches it on its own. A count, not a rate held for
        # 10m: the breaker stops a campaign's dials within its 10 refusals, so a sustained rate
        # would miss the case it is for. Sparse: the new-series guard. Warns (Slack): a tenant's
        # own account, fixed at the carrier, not here.
        expr          = "sum by (service_name, provider) (((carrier_dial_refusals_total{kind=\"api_refused\",${local.agency}} unless carrier_dial_refusals_total{kind=\"api_refused\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(carrier_dial_refusals_total{kind=\"api_refused\",${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 4.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A tenant's carrier account accepts its login but refuses every dial"
        description   = "carrier_dial_refusals_total{kind=\"api_refused\"} advanced by 5+ in 15m on {{ $labels.service_name }} (provider={{ $labels.provider }}): the carrier accepted a tenant credential's login, then refused the dial request itself with 401 on the fresh token. Its API access is withdrawn or restricted at the carrier while the login still works (docs/carriers.md CR4), so every dial on that account fails, and the credential is not marked (the login is the only verdict on it). Each campaign on it is paused carrier_refusing_calls after 10 such refusals in a row (its agency_campaign.auto_paused audit row carries cause carrier_api_refused); soft-phone calls on it keep failing with CARRIER_API_REFUSED. Find the account: agency_calls with error_code 'CARRIER_API_REFUSED' in the last 15m (telephony_credential_id, tenant_id), or the auto_paused audit rows with that cause. Ask the tenant to have API access restored on their carrier account, then have a supervisor resume the paused campaigns; to dial meanwhile, move the campaigns to another carrier account. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-dials-refused"
        name = "Dials on our SIP edge are being refused"
        # docs/gossip.md GS15: a campaign is paused for a trunk that does not take its calls (§5), but
        # not for a trunk that is down or missing or an edge that is away, nor while a healthy trunk
        # beside it answers. By cause; `bad_number` is the contact's own number, `trunk_refused` a
        # carrier's answer to one call: neither is ours to fix. 5+ of one cause in 15m (threshold
        # 4.5, N-0.5) is past one edge restart. `busy` is back-pressure, so it is divided by 4: 19+
        # in 15m, a trunk that stays full, just under what pauses a campaign. Sparse: the new-series guard.
        # Silent while the carrier is off: nothing dials on it, so the series does not exist.
        # Warns (Slack): campaigns keep their contacts, and other carriers are untouched.
        expr          = "sum by (service_name, cause) (((gossip_dial_refusals_total{cause!~\"busy|bad_number|trunk_refused\",${local.agency}} unless gossip_dial_refusals_total{cause!~\"busy|bad_number|trunk_refused\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(gossip_dial_refusals_total{cause!~\"busy|bad_number|trunk_refused\",${local.agency}}[15m])) or sum by (service_name, cause) (((gossip_dial_refusals_total{cause=\"busy\",${local.agency}} unless gossip_dial_refusals_total{cause=\"busy\",${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(gossip_dial_refusals_total{cause=\"busy\",${local.agency}}[15m])) / 4"
        op            = "gt"
        threshold     = 4.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Dials on our SIP edge keep failing (cause {{ $labels.cause }})"
        description   = "gossip_dial_refusals_total{cause=\"{{ $labels.cause }}\"} advanced by 5+ (busy: 19+) in 15m on {{ $labels.service_name }}: dials on GosSIP, our own SIP edge, reach nobody for a reason that is ours to fix (docs/gossip.md §5, GS15). A campaign whose trunk keeps refusing, failing or being full is paused carrier_refusing_calls (its agency_campaign.auto_paused audit row carries cause trunk_fault, trunk_refused or trunk_busy) and a supervisor resumes it once the cause is fixed; for trunk_down, trunk_missing, edge_unreachable and an edge that is full or draining nothing is paused, and its agents just get no calls. edge_login: the edge refuses our token. edge_unreachable, edge_error: the edge is down or failing. trunk_login: the SIP provider refuses the trunk's username or password. trunk_down, trunk_unreachable: the provider's address does not answer. trunk_missing: the edge does not hold the trunk and the sync has not put it back. trunk_unreadable: the trunk's row could not be read here. no_trunk: a number dialled from has no enabled trunk. policy: the trunk or the edge does not allow the destination, the caller ID or our stream URL. not_configured: this server's own settings for the edge are not complete. outcome_unknown: dials get no clear answer. busy: the trunk stays full, or the edge is at a limit or draining. Runbook: docs/operations.md, 'Alert runbooks'."
      },
    ]

    # ── The SIP edge's trunks and signatures (docs/gossip.md GS8, GS13) ───────────────────────
    #
    # The main process pushes our SIP trunks to the edge, which forgets them when it restarts. The
    # gauge exists only where the carrier is configured (GOSSIP_*), so nothing here can fire
    # while the carrier is off.
    "sip-trunks" = [
      {
        uid  = "agy-gossip-campaign-paused"
        name = "A campaign was paused because its SIP trunk did not take the calls"
        # docs/gossip.md §5: each one is a campaign whose agents get no calls until a supervisor
        # resumes it, and the trunk is ours to put right, so any one counts (threshold 0.5, N-0.5).
        # `trunk_refused` has no other alert: agy-gossip-dials-refused leaves it out. Sparse: the
        # new-series guard. Warns (Slack): one campaign, not the carrier.
        expr          = "sum by (service_name, cause) (((gossip_campaign_pauses_total{${local.agency}} unless gossip_campaign_pauses_total{${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(gossip_campaign_pauses_total{${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 0.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A campaign was paused: its SIP trunk did not take the calls ({{ $labels.cause }})"
        description   = "gossip_campaign_pauses_total{cause=\"{{ $labels.cause }}\"} advanced in 15m on {{ $labels.service_name }}: the dialler paused a campaign on GosSIP, our own SIP edge, because its trunk did not take the calls (docs/gossip.md §5). Its agents get no calls until a supervisor resumes it. trunk_busy: too few lines for the campaigns on the trunk. trunk_fault: the trunk, the edge or our settings. trunk_refused: the provider refuses the calls, or says every number is dead (the wrong number format). The ERROR 'Agency campaign auto-paused' names the campaign. Put it right, then ask its supervisor to resume it. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-signatures-refused"
        name = "Requests signed by the SIP edge are refused"
        # The edge signs its callbacks and its audio sockets (GS13). Refused, a person who answers
        # hears silence and the edge hangs up, so any one counts (threshold 0.5, N-0.5): it is the
        # secret, the public address or a clock. `not_ready` is Redis away, and the edge sends the
        # callback again. Sparse: the new-series guard. Warns (Slack), as anybody on the internet
        # can send an unsigned request; a campaign that loses people to it pauses by itself (§5).
        expr          = "sum by (service_name, what, reason) (((gossip_signature_refusals_total{reason!=\"not_ready\",${local.agency}} unless gossip_signature_refusals_total{reason!=\"not_ready\",${local.agency}} offset 5m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 5m)) or increase(gossip_signature_refusals_total{reason!=\"not_ready\",${local.agency}}[5m]))"
        op            = "gt"
        threshold     = 0.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Requests from our SIP edge are refused: check the secret, the public address and the clocks"
        description   = "gossip_signature_refusals_total{what=\"{{ $labels.what }}\", reason=\"{{ $labels.reason }}\"} advanced in 5m on {{ $labels.service_name }}: a callback or an audio socket (upgrade) that says it is from GosSIP, our own SIP edge, does not pass its signature check (docs/gossip.md GS13). If it is the edge's own, every person who answers hears silence and is cut off: pause the GosSIP campaigns until it is fixed. Check, in this order: (1) the secret, GOSSIP_CALLBACK_SECRETS here against the one the edge signs with; (2) the public address, GOSSIP_WEBHOOK_BASE_URL exactly as the edge calls it, with no proxy rewriting the path, query, body or headers; (3) the clocks of both hosts, which may be at most 5 minutes apart. reason says which: signature = (1) or (2); clock = (3); consumer = GOSSIP_CONSUMER, or another account's edge; unsigned = not the edge at all, or a proxy that drops its headers; replayed = the same request twice. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-trunks-with-problems"
        name = "A SIP trunk is not on the SIP edge as it is stored"
        # Enabled trunks the edge refuses, failed on, or cannot be sent (a password that does not
        # open). The run completes, so agy-gossip-trunk-sync-failing does not see them. 15m is past
        # the sync's own retries and one check (5 min). Warns (Slack): one trunk, not the carrier.
        expr          = "max by (service_name) (gossip_trunks_with_problems{${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A SIP trunk has not been right on the SIP edge for 15 minutes"
        description   = "gossip_trunks_with_problems has been above 0 for 15m on {{ $labels.service_name }}: the SIP edge does not have one or more enabled trunks as they are stored here (docs/gossip.md GS8), though the sync runs. Calls on such a trunk fail, or go out with its old settings; other trunks and carriers are not affected. The super-admin SIP Trunks screen names each one: Refused (the setting the edge does not accept), Password cannot be read (a missing master key, or enter the password again), Not sent, trying again (the edge fails on that trunk). Correct the trunk, or turn it off if it is not used. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-trunk-sync-failing"
        name = "SIP trunks are not reaching the SIP edge"
        # 1 while the last run failed as a whole (edge unreachable, token refused, another
        # consumer's token, the trunks unreadable), 0 once a run completes; a single refused trunk
        # is not a failed run (the SIP Trunks screen names it). The sync retries by itself within
        # seconds to a few minutes, so 10m rides out an edge restart or a deploy. max BY
        # service_name: one main process per deployment. Pages: an edge that cannot be reached
        # takes no calls, and one that restarted without its trunks has none to dial on.
        expr          = "max by (service_name) (gossip_trunk_sync_failing{${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "10m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Our SIP trunks have not reached the SIP edge for 10 minutes"
        description   = "gossip_trunk_sync_failing has been 1 for 10m on {{ $labels.service_name }}: every run of the SIP trunk sync (docs/gossip.md GS8) has failed. While the edge cannot be reached, every call on the gossip carrier fails; while only the sync fails, calls go on with the trunks the edge already has, but edits do not arrive and an edge restart leaves it with no trunks. Other carriers are unaffected. The banner on the super-admin SIP Trunks screen and gossip_trunk_sync_failures_total by phase say why: edge = not reachable or answering with an error (check the edge's own health and the network between them); auth = our token is refused (GOSSIP_TOKEN); consumer = the token belongs to another account on the edge, so nothing was written (GOSSIP_CONSUMER, GOSSIP_TOKEN); source = our Postgres read failed, or KMS could not be reached to open the passwords. Nothing needs replaying after the fix: the sync retries by itself, and Send again on the screen runs it at once. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-trunk-sync-contested"
        name = "Somebody else keeps changing our SIP trunks at the SIP edge"
        # 1 once four checks in a row (every 5 min) found trunks changed or deleted that this
        # process had pushed, until 10 min after the last find. That is the hold already, so for
        # 0s. The runs themselves complete, so agy-gossip-trunk-sync-failing never sees it. Pages:
        # each side removes the other's trunks, and calls fail between two checks.
        expr          = "max by (service_name) (gossip_trunk_sync_contested{${local.agency}})"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Another deployment seems to use our account on the SIP edge"
        description   = "gossip_trunk_sync_contested is 1 on {{ $labels.service_name }}: check after check, the SIP trunk sync (docs/gossip.md GS8) finds that somebody else changed or deleted the trunks it pushed. Almost always two deployments share one GOSSIP_CONSUMER (a staging copy, a restored VM, an old container): each removes the other's trunks, so calls on the gossip carrier fail for both, on and off. Other carriers are unaffected. Find the other server and stop it, or give it an account of its own on the edge (GOSSIP_CONSUMER, GOSSIP_TOKEN). The sync puts our trunks back by itself; the alert clears about 10 minutes after the last change is found. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-recordings-lost"
        name = "Recordings of calls on our SIP edge are lost"
        # docs/gossip.md GS11. `failed`: the edge could not upload the file. `not_ours`: it wrote it
        # where we may not read. Either way the call has no recording, transcript or summary. Any one
        # in 1h (threshold 0.5, N-0.5): the edge tries for a long time before it says failed. Sparse:
        # the new-series guard. Warns (Slack): calls themselves are not affected.
        expr          = "sum by (service_name, result) (((gossip_recordings_total{result=~\"failed|not_ours\",${local.agency}} unless gossip_recordings_total{result=~\"failed|not_ours\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(gossip_recordings_total{result=~\"failed|not_ours\",${local.agency}}[1h]))"
        op            = "gt"
        threshold     = 0.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Recordings of calls on our SIP edge are not reaching us ({{ $labels.result }})"
        description   = "gossip_recordings_total{result=\"{{ $labels.result }}\"} advanced in 1h on {{ $labels.service_name }}: calls on GosSIP, our own SIP edge, were recorded but the recording did not reach us (docs/gossip.md GS11), so they have no playback, transcript or summary. Calls themselves are not affected. failed: the edge could not upload the file; it keeps it on its own disk, so check the edge's disk and its access to the bucket. not_ours: the edge wrote it to another bucket, region or prefix than this server reads: compare GOSSIP_RECORDING_BUCKET, GOSSIP_RECORDING_REGION and GOSSIP_RECORDING_PREFIX with the edge's settings for our account. Runbook: docs/operations.md, 'Alert runbooks'."
      },
      {
        uid  = "agy-gossip-recordings-not-deleted"
        name = "Recordings of deleted calls are still in the SIP edge's bucket"
        # docs/gossip.md GS11, docs/security.md §6: a call deleted by the retention period or an erasure
        # takes its file with it, tried again for ever. 6h is far past an S3
        # outage: it is the permission. It runs with the carrier off too: old files still go. Warns (Slack).
        expr          = "max by (service_name) (gossip_recording_deletion_oldest_seconds{${local.agency}})"
        op            = "gt"
        threshold     = 21600
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A deleted call's recording has waited more than 6 hours to be deleted"
        description   = "gossip_recording_deletion_oldest_seconds is {{ $value }} on {{ $labels.service_name }}: recordings of calls that are gone here (the retention period, an erasure) are still in the SIP edge's bucket (docs/gossip.md GS11), past what an erasure promises (docs/security.md §6). Almost always this server may not delete there: its AWS identity needs s3:DeleteObject on our prefix of that bucket. The WARN 'Could not delete some GosSIP recordings' (component gossip-recordings) carries S3's answer. Nothing needs replaying: the files stay listed in gossip_recording_deletions and are tried again at least hourly. Runbook: docs/operations.md, 'Alert runbooks'."
      },
    ]

    # ── API edge / rate limiting ──────────────────────────────────────────
    #
    # The limiter (apps/server/src/api/middleware/rate-limit.middleware.ts) has no
    # `tenant` bucket: agency has no API keys (docs/decisions.md #5), so every
    # client that is not a carrier or the control plane is in the `ip` bucket.
    "api-edge" = [
      {
        uid  = "agy-rate-limit-infra-rejected"
        name = "Rate limiter is rejecting carrier or internal traffic"
        # These clients cannot back off, so
        # any sustained rejection is data loss. Threshold 0 with `for` 15m
        # strictly longer than the 10m window; grouped by both labels.
        expr          = "sum by (service_name, bucket_kind, route_class) (rate(rate_limit_rejected_total{bucket_kind=~\"webhook|carrier_media|internal\",${local.agency}}[10m]))"
        op            = "gt"
        threshold     = 0
        for           = "15m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "Carrier or internal requests are being rate-limited (429)"
        description   = "rate_limit_rejected_total has been non-zero for 15m on {{ $labels.service_name }} (bucket_kind={{ $labels.bucket_kind }}, route_class={{ $labels.route_class }}). This client cannot back off, so these 429s are DATA LOSS, not backpressure. bucket_kind=webhook: carrier lifecycle callbacks under /api/v1/webhooks are being refused and RETRIED, which amplifies the breach — raise RATE_LIMIT_WEBHOOK_MAX (default 1000). That ceiling scales with DIAL RATE (a carrier sends several callbacks per call from a handful of IPs), so raise it in step with the campaigns' pacing and the account concurrency limits. bucket_kind=carrier_media: raise RATE_LIMIT_CARRIER_MEDIA_MAX (default 600) — a 429 on a media WebSocket upgrade (including the WebRTC bridge's pstn-stream and browser-stream legs) is a live call with no audio for its whole length. bucket_kind=internal: RATE_LIMIT_INTERNAL_MAX (default 1000); nothing in agency serves /internal today, so a rejection there is a probe or a misrouted client, not the control plane. Agency runs one process, so each ceiling is the whole budget."
      },
      {
        uid  = "agy-rate-limit-ip-rejected"
        name = "Client traffic sustained over its rate limit"
        # Warning, 1/s for 30m. The client buckets — there is no `tenant` bucket:
        # `ip` (unauthenticated, by client IP), `ip_auth` (bearer-carrying, by client
        # IP), `user` (by verified user; decision Q9, amended 2026-11-01) and `station`
        # (station socket upgrades, by client IP).
        expr          = "sum by (service_name, bucket_kind, route_class) (rate(rate_limit_rejected_total{bucket_kind=~\"ip|ip_auth|user|station\",${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 1
        for           = "30m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "A client has been rate-limited above 1/s for 30m"
        description   = "rate_limit_rejected_total{bucket_kind=\"{{ $labels.bucket_kind }}\"} has exceeded 1/s for 30m on {{ $labels.service_name }} (route_class={{ $labels.route_class }}). bucket_kind=user: one signed-in person is sustainably over RATE_LIMIT_USER_MAX (default 300/min), almost always a client retry loop (a console or app polling in a tight loop), not load; find the user in the request logs. bucket_kind=ip_auth: one client IP's bearer-carrying traffic is over RATE_LIMIT_IP_AUTH_MAX (default 3000/min): a very large floor behind one NAT, or forged bearers (each one a 401); raise the ceiling only for the first. bucket_kind=ip: one client IP's unauthenticated traffic (sign-in, invites, /client-config) is over RATE_LIMIT_MAX (default 200/min): a scraper or a retry loop. bucket_kind=station: one client IP's station socket upgrades are over RATE_LIMIT_STATION_MAX (default 1200/min): a reconnect storm behind one NAT (raise it), or a token-guessing loop (each upgrade a 4401; do not). The counter carries no tenant id; find the client in the request logs before raising a ceiling."
      },
    ]

    # ── Identity (console session auth) ──────────────────────────────────
    "identity" = [
      {
        uid  = "agy-firebase-auth-rejected"
        name = "Most console sign-ins are being rejected"
        # A ratio, half of all attempts, with a
        # 20-rejection floor — expired tokens are routine and refreshed.
        expr          = "(sum by (service_name) (rate(auth_attempts_total{method=\"firebase\",status=\"invalid_token\",${local.agency}}[15m])) / sum by (service_name) (rate(auth_attempts_total{method=\"firebase\",${local.agency}}[15m]))) and on (service_name) (sum by (service_name) (increase(auth_attempts_total{method=\"firebase\",status=\"invalid_token\",${local.agency}}[15m])) >= 20)"
        op            = "gt"
        threshold     = 0.5
        for           = "15m"
        severity      = "critical"
        no_data_state = "OK"
        summary       = "More than half of Firebase ID tokens are being rejected"
        description   = "auth_attempts_total{method=\"firebase\",status=\"invalid_token\"} has been more than 50% of Firebase auth attempts on {{ $labels.service_name }} for 15m (at least 20 rejections). Supervisors and agents cannot use the agency console, so no campaign can be run and no station can take a call. This is almost never a user problem: check that agency's FIREBASE_PROJECT_ID matches the Firebase project the console signs in against, and whether it changed in a recent deploy. Super-admin sign-in uses its own JWT and is unaffected, so it still works for triage."
      },
    ]

    # ── Mail the product depends on ────────────────────────────────────────
    #
    # These paths succeed whatever the mail does, so only these counters see a
    # failure, and all are sparse, so all carry the new-series guard (header).
    "notifications" = [
      {
        uid = "agy-invite-email-failures"
        # 2+ in 6h (threshold 1.5, N-0.5).
        name          = "Invite emails failing"
        expr          = "sum by (service_name, role) (((invite_emails_total{result=\"failed\",${local.agency}} unless invite_emails_total{result=\"failed\",${local.agency}} offset 6h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 6h)) or increase(invite_emails_total{result=\"failed\",${local.agency}}[6h]))"
        op            = "gt"
        threshold     = 1.5
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Team invite emails are not leaving the building"
        description   = "invite_emails_total{result=\"failed\"} advanced by 2+ in 6h on {{ $labels.service_name }} (role={{ $labels.role }}). The invite was still created, so the inviter believes it worked. Every role's invite mail carries the only link into its claim page (/agency/join for agents, /join for everyone else), so invited agents, operators and admins never arrive. Check agency's Mailjet credentials and sender; the invite-issuer log line names tenant and role, and affected invitees can be re-sent with POST /invites/resend once mail flows. not_configured (no Mailjet block or no CONSOLE_BASE_URL) is expected and not alerted on; not_implemented is no longer emitted."
      },
      {
        uid = "agy-campaign-mail-failures"
        # failed, threw and claim_unavailable, grouped by result. In agency the notice is sent in
        # process when the pacing engine finalizes a campaign (no webhook).
        name          = "Agency campaign-completion emails failing"
        expr          = "sum by (service_name, tenant_id, result) (((agency_campaign_notifications_total{result=~\"failed|threw|claim_unavailable\",${local.agency}} unless agency_campaign_notifications_total{result=~\"failed|threw|claim_unavailable\",${local.agency}} offset 6h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 6h)) or increase(agency_campaign_notifications_total{result=~\"failed|threw|claim_unavailable\",${local.agency}}[6h]))"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Agency supervisors are not being told their campaign finished"
        description   = "agency_campaign_notifications_total{result=\"{{ $labels.result }}\"} advanced in the last 6h on {{ $labels.service_name }} (tenant_id={{ $labels.tenant_id }}). The campaign finished correctly; only the supervisor's completion email did not go out, and nothing else records that. failed: Mailjet refused or threw — check agency's Mailjet credentials (a revoked key stops every notice). threw: something outside the mailer failed — search the logs for 'Agency campaign completion notification threw'. claim_unavailable: the delivery ledger could not be written — agency's Postgres."
      },
      {
        uid = "agy-invite-claim-identity-conflicts"
        # cross_tenant_identity >= 2/h,
        # identity_already_bound >= 5/h and address_required >= 3/h, each arm a
        # comparison filter, so the threshold is 0. address_required (decision
        # B25): an account_admin-or-above invite claimed by a sign-in that is not
        # the invited address. The join page stops that before it claims, so the
        # server only sees it from a stale page, a role change mid-flight, or a
        # client that is not the console — a burst is somebody holding admin
        # invite links that are not theirs.
        name          = "Burst of invite claims from the wrong identity"
        expr          = "(sum by (service_name, result) (((invite_claims_total{result=\"cross_tenant_identity\",${local.agency}} unless invite_claims_total{result=\"cross_tenant_identity\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(invite_claims_total{result=\"cross_tenant_identity\",${local.agency}}[1h])) >= 2) or (sum by (service_name, result) (((invite_claims_total{result=\"identity_already_bound\",${local.agency}} unless invite_claims_total{result=\"identity_already_bound\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(invite_claims_total{result=\"identity_already_bound\",${local.agency}}[1h])) >= 5) or (sum by (service_name, result) (((invite_claims_total{result=\"address_required\",${local.agency}} unless invite_claims_total{result=\"address_required\",${local.agency}} offset 1h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 1h)) or increase(invite_claims_total{result=\"address_required\",${local.agency}}[1h])) >= 3)"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Invite claims are being presented by a different identity"
        description   = "invite_claims_total{result=\"{{ $labels.result }}\"} passed its bar in the last hour on {{ $labels.service_name }} (cross_tenant_identity: 2+, identity_already_bound: 5+, address_required: 3+). identity_already_bound: the invited membership is already bound to a DIFFERENT Firebase account. cross_tenant_identity: the invited user is pending in another tenant, and binding it would sign the claimant into a workspace the token does not name. address_required: an account_admin, tenant_admin or tenant_owner invitation was presented by a sign-in whose email is not the invited address (refused, nothing bound, the invite stays live); the console stops this before claiming, so these come from a stale page or a client that is not the console. Any of the three can be honest once; a burst is worth reading as an account-takeover attempt, address_required as somebody holding admin invite links (a forwarded or leaked mail) that are not theirs. The public response for the first two is the same by design, so only this signal separates them. Read the 'Invite claim refused' warn logs (tenant, invitation, membership or role; never an address) — many memberships in one tenant, one claimant, one IP? Revoke the affected invites and treat the inviting tenant as suspect."
      },
    ]

    "logs" = [
      {
        uid           = "agy-error-log-volume"
        name          = "Agency error log volume high"
        datasource    = "loki"
        range_seconds = 900
        # 10+ per 15m: agency has no production baseline yet. Re-read it after
        # the pilot's first weeks and move it. count_over_time is an exact
        # count, so 9 = "10+". `nightly_window`: muted with staging's and
        # dedicated's nightly shutdown, like agy-service-not-reporting.
        expr          = "sum by (service_name) (count_over_time({service_name=~\"${var.agency_service_name_regex}\"} | severity_number >= 17 [15m]))"
        op            = "gt"
        threshold     = 9
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        labels        = { nightly_window = "mute" }
        summary       = "10 or more agency error logs in 15 minutes"
        description   = "{{ $labels.service_name }} logged 10+ ERROR/FATAL lines in the last 15m (count_over_time, severity_number >= 17). There is no baseline for agency yet, so read the burst before assuming an outage. Open Explore on {service_name=\"{{ $labels.service_name }}\"} | severity_number >= 17 and read the `component` field — it usually names the part (pacing engine, dialer, bridge, invites) whose own alert is about to fire."
      },
    ]

    # ── Audit trail durability (docs/security.md §6, SEC104) ────────────────
    #
    # The buffered audit writers give up on a batch after their retries and keep it, whole, in an
    # ERROR log line instead of dropping it. Every such batch is an audit row missing from its
    # table until an operator writes it back. Sparse counter: new-series guard.
    "audit" = [
      {
        uid  = "agy-audit-events-spilled"
        name = "Audit events could not be written to the database"
        # Any spill: threshold 0 over a 15m window, for 0s.
        expr          = "sum by (service_name, table, critical) (((audit_events_spilled_total{${local.agency}} unless audit_events_spilled_total{${local.agency}} offset 15m) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 15m)) or increase(audit_events_spilled_total{${local.agency}}[15m]))"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Audit events were kept in the log because the database refused them"
        description   = "audit_events_spilled_total{table=\"{{ $labels.table }}\", critical=\"{{ $labels.critical }}\"} advanced in the last 15m on {{ $labels.service_name }}: the buffered audit writer failed to write a batch to {{ $labels.table }} after its retries and kept it, whole, in an ERROR log line ('Audit events could not be written to the database — kept in this log line', component=audit-spill, field audit_events) instead of the table. Nothing was dropped, but the trail in the console is missing those rows until they are written back. Read the err on that line: it is almost always agency's Postgres. Once it is healthy, write the events back from the log line (docs/operations.md, 'Audit events kept in the log'). critical=true means a security-critical action (a DNC change, a DNC or hours override, an erasure) came through the buffer instead of its own transaction: file it as a bug against the call site too."
      },
    ]

    # ── Customer data retention (docs/security.md §6, SEC103, SEC109) ───────
    #
    # The daily purge runs each step on its own: a failed step is counted and the others still
    # run. Customer data past its period stays until a run succeeds, so a failure is a compliance
    # gap, not an outage. Sparse counter: new-series guard. One run a day: a 25h window.
    "retention" = [
      {
        uid  = "agy-retention-step-failed"
        name = "A customer data retention step failed"
        expr          = "sum by (service_name, step) (((retention_step_failures_total{${local.agency}} unless retention_step_failures_total{${local.agency}} offset 25h) and on (service_name) group by (service_name) (nodejs_eventloop_utilization_ratio{${local.agency}} offset 25h)) or increase(retention_step_failures_total{${local.agency}}[25h]))"
        op            = "gt"
        threshold     = 0
        for           = "0s"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Customer data past its retention period was not all deleted"
        description   = "retention_step_failures_total{step=\"{{ $labels.step }}\"} advanced in the last 25h on {{ $labels.service_name }}: a step of the daily retention purge failed, so some customer data past its retention period (180 days unless a super-admin set a tenant's own) is still stored. The other steps still ran. Read the ERROR lines of component=retention-purge for the step's err: a statement timeout or agency's Postgres for the database steps (tenant, call_styles, coaching_plans, action_runs, ...); the bucket for voicemails and roster_files, most often a missing s3:DeleteObject permission on the service's IAM user. step=run is a run that stopped part way. step=erasure_files is a voicemail of a number erased on request that the bucket refused (component=customer-erasure, the key on the line): its rows are already gone, so delete the object by hand. Every step is idempotent and the next run (daily, and 60 s after a restart) carries on. Runbook: docs/operations.md, 'Retention purge'."
      },
    ]

    # ── Liveness, process health, metrics pipeline ────────────────────────
    #
    # On agency's selector only, like every rule here.
    "liveness" = [
      {
        uid = "agy-service-not-reporting"
        # "Reported in the last 7 days, but not in the last 10 minutes", keyed on
        # the runtime gauge agency allow-lists (RUNTIME_METRIC_ALLOW_LIST in
        # apps/server/src/utils/otel-sdk-config.ts), observed on every export.
        # `nightly_window`: staging and dedicated go dark overnight;
        # the stack's mute timings silence them, production is never muted.
        name          = "Agency has stopped reporting telemetry"
        expr          = "group by (service_name) (max_over_time(nodejs_eventloop_utilization_ratio{${local.agency}}[7d])) unless on (service_name) group by (service_name) (max_over_time(nodejs_eventloop_utilization_ratio{${local.agency}}[10m]))"
        op            = "gt"
        threshold     = 0
        for           = "5m"
        severity      = "critical"
        no_data_state = "OK"
        labels        = { nightly_window = "mute" }
        summary       = "An agency deployment has sent no telemetry for 15 minutes"
        description   = "{{ $labels.service_name }} reported to Grafana Cloud in the last 7 days and has sent nothing for ~15 minutes: the process is down, crash-looping, or cannot reach the OTLP endpoint. Check the server container's logs first: docker/entrypoint.sh runs the migrations before the server starts, and a failed migration stops the container there (ledger table pgmigrations in agency's own Postgres). The SDK starts only with OTEL_ENABLED exactly true AND OTEL_EXPORTER_OTLP_ENDPOINT AND OTEL_SERVICE_NAME set — a deploy that dropped one of them exports nothing and logs a warning at boot. If logs are still arriving in Loki but metrics are not, it is the OTLP metrics exporter, not the service. A deployment switched off on purpose stops firing 7 days after its last push; silence it (service_name={{ $labels.service_name }}) until then."
      },
    ]

    "runtime" = [
      {
        uid = "agy-event-loop-delay-p99"
        # nodejs.eventloop.delay.p99 from
        # instrumentation-runtime-node (reset each collection, so one sample is
        # one 60s interval's p99); max by service_name, 0.5s for 10m.
        name          = "Agency event-loop delay p99 high"
        expr          = "max by (service_name) (nodejs_eventloop_delay_p99_seconds{${local.agency}})"
        op            = "gt"
        threshold     = 0.5
        for           = "10m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "Agency's event loop has been blocked (p99 delay above 500ms) for 10m"
        description   = "nodejs_eventloop_delay_p99_seconds has been above 0.5s for 10m on {{ $labels.service_name }}, so every request, station socket message, pacing tick, carrier webhook and bridged media frame waits behind synchronous work. Agents hear it first: dead air and late audio on bridged calls. Check nodejs_eventloop_delay_max_seconds and nodejs_eventloop_utilization_ratio, and nodejs_heap_size_used_bytes (a heap near its limit means GC thrash), then traces for long synchronous spans (a large CSV ingest is the usual suspect). Agency runs one process, so restarting it is a full outage of the floor; prefer finding the hot path."
      },
      {
        uid = "agy-metric-cardinality-overflow"
        # The OTel SDK folds an
        # instrument's excess attribute sets into ONE series labelled
        # otel_metric_overflow="true" (SDK default 2000 per instrument here).
        # label_replace copies the name into a plain `metric` label with any
        # histogram suffix stripped; "$${1}" is HCL for the literal "${1}".
        name          = "An agency metric has overflowed its cardinality limit"
        expr          = "count by (service_name, metric) (label_replace({otel_metric_overflow=\"true\",${local.agency}}, \"metric\", \"$${1}\", \"__name__\", \"(.+?)(?:_bucket|_sum|_count)?\"))"
        op            = "gt"
        threshold     = 0
        for           = "5m"
        severity      = "warning"
        no_data_state = "OK"
        summary       = "An agency metric is exporting a label-less overflow series — label-filtered alerts on it are under-reporting"
        description   = "{{ $labels.metric }} on {{ $labels.service_name }} hit its attribute-set limit and the excess is being exported as one series labelled otel_metric_overflow=\"true\" with no other labels. Every panel and rule that filters this metric by a label (campaign_id, tenant_id, gate, result, ...) is now missing whatever landed there. A counter or histogram keeps its overflow series until the process restarts. The fix is in packages/observability/src/metrics/ — an unbounded value (an id, a raw URL, free text) has reached a label; bound it rather than raising the limit."
      },
    ]
  }
}
