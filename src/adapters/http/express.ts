import { type NodeLikeRequest, RAW_BODY_REQUIRED, type WebhookReceiverLike, socketAddress } from "./shared.js";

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
    const rawBody = request.body instanceof Uint8Array ? request.body : request.rawBody instanceof Uint8Array ? request.rawBody : undefined;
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
