import type { IdempotencyStore, ProcessedRecord } from "../process/idempotency.js";
import type { EventQueue, Lease, LeaseOptions, NewQueuedEvent, QueuedEvent } from "../receive/queue.js";

export interface MemoryStoreOptions {
  /** Clock in epoch milliseconds. Injectable for tests. */
  readonly now?: () => number;
}

type Entry =
  | { state: "ready"; event: QueuedEvent; visibleAt: number }
  | { state: "leased"; event: QueuedEvent; token: string; leaseUntil: number }
  | { state: "dead"; event: QueuedEvent; reason: string; deadAt: number };

export interface DeadLetter {
  readonly event: QueuedEvent;
  readonly reason: string;
  readonly deadAt: Date;
}

/**
 * In-memory {@link EventQueue} for development and tests (FR-3, D3).
 *
 * **Not durable:** everything is lost when the process exits, so it does not
 * provide the lossless guarantee in production. Use a durable store (the
 * Postgres reference store ships in M4).
 */
export class MemoryEventQueue implements EventQueue {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
  }

  enqueue(event: NewQueuedEvent): Promise<{ readonly enqueued: boolean }> {
    if (this.#entries.has(event.key)) return Promise.resolve({ enqueued: false });
    this.#entries.set(event.key, { state: "ready", event: { ...event, attempts: 0 }, visibleAt: this.#now() });
    return Promise.resolve({ enqueued: true });
  }

  lease(options: LeaseOptions): Promise<readonly Lease[]> {
    const now = this.#now();
    const leases: Lease[] = [];
    for (const [key, entry] of this.#entries) {
      if (leases.length >= options.max) break;
      const available = (entry.state === "ready" && entry.visibleAt <= now) || (entry.state === "leased" && entry.leaseUntil <= now);
      if (!available) continue;
      const event = { ...entry.event, attempts: entry.event.attempts + 1 };
      const token = crypto.randomUUID();
      const leaseUntil = now + options.visibilityTimeoutMs;
      this.#entries.set(key, { state: "leased", event, token, leaseUntil });
      leases.push({ event, token, leaseUntil: new Date(leaseUntil) });
    }
    return Promise.resolve(leases);
  }

  ack(lease: Lease): Promise<boolean> {
    if (!this.#holds(lease)) return Promise.resolve(false);
    this.#entries.delete(lease.event.key);
    return Promise.resolve(true);
  }

  release(lease: Lease, options: { readonly delayMs: number }): Promise<boolean> {
    const entry = this.#holds(lease);
    if (!entry) return Promise.resolve(false);
    this.#entries.set(lease.event.key, { state: "ready", event: entry.event, visibleAt: this.#now() + Math.max(0, options.delayMs) });
    return Promise.resolve(true);
  }

  deadLetter(lease: Lease, reason: string): Promise<boolean> {
    const entry = this.#holds(lease);
    if (!entry) return Promise.resolve(false);
    this.#entries.set(lease.event.key, { state: "dead", event: entry.event, reason, deadAt: this.#now() });
    return Promise.resolve(true);
  }

  /** Dead-lettered events, oldest first. */
  deadLetters(): readonly DeadLetter[] {
    const result: DeadLetter[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.state === "dead") result.push({ event: entry.event, reason: entry.reason, deadAt: new Date(entry.deadAt) });
    }
    return result;
  }

  /** Makes a dead-lettered event leasable again, with its attempt count reset. Returns whether it was found. */
  requeueDeadLetter(key: string): boolean {
    const entry = this.#entries.get(key);
    if (entry?.state !== "dead") return false;
    this.#entries.set(key, { state: "ready", event: { ...entry.event, attempts: 0 }, visibleAt: this.#now() });
    return true;
  }

  /** Number of stored events that are not dead-lettered (pending or leased). */
  get size(): number {
    let count = 0;
    for (const entry of this.#entries.values()) if (entry.state !== "dead") count++;
    return count;
  }

  #holds(lease: Lease): Extract<Entry, { state: "leased" }> | undefined {
    const entry = this.#entries.get(lease.event.key);
    return entry?.state === "leased" && entry.token === lease.token ? entry : undefined;
  }
}

/**
 * In-memory {@link IdempotencyStore} for development and tests (FR-4, D3).
 * **Not durable:** a restart forgets what was processed.
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly #records = new Map<string, ProcessedRecord>();

  has(key: string): Promise<boolean> {
    return Promise.resolve(this.#records.has(key));
  }

  markProcessed(record: ProcessedRecord): Promise<void> {
    if (!this.#records.has(record.key)) this.#records.set(record.key, record);
    return Promise.resolve();
  }

  get(key: string): ProcessedRecord | undefined {
    return this.#records.get(key);
  }

  get size(): number {
    return this.#records.size;
  }
}
