import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The recordings to fetch when their callback never comes (docs/twilio.md TW31): the queue's age
 * window and batch (in memory here; on Redis in `twilio-recording-recovery.test.ts`), and the
 * main process's sweep in the voice bootstrap.
 */

import {
  RECORDING_RECOVERY_INTERVAL_MS, RECORDING_RECOVERY_MAX_AGE_MS, RECORDING_RECOVERY_MIN_AGE_MS, RecordingRecoveryQueue,
} from '../../../src/core/bridge/recording-recovery.js';
import { startRecordingRecovery } from '../../../src/bootstrap/voice.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe('RecordingRecoveryQueue (no Redis)', () => {
  it('a call is due once its callback has had its time, oldest first, at most the batch', async () => {
    const q = new RecordingRecoveryQueue(null, '');
    await q.add('fresh', NOW - MIN);
    await q.add('b', NOW - 5 * MIN);
    await q.add('a', NOW - 10 * MIN);
    await q.add('edge', NOW - RECORDING_RECOVERY_MIN_AGE_MS);
    expect(await q.due(NOW)).toEqual(['a', 'b', 'edge']);
    expect(await q.due(NOW, 2)).toEqual(['a', 'b']);
    await q.remove('a');
    expect(await q.due(NOW)).toEqual(['b', 'edge']);
  });

  it('a page starts after `offset` calls (the ones a pass kept), in the same order', async () => {
    const q = new RecordingRecoveryQueue(null, '');
    for (const [id, ago] of [['c', 3], ['a', 5], ['b', 4], ['d', 3], ['e', 2]] as const) await q.add(id, NOW - ago * MIN);
    // Oldest first; two that ended together come in id order.
    expect(await q.due(NOW, 10)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(await q.due(NOW, 2, 0)).toEqual(['a', 'b']);
    expect(await q.due(NOW, 2, 2)).toEqual(['c', 'd']);
    expect(await q.due(NOW, 2, 4)).toEqual(['e']);
    expect(await q.due(NOW, 2, 5)).toEqual([]);
  });

  it('a call past the maximum age is dropped, recovered or not', async () => {
    const q = new RecordingRecoveryQueue(null, '');
    await q.add('old', NOW - RECORDING_RECOVERY_MAX_AGE_MS - 1);
    await q.add('last', NOW - RECORDING_RECOVERY_MAX_AGE_MS);
    expect(await q.due(NOW)).toEqual(['last']);
    expect(await q.due(NOW + 1)).toEqual([]);
    // Gone for good: an earlier clock does not bring it back.
    expect(await q.due(NOW - MIN)).toEqual([]);
  });
});

describe('startRecordingRecovery', () => {
  afterEach(() => vi.useRealTimers());

  it('sweeps on the interval, never two passes at once, and stops', async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    const recoverMissingRecordings = vi.fn(() => new Promise<number>((resolve) => { release = () => resolve(0); }));
    const stop = startRecordingRecovery({ recoverMissingRecordings });
    expect(recoverMissingRecordings).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(1);
    // Still running: the next tick starts nothing.
    await vi.advanceTimersByTimeAsync(RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(2);

    release();
    stop();
    await vi.advanceTimersByTimeAsync(3 * RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(2);
  });

  it('stopping waits for a running pass, tells it to stop, and starts no other', async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    let signal: AbortSignal | undefined;
    const recoverMissingRecordings = vi.fn((opts?: { signal?: AbortSignal }) => {
      signal = opts?.signal;
      return new Promise<number>((resolve) => { release = () => resolve(0); });
    });
    const stop = startRecordingRecovery({ recoverMissingRecordings });
    await vi.advanceTimersByTimeAsync(RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);

    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(RECORDING_RECOVERY_INTERVAL_MS);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(1);
  });

  it('stopping with no pass running resolves at once', async () => {
    vi.useFakeTimers();
    const recoverMissingRecordings = vi.fn().mockResolvedValue(0);
    const stop = startRecordingRecovery({ recoverMissingRecordings });
    await stop();
    await vi.advanceTimersByTimeAsync(3 * RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).not.toHaveBeenCalled();
  });

  it('a pass that throws is logged and the next one still runs', async () => {
    vi.useFakeTimers();
    const recoverMissingRecordings = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(0);
    const stop = startRecordingRecovery({ recoverMissingRecordings });
    await vi.advanceTimersByTimeAsync(2 * RECORDING_RECOVERY_INTERVAL_MS);
    expect(recoverMissingRecordings).toHaveBeenCalledTimes(2);
    stop();
  });
});
