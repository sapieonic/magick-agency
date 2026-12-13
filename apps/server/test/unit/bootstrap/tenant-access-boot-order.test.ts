import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Tenant access (docs/tenant-access.md TA10): the seam (`seams/tenant-access-gate.ts`) and the
 * request gate fail OPEN while the process has no service, which unit tests and early boot depend
 * on. So the service must be built and loaded before anything that reads it can serve: in the
 * primary (or single process) before the voice engine, the agency runtime (pacing) and `listen`;
 * in a media worker before its voice engine, its app, its shard and its `ready`.
 *
 * A source scrape, as `agency-tenant-access-wiring.test.ts` explains: these boot files have no
 * factory a test can run, and the failure worth catching is a reorder that leaves a window in
 * which a held tenant reads as active. That `startPlatform` loads before it returns is pinned
 * by `platform.test.ts`; that a media worker loads once more after `ready` by
 * `cluster/media-child-invalidations.test.ts`.
 */
function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8');
}

/** Each needle's first index in `text`, asserting it is there. */
function at(text: string, needle: string): number {
  const i = text.indexOf(needle);
  expect(i, `missing: ${needle}`).toBeGreaterThanOrEqual(0);
  return i;
}

describe('tenant access is loaded before anything reads it (TA10)', () => {
  it('the primary: startPlatform, then voice, agency (pacing), the media workers, then listen', () => {
    const text = source('src/index.ts');
    const platform = at(text, 'await startPlatform(ctx)');
    expect(platform).toBeLessThan(at(text, 'await startVoice(ctx)'));
    expect(platform).toBeLessThan(at(text, 'await startAgency(ctx)'));
    expect(platform).toBeLessThan(at(text, 'await startMediaWorkers(media)'));
    expect(platform).toBeLessThan(at(text, 'await app.listen('));
  });

  it('startPlatform: the load, then the reload timer, then the seam', () => {
    const text = source('src/bootstrap/platform.ts');
    const body = text.slice(at(text, 'export async function startPlatform'));
    const load = at(body, 'await tenantAccess.load()');
    expect(at(body, 'initTenantAccessService(')).toBeLessThan(load);
    expect(load).toBeLessThan(at(body, 'tenantAccess.start()'));
    expect(load).toBeLessThan(at(body, 'setTenantAccessGate(tenantAccess)'));
  });

  it('a media worker: the load and the seam before its voice engine, runtime, app, shard and ready', () => {
    const text = source('src/cluster/media-child-main.ts');
    const load = at(text, 'await tenantAccess.load()');
    expect(at(text, 'initTenantAccessService(')).toBeLessThan(load);
    const seam = at(text, 'setTenantAccessGate(tenantAccess)');
    expect(load).toBeLessThan(seam);
    for (const later of ['ensureVoiceEngine(', 'ensureAgencyRuntime(', 'buildWorkerApp(', 'runtime.startShard()', 'startMediaChild(']) {
      expect(seam, later).toBeLessThan(at(text, later));
    }
  });
});
