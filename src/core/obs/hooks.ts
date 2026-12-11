/**
 * Logging and metrics hook points (FR-10). The kit never depends on a vendor:
 * pass a logger and metrics sink that forward to whatever you use.
 *
 * The kit only logs codes, event keys, transaction ids and counts. It never
 * logs payloads, signatures, secrets or travel-rule data.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Readonly<Record<string, string | number | boolean | undefined>>;

export interface Logger {
  log(level: LogLevel, message: string, fields?: LogFields): void;
}

export type MetricName =
  | "webhook.received"
  | "webhook.verified"
  | "webhook.rejected"
  | "webhook.enqueued"
  | "webhook.duplicate"
  | "webhook.enqueue_failed"
  | "event.processed"
  | "event.deduped"
  | "event.retried"
  | "event.dead_lettered"
  | "event.handler_ms"
  | "reconcile.run"
  | "reconcile.failed"
  | "reconcile.scanned"
  | "reconcile.gap_recovered"
  | "travelrule.received"
  | "travelrule.resolved"
  | "travelrule.not_found"
  | "travelrule.rejected"
  | "travelrule.failed"
  | "travelrule.latency_ms";

export type MetricTags = Readonly<Record<string, string>>;

export interface Metrics {
  increment(name: MetricName, value?: number, tags?: MetricTags): void;
  timing(name: MetricName, milliseconds: number, tags?: MetricTags): void;
}

export const noopLogger: Logger = { log: () => undefined };
export const noopMetrics: Metrics = { increment: () => undefined, timing: () => undefined };

/** Runs a hook without letting a faulty logger or metrics sink break the request path. */
export function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Observability must never change the outcome of receiving or processing.
  }
}
