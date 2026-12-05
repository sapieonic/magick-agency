// Moved to `../inbound/inbound-token.ts` (carrier-neutral, docs/twilio.md TW19); the old path
// re-exports it for Plivo's callers and tests.
export { hashInboundToken, INBOUND_TOKEN_REPOINT_GRACE_SECONDS, mintInboundToken } from '../inbound/inbound-token.js';
