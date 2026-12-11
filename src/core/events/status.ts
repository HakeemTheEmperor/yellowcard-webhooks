/**
 * Custody transaction status as sent in the payload's `status` field
 * (lowercase; the matching event name is uppercase, e.g. `CUSTODY.COMPLETE`).
 *
 * Sends go created → processing → complete | failed (a failed balance check
 * goes straight from created to failed). Receives emit a single complete.
 */
export const CUSTODY_STATUSES = ["created", "processing", "complete", "failed"] as const;
export type CustodyStatus = (typeof CUSTODY_STATUSES)[number];

const CUSTODY_STATUS_SET: ReadonlySet<string> = new Set(CUSTODY_STATUSES);

export function isCustodyStatus(value: unknown): value is CustodyStatus {
  return typeof value === "string" && CUSTODY_STATUS_SET.has(value);
}
