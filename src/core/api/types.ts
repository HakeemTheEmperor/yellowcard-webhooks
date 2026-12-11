import type { CustodyStatus } from "../events/status.js";
import type { YcTransaction } from "../process/transactions.js";

/**
 * Response shapes from Yellow Card's API reference (verified 2026-12-11).
 * Only `id`, `status` and the list envelopes are checked at runtime; the rest
 * is typed as documented and passes through unchanged.
 */

/** A custody transaction (a crypto send or receive), from `GET /business/transactions` or `GET /business/sends/{id}`. */
export interface CustodyTransaction extends YcTransaction {
  readonly id: string;
  readonly status: CustodyStatus;
  readonly type: "send" | "receive";
  readonly amount: number;
  readonly token: string;
  readonly currency: string;
  readonly network: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sequenceId?: string | null;
  readonly partnerId?: string | null;
  readonly endUserId?: string | null;
  readonly networkFee?: number | null;
  readonly destinationType?: string | null;
  readonly externalId?: string | null;
  readonly transactionHash?: string | null;
  readonly destinationAddress?: string | null;
  readonly destinationTag?: string | null;
  readonly destinationVaultId?: string | null;
  readonly sourceAddress?: string | null;
  readonly sourceVaultId?: string | null;
  readonly error?: string | null;
  readonly countryCode?: string | null;
  /** PII. */
  readonly travelRuleData?: Readonly<Record<string, unknown>> | null;
}

/** A fiat send or receive. Typed loosely: these records are large and carry PII (`sender`, `destination`, `recipient`). */
export type FiatTransaction = YcTransaction;

export interface Pagination {
  readonly pageSize: number;
  /** Absent or null on the last page. */
  readonly nextCursor?: string | null;
  readonly total?: number;
}

export interface TransactionsPage {
  readonly transactions: readonly CustodyTransaction[];
  /** Items dropped because they had no id or no known custody status. */
  readonly skipped: number;
  readonly pagination: Pagination;
}

/** Filters for `GET /business/transactions`. All optional. */
export interface ListTransactionsParams {
  readonly vaultId?: string;
  /** ISO date, e.g. `2026-04-01`. */
  readonly startDate?: string;
  /** ISO date, e.g. `2026-04-30`. */
  readonly endDate?: string;
  /** e.g. `USDT_TRC20`. */
  readonly token?: string;
  readonly status?: CustodyStatus;
  readonly sourceVaultId?: string;
  readonly destinationVaultId?: string;
  readonly sourceAddress?: string;
  readonly destinationAddress?: string;
  readonly txHash?: string;
  /** 1–100. Yellow Card's default is 15. */
  readonly pageSize?: number;
  readonly cursor?: string;
}

export interface ReconReportParams {
  /** `YYYY-MM-DD`. Required. */
  readonly startDate: string;
  /** `YYYY-MM-DD`. Required. */
  readonly endDate: string;
  readonly pageSize?: number;
  readonly cursor?: string;
}

/** `GET /business/recon`: balances per token over a date range, plus that range's transactions. */
export interface ReconReport {
  readonly dateRange: { readonly from: string; readonly to: string };
  /** Token → balance. */
  readonly openingBalance: Readonly<Record<string, number>>;
  /** Token → balance. */
  readonly closingBalance: Readonly<Record<string, number>>;
  readonly transactions: readonly CustodyTransaction[];
  readonly skipped: number;
  readonly pagination: Pagination;
}

export interface CallbackConfigInput {
  /** Your travel-rule callback URL. Must be https. */
  readonly endpoint: string;
  /** The API key id whose secret signs the callbacks. Defaults to the client's own key id. */
  readonly apiKey?: string;
}

/** `POST /business/callback-config` response. */
export interface CallbackConfig {
  readonly partnerId: string | null;
  readonly endpoint: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface CreateWebhookInput {
  /** Your webhook URL. Must be https. */
  readonly url: string;
  /** One event name (e.g. `CUSTODY.COMPLETE`), or omit for all events. */
  readonly state?: string;
  readonly active?: boolean;
}

export interface WebhookSubscription {
  readonly id: string;
  readonly url: string;
  /** The subscribed event name; empty for all events. */
  readonly state: string;
  readonly active: boolean;
}
