import { describe, expect, it, vi } from "vitest";
import {
  type EventHandler,
  type EventQueue,
  type HandlerContext,
  MemoryEventQueue,
  MemoryIdempotencyStore,
  Processor,
  type ProcessorOptions,
  type TransactionsClient,
  UnsupportedLookupError,
  WebhookReceiver,
  type YcWebhookEvent,
  eventKey,
} from "../src/index.js";
import { fiatPayload } from "./fixtures.js";
import { RecordingLogger, RecordingMetrics, custodyEvent, fakeClock, secrets, signedWebhook } from "./helpers.js";

function setup(options: Partial<ProcessorOptions> = {}) {
  const clock = fakeClock();
  const queue = new MemoryEventQueue({ now: clock.now });
  const idempotency = new MemoryIdempotencyStore();
  const metrics = new RecordingMetrics();
  const logger = new RecordingLogger();
  const calls: { event: YcWebhookEvent; context: HandlerContext }[] = [];
  const handler: EventHandler = (event, context) => {
    calls.push({ event, context });
  };
  const receiver = new WebhookReceiver({ secrets, queue });
  const processor = new Processor({ queue, idempotency, handler, metrics, logger, random: () => 0, ...options });
  const deliver = (payload: Record<string, unknown>) => receiver.handle(signedWebhook(payload));
  return { clock, queue, idempotency, metrics, logger, calls, processor, deliver };
}

describe("Processor", () => {
  it("hands the handler the parsed event and records the key", async () => {
    const { processor, deliver, calls, idempotency, queue } = setup();
    await deliver(fiatPayload);
    expect(await processor.drain()).toMatchObject({ leased: 1, processed: 1 });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.event).toMatchObject({ kind: "fiat", name: { kind: "known", name: "RECEIVE.FAILED" } });
    expect(calls[0]?.context).toMatchObject({ key: eventKey(fiatPayload.id, "failed"), source: "webhook", attempt: 1 });
    expect(calls[0]?.context.record).toBeUndefined();
    expect(idempotency.get(eventKey(fiatPayload.id, "failed"))).toMatchObject({
      id: fiatPayload.id,
      status: "failed",
      sequenceId: fiatPayload.sequenceId,
      source: "webhook",
    });
    expect(queue.size).toBe(0);
  });

  it("normalizes legacy event names before the handler sees them (D4)", async () => {
    const { processor, deliver, calls } = setup();
    await deliver({ ...fiatPayload, event: "COLLECTION.FAILED" });
    await processor.drain();
    expect(calls[0]?.event.name).toMatchObject({ name: "RECEIVE.FAILED", legacyName: "COLLECTION.FAILED" });
  });

  it("invokes the handler once when the same event is delivered twice", async () => {
    const { processor, deliver, calls, metrics } = setup();
    await deliver(fiatPayload);
    await processor.drain();
    // Redelivered after the first was processed and removed from the queue.
    expect((await deliver(fiatPayload)).outcome).toBe("accepted");
    expect(await processor.drain()).toMatchObject({ leased: 1, deduped: 1, processed: 0 });
    expect(calls).toHaveLength(1);
    expect(metrics.count("event.deduped")).toBe(1);
  });

  it("invokes the handler once for each status of a custody send (D6)", async () => {
    const { processor, deliver, calls } = setup();
    for (const status of ["created", "processing", "complete"] as const) await deliver(custodyEvent(status));
    await deliver(custodyEvent("complete"));
    await processor.drain();
    expect(calls.map((c) => c.event.payload.status)).toEqual(["created", "processing", "complete"]);
  });

  it("does not double-apply when it crashes between the effect and recording the key", async () => {
    const { queue, idempotency, clock, deliver } = setup();
    const ledger = new Set<string>(); // the integrator's idempotent effect
    const effect = vi.fn((event: YcWebhookEvent) => {
      ledger.add(event.payload.id);
    });
    let crashes = 1;
    const crashingStore = {
      has: (key: string) => idempotency.has(key),
      markProcessed: (record: Parameters<typeof idempotency.markProcessed>[0]) => {
        if (crashes-- > 0) return Promise.reject(new Error("process died"));
        return idempotency.markProcessed(record);
      },
    };
    const processor = new Processor({ queue, idempotency: crashingStore, handler: effect, random: () => 0 });

    await deliver(fiatPayload);
    expect(await processor.drain()).toMatchObject({ retried: 1 });
    clock.advance(60_000);
    expect(await processor.drain()).toMatchObject({ processed: 1 });

    expect(effect).toHaveBeenCalledTimes(2); // at-least-once (D1)...
    expect(ledger.size).toBe(1); // ...but the idempotent effect applied once
    expect(await idempotency.has(eventKey(fiatPayload.id, "failed"))).toBe(true);
  });

  it("dedupes when it crashes after recording the key but before acking", async () => {
    const { queue, idempotency, clock, deliver } = setup();
    let lostAcks = 1;
    const flakyQueue: EventQueue = {
      enqueue: (e) => queue.enqueue(e),
      lease: (o) => queue.lease(o),
      ack: (l) => (lostAcks-- > 0 ? Promise.reject(new Error("connection reset")) : queue.ack(l)),
      release: () => Promise.resolve(false), // the crashed worker never releases
      deadLetter: (l, r) => queue.deadLetter(l, r),
    };
    const handler = vi.fn();
    const processor = new Processor({ queue: flakyQueue, idempotency, handler, visibilityTimeoutMs: 30_000 });

    await deliver(fiatPayload);
    await processor.drain();
    clock.advance(30_000); // lease expires
    expect(await processor.drain()).toMatchObject({ deduped: 1 });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(queue.size).toBe(0);
  });

  it("retries a failing handler with exponential backoff, then succeeds", async () => {
    let failures = 2;
    const attempts: number[] = [];
    const { processor, deliver, clock, metrics } = setup({
      retry: { baseDelayMs: 1000 },
      handler: (_e, ctx) => {
        attempts.push(ctx.attempt);
        if (failures-- > 0) throw new Error("downstream unavailable");
      },
    });
    await deliver(fiatPayload);

    expect(await processor.drain()).toMatchObject({ retried: 1 });
    clock.advance(499); // attempt 1 → 1000 ms × jitter 0.5 = 500 ms
    expect(await processor.drain()).toMatchObject({ leased: 0 });
    clock.advance(1);
    expect(await processor.drain()).toMatchObject({ retried: 1 });
    clock.advance(1000); // attempt 2 → 2000 ms × 0.5
    expect(await processor.drain()).toMatchObject({ processed: 1 });

    expect(attempts).toEqual([1, 2, 3]);
    expect(metrics.count("event.retried")).toBe(2);
  });

  it("caps the backoff delay", async () => {
    const releases: number[] = [];
    const { queue, idempotency, deliver } = setup();
    const spyQueue: EventQueue = {
      enqueue: (e) => queue.enqueue(e),
      lease: (o) => queue.lease(o),
      ack: (l) => queue.ack(l),
      release: (l, o) => {
        releases.push(o.delayMs);
        return queue.release(l, { delayMs: 0 });
      },
      deadLetter: (l, r) => queue.deadLetter(l, r),
    };
    const processor = new Processor({
      queue: spyQueue,
      idempotency,
      handler: () => Promise.reject(new Error("x")),
      maxAttempts: 6,
      retry: { baseDelayMs: 1000, maxDelayMs: 5000 },
      random: () => 1,
    });
    await deliver(fiatPayload);
    await processor.drain();
    expect(releases).toEqual([1000, 2000, 4000, 5000, 5000]);
  });

  it("dead-letters after maxAttempts, keeping the event", async () => {
    const { processor, deliver, queue, metrics, logger, clock } = setup({
      maxAttempts: 3,
      retry: { baseDelayMs: 1000, maxDelayMs: 1000 },
      handler: () => {
        throw new TypeError("bug in handler for Jane Doe");
      },
    });
    await deliver(fiatPayload);
    for (let i = 0; i < 3; i++) {
      await processor.drain();
      clock.advance(1000);
    }
    expect(queue.deadLetters()).toMatchObject([{ reason: "max_attempts: TypeError: bug in handler for Jane Doe" }]);
    expect(queue.size).toBe(0);
    expect(metrics.count("event.dead_lettered")).toBe(1);
    expect(logger.dump()).not.toContain("Jane"); // logs carry the error name, not its message
  });

  it("dead-letters an unparseable payload immediately without calling the handler", async () => {
    const handler = vi.fn();
    const { processor, deliver, queue } = setup({ handler });
    await deliver({ ...custodyEvent("complete"), amount: "250" });
    expect(await processor.drain()).toMatchObject({ deadLettered: 1 });
    expect(handler).not.toHaveBeenCalled();
    expect(queue.deadLetters()[0]?.reason).toMatch(/^invalid_payload: .*"amount"/);
  });

  describe("fetchAuthoritative (FR-5)", () => {
    it("passes the authoritative record to the handler", async () => {
      const getTransaction = vi.fn<TransactionsClient["getTransaction"]>(() =>
        Promise.resolve({ id: "b3f1c0e2-7d4a-4f1b-9a2e-5c8d1f0e7a44", status: "complete", transactionHash: "0xabc" }),
      );
      const { processor, deliver, calls } = setup({ fetchAuthoritative: true, transactions: { getTransaction } });
      await deliver(custodyEvent("complete"));
      await processor.drain();
      expect(getTransaction).toHaveBeenCalledWith({
        id: "b3f1c0e2-7d4a-4f1b-9a2e-5c8d1f0e7a44",
        sequenceId: "partner-ref-001",
        kind: "custody",
        family: "CUSTODY",
      });
      expect(calls[0]?.context.record).toMatchObject({ transactionHash: "0xabc" });
    });

    it("retries when the record is not found or the fetch fails", async () => {
      const getTransaction = vi
        .fn<TransactionsClient["getTransaction"]>()
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("429"))
        .mockResolvedValue({ id: fiatPayload.id, status: "failed" });
      const handler = vi.fn();
      const { processor, deliver, clock } = setup({ handler, fetchAuthoritative: true, transactions: { getTransaction } });
      await deliver(fiatPayload);
      for (let i = 0; i < 3; i++) {
        await processor.drain();
        clock.advance(10_000);
      }
      expect(getTransaction).toHaveBeenCalledTimes(3);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("handles the event without a record when no endpoint serves it", async () => {
      const getTransaction = vi.fn<TransactionsClient["getTransaction"]>(() => Promise.reject(new UnsupportedLookupError("no endpoint")));
      const { processor, deliver, calls } = setup({ fetchAuthoritative: true, transactions: { getTransaction } });
      await deliver({ ...fiatPayload, event: "CONVERT.COMPLETE", status: "complete" });
      expect(await processor.drain()).toMatchObject({ processed: 1 });
      expect(getTransaction).toHaveBeenCalledWith(expect.objectContaining({ kind: "fiat", family: "CONVERT" }));
      expect(calls[0]?.context.record).toBeUndefined();
    });

    it("does not fetch when the option is off, even with a client", async () => {
      const getTransaction = vi.fn();
      const { processor, deliver } = setup({ transactions: { getTransaction } });
      await deliver(fiatPayload);
      await processor.drain();
      expect(getTransaction).not.toHaveBeenCalled();
    });

    it("requires a client", () => {
      expect(() => new Processor({ queue: new MemoryEventQueue(), idempotency: new MemoryIdempotencyStore(), handler: vi.fn(), fetchAuthoritative: true })).toThrow(
        TypeError,
      );
    });
  });

  it("processes up to `concurrency` events in parallel", async () => {
    let active = 0;
    let peak = 0;
    const { processor, deliver } = setup({
      concurrency: 3,
      handler: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      },
    });
    for (let i = 0; i < 7; i++) await deliver({ ...fiatPayload, id: `tx-${String(i)}` });
    expect(await processor.drain()).toMatchObject({ leased: 7, processed: 7 });
    expect(peak).toBe(3);
  });

  it("rejects invalid numeric options", () => {
    const base = { queue: new MemoryEventQueue(), idempotency: new MemoryIdempotencyStore(), handler: vi.fn() };
    expect(() => new Processor({ ...base, concurrency: 0 })).toThrow(TypeError);
    expect(() => new Processor({ ...base, visibilityTimeoutMs: Number.NaN })).toThrow(TypeError);
  });

  describe("polling loop", () => {
    it("processes events once started and stops cleanly", async () => {
      const queue = new MemoryEventQueue();
      const handler = vi.fn();
      const processor = new Processor({ queue, idempotency: new MemoryIdempotencyStore(), handler, pollIntervalMs: 5 });
      const receiver = new WebhookReceiver({ secrets, queue });
      processor.start();
      processor.start(); // idempotent
      await receiver.handle(signedWebhook(fiatPayload));
      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledTimes(1);
      });
      await processor.stop();

      await receiver.handle(signedWebhook({ ...fiatPayload, id: "after-stop" }));
      await new Promise((r) => setTimeout(r, 30));
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("wakes immediately on notify instead of waiting for the poll interval", async () => {
      const queue = new MemoryEventQueue();
      const handler = vi.fn();
      const processor = new Processor({ queue, idempotency: new MemoryIdempotencyStore(), handler, pollIntervalMs: 60_000 });
      const receiver = new WebhookReceiver({ secrets, queue, onEnqueued: () => { processor.notify(); } });
      processor.start();
      await new Promise((r) => setTimeout(r, 10)); // first empty poll done; next is a minute away

      await receiver.handle(signedWebhook(fiatPayload));
      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledTimes(1);
      }, { timeout: 500 });
      await processor.stop();
    });

    it("keeps running when leasing fails", async () => {
      const queue = new MemoryEventQueue();
      let failures = 2;
      const flaky: EventQueue = {
        enqueue: (e) => queue.enqueue(e),
        lease: (o) => (failures-- > 0 ? Promise.reject(new Error("db down")) : queue.lease(o)),
        ack: (l) => queue.ack(l),
        release: (l, o) => queue.release(l, o),
        deadLetter: (l, r) => queue.deadLetter(l, r),
      };
      const handler = vi.fn();
      const logger = new RecordingLogger();
      const processor = new Processor({ queue: flaky, idempotency: new MemoryIdempotencyStore(), handler, pollIntervalMs: 5, logger });
      await new WebhookReceiver({ secrets, queue }).handle(signedWebhook(fiatPayload));
      processor.start();
      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledTimes(1);
      });
      await processor.stop();
      expect(logger.entries.filter((e) => e.level === "error")).toHaveLength(2);
    });
  });
});
