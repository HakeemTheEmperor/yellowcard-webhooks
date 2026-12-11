import type { EventFamily } from "../events/names.js";

/**
 * An authoritative transaction record from Yellow Card's Get Transaction API
 * (FR-5). Fields such as `transactionHash`, `networkFee` and `error` populate
 * only as a transfer progresses, so this can be fresher than the webhook.
 *
 * Typed loosely: fiat and custody records differ. See `CustodyTransaction` for
 * the custody shape.
 */
export interface YcTransaction {
  readonly id: string;
  readonly status: string;
  readonly sequenceId?: string | null;
  readonly [field: string]: unknown;
}

export interface TransactionLookup {
  readonly id: string;
  readonly sequenceId: string | null;
  /** Fiat and custody transactions are served by different endpoints. */
  readonly kind: "fiat" | "custody";
  /** The event's canonical family (e.g. `SEND`, `RECEIVE`, `CUSTODY`), or `null` if the name was not recognized. */
  readonly family: EventFamily | null;
}

/**
 * Thrown by a {@link TransactionsClient} that cannot tell which endpoint
 * serves a lookup (e.g. an unrecognized event family). The worker then calls
 * the handler without `record` instead of retrying.
 */
export class UnsupportedLookupError extends Error {
  override readonly name = "UnsupportedLookupError";
}

/** Fetches authoritative transaction records. `YellowCardClient` implements it. */
export interface TransactionsClient {
  /** Returns the record, or `null` if Yellow Card has no transaction with that id. */
  getTransaction(lookup: TransactionLookup): Promise<YcTransaction | null>;
}
