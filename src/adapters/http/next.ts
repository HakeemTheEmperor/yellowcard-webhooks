import type { TravelRuleCallbackLike, WebhookReceiverLike } from "./shared.js";

export interface NextWebhookOptions {
  /**
   * The peer address used for the IP allowlist. Route handlers do not expose
   * the socket, so with `allowlistIps` set you must supply this, e.g. from a
   * header your platform sets and clients cannot forge (`x-real-ip` on Vercel).
   */
  readonly getRemoteAddress?: (request: Request) => string | null | undefined;
}

/**
 * Next.js App Router route handler for Yellow Card webhooks (FR-11). Uses
 * only Web APIs, so it also runs on the edge runtime. Route handlers receive
 * the raw body, so no configuration is needed:
 *
 * ```ts
 * // app/api/yellowcard/webhooks/route.ts
 * export const POST = yellowCardWebhookRoute(receiver);
 * ```
 *
 * On serverless platforms, in-memory stores do not survive between
 * invocations: use a durable queue, and run the worker and reconciler from a
 * scheduled route (see `yellowCardCronRoute`).
 */
export function yellowCardWebhookRoute(receiver: WebhookReceiverLike, options: NextWebhookOptions = {}): (request: Request) => Promise<Response> {
  return async (request) => {
    const rawBody = new Uint8Array(await request.arrayBuffer());
    const result = await receiver.handle({
      rawBody,
      headers: request.headers,
      remoteAddress: options.getRemoteAddress?.(request) ?? null,
    });
    return new Response(null, { status: result.status });
  };
}

/**
 * Next.js route handler for the travel-rule callback (FR-7):
 *
 * ```ts
 * // app/api/yellowcard/travel-rule/route.ts
 * export const POST = yellowCardTravelRuleRoute(callback);
 * ```
 *
 * Answers 200 with `{ firstname, lastname, country }`, or a bare status with
 * no body. Avoid cold starts on this route: Yellow Card fails the send if it
 * gets no answer within 10 seconds.
 */
export function yellowCardTravelRuleRoute(
  callback: TravelRuleCallbackLike,
  options: NextWebhookOptions = {},
): (request: Request) => Promise<Response> {
  return async (request) => {
    const rawBody = new Uint8Array(await request.arrayBuffer());
    const result = await callback.handle({
      rawBody,
      headers: request.headers,
      remoteAddress: options.getRemoteAddress?.(request) ?? null,
    });
    return result.outcome === "resolved" ? Response.json(result.body) : new Response(null, { status: result.status });
  };
}

export interface CronRouteOptions {
  /** Drained on each call, e.g. a `Processor`. */
  readonly processor?: { drain(): Promise<unknown> };
  /** Run once on each call, e.g. a `Reconciler`. Runs before the processor drains, so recovered events are processed in the same call. */
  readonly reconciler?: { runOnce(): Promise<unknown> };
  /**
   * Required. Return true only for your scheduler, e.g. compare the
   * `authorization` header with `Bearer ${process.env.CRON_SECRET}`.
   */
  readonly authorize: (request: Request) => boolean | Promise<boolean>;
}

/**
 * A route that runs the reconciler and drains the worker once per call, for
 * serverless deployments where no long-running loop is possible:
 *
 * ```ts
 * // app/api/yellowcard/cron/route.ts
 * export const GET = yellowCardCronRoute({ processor, reconciler, authorize: (req) =>
 *   req.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}` });
 * ```
 *
 * Responds 401 if unauthorized, 200 with a JSON summary of counts on
 * success, and 500 if a step failed. The summary has counts only, no event data.
 */
export function yellowCardCronRoute(options: CronRouteOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    if (!(await options.authorize(request))) return new Response(null, { status: 401 });
    try {
      const reconciled = await options.reconciler?.runOnce();
      const processed = await options.processor?.drain();
      return Response.json({ reconciled: summarize(reconciled), processed: summarize(processed) });
    } catch {
      return new Response(null, { status: 500 });
    }
  };
}

/** Keeps numeric fields and counts arrays, so nothing beyond counts reaches the response. */
function summarize(result: unknown): Record<string, number> | null {
  if (typeof result !== "object" || result === null) return null;
  const summary: Record<string, number> = {};
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === "number") summary[key] = value;
    else if (Array.isArray(value)) summary[key] = value.length;
  }
  return summary;
}
