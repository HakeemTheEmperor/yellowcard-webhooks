import { eventKey } from "../events/event-key.js";
import type { BinaryInput } from "../internal/bytes.js";
import { type HeadersInput, readHeader } from "../internal/headers.js";
import { type Logger, type Metrics, noopLogger, noopMetrics, safely } from "../obs/hooks.js";
import { isIpAllowed } from "../signature/ip.js";
import type { SecretLookup } from "../signature/secrets.js";
import { SIGNATURE_HEADER, type WebhookVerifyErrorCode, verifyWebhookSignature } from "../signature/verify.js";
import type { EventQueue } from "./queue.js";

export interface WebhookReceiverOptions {
  /** API key id → secret. Cache secrets from a remote secret manager: lookups sit on the request path. */
  readonly secrets: SecretLookup;
  readonly queue: EventQueue;
  /** Yellow Card's static webhook IP(s). When set, requests from other addresses are rejected (FR-1). */
  readonly allowlistIps?: readonly string[];
  /** Called after an event is newly stored, e.g. to wake the worker: `onEnqueued: () => processor.notify()`. */
  readonly onEnqueued?: (key: string) => void;
  readonly logger?: Logger;
  readonly metrics?: Metrics;
  /** Clock, injectable for tests. */
  readonly now?: () => Date;
}

export interface IncomingWebhook {
  /** The exact request body bytes as received. */
  readonly rawBody: BinaryInput;
  readonly headers: HeadersInput;
  /** The peer address, required when `allowlistIps` is set. */
  readonly remoteAddress?: string | null;
}

export type ReceiveErrorCode = "secret_lookup_failed" | "enqueue_failed";

export type ReceiveRejectCode = WebhookVerifyErrorCode | "duplicate_signature_header" | "ip_not_allowed" | "unkeyable_payload";

/**
 * What to answer Yellow Card with. Send `status` with an empty body; there is
 * no response body for webhooks. Rejections never echo request content.
 */
export type ReceiveResult =
  | { readonly outcome: "accepted"; readonly status: 200; readonly key: string }
  | { readonly outcome: "duplicate"; readonly status: 200; readonly key: string }
  | { readonly outcome: "rejected"; readonly status: 400 | 401 | 403; readonly code: ReceiveRejectCode }
  | { readonly outcome: "error"; readonly status: 503; readonly code: ReceiveErrorCode };

/**
 * The fast-ack webhook receiver (FR-2): verify, store, acknowledge. No
 * business logic runs here; the worker processes stored events.
 *
 * - 200 once the event is durably stored (or was already stored).
 * - 401 if verification fails, 403 if the IP allowlist rejects the peer.
 * - 400 if an authentic payload lacks the `id`/`status` needed to key it; the
 *   reconciler recovers that transaction from Yellow Card's records.
 * - 503 if the event cannot be stored (queue or secret lookup failure), so the response stays honest.
 *
 * `handle` never throws; every failure maps to a status.
 */
export class WebhookReceiver {
  readonly #options: WebhookReceiverOptions;
  readonly #logger: Logger;
  readonly #metrics: Metrics;
  readonly #now: () => Date;

  constructor(options: WebhookReceiverOptions) {
    this.#options = options;
    this.#logger = options.logger ?? noopLogger;
    this.#metrics = options.metrics ?? noopMetrics;
    this.#now = options.now ?? (() => new Date());
  }

  async handle(request: IncomingWebhook): Promise<ReceiveResult> {
    this.#count("webhook.received");
    const receivedAt = this.#now();

    const { allowlistIps } = this.#options;
    if (allowlistIps && !isIpAllowed(request.remoteAddress, allowlistIps)) {
      return this.#reject(403, "ip_not_allowed");
    }

    const header = readHeader(request.headers, SIGNATURE_HEADER);
    if (header.kind === "multiple") return this.#reject(401, "duplicate_signature_header");

    let verified;
    try {
      verified = await verifyWebhookSignature({
        rawBody: request.rawBody,
        signature: header.kind === "single" ? header.value : undefined,
        secrets: this.#options.secrets,
      });
    } catch {
      // Only a throwing secret lookup gets here. Answer non-2xx so the failure is visible.
      this.#log("error", "Secret lookup failed while verifying a webhook.");
      return this.#fail("secret_lookup_failed");
    }
    if (!verified.ok) return this.#reject(401, verified.error.code);
    this.#count("webhook.verified");

    const { payload } = verified.value;
    const { id, status, event } = payload;
    if (typeof id !== "string" || id === "" || typeof status !== "string" || status === "") {
      return this.#reject(400, "unkeyable_payload");
    }

    const key = eventKey(id, status);
    let enqueued: boolean;
    try {
      ({ enqueued } = await this.#options.queue.enqueue({
        key,
        id,
        status,
        event: typeof event === "string" ? event : null,
        source: "webhook",
        payload,
        receivedAt,
      }));
    } catch {
      this.#log("error", "Queue rejected a verified webhook.", { key, id });
      return this.#fail("enqueue_failed");
    }

    if (!enqueued) {
      this.#count("webhook.duplicate");
      this.#log("debug", "Duplicate webhook acknowledged.", { key, id });
      return { outcome: "duplicate", status: 200, key };
    }

    this.#count("webhook.enqueued");
    this.#log("debug", "Webhook stored.", { key, id });
    const { onEnqueued } = this.#options;
    if (onEnqueued) safely(() => { onEnqueued(key); });
    return { outcome: "accepted", status: 200, key };
  }

  #reject(status: 400 | 401 | 403, code: ReceiveRejectCode): ReceiveResult {
    safely(() => { this.#metrics.increment("webhook.rejected", 1, { code }); });
    this.#log("warn", "Webhook rejected.", { code, status });
    return { outcome: "rejected", status, code };
  }

  #fail(code: ReceiveErrorCode): ReceiveResult {
    safely(() => { this.#metrics.increment("webhook.enqueue_failed", 1, { code }); });
    return { outcome: "error", status: 503, code };
  }

  #count(name: Parameters<Metrics["increment"]>[0]): void {
    safely(() => { this.#metrics.increment(name); });
  }

  #log(level: Parameters<Logger["log"]>[0], message: string, fields?: Parameters<Logger["log"]>[2]): void {
    safely(() => { this.#logger.log(level, message, fields); });
  }
}
