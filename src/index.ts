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

// FR-10: logging and metrics hooks
export {
  type LogFields,
  type LogLevel,
  type Logger,
  type MetricName,
  type MetricTags,
  type Metrics,
  noopLogger,
  noopMetrics,
} from "./core/obs/hooks.js";
export type { HeadersInput } from "./core/internal/headers.js";

// FR-2/FR-3: fast-ack receiver and queue
export type { EventQueue, EventSource, Lease, LeaseOptions, NewQueuedEvent, QueuedEvent } from "./core/receive/queue.js";
export {
  type IncomingWebhook,
  type ReceiveErrorCode,
  type ReceiveRejectCode,
  type ReceiveResult,
  type WebhookReceiverOptions,
  WebhookReceiver,
} from "./core/receive/receiver.js";

// FR-4/FR-5: worker, idempotency, authoritative fetch
export {
  type AtomicIdempotencyStore,
  type IdempotencyStore,
  type ProcessedRecord,
  isAtomicIdempotencyStore,
} from "./core/process/idempotency.js";
export type { TransactionLookup, TransactionsClient, YcTransaction } from "./core/process/transactions.js";
export {
  type BatchResult,
  type EventHandler,
  type HandlerContext,
  type ProcessorOptions,
  Processor,
  TransactionNotFoundError,
} from "./core/process/processor.js";

// In-memory stores (dev/tests; not durable)
export { type DeadLetter, type MemoryStoreOptions, MemoryEventQueue, MemoryIdempotencyStore } from "./core/store/memory.js";
export { UnsupportedLookupError } from "./core/process/transactions.js";

// FR-5/FR-6: Yellow Card API client (YcHmacV1-signed)
export {
  PRODUCTION_BASE_URL,
  SANDBOX_BASE_URL,
  type YellowCardClientOptions,
  YellowCardClient,
  parseRetryAfter,
} from "./core/api/client.js";
export { YellowCardApiError } from "./core/api/errors.js";
export type {
  CallbackConfig,
  CallbackConfigInput,
  CreateWebhookInput,
  WebhookSubscription,
  CustodyTransaction,
  FiatTransaction,
  ListTransactionsParams,
  Pagination,
  ReconReport,
  ReconReportParams,
  TransactionsPage,
} from "./core/api/types.js";

// FR-6: reconciler
export {
  type CustodyTransactionSource,
  type ReconcileFilters,
  type ReconcileResult,
  type ReconcilerOptions,
  type RecoveredEvent,
  Reconciler,
} from "./core/reconcile/reconciler.js";

// FR-7: travel-rule callback
export {
  API_KEY_HEADER,
  TRAVEL_RULE_TIMEOUT_MS,
  type IncomingCallback,
  type TravelRuleCallbackOptions,
  type TravelRuleErrorCode,
  type TravelRuleOriginator,
  type TravelRuleRejectCode,
  type TravelRuleResult,
  type VaultOwnerResolver,
  TravelRuleCallback,
} from "./core/travelrule/callback.js";
export { toIsoAlpha2 } from "./core/travelrule/countries.js";
