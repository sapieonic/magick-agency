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
 *   # The attempts table (exact, one sample per call). DATABASE_URL as the server's; the reads run
 *   # in one READ ONLY transaction, so it is safe against staging or production.
 *   pnpm tsx scripts/predictive-go-no-go.ts --database --days 30                 # every campaign with enough calls
 *   pnpm tsx scripts/predictive-go-no-go.ts --database --campaign <uuid> --days 14
 *
 *   # The dialler's Prometheus histograms (bucketed; `figuresFromHistograms`), saved as JSON in the
 *   # shape of docs/predictive/staging-histograms-2026-12-06.json.
 *   pnpm tsx scripts/predictive-go-no-go.ts --histograms ../../docs/predictive/staging-histograms-2026-12-06.json
 *
 * Options: --agents 10,20,30 (team sizes to simulate; default: the measured size, then 10, 20, 30
 * and 50), --seeds 10, --hours 8 (a simulated calling day, at most 8), --ceiling 2 (most calls per
 * free agent), --target 2 (target abandoned %), --min-answered 200 (campaigns with fewer answered
 * calls are skipped), --json <file> (write every result).
 */
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import type { CampaignFigures, ConnectedCall } from '@magick-agency/domain/predictive/figures';
import { figuresFromHistograms, type CumulativeHistogram } from '@magick-agency/domain/predictive/histogram-figures';
import { compare, MAX_SIMULATION_SEC, type ModeComparison } from '@magick-agency/domain/predictive/simulator';

interface Options {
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
  json?: string;
}

function parseArgs(argv: readonly string[]): Options {
  const o: Options = { source: 'database', campaigns: [], days: 30, seeds: 10, hours: 8, ceiling: 2, target: 2, minAnswered: 200 };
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
    else if (a === '--campaign') o.campaigns.push(v());
    else if (a === '--days') o.days = Number(v());
    else if (a === '--agents') o.agents = v().split(',').map(Number);
    else if (a === '--seeds') o.seeds = Number(v());
    else if (a === '--hours') o.hours = Number(v());
    else if (a === '--ceiling') o.ceiling = Number(v());
    else if (a === '--target') o.target = Number(v());
    else if (a === '--min-answered') o.minAnswered = Number(v());
    else if (a === '--json') o.json = v();
    else throw new Error(`unknown option ${a}`);
  }
  if (!chosen) throw new Error('say where the figures come from: --database or --histograms <file>');
  if (!(o.hours > 0 && o.hours * 3600 <= MAX_SIMULATION_SEC)) throw new Error(`--hours must be above 0 and at most ${MAX_SIMULATION_SEC / 3600}`);
  return o;
}

/** One campaign (or tenant) to simulate. */
interface Subject {
  label: string;
  figures: CampaignFigures;
  /** The team size measured for it, if any. */
  measuredAgents: number | null;
}

// ─── The attempts table ──────────────────────────────────────────────────────

/**
 * Pacing dials only (not the soft phone's, not an agent's own manual dial: `agent_manual`), that
 * were placed and have ended. Seconds as numbers; `talk_seconds` and `wrapup_seconds` as written.
 */
const ATTEMPTS_SQL = `
  SELECT a.campaign_id,
         EXTRACT(EPOCH FROM (a.answered_at - a.dialed_at))::float8 AS to_answer,
         EXTRACT(EPOCH FROM (a.ended_at - a.dialed_at))::float8    AS to_end,
         (a.bridged_at IS NOT NULL)                                AS bridged,
         a.talk_seconds, a.wrapup_seconds
    FROM agency_call_attempts a
   WHERE a.state = 'ended'
     AND a.dialed_at IS NOT NULL
     AND a.ended_at IS NOT NULL
     AND a.agent_manual = false
     AND a.dialed_at > now() - ($1 || ' days')::interval
     AND ($2::uuid[] IS NULL OR a.campaign_id = ANY($2::uuid[]))`;

/**
 * The team size: per hour with any dial, the agents who had a call reserved for them; the median
 * of those hours. An agent logged in but never reserved in an hour is not counted, so on a slow
 * list this reads low, which makes predictive look better than it is: read it with the grid.
 */
const AGENTS_SQL = `
  SELECT campaign_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY agents)::float8 AS agents
    FROM (SELECT a.campaign_id, date_trunc('hour', a.dialed_at) AS hour, COUNT(DISTINCT a.reserved_agent_id) AS agents
            FROM agency_call_attempts a
           WHERE a.dialed_at IS NOT NULL
             AND a.reserved_agent_id IS NOT NULL
             AND a.agent_manual = false
             AND a.dialed_at > now() - ($1 || ' days')::interval
             AND ($2::uuid[] IS NULL OR a.campaign_id = ANY($2::uuid[]))
           GROUP BY 1, 2) h
   GROUP BY campaign_id`;

interface AttemptRow {
  campaign_id: string;
  to_answer: number | null;
  to_end: number | null;
  bridged: boolean;
  talk_seconds: number | null;
  wrapup_seconds: number | null;
}

/** {@link CampaignFigures} from one campaign's ended pacing dials. Exported for its test. */
export function figuresFromAttemptRows(rows: readonly AttemptRow[], agents: number, periodSec: number): CampaignFigures {
  const timeToAnswerSec: number[] = [];
  const noAnswerSec: number[] = [];
  const connected: ConnectedCall[] = [];
  for (const r of rows) {
    if (r.to_answer !== null) {
      timeToAnswerSec.push(Math.max(0, r.to_answer));
      // Talk is written at the end of a bridged call; wrap-up when it closes (null: none measured).
      if (r.bridged && r.talk_seconds !== null) {
        connected.push({ talkSec: Math.max(0, r.talk_seconds), wrapupSec: Math.max(0, r.wrapup_seconds ?? 0) });
      }
    } else if (r.to_end !== null) {
      noAnswerSec.push(Math.max(0, r.to_end));
    }
  }
  return {
    dials: rows.length,
    answerProbability: rows.length > 0 ? timeToAnswerSec.length / rows.length : 0,
    timeToAnswerSec,
    noAnswerSec,
    connected,
    agents,
    periodSec,
    talkSec: connected.reduce((s, c) => s + c.talkSec, 0),
  };
}

async function fromDatabase(o: Options): Promise<Subject[]> {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL is not set');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const ids = o.campaigns.length > 0 ? o.campaigns : null;
    const { rows } = await client.query<AttemptRow>(ATTEMPTS_SQL, [String(o.days), ids]);
    const { rows: teams } = await client.query<{ campaign_id: string; agents: number }>(AGENTS_SQL, [String(o.days), ids]);
    const { rows: names } = await client.query<{ id: string; name: string }>(
      'SELECT id, name FROM agency_campaigns WHERE id = ANY($1::uuid[])', [[...new Set(rows.map((r) => r.campaign_id))]]);
    await client.query('COMMIT');
    const teamOf = new Map(teams.map((t) => [t.campaign_id, t.agents]));
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    const byCampaign = new Map<string, AttemptRow[]>();
    for (const r of rows) byCampaign.set(r.campaign_id, [...(byCampaign.get(r.campaign_id) ?? []), r]);
    const out: Subject[] = [];
    for (const [id, list] of byCampaign) {
      const agents = Math.max(1, Math.round(teamOf.get(id) ?? 1));
      const figures = figuresFromAttemptRows(list, agents, o.days * 86_400);
      if (figures.timeToAnswerSec.length < o.minAnswered || figures.connected.length === 0 || figures.noAnswerSec.length === 0) {
        console.log(`skipped ${nameOf.get(id) ?? id}: ${figures.timeToAnswerSec.length} answered (fewer than ${o.minAnswered}, or nothing to draw from)`);
        continue;
      }
      out.push({ label: `${nameOf.get(id) ?? '?'} (${id})`, figures, measuredAgents: agents });
    }
    return out;
  } finally {
    await client.end();
  }
}

// ─── Saved histograms ────────────────────────────────────────────────────────

interface HistogramFile {
  tenants: Record<string, {
    attempt_hold: { le: (number | '+Inf')[] } & Record<string, number[]>;
    other_outcomes: Record<string, number>;
    answer_latency: { le: (number | '+Inf')[]; count: number[] };
    wrapup: { le: (number | '+Inf')[]; count: number[] };
    live_attempts: { median_when_active: number };
  }>;
}

async function fromHistograms(o: Options): Promise<Subject[]> {
  const { readFileSync } = await import('node:fs');
  const file = JSON.parse(readFileSync(o.histogramsFile!, 'utf8')) as HistogramFile;
  return Object.entries(file.tenants).map(([name, t]) => {
    const hold = (outcome: string): CumulativeHistogram => ({ le: t.attempt_hold.le, count: t.attempt_hold[outcome]! });
    const last = (c: readonly number[]): number => c[c.length - 1] ?? 0;
    const dials = ['connected', 'no_answer', 'busy', 'failed'].reduce((s, k) => s + last(t.attempt_hold[k] ?? []), 0)
      + Object.values(t.other_outcomes).reduce((s, n) => s + n, 0);
    // Under power every live attempt holds its agent, so the median of live attempts while the
    // tenant dialled is a floor on its team (agents in wrap-up or idle are not counted).
    const agents = Math.max(1, Math.round(t.live_attempts.median_when_active));
    const figures = figuresFromHistograms({
      connectedHold: hold('connected'),
      unansweredHold: ['no_answer', 'busy', 'failed'].map(hold),
      answerLatency: t.answer_latency,
      wrapup: t.wrapup,
      dials,
      agents,
      periodSec: 30 * 86_400,
    });
    return { label: `tenant ${name}`, figures, measuredAgents: agents };
  });
}

// ─── The runs ────────────────────────────────────────────────────────────────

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
}

const pct = (n: number): number => Math.round(n * 1000) / 10;

function summarise(subject: string, agents: number, runs: readonly ModeComparison[]): GridRow {
  const sum = (f: (r: ModeComparison) => number): number => runs.reduce((s, r) => s + f(r), 0);
  const powerTalk = sum((r) => r.power.talkSec);
  const predTalk = sum((r) => r.predictive.talkSec);
  const answered = sum((r) => r.predictive.answered);
  return {
    subject,
    agents,
    seeds: runs.length,
    powerTalkShare: Math.round((sum((r) => r.power.talkShare) / runs.length) * 1000) / 1000,
    predictiveTalkShare: Math.round((sum((r) => r.predictive.talkShare) / runs.length) * 1000) / 1000,
    talkGainPct: powerTalk > 0 ? pct(predTalk / powerTalk - 1) : 0,
    abandonedPct: answered > 0 ? pct(sum((r) => r.predictive.abandoned) / answered) : 0,
    worstRunAbandonedPct: pct(Math.max(...runs.map((r) => r.predictive.abandonedRate))),
    meanRatio: Math.round((sum((r) => r.predictive.ratio.mean) / runs.length) * 100) / 100,
  };
}

function describe(s: Subject): string {
  const f = s.figures;
  const med = (xs: readonly number[]): number => {
    const a = [...xs].sort((x, y) => x - y);
    return a.length === 0 ? 0 : a[Math.floor(a.length / 2)]!;
  };
  const meanOf = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  return `${s.label}: ${f.dials} dials, ${pct(f.answerProbability)}% answered, time to answer median ${med(f.timeToAnswerSec).toFixed(1)} s, `
    + `unanswered dial median ${med(f.noAnswerSec).toFixed(1)} s, ${f.connected.length} connected, talk mean ${meanOf(f.connected.map((c) => c.talkSec)).toFixed(1)} s, `
    + `wrap-up mean ${meanOf(f.connected.map((c) => c.wrapupSec)).toFixed(1)} s, measured team ${s.measuredAgents ?? '?'}`;
}

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2));
  const subjects = o.source === 'database' ? await fromDatabase(o) : await fromHistograms(o);
  const rows: GridRow[] = [];
  for (const s of subjects) {
    console.log(describe(s));
    const grid = o.agents ?? [...new Set([s.measuredAgents ?? 10, 10, 20, 30, 50])].sort((a, b) => a - b);
    for (const agents of grid) {
      const runs: ModeComparison[] = [];
      for (let seed = 1; seed <= o.seeds; seed += 1) {
        runs.push(compare(s.figures, {
          agents,
          durationSec: o.hours * 3600,
          brake: { ceiling: o.ceiling, targetAbandonedPct: o.target },
        }, seed));
      }
      rows.push(summarise(s.label, agents, runs));
    }
  }
  console.table(rows.map((r) => ({
    subject: r.subject, agents: r.agents, 'talk gain %': r.talkGainPct, 'abandoned % (pooled)': r.abandonedPct,
    'worst run %': r.worstRunAbandonedPct, 'power talk share': r.powerTalkShare,
    'predictive talk share': r.predictiveTalkShare, 'mean ratio': r.meanRatio,
  })));
  if (o.json) writeFileSync(o.json, JSON.stringify({ options: o, subjects: subjects.map(describe), rows }, null, 2));
}

// Run only as a script, so the test can import the builder.
if (process.argv[1]?.endsWith('predictive-go-no-go.ts')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
