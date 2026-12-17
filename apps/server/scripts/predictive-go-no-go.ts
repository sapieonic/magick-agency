/**
 * The predictive go/no-go (PD11, docs/predictive.md "Phase 1 results"): what predictive dialling
 * would have given a campaign, from its measured figures, by the seeded simulator in
 * `@magick-agency/domain/predictive/simulator`. Power and predictive are run on the same figures,
 * the same seeds and the same dial draws, so the difference is the dialling mode alone.
 *
 * Not a test and never part of CI: an opt-in measurement. It only reads.
 *
 * Two sources:
 *
 *   # The attempts table (exact, one sample per call). DATABASE_URL as the server's. Read-only and
 *   # bounded: one grouped query lists the campaigns in scope with their dial counts, then each
 *   # campaign is read by its own short statements, so one campaign's rows are in memory at a time
 *   # (at most --max-dials-per-campaign, the most recent) and no snapshot stays open across the run.
 *   # Every statement runs read-only under a statement timeout. The listing still scans the period's
 *   # attempts once, so against production run it with --campaign, or off-peak.
 *   pnpm tsx scripts/predictive-go-no-go.ts --database --days 30                 # every campaign with enough calls
 *   pnpm tsx scripts/predictive-go-no-go.ts --database --campaign <uuid> --days 14
 *
 *   # The dialler's Prometheus histograms (bucketed; `figuresFromHistograms`), saved as JSON in the
 *   # shape of docs/predictive/staging-histograms-2026-12-06.json.
 *   pnpm tsx scripts/predictive-go-no-go.ts --histograms ../../docs/predictive/staging-histograms-2026-12-06.json
 *
 * Options: --agents 10,20,30 (team sizes to simulate; default: the measured size, then 10, 20, 30
 * and 50), --seeds 10, --hours 8 (a simulated calling day, at most 8), --ceiling 2 (most calls per
 * free agent, 1 to 3), --target 2 (target abandoned %), --min-answered 200 (campaigns with fewer
 * answered calls are skipped; 0 skips only those with nothing to draw from), --json <file> (write
 * every result), --answer-wait-ms 0 (how long an answered customer with no free agent may wait for
 * one to free up, 0 to the 3000 ms grace; 0, the default, is the live system: the pick is made at
 * the answer and the no-agent action runs at once when nobody is free, PR17; above 0 is a what-if
 * the live system does not give), --machine-detection-ms 0 (silence synchronous answering-machine
 * detection adds to every answered dial before our answer, 0 to 4000, PR44: the worst case is
 * 4000; it lengthens ringing in both modes, and a person who hangs up in the silence is not
 * modelled). Both are printed with the results. The database read: --days 30, --campaign <uuid> (repeatable),
 * --max-dials-per-campaign 200000 (a campaign with more dials in the period is read from its most
 * recent ones), --statement-timeout-ms 60000 (each statement's limit).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import type { CampaignFigures } from '@magick-agency/domain/predictive/figures';
import { buildCampaignFigures, quantile, type AttemptTiming } from '@magick-agency/domain/predictive/estimates';
import { figuresFromHistograms, type CumulativeHistogram } from '@magick-agency/domain/predictive/histogram-figures';
import { MAX_BRAKE_CEILING, MIN_BRAKE_CEILING } from '@magick-agency/domain/predictive/brake';
import { compare, MAX_SIMULATION_AGENTS, MAX_SIMULATION_SEC, type ModeComparison } from '@magick-agency/domain/predictive/simulator';
import { DEFAULT_ABANDONMENT_GRACE_MS } from '@magick-agency/domain/abandonment-predicate';
import { PACED_ATTEMPT_SQL } from '../src/db/repositories/agency/sql-fragments.js';
import { MACHINE_DETECTION_MAX_SECONDS } from '../src/telephony/types.js';

export interface Options {
  source: 'database' | 'histograms';
  histogramsFile?: string;
  campaigns: string[];
  days: number;
  agents?: number[];
  seeds: number;
  hours: number;
  ceiling: number;
  target: number;
  minAnswered: number;
  maxDialsPerCampaign: number;
  statementTimeoutMs: number;
  /** How long an answered customer with no free agent may wait, ms (0: the live system, PR17). */
  answerWaitMs: number;
  /** Silence answering-machine detection adds before each answer, ms (0: no detection, PR44). */
  machineDetectionMs: number;
  json?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A whole number of at least `min`, or a clear error naming the option. */
function whole(option: string, raw: string, min: number): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < min) throw new Error(`${option} takes a whole number of at least ${min}, got "${raw}"`);
  return n;
}

/** A whole number from `min` to `max`, or a clear error naming the option. */
function wholeWithin(option: string, raw: string, min: number, max: number): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${option} takes a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

/** The command line as options, every value checked. Exported for its test. */
export function parseArgs(argv: readonly string[]): Options {
  const o: Options = {
    source: 'database', campaigns: [], days: 30, seeds: 10, hours: 8, ceiling: 2, target: 2, minAnswered: 200,
    maxDialsPerCampaign: 200_000, statementTimeoutMs: 60_000, answerWaitMs: 0, machineDetectionMs: 0,
  };
  let chosen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const v = (): string => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${a} needs a value`);
      return x;
    };
    if (a === '--database') { o.source = 'database'; chosen = true; }
    else if (a === '--histograms') { o.source = 'histograms'; o.histogramsFile = v(); chosen = true; }
    else if (a === '--campaign') {
      const id = v();
      if (!UUID.test(id)) throw new Error(`--campaign takes a campaign id (a UUID), got "${id}"`);
      o.campaigns.push(id);
    }
    else if (a === '--days') o.days = whole(a, v(), 1);
    else if (a === '--agents') o.agents = v().split(',').map(Number);
    else if (a === '--seeds') o.seeds = whole(a, v(), 1);
    else if (a === '--hours') o.hours = Number(v());
    else if (a === '--ceiling') o.ceiling = Number(v());
    else if (a === '--target') o.target = Number(v());
    // 0 is allowed: no answered-count floor, only "something to draw from" (the simulator's own need).
    else if (a === '--min-answered') o.minAnswered = whole(a, v(), 0);
    else if (a === '--max-dials-per-campaign') o.maxDialsPerCampaign = whole(a, v(), 1);
    else if (a === '--statement-timeout-ms') o.statementTimeoutMs = whole(a, v(), 1);
    // The wait is at most the grace: a customer not joined within it is abandoned (AG1).
    else if (a === '--answer-wait-ms') o.answerWaitMs = wholeWithin(a, v(), 0, DEFAULT_ABANDONMENT_GRACE_MS);
    else if (a === '--machine-detection-ms') o.machineDetectionMs = wholeWithin(a, v(), 0, MACHINE_DETECTION_MAX_SECONDS * 1000);
    else if (a === '--json') o.json = v();
    else throw new Error(`unknown option ${a}`);
  }
  if (!chosen) throw new Error('say where the figures come from: --database or --histograms <file>');
  if (o.agents?.some((n) => !(Number.isInteger(n) && n >= 1 && n <= MAX_SIMULATION_AGENTS))) {
    throw new Error(`--agents takes whole numbers from 1 to ${MAX_SIMULATION_AGENTS} (the simulator's limit)`);
  }
  if (!(o.hours > 0 && o.hours * 3600 <= MAX_SIMULATION_SEC)) throw new Error(`--hours must be above 0 and at most ${MAX_SIMULATION_SEC / 3600}`);
  if (!(o.ceiling >= MIN_BRAKE_CEILING && o.ceiling <= MAX_BRAKE_CEILING)) {
    throw new Error(`--ceiling takes a number from ${MIN_BRAKE_CEILING} to ${MAX_BRAKE_CEILING}`);
  }
  if (!(o.target >= 0 && Number.isFinite(o.target))) throw new Error('--target takes a number of at least 0 (abandoned %)');
  return o;
}

/** One campaign (or tenant) to simulate. */
export interface Subject {
  label: string;
  figures: CampaignFigures;
  /** The team size measured for it. */
  measuredAgents: number;
}

// ─── The attempts table ──────────────────────────────────────────────────────

/**
 * Every dial of the period (the soft phone's are not in this table), as `AttemptTiming` rows, each
 * marked `paced` unless it is an agent's own dial (`agent_manual`) or a wrap-up redial (the domain
 * keeps those out of the dial figures and in the handle samples, as the live estimates do), for the domain's `buildCampaignFigures`, the one definition of a
 * campaign's figures (the live estimates read the same columns): talk is the agent's leg
 * (`ended_at − bridged_at`), wrap-up the time it took (`wrapup_ended_at − wrapup_started_at`, only
 * for the resolutions that measure it), never `talk_seconds` or `wrapup_seconds` (the latter is the
 * wrap-up the campaign allowed, not the time taken).
 */
export const ATTEMPTS_SQL = `
  SELECT a.campaign_id,
         (EXTRACT(EPOCH FROM a.dialed_at) * 1000)::float8         AS dialed,
         (EXTRACT(EPOCH FROM a.answered_at) * 1000)::float8       AS answered,
         (EXTRACT(EPOCH FROM a.bridged_at) * 1000)::float8        AS bridged,
         (EXTRACT(EPOCH FROM a.ended_at) * 1000)::float8          AS ended,
         a.outcome,
         (EXTRACT(EPOCH FROM a.wrapup_started_at) * 1000)::float8 AS wrapup_started,
         (EXTRACT(EPOCH FROM a.wrapup_ended_at) * 1000)::float8   AS wrapup_ended,
         a.wrapup_resolution,
         ${PACED_ATTEMPT_SQL} AS paced,
         s.agent_user_id::text                                    AS agent
    FROM agency_call_attempts a
    LEFT JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id
   WHERE a.dialed_at > now() - ($1 || ' days')::interval
     AND ($2::uuid[] IS NULL OR a.campaign_id = ANY($2::uuid[]))`;

/**
 * One campaign's read: {@link ATTEMPTS_SQL} from `$3` on (null: the whole period), `$3` being the
 * cut-off {@link CUTOFF_SQL} gives for a campaign over `--max-dials-per-campaign`. No ORDER BY, as
 * {@link ATTEMPTS_SQL}: the rows come in the order the scan gives them, the order the single read
 * of every campaign gave, so the same table gives the same samples and the same results (the
 * simulator draws a sample by its position, so an ORDER BY would change every result).
 */
const CAMPAIGN_ATTEMPTS_SQL = `${ATTEMPTS_SQL}
     AND ($3::timestamptz IS NULL OR a.dialed_at >= $3::timestamptz)`;

/**
 * The campaigns in scope, biggest first, each with its dials in the period and an upper bound on
 * its answered paced dials (the figures count only resolved ones), so a campaign under
 * `--min-answered` is skipped without reading its rows. Grouped: the result is a row per campaign.
 */
const CAMPAIGNS_SQL = `
  SELECT a.campaign_id::text AS id, c.name, COUNT(*)::int AS dials,
         (COUNT(*) FILTER (WHERE ${PACED_ATTEMPT_SQL} AND a.answered_at IS NOT NULL))::int AS answered
    FROM agency_call_attempts a
    LEFT JOIN agency_campaigns c ON c.id = a.campaign_id
   WHERE a.dialed_at > now() - ($1 || ' days')::interval
     AND ($2::uuid[] IS NULL OR a.campaign_id = ANY($2::uuid[]))
   GROUP BY a.campaign_id, c.name
   ORDER BY dials DESC, a.campaign_id`;

/**
 * The dial time of a campaign's `$3`-th most recent dial in the period: its read starts there.
 * As text, so the microseconds survive the round trip (a JS Date keeps milliseconds). Dials that
 * share that instant are all read, so the cap can be passed by a few.
 */
const CUTOFF_SQL = `
  SELECT a.dialed_at::text AS since
    FROM agency_call_attempts a
   WHERE a.campaign_id = $1::uuid
     AND a.dialed_at > now() - ($2 || ' days')::interval
   ORDER BY a.dialed_at DESC
  OFFSET $3::int - 1 LIMIT 1`;

/**
 * The team size: per hour with any dial, the agents (by user, not session: an agent who logs in
 * again in the hour is one agent) who had a paced call reserved for them; the median of those
 * hours. An agent logged in but never reserved in an hour is not counted, so on a slow list this
 * reads low: read it with the grid of team sizes. Over the same dials as the campaign's read (`$3`).
 */
const AGENTS_SQL = `
  SELECT campaign_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY agents)::float8 AS agents
    FROM (SELECT a.campaign_id, date_trunc('hour', a.dialed_at) AS hour, COUNT(DISTINCT s.agent_user_id) AS agents
            FROM agency_call_attempts a
            JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id
           WHERE ${PACED_ATTEMPT_SQL}
             AND a.dialed_at > now() - ($1 || ' days')::interval
             AND a.campaign_id = ANY($2::uuid[])
             AND ($3::timestamptz IS NULL OR a.dialed_at >= $3::timestamptz)
           GROUP BY 1, 2) h
   GROUP BY campaign_id`;

/** One row of {@link ATTEMPTS_SQL}. */
export interface AttemptRow {
  campaign_id: string;
  dialed: number | null;
  answered: number | null;
  bridged: number | null;
  ended: number | null;
  outcome: string | null;
  wrapup_started: number | null;
  wrapup_ended: number | null;
  wrapup_resolution: string | null;
  paced: boolean;
  agent: string | null;
}

/** A row as the domain reads it. Exported for its test. */
export function timingOf(r: AttemptRow): AttemptTiming {
  return {
    dialedAtMs: r.dialed, answeredAtMs: r.answered, bridgedAtMs: r.bridged, endedAtMs: r.ended,
    outcome: r.outcome, wrapupStartedAtMs: r.wrapup_started, wrapupEndedAtMs: r.wrapup_ended,
    wrapupResolution: r.wrapup_resolution, agent: r.agent, paced: r.paced,
  };
}

/** A campaign in scope, from {@link CAMPAIGNS_SQL}. */
interface CampaignInScope {
  id: string;
  name: string | null;
  dials: number;
  answered: number;
}

/** Postgres's code for a statement cancelled by `statement_timeout`. */
const QUERY_CANCELED = '57014';

async function fromDatabase(o: Options): Promise<Subject[]> {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL is not set');
  const client = new pg.Client({ connectionString: url, application_name: 'predictive-go-no-go' });
  await client.connect();
  try {
    // Every statement read-only and timed out, each its own transaction, so no snapshot is held
    // from one campaign to the next.
    await client.query(
      "SELECT set_config('default_transaction_read_only', 'on', false), set_config('statement_timeout', $1, false)",
      [String(o.statementTimeoutMs)],
    );
    const days = String(o.days);
    const { rows: campaigns } = await client.query<CampaignInScope>(CAMPAIGNS_SQL, [days, o.campaigns.length > 0 ? o.campaigns : null]);
    const out: Subject[] = [];
    for (const c of campaigns) {
      const name = c.name ?? c.id;
      if (c.answered < o.minAnswered) {
        console.log(`skipped ${name}: at most ${c.answered} answered, fewer than ${o.minAnswered} (not read)`);
        continue;
      }
      let since: string | null = null;
      if (c.dials > o.maxDialsPerCampaign) {
        const { rows: cut } = await client.query<{ since: string }>(CUTOFF_SQL, [c.id, days, o.maxDialsPerCampaign]);
        since = cut[0]?.since ?? null;
        console.log(`${name}: ${c.dials} dials in the period, reading the latest ${o.maxDialsPerCampaign} (from ${since}; --max-dials-per-campaign)`);
      }
      const { rows } = await client.query<AttemptRow>(CAMPAIGN_ATTEMPTS_SQL, [days, [c.id], since]);
      const { rows: team } = await client.query<{ agents: number }>(AGENTS_SQL, [days, [c.id], since]);
      // The team for the simulation is the hourly median, not the period's distinct agents.
      const agents = Math.max(1, Math.round(team[0]?.agents ?? 1));
      const figures = { ...buildCampaignFigures(rows.map(timingOf)), agents };
      if (figures.timeToAnswerSec.length < o.minAnswered || figures.connected.length === 0 || figures.noAnswerSec.length === 0) {
        console.log(`skipped ${name}: ${figures.timeToAnswerSec.length} answered, ${figures.connected.length} handled (fewer than ${o.minAnswered} answered, or nothing to draw from)`);
        continue;
      }
      out.push({ label: `${c.name ?? '?'} (${c.id})`, figures, measuredAgents: agents });
    }
    return out;
  } catch (err) {
    if ((err as { code?: unknown }).code === QUERY_CANCELED) {
      throw new Error(`a read took longer than --statement-timeout-ms ${o.statementTimeoutMs} and was cancelled: `
        + 'narrow it with --campaign or fewer --days, or raise the timeout off-peak');
    }
    throw err;
  } finally {
    await client.end();
  }
}

// ─── Saved histograms ────────────────────────────────────────────────────────

interface HistogramTenant {
  /** Cumulative counts per outcome, each as long as `le`. An outcome the tenant never had may be left out. */
  attempt_hold: { le: (number | '+Inf')[] } & Partial<Record<string, number[]>>;
  other_outcomes?: Record<string, number>;
  answer_latency: CumulativeHistogram;
  wrapup: CumulativeHistogram;
  live_attempts: { median_when_active: number };
}

export interface HistogramFile {
  tenants: Record<string, HistogramTenant>;
}

/** The outcomes of a dial that was not answered, as the hold histogram labels them. */
const UNANSWERED = ['no_answer', 'busy', 'unreachable', 'failed'] as const;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumbers = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => typeof n === 'number' && Number.isFinite(n));

/** The file's shape, checked before any figure is built, so a bad file fails naming what is wrong. */
function checkHistogramFile(file: unknown): asserts file is HistogramFile {
  if (!isObject(file) || !isObject(file['tenants']) || Object.keys(file['tenants']).length === 0) {
    throw new Error('histograms file: expected { "tenants": { "<name>": {...} } } with at least one tenant');
  }
  for (const [name, t] of Object.entries(file['tenants'])) {
    const at = `histograms file, tenant ${name}`;
    if (!isObject(t)) throw new Error(`${at}: not an object`);
    const hold = t['attempt_hold'];
    if (!isObject(hold) || !Array.isArray(hold['le']) || hold['le'].length === 0) {
      throw new Error(`${at}: attempt_hold.le must be a non-empty list of bucket bounds`);
    }
    const buckets = hold['le'].length;
    for (const [outcome, count] of Object.entries(hold)) {
      if (outcome !== 'le' && !(isNumbers(count) && count.length === buckets)) {
        throw new Error(`${at}: attempt_hold.${outcome} must be ${buckets} cumulative counts, one per bound in le`);
      }
    }
    for (const key of ['answer_latency', 'wrapup'] as const) {
      const h = t[key];
      if (!isObject(h) || !Array.isArray(h['le']) || !isNumbers(h['count'])) throw new Error(`${at}: ${key} must be { le, count }`);
    }
    if (t['other_outcomes'] !== undefined && !(isObject(t['other_outcomes']) && isNumbers(Object.values(t['other_outcomes'])))) {
      throw new Error(`${at}: other_outcomes must map outcomes to counts`);
    }
    const live = t['live_attempts'];
    if (!isObject(live) || typeof live['median_when_active'] !== 'number' || !Number.isFinite(live['median_when_active'])) {
      throw new Error(`${at}: live_attempts.median_when_active must be a number`);
    }
  }
}

/**
 * Each tenant of a saved histograms file as a subject. An outcome missing from `attempt_hold` is
 * an empty histogram, in the dial count and in the samples alike; a tenant left with nothing to
 * draw from (no connected call, or no unanswered dial) is skipped, as the database read skips a
 * campaign. Exported for its test.
 */
export function subjectsFromHistograms(file: unknown): { subjects: Subject[]; skipped: string[] } {
  checkHistogramFile(file);
  const subjects: Subject[] = [];
  const skipped: string[] = [];
  for (const [name, t] of Object.entries(file.tenants)) {
    const none = t.attempt_hold.le.map(() => 0);
    const hold = (outcome: string): CumulativeHistogram => ({ le: t.attempt_hold.le, count: t.attempt_hold[outcome] ?? none });
    const last = (c: readonly number[]): number => c[c.length - 1] ?? 0;
    const dials = ['connected', ...UNANSWERED].reduce((s, k) => s + last(t.attempt_hold[k] ?? none), 0)
      + Object.values(t.other_outcomes ?? {}).reduce((s, n) => s + n, 0);
    // Under power every live attempt holds its agent, so the median of live attempts while the
    // tenant dialled is a floor on its team (agents in wrap-up or idle are not counted).
    const agents = Math.max(1, Math.round(t.live_attempts.median_when_active));
    let figures: CampaignFigures;
    try {
      figures = figuresFromHistograms({
        connectedHold: hold('connected'),
        unansweredHold: UNANSWERED.map(hold),
        answerLatency: t.answer_latency,
        wrapup: t.wrapup,
        dials,
        agents,
        periodSec: 30 * 86_400,
      });
    } catch (err) {
      throw new Error(`histograms file, tenant ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (figures.connected.length === 0 || figures.noAnswerSec.length === 0) {
      skipped.push(`skipped tenant ${name}: ${figures.connected.length} connected, ${figures.noAnswerSec.length} unanswered (nothing to draw from)`);
      continue;
    }
    subjects.push({ label: `tenant ${name}`, figures, measuredAgents: agents });
  }
  return { subjects, skipped };
}

function fromHistograms(o: Options): Subject[] {
  const { subjects, skipped } = subjectsFromHistograms(JSON.parse(readFileSync(o.histogramsFile!, 'utf8')));
  for (const line of skipped) console.log(line);
  return subjects;
}

// ─── The runs ────────────────────────────────────────────────────────────────

/**
 * The figures as they would be with synchronous answering-machine detection (PR44): the carrier
 * holds its answer until the verdict, so every answered dial answers `detectionMs` later (the
 * person hears that much silence). Unanswered dials and handle times are unchanged; machines are
 * still answers (the figures cannot tell them apart). Exported for its test.
 */
export function withMachineDetection(figures: CampaignFigures, detectionMs: number): CampaignFigures {
  if (detectionMs <= 0) return figures;
  return { ...figures, timeToAnswerSec: figures.timeToAnswerSec.map((s) => s + detectionMs / 1000) };
}

/** What was simulated, in words, printed above the results. Exported for its test. */
export function simulatedLine(o: Options): string {
  const wait = o.answerWaitMs === 0
    ? 'answer wait 0 ms (the live system: the pick at the answer, the no-agent action at once when nobody is free, PR17)'
    : `answer wait ${o.answerWaitMs} ms (a what-if: the live system does not let a customer wait, PR17)`;
  const detection = o.machineDetectionMs === 0
    ? 'no answering-machine detection'
    : `answering-machine detection: ${o.machineDetectionMs} ms of silence before every answer (PR44)`;
  return `Simulated: ${wait}; ${detection}; ceiling ${o.ceiling}, target ${o.target}%, ${o.hours} h a day, ${o.seeds} seeds`;
}

interface GridRow {
  subject: string;
  agents: number;
  seeds: number;
  powerTalkShare: number;
  predictiveTalkShare: number;
  talkGainPct: number;
  /** Pooled over the seeds: abandoned ÷ answered of every predictive run. */
  abandonedPct: number;
  /** The worst single run. */
  worstRunAbandonedPct: number;
  meanRatio: number;
  /** Runs (of either mode) that hit the simulator's event cap and stopped early. */
  truncatedRuns: number;
}

const pct = (n: number): number => Math.round(n * 1000) / 10;

function summarise(subject: string, agents: number, runs: readonly ModeComparison[]): GridRow {
  const sum = (f: (r: ModeComparison) => number): number => runs.reduce((s, r) => s + f(r), 0);
  // The gain from talk SHARES (talk ÷ agent-seconds actually run), so a run that stopped early at
  // the event cap is compared on the time it did run, not read as less talk.
  const powerShare = sum((r) => r.power.talkShare);
  const predShare = sum((r) => r.predictive.talkShare);
  const answered = sum((r) => r.predictive.answered);
  return {
    subject,
    agents,
    seeds: runs.length,
    powerTalkShare: Math.round((powerShare / runs.length) * 1000) / 1000,
    predictiveTalkShare: Math.round((predShare / runs.length) * 1000) / 1000,
    talkGainPct: powerShare > 0 ? pct(predShare / powerShare - 1) : 0,
    abandonedPct: answered > 0 ? pct(sum((r) => r.predictive.abandoned) / answered) : 0,
    worstRunAbandonedPct: pct(Math.max(...runs.map((r) => r.predictive.abandonedRate))),
    meanRatio: Math.round((sum((r) => r.predictive.ratio.mean) / runs.length) * 100) / 100,
    truncatedRuns: runs.filter((r) => r.power.truncated || r.predictive.truncated).length,
  };
}

function describe(s: Subject): string {
  const f = s.figures;
  const med = (xs: readonly number[]): number => quantile(xs, 0.5) ?? 0;
  const meanOf = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  return `${s.label}: ${f.dials} dials, ${pct(f.answerProbability)}% answered, time to answer median ${med(f.timeToAnswerSec).toFixed(1)} s, `
    + `unanswered dial median ${med(f.noAnswerSec).toFixed(1)} s, ${f.connected.length} connected, talk mean ${meanOf(f.connected.map((c) => c.talkSec)).toFixed(1)} s, `
    + `wrap-up mean ${meanOf(f.connected.map((c) => c.wrapupSec)).toFixed(1)} s, measured team ${s.measuredAgents}`;
}

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2));
  const subjects = o.source === 'database' ? await fromDatabase(o) : fromHistograms(o);
  const rows: GridRow[] = [];
  console.log(simulatedLine(o));
  for (const s of subjects) {
    console.log(describe(s));
    const figures = withMachineDetection(s.figures, o.machineDetectionMs);
    const grid = o.agents ?? [...new Set([Math.min(s.measuredAgents, MAX_SIMULATION_AGENTS), 10, 20, 30, 50])]
      .sort((a, b) => a - b);
    for (const agents of grid) {
      const runs: ModeComparison[] = [];
      for (let seed = 1; seed <= o.seeds; seed += 1) {
        runs.push(compare(figures, {
          agents,
          durationSec: o.hours * 3600,
          answerWaitMs: o.answerWaitMs,
          brake: { ceiling: o.ceiling, targetAbandonedPct: o.target },
        }, seed));
      }
      rows.push(summarise(s.label, agents, runs));
    }
  }
  console.table(rows.map((r) => ({
    subject: r.subject, agents: r.agents, 'talk gain %': r.talkGainPct, 'abandoned % (pooled)': r.abandonedPct,
    'worst run %': r.worstRunAbandonedPct, 'power talk share': r.powerTalkShare,
    'predictive talk share': r.predictiveTalkShare, 'mean ratio': r.meanRatio, 'truncated runs': r.truncatedRuns,
  })));
  if (rows.some((r) => r.truncatedRuns > 0)) {
    console.warn('Some runs hit the event cap and stopped early: read those rows with care (fewer hours or seeds).');
  }
  if (o.json) writeFileSync(o.json, JSON.stringify({ options: o, simulated: simulatedLine(o), subjects: subjects.map(describe), rows }, null, 2));
}

// Run only as a script, so the tests can import its helpers.
if (process.argv[1]?.endsWith('predictive-go-no-go.ts')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
