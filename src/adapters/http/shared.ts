import type { HeadersInput } from "../../core/internal/headers.js";
import type { IncomingWebhook, ReceiveResult } from "../../core/receive/receiver.js";
import type { IncomingCallback, TravelRuleResult } from "../../core/travelrule/callback.js";

/** Anything with the receiver's `handle` method, e.g. a `WebhookReceiver`. */
export interface WebhookReceiverLike {
  handle(request: IncomingWebhook): Promise<ReceiveResult>;
}

/** Anything with the travel-rule callback's `handle` method, e.g. a `TravelRuleCallback`. */
export interface TravelRuleCallbackLike {
  handle(request: IncomingCallback): Promise<TravelRuleResult>;
}

/** Shown when a framework handed over a parsed body instead of the raw bytes. */
export const RAW_BODY_REQUIRED =
  "Yellow Card webhook signatures are computed over the raw request body, but this route received a parsed body. ";

/** Node-style request fields shared by Express and NestJS (Express or Fastify platform). */
export interface NodeLikeRequest {
  readonly headers: HeadersInput;
  readonly socket?: { readonly remoteAddress?: string | undefined } | undefined;
}

export function socketAddress(request: NodeLikeRequest): string | undefined {
  return request.socket?.remoteAddress;
}
