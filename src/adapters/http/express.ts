import { type NodeLikeRequest, RAW_BODY_REQUIRED, type TravelRuleCallbackLike, type WebhookReceiverLike, socketAddress } from "./shared.js";

/** The parts of an Express (4 or 5) request the handler reads. */
export interface ExpressLikeRequest extends NodeLikeRequest {
  readonly body?: unknown;
  /** Set by a `verify` hook on `express.json()`, if you use one instead of `express.raw()`. */
  readonly rawBody?: unknown;
}

/** The parts of an Express response the handler uses. */
export interface ExpressLikeResponse {
  status(code: number): { end(): unknown };
}

export interface ExpressWebhookOptions<Req extends ExpressLikeRequest = ExpressLikeRequest> {
  /**
   * The peer address used for the IP allowlist. Defaults to the socket address.
   * Behind a proxy, return the address your proxy reports (e.g. `req.ip` with
   * Express's `trust proxy` configured) and never a raw client-supplied header.
   */
  readonly getRemoteAddress?: (request: Req) => string | null | undefined;
}

/**
 * Express route handler for Yellow Card webhooks (FR-11). Mount it with a raw
 * body parser, so the signature can be checked over the exact bytes:
 *
 * ```ts
 * app.post("/yellowcard/webhooks", express.raw({ type: "*\/*" }), yellowCardWebhook(receiver));
 * ```
 *
 * Responds with the receiver's status and an empty body. If the body was
 * already parsed (e.g. a global `express.json()` ran first), it passes an
 * error to `next` instead of guessing at the original bytes.
 */
export function yellowCardWebhook<Req extends ExpressLikeRequest = ExpressLikeRequest>(
  receiver: WebhookReceiverLike,
  options: ExpressWebhookOptions<Req> = {},
): (request: Req, response: ExpressLikeResponse, next: (error?: unknown) => void) => void {
  return (request, response, next) => {
    const rawBody = rawBodyOf(request);
    if (!rawBody) {
      next(new Error(`${RAW_BODY_REQUIRED}Mount express.raw({ type: "*/*" }) on this route, before any JSON parser.`));
      return;
    }
    const remoteAddress = options.getRemoteAddress ? options.getRemoteAddress(request) : socketAddress(request);
    receiver
      .handle({ rawBody, headers: request.headers, remoteAddress })
      .then((result) => {
        response.status(result.status).end();
      })
      .catch(next);
  };
}

/** The parts of an Express response the travel-rule handler uses. */
export interface ExpressLikeJsonResponse {
  status(code: number): { end(): unknown; json(body: unknown): unknown };
}

/**
 * Express route handler for the travel-rule callback (FR-7). Mount it with a
 * raw body parser, like the webhook route:
 *
 * ```ts
 * app.post("/yellowcard/travel-rule", express.raw({ type: "*\/*" }), yellowCardTravelRule(callback));
 * ```
 *
 * Answers 200 with `{ firstname, lastname, country }`, or a bare status with no body.
 */
export function yellowCardTravelRule<Req extends ExpressLikeRequest = ExpressLikeRequest>(
  callback: TravelRuleCallbackLike,
  options: ExpressWebhookOptions<Req> = {},
): (request: Req, response: ExpressLikeJsonResponse, next: (error?: unknown) => void) => void {
  return (request, response, next) => {
    const rawBody = rawBodyOf(request);
    if (!rawBody) {
      next(new Error(`${RAW_BODY_REQUIRED}Mount express.raw({ type: "*/*" }) on this route, before any JSON parser.`));
      return;
    }
    const remoteAddress = options.getRemoteAddress ? options.getRemoteAddress(request) : socketAddress(request);
    callback
      .handle({ rawBody, headers: request.headers, remoteAddress })
      .then((result) => {
        if (result.outcome === "resolved") response.status(200).json(result.body);
        else response.status(result.status).end();
      })
      .catch(next);
  };
}

function rawBodyOf(request: ExpressLikeRequest): Uint8Array | undefined {
  if (request.body instanceof Uint8Array) return request.body;
  if (request.rawBody instanceof Uint8Array) return request.rawBody;
  return undefined;
}
