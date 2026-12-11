/** Where an event came from: a live webhook, or recovered by the reconciler (FR-6). */
export type EventSource = "webhook" | "reconciler";

/** An event to store. The payload has already passed signature verification. */
export interface NewQueuedEvent {
  /** The event key, `eventKey(id, status)` (D6). Enqueue is idempotent on it. */
  readonly key: string;
  /** Transaction id. */
  readonly id: string;
  /** Transaction status, as sent. */
  readonly status: string;
  /** Raw event name, if the payload carried one. */
  readonly event: string | null;
  readonly source: EventSource;
  /** The verified payload. */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receivedAt: Date;
}

/** A stored event as handed out by a lease. */
export interface QueuedEvent extends NewQueuedEvent {
  /** How many times this event has been leased, including the current lease. */
  readonly attempts: number;
}

/** A claim on one event. Only the current holder's token can ack, release or dead-letter it. */
export interface Lease {
  readonly event: QueuedEvent;
  readonly token: string;
  readonly leaseUntil: Date;
}

export interface LeaseOptions {
  /** Maximum number of events to claim. */
  readonly max: number;
  /** How long a claim lasts. An event not acked by then becomes visible again (crash safety). */
  readonly visibilityTimeoutMs: number;
}

/**
 * The durable queue between the fast-ack receiver and the worker (FR-3).
 *
 * Contract:
 * - `enqueue` is idempotent on `key`: a key that is already stored (pending,
 *   leased or dead-lettered) is not stored again. Once an event is acked it may
 *   be removed; the idempotency store, not the queue, prevents reprocessing.
 * - A leased event that is not acked, released or dead-lettered before
 *   `leaseUntil` becomes leasable again.
 * - `ack`, `release` and `deadLetter` act only if `lease.token` is still the
 *   current lease, and return whether they did. A worker whose lease expired
 *   cannot affect the event another worker now holds.
 * - Dead-lettered events are kept, never deleted, and are not leased again
 *   unless the store offers a way to requeue them.
 */
export interface EventQueue {
  enqueue(event: NewQueuedEvent): Promise<{ readonly enqueued: boolean }>;
  lease(options: LeaseOptions): Promise<readonly Lease[]>;
  /** Removes a successfully processed (or deduplicated) event. */
  ack(lease: Lease): Promise<boolean>;
  /** Returns an event for retry, visible again after `delayMs`. */
  release(lease: Lease, options: { readonly delayMs: number }): Promise<boolean>;
  /** Parks an event that cannot be processed, keeping it for inspection. */
  deadLetter(lease: Lease, reason: string): Promise<boolean>;
}
