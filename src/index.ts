// Result model
export { type Result, type YcError, ok, err } from "./core/result.js";
export type { BinaryInput } from "./core/internal/bytes.js";

// FR-1: inbound signature verification
export { type SecretLookup, resolveSecret } from "./core/signature/secrets.js";
export {
  SIGNATURE_HEADER,
  type VerifiedWebhook,
  type VerifyWebhookInput,
  type WebhookVerifyError,
  type WebhookVerifyErrorCode,
  signWebhookBody,
  verifySignature,
  verifyWebhookSignature,
} from "./core/signature/verify.js";
export { isIpAllowed } from "./core/signature/ip.js";

// FR-8: outbound YcHmacV1 signer
export {
  AUTH_SCHEME,
  TIMESTAMP_HEADER,
  type SignRequestInput,
  type SignedRequestHeaders,
  type SigningMessageInput,
  buildSigningMessage,
  canonicalPath,
  signRequest,
} from "./core/auth/signer.js";

// FR-9: event names, statuses, payloads, event key
export {
  CUSTODY_EVENT_FAMILY,
  CUSTODY_EVENT_STATES,
  EVENT_FAMILIES,
  FIAT_EVENT_FAMILIES,
  FIAT_EVENT_STATES,
  LEGACY_EVENT_FAMILIES,
  type CustodyEventState,
  type EventFamily,
  type FiatEventFamily,
  type FiatEventState,
  type LegacyEventFamily,
  type NormalizedEventName,
  type YcEventName,
  normalizeEventName,
} from "./core/events/names.js";
export { CUSTODY_STATUSES, type CustodyStatus, isCustodyStatus } from "./core/events/status.js";
export { eventKey } from "./core/events/event-key.js";
export {
  type PayloadError,
  type PayloadErrorCode,
  type YcCustodyWebhookPayload,
  type YcFiatWebhookPayload,
  type YcWebhookEvent,
  parseWebhookPayload,
} from "./core/events/payloads.js";
