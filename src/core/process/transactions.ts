/**
 * An authoritative transaction record from Yellow Card's Get Transaction API
 * (FR-5). Fields such as `transactionHash`, `networkFee` and `error` populate
 * only as a transfer progresses, so this can be fresher than the webhook.
 *
 * Typed loosely until the HTTP client lands in M3.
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
}

/** Fetches authoritative transaction records. M3 ships an implementation signed with `YcHmacV1`. */
export interface TransactionsClient {
  /** Returns the record, or `null` if Yellow Card has no transaction with that id. */
  getTransaction(lookup: TransactionLookup): Promise<YcTransaction | null>;
}
