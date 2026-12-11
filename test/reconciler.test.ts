import { describe, expect, it, vi } from "vitest";
import {
  type CustodyTransaction,
  type CustodyTransactionSource,
  type EventHandler,
  type ListTransactionsParams,
  MemoryEventQueue,
  MemoryIdempotencyStore,
  Processor,
  Reconciler,
  type ReconcilerOptions,
  type TransactionsPage,
  WebhookReceiver,
  eventKey,
} from "../src/index.js";
import { custodyPayload } from "./fixtures.js";
import { RecordingLogger, RecordingMetrics, custodyEvent, secrets, signedWebhook } from "./helpers.js";

const NOW = new Date("2026-12-11T12:00:00Z");
const OLD = "2026-12-11T11:00:00.000Z"; // an hour ago: outside the grace period

function tx(id: string, status: CustodyTransaction["status"], overrides: Partial<CustodyTransaction> = {}): CustodyTransaction {
  const { event: _event, apiKey: _apiKey, ...base } = custodyPayload;
  return { ...base, id, sequenceId: `seq-${id}`, status, type: "send", updatedAt: OLD, ...overrides };
}

/** A fake Yellow Card listing: pages of `pageSize`, with cursors. */
class FakeSource implements CustodyTransactionSource {
  readonly calls: ListTransactionsParams[] = [];
  failNext = 0;
  constructor(public transactions: CustodyTransaction[], readonly skippedPerPage = 0) {}

  listTransactions(params: ListTransactionsParams): Promise<TransactionsPage> {
    this.calls.push(params);
    if (this.failNext > 0) {
      this.failNext--;
      return Promise.reject(new Error("503 after retries"));
    }
    const size = params.pageSize ?? 15;
    const start = params.cursor ? Number(params.cursor) : 0;
    const slice = this.transactions.slice(start, start + size);
    const next = start + size < this.transactions.length ? String(start + size) : null;
    return Promise.resolve({ transactions: slice, skipped: this.skippedPerPage, pagination: { pageSize: size, nextCursor: next } });
  }
}

function setup(transactions: CustodyTransaction[], options: Partial<ReconcilerOptions> = {}) {
  const source = new FakeSource(transactions);
  const queue = new MemoryEventQueue();
  const idempotency = new MemoryIdempotencyStore();
  const metrics = new RecordingMetrics();
  const logger = new RecordingLogger();
  const handled: { id: string; status: string; source: string }[] = [];
  const handler: EventHandler = (event, ctx) => {
    handled.push({ id: event.payload.id, status: event.payload.status, source: ctx.source });
  };
  const processor = new Processor({ queue, idempotency, handler });
  const receiver = new WebhookReceiver({ secrets, queue });
  const reconciler = new Reconciler({ transactions: source, idempotency, queue, metrics, logger, now: () => NOW, ...options });
  return { source, queue, idempotency, metrics, logger, handled, processor, receiver, reconciler };
}

describe("Reconciler (FR-6)", () => {
  it("recovers a completed transaction that was never delivered, and the worker processes it once", async () => {
    const { reconciler, processor, handled, metrics } = setup([tx("t1", "complete")]);

    const result = await reconciler.runOnce();
    expect(result.recovered).toEqual([{ key: eventKey("t1", "complete"), id: "t1", status: "complete", sequenceId: "seq-t1" }]);
    expect(await processor.drain()).toMatchObject({ processed: 1 });
    expect(handled).toEqual([{ id: "t1", status: "complete", source: "reconciler" }]);
    expect(metrics.count("reconcile.gap_recovered")).toBe(1);

    // Running again finds nothing new and causes no further handler calls.
    expect((await reconciler.runOnce()).recovered).toEqual([]);
    await processor.drain();
    expect(handled).toHaveLength(1);
  });

  it("recovers a missed `complete` when only `processing` was processed (diffs on status)", async () => {
    const { reconciler, processor, receiver, handled, source } = setup([]);
    await receiver.handle(signedWebhook(custodyEvent("processing", { id: "t1" })));
    await processor.drain();
    // The `complete` webhook is dropped; Yellow Card now reports it complete.
    source.transactions = [tx("t1", "complete")];

    expect((await reconciler.runOnce()).recovered.map((r) => r.status)).toEqual(["complete"]);
    await processor.drain();
    expect(handled.map((h) => `${h.status}:${h.source}`)).toEqual(["processing:webhook", "complete:reconciler"]);
  });

  it("produces no work when everything is already reconciled", async () => {
    const { reconciler, processor, receiver, queue, metrics } = setup([tx("t1", "complete"), tx("t2", "failed")]);
    await receiver.handle(signedWebhook(custodyEvent("complete", { id: "t1" })));
    await receiver.handle(signedWebhook(custodyEvent("failed", { id: "t2" })));
    await processor.drain();

    const result = await reconciler.runOnce();
    expect(result).toMatchObject({ scanned: 2, alreadyProcessed: 2, recovered: [] });
    expect(queue.size).toBe(0);
    expect(metrics.count("reconcile.gap_recovered")).toBe(0);
  });

  it("does not count a delivered-but-unprocessed event as a gap", async () => {
    const { reconciler, receiver } = setup([tx("t1", "complete")]);
    await receiver.handle(signedWebhook(custodyEvent("complete", { id: "t1" })));
    expect(await reconciler.runOnce()).toMatchObject({ alreadyQueued: 1, recovered: [] });
  });

  it("dedupes when the webhook arrives after the reconciler recovered it", async () => {
    const { reconciler, receiver, processor, handled } = setup([tx("t1", "complete")]);
    await reconciler.runOnce();
    await processor.drain();
    expect((await receiver.handle(signedWebhook(custodyEvent("complete", { id: "t1" })))).status).toBe(200);
    await processor.drain();
    expect(handled).toHaveLength(1);
  });

  it("skips non-terminal statuses and transactions inside the grace period", async () => {
    const recent = "2026-12-11T11:59:00.000Z"; // one minute ago
    const { reconciler } = setup([
      tx("a", "created"),
      tx("b", "processing"),
      tx("c", "complete", { updatedAt: recent }),
      tx("d", "failed"),
    ]);
    const result = await reconciler.runOnce();
    expect(result).toMatchObject({ scanned: 4, nonTerminal: 2, tooRecent: 1 });
    expect(result.recovered.map((r) => r.id)).toEqual(["d"]);
  });

  it("recovers inside the grace period when graceMs is 0", async () => {
    const { reconciler } = setup([tx("c", "complete", { updatedAt: NOW.toISOString() })], { graceMs: 0 });
    expect((await reconciler.runOnce()).recovered).toHaveLength(1);
  });

  it("pages through every result with the configured window and filters", async () => {
    const all = Array.from({ length: 7 }, (_, i) => tx(`t${String(i)}`, "complete"));
    const { reconciler, source } = setup(all, { pageSize: 3, lookbackMs: 2 * 24 * 60 * 60_000, filters: { vaultId: "v1", token: "USDT_TRC20" } });
    const result = await reconciler.runOnce();
    expect(result).toMatchObject({ pages: 3, scanned: 7, startDate: "2026-12-09" });
    expect(result.recovered).toHaveLength(7);
    expect(source.calls.map((c) => c.cursor)).toEqual([undefined, "3", "6"]);
    expect(source.calls[0]).toEqual({ vaultId: "v1", token: "USDT_TRC20", startDate: "2026-12-09", pageSize: 3 });
  });

  it("stops on maxPages or a repeated cursor", async () => {
    const looping: CustodyTransactionSource = {
      listTransactions: () => Promise.resolve({ transactions: [], skipped: 0, pagination: { pageSize: 1, nextCursor: "same" } }),
    };
    const { reconciler } = setup([], { transactions: looping });
    expect(await reconciler.runOnce()).toMatchObject({ pages: 2 });

    const many = Array.from({ length: 10 }, (_, i) => tx(`t${String(i)}`, "complete"));
    const capped = setup(many, { pageSize: 2, maxPages: 3 });
    expect(await capped.reconciler.runOnce()).toMatchObject({ pages: 3, scanned: 6 });
  });

  it("reports items Yellow Card returned without a usable id or status", async () => {
    const queue = new MemoryEventQueue();
    const source = new FakeSource([tx("t1", "complete")], 2);
    const reconciler = new Reconciler({ transactions: source, idempotency: new MemoryIdempotencyStore(), queue, now: () => NOW });
    expect(await reconciler.runOnce()).toMatchObject({ skipped: 2, scanned: 1 });
  });

  it("rejects a failed run, keeps what it already enqueued, and recovers the rest next time", async () => {
    const all = [tx("a", "complete"), tx("b", "complete")];
    const { reconciler, source, queue, metrics } = setup(all, { pageSize: 1 });
    const original = source.listTransactions.bind(source);
    let calls = 0;
    source.listTransactions = (params) => (++calls === 2 ? Promise.reject(new Error("503")) : original(params));

    await expect(reconciler.runOnce()).rejects.toThrow("503");
    expect(queue.size).toBe(1);
    expect(metrics.count("reconcile.failed")).toBe(1);

    const retry = await reconciler.runOnce();
    expect(retry).toMatchObject({ alreadyQueued: 1 });
    expect(retry.recovered.map((r) => r.id)).toEqual(["b"]);
  });

  it("shares a run in progress between concurrent callers", async () => {
    const { reconciler, source } = setup([tx("a", "complete")]);
    const [first, second] = await Promise.all([reconciler.runOnce(), reconciler.runOnce()]);
    expect(first).toBe(second);
    expect(source.calls).toHaveLength(1);
  });

  it("calls onEnqueued for each recovered key", async () => {
    const onEnqueued = vi.fn();
    const { reconciler } = setup([tx("a", "complete"), tx("b", "failed")], { onEnqueued });
    await reconciler.runOnce();
    expect(onEnqueued.mock.calls).toEqual([[eventKey("a", "complete")], [eventKey("b", "failed")]]);
  });

  it("logs counts and keys only, never transaction data", async () => {
    const { reconciler, logger } = setup([tx("a", "complete")]);
    await reconciler.runOnce();
    const dump = logger.dump();
    expect(dump).toContain("Recovered");
    for (const secretish of ["Jane Doe", "TDestinationAddress", "TSourceAddress"]) expect(dump).not.toContain(secretish);
  });

  it("validates options", () => {
    const base = { transactions: new FakeSource([]), idempotency: new MemoryIdempotencyStore(), queue: new MemoryEventQueue() };
    expect(() => new Reconciler({ ...base, pageSize: 101 })).toThrow(TypeError);
    expect(() => new Reconciler({ ...base, intervalMs: 0 })).toThrow(TypeError);
    expect(() => new Reconciler({ ...base, graceMs: -1 })).toThrow(TypeError);
  });

  describe("schedule", () => {
    it("runs on start, repeats every interval, and stops cleanly", async () => {
      const { reconciler, source } = setup([], { intervalMs: 20, now: () => new Date() });
      reconciler.start();
      reconciler.start(); // idempotent
      await vi.waitFor(() => {
        expect(source.calls.length).toBeGreaterThanOrEqual(2);
      });
      await reconciler.stop();
      const calls = source.calls.length;
      await new Promise((r) => setTimeout(r, 60));
      expect(source.calls.length).toBe(calls);
    });

    it("retries a failed run with backoff before the next interval", async () => {
      const { reconciler, source } = setup([], { intervalMs: 60_000, retryBaseMs: 10, now: () => new Date() });
      source.failNext = 2;
      reconciler.start();
      // Fails at once, retries after 10 ms, then 20 ms, then succeeds; the 60 s interval would never fire here.
      await vi.waitFor(() => {
        expect(source.calls).toHaveLength(3);
      });
      await reconciler.stop();
    });
  });
});
