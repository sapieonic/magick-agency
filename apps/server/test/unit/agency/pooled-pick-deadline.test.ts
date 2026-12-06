/**
 * The pick at a pooled call's answer is bounded inside the grace (docs/predictive.md PR32): past
 * its deadline the answer goes on with nobody (`unavailable`), and an agent a late reply reserved
 * after all is handed to `onLate`, which returns them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickWithin, pooledPickDeadlineMs } from '../../../src/agency/agency-dialer.js';
import type { PooledReservationResult } from '../../../src/agency/agent-state-machine.js';

afterEach(() => { vi.useRealTimers(); });

describe('the pooled pick deadline', () => {
  it('is the grace less half a second, never under 250 ms', () => {
    expect(pooledPickDeadlineMs(3_000)).toBe(2_500);
    expect(pooledPickDeadlineMs(1_000)).toBe(500);
    expect(pooledPickDeadlineMs(600)).toBe(250);
    expect(pooledPickDeadlineMs(Number.NaN)).toBe(2_500);
  });

  it('answers the pick when it comes in time, and calls nobody late', async () => {
    const onLate = vi.fn();
    const res = await pickWithin(Promise.resolve({ picked: 's1' }), 100, onLate);
    expect(res).toEqual({ picked: 's1' });
    await new Promise((r) => setTimeout(r, 150));
    expect(onLate).not.toHaveBeenCalled();
  });

  it('goes on with nobody at the deadline, and hands back an agent a late reply reserved', async () => {
    vi.useFakeTimers();
    let reply!: (r: PooledReservationResult) => void;
    const slow = new Promise<PooledReservationResult>((resolve) => { reply = resolve; });
    const onLate = vi.fn();
    const pending = pickWithin(slow, 500, onLate);
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toEqual({ picked: null, reason: 'unavailable' });
    reply({ picked: 's7' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).toHaveBeenCalledWith('s7');
  });

  it('a late reply that reserved nobody needs nothing handed back', async () => {
    vi.useFakeTimers();
    let reply!: (r: PooledReservationResult) => void;
    const slow = new Promise<PooledReservationResult>((resolve) => { reply = resolve; });
    const onLate = vi.fn();
    const pending = pickWithin(slow, 500, onLate);
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    reply({ picked: null, reason: 'none_free' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).not.toHaveBeenCalled();
  });
});
