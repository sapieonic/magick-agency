// `pnpm test:integration`: Vitest on vitest.config.integration.ts, passing any arguments through.
// With INTEGRATION_LANE=wall-clock and no arguments it runs the lane in two parts, one after the
// other: the files that only wait, in parallel, then the files that measure the process itself
// (event-loop delay, frame latency) alone, so no other file's CPU reads as theirs
// (SOLO_WALL_CLOCK_FILES in the config). Both parts always run; the exit code is the first failure.
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const vitest = (part) =>
  spawnSync('vitest', ['run', '-c', 'vitest.config.integration.ts', '--passWithNoTests', ...args], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: part ? { ...process.env, INTEGRATION_WALL_CLOCK_PART: part } : process.env,
  });

const split = process.env.INTEGRATION_LANE === 'wall-clock' && args.length === 0;
const runs = split ? ['together', 'solo'].map((part) => vitest(part)) : [vitest(undefined)];
for (const run of runs) if (run.error) throw run.error;
process.exit(runs.map((run) => run.status ?? 1).find((code) => code !== 0) ?? 0);
