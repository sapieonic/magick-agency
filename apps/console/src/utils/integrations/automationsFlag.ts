import type { ClientExposedAgencyFlagKey } from '@magick-agency/contracts/flags';

/**
 * Automations' flag (`docs/integrations.md`, MV19): `agency_automations_enabled`, default off,
 * client-exposed. Off, Settings › Integrations is hidden and its routes answer
 * `403 feature_disabled`. Its own module, as the other flags are, so the pure navigation tables can
 * read it.
 */
export const AUTOMATIONS_FLAG = 'agency_automations_enabled' satisfies ClientExposedAgencyFlagKey;
