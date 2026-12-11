/** `yellowcard-webhook-kit/next`: Next.js App Router route handlers (FR-7, FR-11). Web APIs only; edge-compatible. */
export {
  type CronRouteOptions,
  type NextWebhookOptions,
  yellowCardCronRoute,
  yellowCardTravelRuleRoute,
  yellowCardWebhookRoute,
} from "./adapters/http/next.js";
export type { NodeLikeRequest, TravelRuleCallbackLike, WebhookReceiverLike } from "./adapters/http/shared.js";
