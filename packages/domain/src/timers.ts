/**
 * ─── AGENCY DIALER — IN-PROCESS BUSINESS TIMERS ─────────────────────────────
 *
 * The deliberate counterpart to `AGENT_LEASE_MS` in `agent-state-machine.ts`, and
 * the separation is the point rather than tidiness.
 *
 * The invariant: **a Redis key TTL only ever expires when the thing renewing it
 * is gone. It is a liveness detector, never a business timer.** A TTL cannot
 * distinguish "took too long" from "the process died", and every value in the lease
 * table is passed to `PEXPIRE` by construction — so a business duration that lands
 * in that table silently becomes a TTL, and the first symptom is a customer
 * answering a call with no agent on the other end.
 *
 * Every duration in this file is therefore enforced by an in-process timer plus a
 * column on the attempt row: the timer for promptness while the process lives, the
 * row so a restart can reconstruct what was owed. Nothing here is ever handed to
 * Redis. `test/unit/agency/agent-state-machine.test.ts` pins both halves — the
 * lease table's key set, and that no value here appears in it.
 *
 * This module imports nothing on purpose, so the numbers are cheap to reach from a
 * route, a unit test, or the contract layer without dragging the bridge's config
 * graph along.
 */

/**
 * How long a live call is held open after the agent's station socket drops, waiting
 * for the same session to reconnect and re-adopt it.
 *
 * 8 seconds, and the number is a trade rather than a preference. **The customer is
 * on a live call hearing silence for the whole window**, so it is bounded by their
 * patience, not the agent's: a wifi roam or DHCP re-acquire lands in 2–6s, which
 * this covers, while a 20–30s window would mean the customer has hung up before the
 * agent gets back — and we would have held a concurrency slot to achieve it. A drop
 * longer than this is not a blip, and is settled honestly as `agent_disconnected`.
 *
 * Note this window cannot be implemented as a TTL even in principle: if the process
 * died, there is no bridge session left to resume onto.
 */
export const DEFERRED_HANGUP_MS = 8_000;

/**
 * How often the rolling abandonment window is re-read and republished
 *
 * 60s, matching the reaper's cadence. This is a **refresh interval, not the
 * window** — the 24h window lives in the SQL — and the distinction is the Redis-TTL
 * invariant restated for metrics: a business period must never be expressed as a
 * key TTL, and it is not expressed as a poll interval either. Publishing more
 * often would cost a grouped aggregate per tick for a number regulators measure
 * over a day; less often would let the auto-pause guardrail act on a rate up to
 * that long out of date.
 */
export const ABANDONMENT_REFRESH_MS = 60_000;

/**
 * How often the hourly dial-attempt billing sweep runs.
 *
 * 60s, matching the reaper and the abandonment refresh. This is a **poll cadence,
 * not the batching period** — the hour lives in the SQL bucket and in the
 * `batch_reference`, and the settle margin lives in
 * `ATTEMPT_BATCH_SETTLE_MARGIN_MS`. All three are separate numbers on purpose.
 *
 * The cadence is also the **redelivery interval**, because the batcher records a
 * batch as posted only on a 2xx: an hour the public API layer rejected (a missing tenant balance
 * row 5xx's by design) is simply re-posted on the next tick. So this is the one
 * timer whose value bounds how quickly billing recovers once provisioning is fixed,
 * and 12 harmless reposts an hour is the deliberate cost of needing no retry sweep.
 */
export const ATTEMPT_BATCH_SWEEP_MS = 60_000;

/**
 * How often the DNC outbox retries marks the public API layer has not yet accepted.
 *
 * 15s, and deliberately the fastest sweep in this file. The others are billing and
 * metrics — a minute of lag costs nothing. This one is a customer's request not to
 * be called, and every interval it waits is another interval in which some other
 * campaign can dial them. It is also cheap in a way the others are not: on a
 * healthy fleet the claim query hits an empty partial index, because a mark
 * normally lands inline on the agent's own click and never reaches this sweep at
 * all.
 *
 * This is a **poll cadence, not the retry interval** — the backoff ladder lives in
 * `dncRetryBackoffSeconds` and the row's `next_attempt_at`, so a down public API layer is not
 * hammered four times a minute.
 */
export const DNC_OUTBOX_SWEEP_MS = 15_000;

/**
 * How long a `sending` DNC outbox row may go without a heartbeat before it is
 * treated as stranded by a dead replica.
 *
 * 2 minutes, against a forward bounded at 5s by `REQUEST_TIMEOUT_MS`. The margin is
 * ~24× rather than a tight multiple because the cost of the two errors is wildly
 * asymmetric: recovering too EARLY tears a live forward from under itself and sends
 * a duplicate (which the public API layer de-duplicates — harmless), while recovering too LATE
 * only delays a retry by a bounded amount. Neither can lose the mark, so the number
 * is chosen to be obviously safe rather than tuned.
 *
 * ⚠️ This is an in-process timer against a DB column, not a Redis TTL — see the invariant above. Nothing in this file is ever handed to `PEXPIRE`.
 */
export const DNC_OUTBOX_STALE_CLAIM_MS = 120_000;

/**
 * How long a station socket may go without a sign of life before it is closed as
 * silent — the `heartbeat_grace_ms` the bootstrap contract advertises.
 *
 * 30s = three missed pings at the advertised 10s cadence, deliberately the same
 * budget the console's own missed-ping detector spends before it declares itself
 * disconnected, so both ends give up at the same moment rather than one of them
 * holding a socket the other has written off.
 *
 * **On the web a sign of life is a client `ping` or a protocol pong** (since
 * {@link WEB_STATION_PROBE_MS}): the console's `ping` is a main-thread timer, and
 * Chrome runs the timers of a tab hidden for 5 minutes about once a minute, so a
 * grace on app pings alone closed every backgrounded console every couple of
 * minutes (the 5 Dec staging run: thousands of 4408s, most back within 2 s, and dials
 * ended under agents who were still there). The browser answers the server's
 * protocol pings off the page's main thread, so they keep coming from a hidden tab
 * and stop exactly when the connection does: 30s is three missed probes. A page whose
 * connection still answers but whose app has stopped pinging is closed by
 * {@link WEB_STATION_APP_SILENCE_MS} instead.
 *
 * **This number was advertised from the day the contract landed and enforced
 * nowhere.** `StationRegistry.lastSeen` was written at attach and on every
 * heartbeat and read by nothing, so a socket whose *client-side* heartbeat had
 * been orphaned stayed attached forever: `isLocallyOwned` kept answering true, so
 * `POST /sessions/:id/available` kept succeeding, while the Redis ownership key
 * that same heartbeat renews had long expired. An orphaned socket had no
 * recovery path at all — nothing closed it, so nothing made the console notice.
 *
 * It lives here rather than beside the sweep because the route serves it to the
 * client and the sweep enforces it, and a contract number with two readers and no
 * single source is a number that drifts.
 *
 * ⚠️ Not to be confused with `OWNERSHIP_TTL_MS` in `station-registry.ts`, which is
 * the same duration for the same reason and is a Redis TTL. that invariant cuts
 * exactly between them: that one is a liveness detector handed to `PEXPIRE`, this
 * one is an in-process timer. Nothing in this file is ever handed to Redis.
 */
export const STATION_HEARTBEAT_GRACE_MS = 30_000;

/**
 * The heartbeat grace of a station attached from the agent MOBILE app (`client=mobile`
 * on the upgrade) — the `heartbeat_grace_ms` a mobile session is served.
 *
 * 10s rather than {@link STATION_HEARTBEAT_GRACE_MS}'s 30s, because on a phone the
 * cost of a late answer is a customer. An `available` agent whose app the OS has
 * suspended still holds a live lease, and under early binding a customer can be
 * bridged to a sleeping phone and recorded as connected, which the abandonment
 * guardrail never sees. The app sends the device-away break the moment it is
 * backgrounded. This grace is the backstop for a SUSPENDED or unreachable phone (its
 * WebSocket stack stops answering); a phone that is alive but whose break did not land
 * keeps answering pongs, so the app itself retries the break and, after 10 s, closes
 * its station socket.
 *
 * Affordable because a mobile station's liveness does not wait on the app's own
 * 10s `ping`: the server sends it an RFC 6455 ping every {@link MOBILE_STATION_PROBE_MS}
 * and any protocol pong (or protocol ping from the client) renews it, so 10s is three
 * missed probes, the same three-misses budget the web grace spends on its own probes
 * ({@link WEB_STATION_PROBE_MS}). The protocol frames are answered by the client's
 * WebSocket stack, not its app code, so they stop exactly when the transport or the
 * process does.
 *
 * In-process, like everything in this file: a phone's Redis ownership key and lease
 * are still renewed only by the app-level `ping` (`OWNERSHIP_TTL_MS`, unchanged); only
 * a web station's pongs renew those ({@link WEB_STATION_PRESENCE_RENEW_MS}).
 */
export const MOBILE_STATION_HEARTBEAT_GRACE_MS = 10_000;

/**
 * How often the server sends a mobile station an RFC 6455 ping. 3s: three probes
 * inside {@link MOBILE_STATION_HEARTBEAT_GRACE_MS}, so one lost or late pong never
 * closes a healthy phone. The mobile app sends its own protocol pings at the same
 * cadence, and those count too.
 *
 * Each probe is a 2-byte control frame and its answer renews an in-memory instant;
 * no probe or pong ever touches Postgres or Redis.
 */
export const MOBILE_STATION_PROBE_MS = 3_000;

/**
 * How often the server sends a WEB (console) station an RFC 6455 ping. 10s: three
 * probes inside {@link STATION_HEARTBEAT_GRACE_MS}, the cadence the console's own
 * `ping` was advertised at, so a visible tab costs the same answers it always did
 * and one lost pong never closes a healthy console.
 *
 * Each pong renews the station's `lastSeen` in memory, and — at most once every
 * {@link WEB_STATION_PRESENCE_RENEW_MS} — the presence the console's `ping` renews:
 * the Redis ownership key and the agent's lease. Without that a minute-throttled
 * tab would keep its socket and lose its 45 s `available` lease between two pings,
 * and a lapsed lease is never restored by a heartbeat.
 */
export const WEB_STATION_PROBE_MS = 10_000;

/**
 * How long a web station's last presence renewal may be before a protocol pong
 * renews it (the ownership key, the agent lease and the left-session check that the
 * console's `ping` runs).
 *
 * 8s, a little under {@link WEB_STATION_PROBE_MS}, so a tab that pings on time (every
 * 10s) is renewed by its pings and only a pong landing late in the interval adds a
 * renewal, while a throttled tab is renewed by every pong: about every 10s, three
 * renewals inside the 30s ownership TTL. A throttle, not a timer: no probe or pong
 * waits on it.
 */
export const WEB_STATION_PRESENCE_RENEW_MS = 8_000;

/**
 * The backstop for a web station whose connection still answers protocol pings but
 * whose page has stopped sending its own `ping`: closed 4408 after this long without
 * one (and the sweep's cadence).
 *
 * 3 minutes: well past the once-a-minute timers of a tab Chrome throttles (so a
 * hidden console is never closed by it), short enough that a page that is truly dead
 * — its script wedged or crashed while the browser keeps the connection — is not
 * held as present for long. The pongs say the connection is alive, not that the
 * console is; this is what bounds the difference.
 *
 * The web only: a phone's liveness is its own grace, renewed by its protocol frames,
 * unchanged ({@link MOBILE_STATION_HEARTBEAT_GRACE_MS}).
 */
export const WEB_STATION_APP_SILENCE_MS = 180_000;

/** How often a station of this client kind is sent a protocol ping. */
export function stationProbeMs(clientKind: 'web' | 'mobile'): number {
  return clientKind === 'mobile' ? MOBILE_STATION_PROBE_MS : WEB_STATION_PROBE_MS;
}

/**
 * How long a station of this client kind may go without an app-level `ping` while its
 * protocol frames keep it alive, or null: no such limit ({@link WEB_STATION_APP_SILENCE_MS}).
 */
export function stationAppSilenceMs(clientKind: 'web' | 'mobile'): number | null {
  return clientKind === 'mobile' ? null : WEB_STATION_APP_SILENCE_MS;
}

/** The heartbeat grace a station of this client kind is held to (and is served). */
export function stationHeartbeatGraceMs(clientKind: 'web' | 'mobile'): number {
  return clientKind === 'mobile' ? MOBILE_STATION_HEARTBEAT_GRACE_MS : STATION_HEARTBEAT_GRACE_MS;
}

/**
 * How often the silent-station sweep runs.
 *
 * A **poll cadence, not the grace.** A silent station is closed between its grace and
 * its grace plus one cadence after its last sign of life: with 5s that is 30–35s on
 * the web (the grace, unchanged) and 10–15s on the mobile app; a web console whose
 * pongs keep coming but whose app pings have stopped, 180–185s after its last ping. It was 10s, matching
 * the web ping cadence; halved when the mobile grace landed, because at 10s a silent
 * phone could keep its lease for up to 20s, twice its grace. The web's grace and
 * close code are unchanged; it can only be closed sooner after blowing it, never
 * before.
 *
 * Cheap enough to run twice as often: the pass is a walk over an in-process map with
 * no I/O (a few microseconds for a full floor), and it is demand-driven and
 * self-dormant — armed on attach, disarmed after two consecutive passes that both
 * closed nothing *and* found no stations at all — so a replica holding no stations
 * ticks nothing.
 *
 * The dormancy condition requires an empty registry, not merely an idle pass, and
 * that is load-bearing: a healthy station can fall silent at any moment and
 * nothing would re-arm the timer, because its attach has already happened.
 */
export const STATION_HEARTBEAT_SWEEP_MS = 5_000;

/** Consecutive fully-idle station sweeps before the timer disarms itself. */
export const STATION_SWEEP_IDLE_PASSES_BEFORE_DORMANT = 2;

/**
 * How often the dialer's live-concurrency snapshot is re-read and republished
 * (pilot finding 4 — see `live-concurrency-metrics.ts`).
 *
 * 15s, and deliberately **four times** the abandonment refresh rather than
 * matching it. Both are poll cadences for a SQL-derived gauge family, but they
 * sample quantities on completely different timescales: a 24h compliance rate
 * barely moves in a minute, while an attempt lives in `dialing`/`ringing` for
 * roughly 5-25s (the pilot's traced call: dial → ringing 1.0s → answered 8.3s).
 * Polling that at 60s does not give a late reading of dials in flight — it
 * aliases them away entirely, so the series an operator checks to see whether the
 * dialer is dialing would read 0 through most of a busy shift. That is the exact
 * failure this metric exists to end, reintroduced as a sampling artefact.
 *
 * It is cheap enough to afford: the read is one grouped aggregate whose predicate
 * matches `uq_agency_attempt_live`'s partial index, so its cost is bounded by
 * live concurrency (tens of rows) and not by the table's history.
 *
 * Paired with `AGENCY_LIVE_ATTEMPTS_TTL_MS` in `src/utils/metrics.ts`, which is
 * six of these — the staleness budget is expressed as a multiple of this number,
 * so raising the cadence must not silently shorten the tolerance for a blip.
 */
export const AGENCY_LIVE_CONCURRENCY_REFRESH_MS = 15_000;

/**
 * Seconds elapsed between two instants (`to` defaults to now), floored at 0: a
 * clock step backwards must not produce a negative duration in a histogram. The
 * dialer's seat-time and latency series are all measured with this.
 */
export function elapsedSeconds(from: Date, to: Date | number = Date.now()): number {
  const end = typeof to === 'number' ? to : to.getTime();
  return Math.max(0, (end - from.getTime()) / 1000);
}
