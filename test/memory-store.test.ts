import { describe, expect, it } from "vitest";
import { MemoryEventQueue, MemoryIdempotencyStore } from "../src/index.js";
import { queueContract } from "./contract/queue-contract.js";
import { fakeClock } from "./helpers.js";

queueContract("MemoryEventQueue", () => {
  const clock = fakeClock();
  const queue = new MemoryEventQueue({ now: clock.now });
  return Promise.resolve({
    queue,
    advance: clock.advance,
    size: () => Promise.resolve(queue.size),
    deadLetters: () => Promise.resolve(queue.deadLetters()),
    requeueDeadLetter: (key: string) => Promise.resolve(queue.requeueDeadLetter(key)),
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
