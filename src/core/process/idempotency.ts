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
