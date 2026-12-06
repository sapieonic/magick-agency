import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// The no-agent action runners (docs/predictive.md §4, PD2): `static_audio` is
// the abandon clip as it has always played, and every campaign runs it today.
//
// The property under test for `static_audio` is that the customer's line is
// ALWAYS ended by the bridge: by the clip's own hangup when it played, by a
// forced end under `abandoned` otherwise, and never both (a second hangup after a
// played clip would be a second terminal write at worst). And that the clip is
// resolved against the campaign's own tenant/account, never another's.
//
// Self-contained mock harness (project convention: no shared test utilities).
// `resolveAbandonClip` is mocked: its own arms are `abandon-clip.test.ts`'s.
// ---------------------------------------------------------------------------

const { logSpy } = vi.hoisted(() => ({
  logSpy: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@magick-agency/observability', () => ({
  logger: logSpy,
  createChildLogger: () => logSpy,
}));

const { resolveAbandonClip } = vi.hoisted(() => ({ resolveAbandonClip: vi.fn() }));
vi.mock('../../../src/agency/abandon-clip.js', () => ({ resolveAbandonClip }));

import {
  noAgentActionFor,
  noAgentActionKindOf,
  staticAudioAction,
  type NoAgentActionBridge,
} from '../../../src/agency/no-agent-actions.js';
import { NO_AGENT_ACTION_KINDS, noAgentActionSpec } from '@magick-agency/domain/predictive/no-agent-action';

const CAMPAIGN = {
  id: 'camp-1', tenant_id: 't-campaign', account_id: 'a-campaign', abandon_announcement_id: 'ann-1',
} as const;

function makeBridge(played = true) {
  return {
    playClipToCarrierThenHangUp: vi.fn(async () => played),
    forceEndWithOutcome: vi.fn(async () => true),
  } satisfies NoAgentActionBridge;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('static_audio', () => {
  it('plays the resolved clip under `abandoned` and does not force an end after it', async () => {
    resolveAbandonClip.mockResolvedValue({ hash: 'pcm-hash' });
    const bridge = makeBridge(true);

    await staticAudioAction.run({ attemptId: 'att-1', campaign: CAMPAIGN, bridge });

    expect(bridge.playClipToCarrierThenHangUp).toHaveBeenCalledTimes(1);
    expect(bridge.playClipToCarrierThenHangUp).toHaveBeenCalledWith('att-1', { clipHash: 'pcm-hash', outcome: 'abandoned' });
    expect(bridge.forceEndWithOutcome).not.toHaveBeenCalled();
    expect(logSpy.warn).not.toHaveBeenCalled();
  });

  it('forces an end under `abandoned` when the clip resolved but could not be played', async () => {
    resolveAbandonClip.mockResolvedValue({ hash: 'pcm-hash' });
    const bridge = makeBridge(false);

    await staticAudioAction.run({ attemptId: 'att-1', campaign: CAMPAIGN, bridge });

    expect(bridge.playClipToCarrierThenHangUp).toHaveBeenCalledTimes(1);
    expect(bridge.forceEndWithOutcome).toHaveBeenCalledTimes(1);
    expect(bridge.forceEndWithOutcome).toHaveBeenCalledWith('att-1', 'abandoned');
    expect(logSpy.warn).toHaveBeenCalledWith({ attemptId: 'att-1' }, 'Abandon clip could not be played — hanging up bare');
  });

  it.each(['not_configured', 'not_found', 'no_content', 'failed'] as const)(
    'forces an end under `abandoned` with no clip (%s), and plays nothing',
    async (reason) => {
      resolveAbandonClip.mockResolvedValue({ hash: null, reason });
      const bridge = makeBridge(true);

      await staticAudioAction.run({ attemptId: 'att-2', campaign: CAMPAIGN, bridge });

      expect(bridge.playClipToCarrierThenHangUp).not.toHaveBeenCalled();
      expect(bridge.forceEndWithOutcome).toHaveBeenCalledTimes(1);
      expect(bridge.forceEndWithOutcome).toHaveBeenCalledWith('att-2', 'abandoned');
    },
  );

  it("resolves the campaign's own announcement, scoped to the campaign's tenant and account", async () => {
    resolveAbandonClip.mockResolvedValue({ hash: null, reason: 'not_configured' });

    await staticAudioAction.run({ attemptId: 'att-3', campaign: CAMPAIGN, bridge: makeBridge() });

    expect(resolveAbandonClip).toHaveBeenCalledTimes(1);
    expect(resolveAbandonClip).toHaveBeenCalledWith('ann-1', { tenantId: 't-campaign', accountId: 'a-campaign' });
  });

  it('passes a campaign with no clip on as null, which resolves to not_configured', async () => {
    resolveAbandonClip.mockResolvedValue({ hash: null, reason: 'not_configured' });
    const bridge = makeBridge();

    await staticAudioAction.run({
      attemptId: 'att-4', campaign: { ...CAMPAIGN, abandon_announcement_id: null }, bridge,
    });

    expect(resolveAbandonClip).toHaveBeenCalledWith(null, { tenantId: 't-campaign', accountId: 'a-campaign' });
    expect(bridge.forceEndWithOutcome).toHaveBeenCalledWith('att-4', 'abandoned');
  });

  it('carries the domain spec: needs a clip, counts as abandoned', () => {
    expect(staticAudioAction.kind).toBe('static_audio');
    expect(staticAudioAction.needs).toEqual(['clip']);
    expect(staticAudioAction.countsAsAbandoned).toBe(true);
  });
});

describe('the lookup', () => {
  it('has a runner for every kind the domain declares, under that kind and spec', () => {
    for (const kind of NO_AGENT_ACTION_KINDS) {
      const runner = noAgentActionFor(kind);
      expect(runner.kind).toBe(kind);
      expect(runner.needs).toEqual(noAgentActionSpec(kind).needs);
      expect(runner.countsAsAbandoned).toBe(noAgentActionSpec(kind).countsAsAbandoned);
    }
  });

  it('finds static_audio by its kind', () => {
    expect(noAgentActionFor('static_audio')).toBe(staticAudioAction);
  });

  it('every campaign runs static_audio today', () => {
    expect(noAgentActionKindOf({ id: 'camp-1' })).toBe('static_audio');
    expect(noAgentActionKindOf({ id: 'camp-2' })).toBe('static_audio');
  });
});
