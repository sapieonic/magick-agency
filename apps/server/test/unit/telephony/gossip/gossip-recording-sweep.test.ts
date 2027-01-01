import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({
  due: vi.fn<(n: number) => Promise<string[]>>(async () => []), done: vi.fn(async () => {}), failed: vi.fn(async () => {}), oldestWaitSeconds: vi.fn(async () => 0),
}));
const remove = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>(async () => {}));
vi.mock('@magick-agency/db/repositories/gossip-recording-deletion.repository', () => ({ gossipRecordingDeletionRepository: repo }));
vi.mock('../../../../src/telephony/gossip/gossip-recordings.js', () => ({ deleteGossipRecording: remove }));

import { startGossipRecordingSweep, sweepGossipRecordings } from '../../../../src/telephony/gossip/gossip-recording-sweep.js';

/** docs/gossip.md GS11: the files of calls that are gone. */
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); repo.due.mockReset().mockResolvedValue([]); });

it('reads on past a full batch, and one file that fails holds up no other', async () => {
  const many = Array.from({ length: 20 }, (_, i) => `u${i}`);
  repo.due.mockResolvedValueOnce(many).mockResolvedValueOnce(['last']);
  remove.mockImplementation(async (url) => { if (url === 'u3') throw new Error('AccessDenied'); });
  expect(await sweepGossipRecordings(undefined)).toBe(20);
  expect(repo.failed.mock.calls).toEqual([['u3']]);
  expect(repo.done).toHaveBeenCalledTimes(20);
  expect(repo.done).not.toHaveBeenCalledWith('u3');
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
