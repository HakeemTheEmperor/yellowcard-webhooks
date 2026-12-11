import { describe, expect, it } from "vitest";
import { type EventQueue, type NewQueuedEvent, eventKey } from "../../src/index.js";

/** A queue under test, plus the controls the contract needs. */
export interface QueueHarness {
  readonly queue: EventQueue;
  /** Moves the queue's clock forward. */
  readonly advance: (ms: number) => void;
  readonly size: () => Promise<number>;
  readonly deadLetters: () => Promise<readonly { readonly reason: string; readonly event: { readonly id: string } }[]>;
  readonly requeueDeadLetter: (key: string) => Promise<boolean>;
}

export function newEvent(id: string, status: string, payload: Record<string, unknown> = {}): NewQueuedEvent {
  return {
    key: eventKey(id, status),
    id,
    status,
    event: "CUSTODY.COMPLETE",
    source: "webhook",
    payload: { id, status, ...payload },
    receivedAt: new Date("2026-12-11T10:00:00.000Z"),
  };
}

const opts = { max: 10, visibilityTimeoutMs: 30_000 };

/** The `EventQueue` contract (FR-3). Every implementation must pass it. */
export function queueContract(name: string, create: () => Promise<QueueHarness>): void {
  describe(`${name}: EventQueue contract`, () => {
    it("enqueue is idempotent on the event key", async () => {
      const { queue, size } = await create();
      expect(await queue.enqueue(newEvent("tx-1", "complete"))).toEqual({ enqueued: true });
      expect(await queue.enqueue(newEvent("tx-1", "complete"))).toEqual({ enqueued: false });
      expect(await size()).toBe(1);
    });

    it("stores each status of a transaction separately (D6)", async () => {
      const { queue, size } = await create();
      for (const status of ["created", "processing", "complete"]) expect((await queue.enqueue(newEvent("tx-1", status))).enqueued).toBe(true);
      expect(await size()).toBe(3);
    });

    it("round-trips the event, payload included", async () => {
      const { queue } = await create();
      const event = newEvent("tx-1", "complete", { amount: 250, nested: { name: "Jane Doe" }, list: [1, "a"] });
      await queue.enqueue(event);
      const [lease] = await queue.lease(opts);
      expect(lease?.event).toEqual({ ...event, attempts: 1 });
      expect(lease?.token).toEqual(expect.any(String));
      expect(lease?.leaseUntil).toBeInstanceOf(Date);
    });

    it("leases in FIFO order, up to max, and never hands out a leased event twice", async () => {
      const { queue } = await create();
      for (const id of ["a", "b", "c"]) await queue.enqueue(newEvent(id, "complete"));
      expect((await queue.lease({ ...opts, max: 2 })).map((l) => l.event.id)).toEqual(["a", "b"]);
      expect((await queue.lease(opts)).map((l) => l.event.id)).toEqual(["c"]);
      expect(await queue.lease(opts)).toEqual([]);
    });

    it("makes an unacked event visible again after the visibility timeout", async () => {
      const { queue, advance } = await create();
      await queue.enqueue(newEvent("tx-1", "complete"));
      const [first] = await queue.lease(opts);
      advance(29_000);
      expect(await queue.lease(opts)).toEqual([]);
      advance(1_001);
      const [second] = await queue.lease(opts);
      expect(second?.event.attempts).toBe(2);
      expect(second?.token).not.toBe(first?.token);
    });

    it("ignores ack, release and dead-letter from a stale lease", async () => {
      const { queue, advance, size } = await create();
      await queue.enqueue(newEvent("tx-1", "complete"));
      const [stale] = await queue.lease(opts);
      advance(31_000);
      const [current] = await queue.lease(opts);
      if (!stale || !current) throw new Error("expected leases");
      expect(await queue.ack(stale)).toBe(false);
      expect(await queue.release(stale, { delayMs: 0 })).toBe(false);
      expect(await queue.deadLetter(stale, "x")).toBe(false);
      expect(await queue.ack(current)).toBe(true);
      expect(await size()).toBe(0);
    });

    it("release makes the event visible again after the delay", async () => {
      const { queue, advance } = await create();
      await queue.enqueue(newEvent("tx-1", "complete"));
      const [lease] = await queue.lease(opts);
      if (!lease) throw new Error("expected lease");
      expect(await queue.release(lease, { delayMs: 5_000 })).toBe(true);
      expect(await queue.lease(opts)).toEqual([]);
      advance(5_001);
      expect((await queue.lease(opts))[0]?.event.attempts).toBe(2);
    });

    it("keeps dead-lettered events, never leases them, and can requeue them", async () => {
      const { queue, size, deadLetters, requeueDeadLetter } = await create();
      await queue.enqueue(newEvent("tx-1", "complete"));
      const [lease] = await queue.lease(opts);
      if (!lease) throw new Error("expected lease");
      expect(await queue.deadLetter(lease, "boom")).toBe(true);
      expect(await queue.lease(opts)).toEqual([]);
      expect(await size()).toBe(0);
      expect(await deadLetters()).toMatchObject([{ reason: "boom", event: { id: "tx-1" } }]);
      expect((await queue.enqueue(newEvent("tx-1", "complete"))).enqueued).toBe(false);

      expect(await requeueDeadLetter(lease.event.key)).toBe(true);
      expect(await deadLetters()).toEqual([]);
      expect((await queue.lease(opts))[0]?.event.attempts).toBe(1);
      expect(await requeueDeadLetter("missing")).toBe(false);
    });
  });
}
