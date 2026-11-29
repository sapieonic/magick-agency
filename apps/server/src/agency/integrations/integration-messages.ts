/*
 * What an account admin reads when a MagickVoice check fails (docs/integrations.md §4, MV9): one
 * plain sentence or two per code, in simple Indian English with British spelling (AS15). The
 * server owns the words, so the console and every later reader of the link say the same thing.
 * Transport messages (MagickVoice's own) are never shown: they are for the logs.
 *
 * Each says what MagickVoice means by the code on `/integrations/v1`:
 *  - `unauthenticated`: the key is malformed, unknown or revoked, OR its integration is disabled or
 *    deleted (MagickVoice answers all of these 401);
 *  - `permission_denied`: the key is good but the integration cannot act in its account: the
 *    MagickVoice tenant or account is not active, or the integration's service user lost its
 *    role there. A new key would not help; the admin looks at the account and the integration;
 *  - `not_found`: `/me` always exists, so it can only mean a path MagickVoice does not have (a
 *    wrong base URL or a proxy in between): generic words, nothing about the integration.
 */
import {
  MAGICKVOICE_ERROR_TABLE,
  MAGICKVOICE_KEY_SHAPE_MESSAGE,
  type AgencyIntegrationCheckErrorCode,
  type MagickVoiceErrorCode,
} from '@magick-agency/contracts/api/agency/integrations';

const UNREACHABLE = 'Could not reach MagickVoice. Try again in a minute.';
const REFUSED_REQUEST = 'MagickVoice did not accept the request. Try again, and contact support if it keeps happening.';

export const INTEGRATION_CHECK_MESSAGES: Record<AgencyIntegrationCheckErrorCode, string> = {
  unauthenticated:
    'MagickVoice did not accept this key. Check that you copied all of it, that it has not been revoked, and that its '
    + 'integration has not been disabled or deleted on MagickVoice.',
  permission_denied:
    'MagickVoice did not let this integration act in its account. The MagickVoice account may not be active, or the '
    + 'integration may have lost its access there. Check the integration\'s account and settings on MagickVoice, then try again.',
  capability_disabled:
    'Integrations are not switched on for this MagickVoice account. Ask MagickVoice to switch them on, then try again.',
  insufficient_credits: 'The MagickVoice account has run out of credits. Add credits on MagickVoice, then try again.',
  not_found: 'MagickVoice could not find what was asked for. Try again, and contact support if it keeps happening.',
  rate_limited: 'MagickVoice is getting too many requests from this key. Wait a minute and try again.',
  invalid_request: REFUSED_REQUEST,
  validation_failed: REFUSED_REQUEST,
  conflict: 'MagickVoice is still working on an earlier request. Try again in a minute.',
  idempotency_key_reused: REFUSED_REQUEST,
  internal_error: UNREACHABLE,
  service_unavailable: UNREACHABLE,
  connection_error: UNREACHABLE,
  timeout: UNREACHABLE,
  unexpected_response: 'MagickVoice sent a reply that could not be read. Try again in a minute.',
  integration_mismatch:
    'This key is for a different MagickVoice integration or account. Paste a key made for the same integration, or disconnect and connect again.',
  key_unreadable: 'The saved key could not be read. Replace the key to connect again.',
};

/** The words for a check's failure. */
export function integrationCheckMessage(code: AgencyIntegrationCheckErrorCode): string {
  return INTEGRATION_CHECK_MESSAGES[code];
}

/**
 * Whether a stored check code is a passing failure: a code a later try may cure (MagickVoice
 * unreachable, slow or busy; the contract's MAGICKVOICE_ERROR_TABLE), or `unexpected_response`,
 * which counts as one here whatever its status: a reply that could not be read says nothing about
 * the key, so the link keeps its status (MV10). The server's own codes (`integration_mismatch`,
 * `key_unreadable`) are final.
 */
export function isRetryableCheckCode(code: AgencyIntegrationCheckErrorCode): boolean {
  if (code === 'unexpected_response') return true;
  return Object.hasOwn(MAGICKVOICE_ERROR_TABLE, code) && MAGICKVOICE_ERROR_TABLE[code as MagickVoiceErrorCode].retryable;
}

/** A key of the wrong shape (MV7): the contract's sentence, which the form shows too. */
export const INTEGRATION_KEY_SHAPE_MESSAGE = MAGICKVOICE_KEY_SHAPE_MESSAGE;
