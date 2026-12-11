import type { EventSource } from "../receive/queue.js";

/** One entry in the processed ledger (the dedupe ledger, §9 `yc_processed`). */
export interface ProcessedRecord {
  /** The event key, `eventKey(id, status)` (D6). */
  readonly key: string;
  readonly id: string;
  readonly status: string;
  /** Your own reference, kept for correlation (D5). */
  readonly sequenceId: string | null;
  readonly source: EventSource;
  readonly processedAt: Date;
}

/**
 * The ledger of processed event keys (FR-4). The worker checks it before
 * calling the handler and writes to it after the handler succeeds; the
 * reconciler (FR-6) diffs against it.
 */
export interface IdempotencyStore {
  has(key: string): Promise<boolean>;
  /** Records a processed key. Recording a key that is already present is a no-op and keeps the first record. */
  markProcessed(record: ProcessedRecord): Promise<void>;
}

/**
 * An idempotency store that can record a key in the same transaction as the
 * handler's effect (D1, opt-in atomic mode). Used by `Processor` when
 * `atomic: true`.
 */
export interface AtomicIdempotencyStore<Tx> extends IdempotencyStore {
  /**
   * Opens a transaction, records `record.key`, runs `work` with the
   * transaction, and commits. If the key was already recorded, `work` does
   * not run and the result is `"duplicate"`. If `work` throws, everything
   * rolls back, including the key, and the error propagates.
   */
  runExactlyOnce(record: ProcessedRecord, work: (tx: Tx) => Promise<void>): Promise<"applied" | "duplicate">;
}

export function isAtomicIdempotencyStore<Tx>(store: IdempotencyStore): store is AtomicIdempotencyStore<Tx> {
  return typeof (store as Partial<AtomicIdempotencyStore<Tx>>).runExactlyOnce === "function";
}
