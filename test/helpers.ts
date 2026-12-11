import { createHmac } from "node:crypto";
import type { LogFields, LogLevel, Logger, MetricName, MetricTags, Metrics } from "../src/index.js";
import { TEST_API_KEY_ID, TEST_SECRET, custodyPayload } from "./fixtures.js";

export const secrets = { [TEST_API_KEY_ID]: TEST_SECRET };

/** A raw body and headers signed the way Yellow Card signs webhooks (computed with node:crypto). */
export function signedWebhook(payload: Record<string, unknown>, secret = TEST_SECRET) {
  const rawBody = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(rawBody).digest("base64");
  return { rawBody, headers: { "x-yc-signature": signature } };
}

/** A custody send event at a given status. */
export function custodyEvent(status: "created" | "processing" | "complete" | "failed", overrides: Record<string, unknown> = {}) {
  return { ...custodyPayload, status, event: `CUSTODY.${status.toUpperCase()}`, ...overrides };
}

export class RecordingMetrics implements Metrics {
  readonly counts = new Map<string, number>();
  readonly tagged: { name: MetricName; tags: MetricTags | undefined }[] = [];
  readonly timings: { name: MetricName; ms: number }[] = [];

  increment(name: MetricName, value = 1, tags?: MetricTags): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + value);
    this.tagged.push({ name, tags });
  }

  timing(name: MetricName, ms: number): void {
    this.timings.push({ name, ms });
  }

  count(name: MetricName): number {
    return this.counts.get(name) ?? 0;
  }
}

export class RecordingLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = [];

  log(level: LogLevel, message: string, fields?: LogFields): void {
    this.entries.push({ level, message, fields });
  }

  /** Everything logged, as one string, for leak assertions. */
  dump(): string {
    return JSON.stringify(this.entries);
  }
}

/** A controllable clock in epoch milliseconds. */
export function fakeClock(start = Date.parse("2026-12-11T10:00:00Z")) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
