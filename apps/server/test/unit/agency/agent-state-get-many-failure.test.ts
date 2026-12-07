// `AgentStateMachine.getMany` tells a read that failed as a whole from agents it could not find
// (`batchReadFailed`, docs/predictive.md §8's known gap): every entry is `null` either way, so the
// pacing tick behaves as before, while the predictive estimates publish no busy agents for it.
import { describe, it, expect, vi } from 'vitest';
vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
import { AgentStateMachine, batchReadFailed, failedBatchRead } from '../../../src/agency/agent-state-machine.js';

function redisAnswering(exec: () => Promise<unknown>) {
  return { pipeline: () => ({ hgetall: () => undefined, exec }) } as never;
}

describe('getMany: a failed batch is told apart', () => {
  it('a pipeline that rejects, answers nothing, or errors on every command is a failed batch', async () => {
    for (const exec of [
      () => Promise.reject(new Error('connection lost')),
      () => Promise.resolve(null),
      () => Promise.resolve([[new Error('closed'), null], [new Error('closed'), null]]),
    ]) {
      const states = await new AgentStateMachine(redisAnswering(exec), 'p:').getMany(['a', 'b']);
      expect(states).toEqual([null, null]);
      expect(batchReadFailed(states)).toBe(true);
    }
    const none = await new AgentStateMachine(null, 'p:').getMany(['a']);
    expect(batchReadFailed(none)).toBe(true);
  });

  it('agents read as gone, one command failing, or an empty ask are readings, not failures', async () => {
    const some = await new AgentStateMachine(redisAnswering(() => Promise.resolve([
      [null, {}], [new Error('one key'), null],
    ])), 'p:').getMany(['a', 'b']);
    expect(some).toEqual([null, null]);
    expect(batchReadFailed(some)).toBe(false);
    expect(batchReadFailed(await new AgentStateMachine(null, 'p:').getMany([]))).toBe(false);
    expect(batchReadFailed([null])).toBe(false);
    expect(batchReadFailed(failedBatchRead(1))).toBe(true);
  });
});
