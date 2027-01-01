import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({
  due: vi.fn<(n: number) => Promise<string[]>>(async () => []), done: vi.fn(async () => {}), failed: vi.fn(async () => {}), oldestWaitSeconds: vi.fn(async () => 0),
}));
const remove = vi.hoisted(() => vi.fn<(url: string, aws?: unknown, signal?: AbortSignal) => Promise<void>>(async () => {}));
vi.mock('@magick-agency/db/repositories/gossip-recording-deletion.repository', () => ({ gossipRecordingDeletionRepository: repo }));
vi.mock('@magick-agency/observability/metrics/voice', async (importOriginal) => ({ ...(await importOriginal<object>()), setGossipRecordingDeletionWait: vi.fn() }));
vi.mock('../../../../src/telephony/gossip/gossip-recordings.js', () => ({ deleteGossipRecording: remove }));

import { setGossipRecordingDeletionWait } from '@magick-agency/observability/metrics/voice';
import { startGossipRecordingSweep, sweepGossipRecordings } from '../../../../src/telephony/gossip/gossip-recording-sweep.js';

/** docs/gossip.md GS11: the files of calls that are gone. */
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); repo.due.mockReset().mockResolvedValue([]); remove.mockReset().mockResolvedValue(); });

it('reads on past a full batch, and one file that fails holds up no other', async () => {
  const many = Array.from({ length: 20 }, (_, i) => `u${i}`);
  repo.due.mockResolvedValueOnce(many).mockResolvedValueOnce(['last']);
  remove.mockImplementation(async (url) => { if (url === 'u3') throw new Error('AccessDenied'); });
  expect(await sweepGossipRecordings(undefined)).toBe(20);
  expect(repo.failed.mock.calls).toEqual([['u3']]);
  expect(repo.done).toHaveBeenCalledTimes(20);
  expect(repo.done).not.toHaveBeenCalledWith('u3');
});

it('files that can never be deleted hold up no other: whole batches of them, and the good one goes in the same pass', async () => {
  const bad = Array.from({ length: 400 }, (_, i) => `bad${i}`);
  for (let i = 0; i < 400; i += 20) repo.due.mockResolvedValueOnce(bad.slice(i, i + 20));
  repo.due.mockResolvedValueOnce(['good']);
  repo.oldestWaitSeconds.mockResolvedValueOnce(90_000).mockResolvedValueOnce(80_000);
  remove.mockImplementation(async (url) => { if (url !== 'good') throw new Error('AccessDenied'); });
  expect(await sweepGossipRecordings(undefined)).toBe(1);
  expect(repo.failed).toHaveBeenCalledTimes(400);
  expect(repo.done.mock.calls).toEqual([['good']]);
  // The wait is told before and after.
  expect(vi.mocked(setGossipRecordingDeletionWait).mock.calls).toEqual([[90_000], [80_000]]);
});

it('a pass ends after a minute, however much is left', async () => {
  repo.due.mockImplementation(async () => Array.from({ length: 20 }, (_, i) => `u${i}`));
  remove.mockImplementation(async () => { vi.setSystemTime(Date.now() + 1_000); });
  await sweepGossipRecordings(undefined);
  expect(repo.due).toHaveBeenCalledTimes(3);
});

it('a stop ends a delete under way, which is not a failure of the file', async () => {
  repo.due.mockResolvedValueOnce(['slow']);
  remove.mockImplementation((_url, _aws, signal) => new Promise((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason)); }));
  const stop = startGossipRecordingSweep(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(remove).toHaveBeenCalledTimes(1);
  await stop();
  expect(repo.failed).not.toHaveBeenCalled();
  expect(repo.done).not.toHaveBeenCalled();
});

it('runs at the start and every minute, one pass at a time, and stops once the pass under way has ended', async () => {
  let release!: () => void;
  repo.due.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
  const stop = startGossipRecordingSweep(undefined);
  await vi.advanceTimersByTimeAsync(180_000);
  expect(repo.due).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(repo.due).toHaveBeenCalledTimes(2);

  repo.due.mockRejectedValueOnce(new Error('the database is away'));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(repo.due).toHaveBeenCalledTimes(4);

  repo.due.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
  await vi.advanceTimersByTimeAsync(60_000);
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toBe(false);
  release();
  await stopping;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(repo.due).toHaveBeenCalledTimes(5);
});
