/** `yellowcard-webhook-kit/next`: Next.js App Router route handlers (FR-11). Web APIs only; edge-compatible. */
export {
  type CronRouteOptions,
  type NextWebhookOptions,
  yellowCardCronRoute,
  yellowCardWebhookRoute,
} from "./adapters/http/next.js";
export type { NodeLikeRequest, WebhookReceiverLike } from "./adapters/http/shared.js";
