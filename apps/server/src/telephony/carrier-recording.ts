// Whether a carrier's calls can be recorded on this deployment (docs/gossip.md GS11). Beside the
// catalogue, not in it: the answer needs the config, which the catalogue does not load.
import { config } from '../config/index.js';
import { findCarrier } from './carrier-catalog.js';

/**
 * Only a carrier that declares `recordsCalls` and answers false says no: a name no carrier answers
 * to is not one of those, and is refused where it would be dialled.
 */
export function carrierRecordsCalls(provider: string | null | undefined): boolean {
  return findCarrier(provider)?.recordsCalls?.(config.telephony) !== false;
}
