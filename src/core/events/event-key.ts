/**
 * The event key (D6): the identity used for queue entries, the idempotency
 * ledger and the reconciler's gap check.
 *
 * A custody send emits several webhooks (created, processing, complete|failed)
 * that share the transaction `id`, so keying on `id` alone would treat the
 * terminal one as a duplicate. `status` is used rather than the event name
 * because event names change across the legacy→v2 migration and statuses do not.
 *
 * Every component that needs the key calls this one function, so the key's
 * definition lives in one place (R6).
 */
export function eventKey(id: string, status: string): string {
  // JSON encoding keeps the key unambiguous for any characters in id or status.
  return JSON.stringify([id, status.trim().toLowerCase()]);
}
