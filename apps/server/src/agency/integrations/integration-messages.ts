/*
 * What an account admin reads when a MagickVoice check fails (docs/integrations.md §4, MV9): one
 * plain sentence or two per code, in simple Indian English with British spelling (AS15). The
 * server owns the words, so the console and every later reader of the link say the same thing.
 * Transport messages (MagickVoice's own) are never shown: they are for the logs.
 */
import type { AgencyIntegrationCheckErrorCode } from '@magick-agency/contracts/api/agency/integrations';

const UNREACHABLE = 'Could not reach MagickVoice. Try again in a minute.';
const REFUSED_REQUEST = 'MagickVoice did not accept the request. Try again, and contact support if it keeps happening.';

export const INTEGRATION_CHECK_MESSAGES: Record<AgencyIntegrationCheckErrorCode, string> = {
  unauthenticated: 'MagickVoice did not accept this key. Check that you copied all of it, and that it has not been revoked.',
  permission_denied: 'MagickVoice did not allow this key to be checked. Make a new key for the integration on MagickVoice and try again.',
  capability_disabled:
    'Integrations are not switched on for this MagickVoice account. Ask MagickVoice to switch them on, then try again.',
  insufficient_credits: 'The MagickVoice account has run out of credits. Add credits on MagickVoice, then try again.',
  not_found: 'MagickVoice could not find this integration. It may have been deleted. Make a new integration and key on MagickVoice.',
  rate_limited: 'MagickVoice is getting too many requests from this key. Wait a minute and try again.',
  invalid_request: REFUSED_REQUEST,
  validation_failed: REFUSED_REQUEST,
  conflict: REFUSED_REQUEST,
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

/** The codes a later try may cure: MagickVoice unreachable, slow or busy. Every other is final. */
const RETRYABLE: ReadonlySet<AgencyIntegrationCheckErrorCode> = new Set([
  'rate_limited',
  'internal_error',
  'service_unavailable',
  'connection_error',
  'timeout',
  'unexpected_response',
]);

/**
 * Whether a stored check code is a passing failure. `unexpected_response` counts as one here: a
 * reply that could not be read says nothing about the key, so the link keeps its status (MV10).
 */
export function isRetryableCheckCode(code: AgencyIntegrationCheckErrorCode): boolean {
  return RETRYABLE.has(code);
}

export const INTEGRATION_KEY_SHAPE_MESSAGE =
  'This does not look like a MagickVoice key. A key starts with mvk_live_ followed by 40 characters (0 to 9 and a to f).';
