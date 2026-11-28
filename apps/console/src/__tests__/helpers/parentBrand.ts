/**
 * The parent product's name in any spacing or case, and its domains (decision B17).
 *
 * Assembled from parts, a habit from before the 2026-11-28 amendment: the name is no longer
 * refused outright, and what is allowed lives in one place, `tooling/brand-allowance.mjs`,
 * re-exported below for the console's tests.
 */
export const PARENT_BRAND = new RegExp(['mag', 'ick?', '[\\s_-]?', 'voi', 'ce'].join(''), 'i');

export {
  ALLOWED_INTEGRATION_NAME_SAMPLES,
  REFUSED_INTEGRATION_NAME_SAMPLES,
  maskAllowedIntegrationNames,
} from '../../../../../tooling/brand-allowance.mjs';
