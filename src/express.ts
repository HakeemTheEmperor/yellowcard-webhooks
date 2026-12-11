/** `yellowcard-webhook-kit/express`: Express route handlers (FR-7, FR-11). No runtime dependency on Express. */
export {
  type ExpressLikeJsonResponse,
  type ExpressLikeRequest,
  type ExpressLikeResponse,
  type ExpressWebhookOptions,
  yellowCardTravelRule,
  yellowCardWebhook,
} from "./adapters/http/express.js";
export type { NodeLikeRequest, TravelRuleCallbackLike, WebhookReceiverLike } from "./adapters/http/shared.js";
