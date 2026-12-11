/** `yellowcard-webhook-kit/express`: Express route handler (FR-11). No runtime dependency on Express. */
export {
  type ExpressLikeRequest,
  type ExpressLikeResponse,
  type ExpressWebhookOptions,
  yellowCardWebhook,
} from "./adapters/http/express.js";
export type { NodeLikeRequest, WebhookReceiverLike } from "./adapters/http/shared.js";
