// Where the callback route and a dial reach the trunk sync (docs/gossip.md GS8), which runs in the
// main process only. `bootstrap/voice.ts` installs it; a media worker installs one that asks the main
// process (`cluster/media-child.ts`). Null in a test that installs none, and while the edge is not
// configured.
import type { GossipCallback } from '@magick-comms/gossip-sdk';

export interface GossipSyncSeam {
  /**
   * Any verified callback of ours: the sync reads the edge's boot id and `edge-started` off it.
   * False: the sync is not running (not started yet, or stopping). Answer an `edge-started` 503
   * then, so that the edge delivers it again. Any other event is false too, and has no such answer.
   */
  handleCallback(event: GossipCallback): boolean;
  /** Push again soon: an edit, or a dial that found its trunk missing. Never throws, never waits. */
  requestSync(reason: string): void;
}

let installed: GossipSyncSeam | null = null;

export function setGossipSync(sync: GossipSyncSeam | null): void {
  installed = sync;
}

export function getGossipSync(): GossipSyncSeam | null {
  return installed;
}
