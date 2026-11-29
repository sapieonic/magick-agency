import type { ClientExposedAgencyFlagKey } from '@magick-agency/contracts/flags';

/**
 * Automations' flag (`docs/integrations.md`, MV19): `agency_automations_enabled`, default off,
 * client-exposed. Off, Settings › Integrations says automations are not switched on and offers only
 * Disconnect for a link already made: connect, re-check and Replace key answer `403
 * feature_disabled`, while reading the link and Disconnect do not. Its own module, as the other
 * flags are.
 */
export const AUTOMATIONS_FLAG = 'agency_automations_enabled' satisfies ClientExposedAgencyFlagKey;
