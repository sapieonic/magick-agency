import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/**
 * ─── The 42804 that made `POST /api/v1/agency-campaigns` fail outright ───────
 *
 * Shipped once in a release:
 *
 *   err_code=42804
 *   column "calling_window_start" is of type time without time zone
 *   but expression is of type text
 *
 * A bare `$n` in an `INSERT ... VALUES` takes its type from the target column.
 * A `$n` inside `COALESCE(...)` does not: COALESCE resolves its result type from
 * its own arguments, so an untyped placeholder beside an untyped quoted literal
 * resolves to `text` — and Postgres then refuses to assign `text` to any column
 * it has no assignment cast to. `TIME`, `SMALLINT[]`, `UUID`, and every enum are
 * such columns; `VARCHAR`/`TEXT` are not, which is why most of the
 * parameters in that INSERT were fine and three were not.
 *
 * ── Why this is a SOURCE-level test ───────────────────────────────────────────
 * The behaviour only appears against real Postgres, and is asserted at the
 * integration tier (`test/integration/agency/agency-campaign-create.test.ts`).
 * But the two blind spots that let this reach production were (a) the unit tier
 * mocks the pool, so the SQL string is never executed, and (b) nothing at any
 * tier had ever called `AgencyCampaignRepository.create()` against a database.
 * (b) is now closed. This file closes (a) — and it is the only half that reds in
 * a `npm test` run with no Docker, which is the run most people do.
 *
 * Reading the SQL and the migrations from a unit test follows the precedent set
 * by `roster-row-identity.test.ts`.
 *
 * ── It is a RULE, not three string matches ────────────────────────────────────
 * The assertion below is derived from the baseline migration's declared column types
 * rather than hard-coded, so a new `TIME`/array/`UUID`/enum column added to this
 * INSERT with the same `COALESCE($n,'literal')` shape reds here immediately.
 * Three explicit assertions ride alongside it as a backstop, so a parser that
 * silently stops finding anything cannot pass this file vacuously.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
// The column types are read off the squashed BASELINE's CREATE TABLE, plus the
// `ALTER TABLE agency_campaigns ADD COLUMN` of every later migration's up half
// (0008 adds `allow_wrapup_redial`, 0009 the seven assignment settings); the INSERT has
// 28 columns.
const MIGRATIONS = resolve(__dirname, '../../../../../packages/db/migrations');
const BASELINE = resolve(MIGRATIONS, '0001_baseline.sql');
// The repository is a folder behind the `agency.repository.ts` barrel: `create()`
// lives in the campaign class's file, and the column list it interpolates in the
// shared SQL fragments (`retryFromCampaign` binds the same twenty-eight).
const REPOSITORY = resolve(__dirname, '../../../src/db/repositories/agency/campaign.repository.ts');
const FRAGMENTS = resolve(__dirname, '../../../src/db/repositories/agency/sql-fragments.ts');

const repoSource = readFileSync(REPOSITORY, 'utf8');
const fragmentsSource = readFileSync(FRAGMENTS, 'utf8');

/** Strip `--` line comments; the headers in this repo are enormous. */
function withoutComments(sql: string): string {
  return sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
}

/** Index of the `)` matching the `(` at `open`, quote-aware. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  let inQuote = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === "'") inQuote = false;
      continue;
    }
    if (ch === "'") inQuote = true;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Split on commas at paren-depth 0, outside quotes. */
function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === "'") inQuote = false;
      continue;
    }
    if (ch === "'") inQuote = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.map((s) => s.replace(/\s+/g, ' ')).filter((s) => s.length > 0);
}

// ── The declared shape of `agency_campaigns`, read off the baseline migration ────────

/**
 * `column -> declared SQL type`, from the baseline CREATE TABLE for `agency_campaigns`.
 *
 */
function agencyCampaignColumnTypes(): Record<string, string> {
  const types: Record<string, string> = {};
  const TYPE = String.raw`[A-Za-z][A-Za-z ]*?(?:\(\s*\d+\s*\))?(?:\s*\[\s*\])?`;

  const create = withoutComments(readFileSync(BASELINE, 'utf8'));
  const open = create.indexOf('(', create.indexOf('CREATE TABLE agency_campaigns'));
  const body = create.slice(open + 1, matchParen(create, open));
  for (const line of body.split('\n')) {
    const m = new RegExp(String.raw`^\s*([a-z_]+)\s+(${TYPE})\s*(?:NOT NULL|NULL|DEFAULT|PRIMARY|REFERENCES|,|$)`).exec(line);
    if (!m) continue;
    const name = m[1]!;
    if (['constraint', 'primary', 'unique', 'check', 'foreign'].includes(name)) continue;
    types[name] = m[2]!.trim().toLowerCase().replace(/\s*\[\s*\]/, '[]');
  }

  // Later migrations: only the UP half (split on the marker before comments are
  // stripped, since the marker is itself a comment), only `agency_campaigns`.
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort()) {
    if (file === '0001_baseline.sql') continue;
    const raw = readFileSync(resolve(MIGRATIONS, file), 'utf8');
    const up = withoutComments(raw.split(/^--\s*Down Migration/im)[0]!);
    for (const alter of up.matchAll(/ALTER TABLE agency_campaigns\b([^;]*);/g)) {
      const add = new RegExp(String.raw`ADD COLUMN\s+(?:IF NOT EXISTS\s+)?([a-z_]+)\s+(${TYPE})\s*(?:NOT NULL|NULL|DEFAULT|PRIMARY|REFERENCES|,|$)`, 'gm');
      for (const m of alter[1]!.matchAll(add)) {
        types[m[1]!] = m[2]!.trim().toLowerCase().replace(/\s*\[\s*\]/, '[]');
      }
    }
  }
  return types;
}

/**
 * Types Postgres will accept a `text` expression into by ASSIGNMENT coercion.
 *
 * Deliberately short. There is no `text -> time`, `text -> smallint[]`,
 * `text -> uuid` or `text -> <enum>` assignment cast in `pg_cast`, which is the
 * whole of this defect.
 */
const TEXT_ASSIGNABLE = /^(text|varchar(\(\d+\))?|character varying(\(\d+\))?|char(\(\d+\))?)$/;

// ── The INSERT under test, parsed out of the repository source ───────────────

/** The text of `CAMPAIGN_INSERT_COLUMNS_SQL`, read off the SQL fragments source. */
function insertColumnsConstant(): string {
  const m = /const CAMPAIGN_INSERT_COLUMNS_SQL = `([^`]*)`;/.exec(fragmentsSource);
  expect(m, 'CAMPAIGN_INSERT_COLUMNS_SQL was not found — this parser is stale').toBeTruthy();
  return m![1]!;
}

function createInsertPairs(): Array<{ column: string; expr: string }> {
  const at = repoSource.indexOf('INSERT INTO agency_campaigns');
  expect(at, 'the create() INSERT was not found — this parser is stale').toBeGreaterThan(-1);

  const colsOpen = repoSource.indexOf('(', at);
  const colsClose = matchParen(repoSource, colsOpen);
  // The column list is the shared `CAMPAIGN_INSERT_COLUMNS_SQL` constant (create()
  // and retryFromCampaign bind the same thirty), interpolated: resolve it from the
  // source so the pairing below is still against the real text.
  const columns = splitTopLevel(
    repoSource.slice(colsOpen + 1, colsClose).replace('${CAMPAIGN_INSERT_COLUMNS_SQL}', insertColumnsConstant()),
  );

  const valuesAt = repoSource.indexOf('VALUES', colsClose);
  const vOpen = repoSource.indexOf('(', valuesAt);
  const exprs = splitTopLevel(repoSource.slice(vOpen + 1, matchParen(repoSource, vOpen)));

  expect(columns.length, 'column list and VALUES list disagree').toBe(exprs.length);
  return columns.map((column, i) => ({ column, expr: exprs[i]! }));
}

describe('AgencyCampaignRepository.create — parameter typing inside COALESCE', () => {
  const types = agencyCampaignColumnTypes();
  const pairs = createInsertPairs();

  it('parses the baseline migration and the INSERT — the counts that make the rule non-vacuous', () => {
    // If either parser quietly stops matching, every assertion below passes over
    // an empty set. These two numbers are the proof that it ran.
    // This number is
    // deliberately hard-coded and deliberately annoying to change: it is the only
    // thing standing between a silently-stale parser and a whole file of
    // assertions that pass over an empty set.
    expect(pairs).toHaveLength(45);
    expect(types['calling_window_start']).toBe('time');
    expect(types['calling_window_end']).toBe('time');
    expect(types['calling_days']).toBe('smallint[]');
    expect(types['telephony_provider']).toBe('varchar(20)');
    // From 0008, not the baseline: proves the later-migration scan ran.
    expect(types['allow_wrapup_redial']).toBe('boolean');
    // From 0009: one ALTER adding seven columns, every one of them found.
    expect(types['assignment_mode']).toBe('varchar(16)');
    expect(types['on_unstaff']).toBe('varchar(16)');
    expect(types['callback_owner_grace_minutes']).toBe('integer');
    expect(types['callback_fallback']).toBe('varchar(8)');
    expect(types['allow_agent_retry']).toBe('boolean');
    expect(types['agent_retry_rounds']).toBe('smallint');
    expect(types['agent_retry_cooldown_minutes']).toBe('integer');
    // From 0002: the tenant carrier credential.
    expect(types['telephony_credential_id']).toBe('uuid');
    // From 0022: the automatic-outcome map, beside an explicit `::jsonb` in the INSERT.
    expect(types['outcome_dispositions']).toBe('jsonb');
    // From 0067: the template a campaign was made from.
    expect(types['template_source']).toBe('jsonb');
    // From 0103: the campaign's call tones (AS24), beside an explicit `::boolean` in the INSERT.
    expect(types['call_tones']).toBe('boolean');
    // From 0105: what agents can see (AV), beside an explicit `::jsonb` in the INSERT.
    expect(types['agent_visibility']).toBe('jsonb');
    for (const { column } of pairs) {
      expect(types[column], `no declared type found for ${column}`).toBeTruthy();
    }
  });

  it('never COALESCEs an untyped placeholder with an untyped literal into a non-text column', () => {
    const offenders: string[] = [];

    for (const { column, expr } of pairs) {
      if (!expr.startsWith('COALESCE(')) continue;        // bare $n — column supplies the type
      const close = matchParen(expr, expr.indexOf('('));
      if (expr.slice(close + 1).trim().startsWith('::')) continue;  // whole expression is cast
      const args = splitTopLevel(expr.slice(expr.indexOf('(') + 1, close));
      if (args.length !== 2) continue;
      if (args[0]!.includes('::')) continue;              // placeholder carries its own type
      if (!args[1]!.startsWith("'")) continue;            // typed literal (30/true/false) pulls it

      // Both arguments are unknown-typed ⇒ COALESCE resolves to `text`.
      const declared = types[column] ?? '';
      if (!TEXT_ASSIGNABLE.test(declared)) {
        offenders.push(`${column} (${declared}) <- ${expr}`);
      }
    }

    expect(
      offenders,
      'These COALESCEs resolve to `text` and Postgres has no assignment cast into '
      + 'the target column, so every INSERT raises 42804. Cast the placeholder, '
      + 'e.g. COALESCE($6::time, \'09:00\').',
    ).toEqual([]);
  });

  it('casts the three placeholders the production failure named (belt and braces)', () => {
    // Explicit, so a parser regression above cannot make this file pass on nothing. Their
    // defaults are bound from the contract's AGENCY_CAMPAIGN_COLUMN_DEFAULTS now, not COALESCEd
    // to a SQL literal, so each is its cast placeholder alone.
    const byColumn = Object.fromEntries(pairs.map((p) => [p.column, p.expr]));
    expect(byColumn['calling_window_start']).toBe('$6::time');
    expect(byColumn['calling_window_end']).toBe('$7::time');
    expect(byColumn['calling_days']).toBe('$8::smallint[]');
  });

  it('binds no non-JSONB setting\'s default as a SQL literal: the contract\'s constants are the one copy', () => {
    const literalDefaults = pairs
      .filter(({ column, expr }) => expr.startsWith('COALESCE(') && types[column] !== 'jsonb')
      .map(({ column }) => column);
    expect(literalDefaults).toEqual([]);
  });
});
