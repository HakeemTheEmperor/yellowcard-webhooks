/** `yellowcard-webhook-kit/nestjs`: NestJS module (FR-11). Requires `@nestjs/common` (peer dependency). */
export {
  type NestLikeRequest,
  type Startable,
  type YellowCardModuleAsyncOptions,
  type YellowCardModuleOptions,
  YELLOWCARD_MODULE_OPTIONS,
  YellowCardWebhookModule,
} from "./adapters/http/nestjs.js";
export type { NodeLikeRequest, TravelRuleCallbackLike, WebhookReceiverLike } from "./adapters/http/shared.js";
