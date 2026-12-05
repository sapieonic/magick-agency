// Moved to `../inbound/inbound-urls.ts` (carrier-neutral, docs/twilio.md TW19): the URLs are the
// same shape on every inbound carrier, each on its own webhook base. The Plivo names stay here
// as aliases for Plivo's callers and tests.
export {
  INBOUND_ROUTES as PLIVO_INBOUND_ROUTES,
  INBOUND_TOKEN_PARAM as PLIVO_INBOUND_TOKEN_PARAM,
  inboundAnswerUrl as plivoInboundAnswerUrl,
  inboundStatusUrl as plivoInboundStatusUrl,
  inboundFallbackUrl as plivoInboundFallbackUrl,
  inboundUrls as plivoInboundUrls,
  withInboundToken,
  splitInboundToken,
  inboundSignedUrl,
} from '../inbound/inbound-urls.js';
export type { InboundMethod as PlivoInboundMethod, InboundUrls as PlivoInboundUrls } from '../inbound/inbound-urls.js';
