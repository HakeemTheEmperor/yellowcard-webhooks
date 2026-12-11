import { describe, expect, it } from "vitest";
import { MemoryEventQueue, MemoryIdempotencyStore, type NewQueuedEvent, eventKey } from "../src/index.js";
import { fakeClock } from "./helpers.js";

function newEvent(id: string, status: string): NewQueuedEvent {
  return { key: eventKey(id, status), id, status, event: null, source: "webhook", payload: { id, status }, receivedAt: new Date(0) };
}

const opts = { max: 10, visibilityTimeoutMs: 30_000 };

describe("MemoryEventQueue", () => {
  it("enqueue is idempotent on the event key", async () => {
    const queue = new MemoryEventQueue();
    expect(await queue.enqueue(newEvent("tx-1", "complete"))).toEqual({ enqueued: true });
    expect(await queue.enqueue(newEvent("tx-1", "complete"))).toEqual({ enqueued: false });
    expect(queue.size).toBe(1);
  });

  it("stores each status of a transaction separately (D6)", async () => {
    const queue = new MemoryEventQueue();
    for (const status of ["created", "processing", "complete"]) {
      expect((await queue.enqueue(newEvent("tx-1", status))).enqueued).toBe(true);
    }
    expect(queue.size).toBe(3);
  });

  it("leases in FIFO order, up to max, and counts attempts", async () => {
    const queue = new MemoryEventQueue();
    for (const id of ["a", "b", "c"]) await queue.enqueue(newEvent(id, "complete"));
    const leases = await queue.lease({ ...opts, max: 2 });
    expect(leases.map((l) => l.event.id)).toEqual(["a", "b"]);
    expect(leases.every((l) => l.event.attempts === 1)).toBe(true);
    expect((await queue.lease(opts)).map((l) => l.event.id)).toEqual(["c"]);
    expect(await queue.lease(opts)).toEqual([]);
  });

  it("does not hand out a leased event again until its visibility timeout passes", async () => {
    const clock = fakeClock();
    const queue = new MemoryEventQueue({ now: clock.now });
    await queue.enqueue(newEvent("tx-1", "complete"));
    const [first] = await queue.lease(opts);

    clock.advance(29_999);
    expect(await queue.lease(opts)).toEqual([]);

    clock.advance(1); // worker crashed without acking
    const [second] = await queue.lease(opts);
    expect(second?.event.attempts).toBe(2);
    expect(second?.token).not.toBe(first?.token);
  });

  it("ignores ack, release and dead-letter from a stale lease", async () => {
    const clock = fakeClock();
    const queue = new MemoryEventQueue({ now: clock.now });
    await queue.enqueue(newEvent("tx-1", "complete"));
    const [stale] = await queue.lease(opts);
    clock.advance(30_000);
    const [current] = await queue.lease(opts);
    if (!stale || !current) throw new Error("expected leases");

    expect(await queue.ack(stale)).toBe(false);
    expect(await queue.release(stale, { delayMs: 0 })).toBe(false);
    expect(await queue.deadLetter(stale, "x")).toBe(false);
    expect(await queue.ack(current)).toBe(true);
    expect(queue.size).toBe(0);
  });

  it("release makes the event visible again after the delay", async () => {
    const clock = fakeClock();
    const queue = new MemoryEventQueue({ now: clock.now });
    await queue.enqueue(newEvent("tx-1", "complete"));
    const [lease] = await queue.lease(opts);
    if (!lease) throw new Error("expected lease");
    expect(await queue.release(lease, { delayMs: 5_000 })).toBe(true);

    expect(await queue.lease(opts)).toEqual([]);
    clock.advance(5_000);
    expect((await queue.lease(opts))[0]?.event.attempts).toBe(2);
  });

  it("keeps dead-lettered events, never leases them, and can requeue them", async () => {
    const queue = new MemoryEventQueue();
    await queue.enqueue(newEvent("tx-1", "complete"));
    const [lease] = await queue.lease(opts);
    if (!lease) throw new Error("expected lease");
    expect(await queue.deadLetter(lease, "boom")).toBe(true);

    expect(await queue.lease(opts)).toEqual([]);
    expect(queue.size).toBe(0);
    expect(queue.deadLetters()).toMatchObject([{ reason: "boom", event: { id: "tx-1" } }]);
    // A redelivery of a dead-lettered key is not stored twice.
    expect((await queue.enqueue(newEvent("tx-1", "complete"))).enqueued).toBe(false);

    expect(queue.requeueDeadLetter(lease.event.key)).toBe(true);
    expect(queue.deadLetters()).toEqual([]);
    expect((await queue.lease(opts))[0]?.event.attempts).toBe(1);
    expect(queue.requeueDeadLetter("missing")).toBe(false);
  });
});

describe("MemoryIdempotencyStore", () => {
  it("records keys and keeps the first record", async () => {
    const store = new MemoryIdempotencyStore();
    const record = { key: "k", id: "tx-1", status: "complete", sequenceId: null, source: "webhook" as const, processedAt: new Date(1) };
    expect(await store.has("k")).toBe(false);
    await store.markProcessed(record);
    await store.markProcessed({ ...record, source: "reconciler", processedAt: new Date(2) });
    expect(await store.has("k")).toBe(true);
    expect(store.get("k")).toEqual(record);
    expect(store.size).toBe(1);
  });
});
