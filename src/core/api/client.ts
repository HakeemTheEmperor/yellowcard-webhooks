import { signRequest } from "../auth/signer.js";
import { isCustodyStatus } from "../events/status.js";
import {
  type TransactionLookup,
  type TransactionsClient,
  UnsupportedLookupError,
  type YcTransaction,
} from "../process/transactions.js";
import { YellowCardApiError } from "./errors.js";
import type {
  CallbackConfig,
  CallbackConfigInput,
  CreateWebhookInput,
  WebhookSubscription,
  CustodyTransaction,
  FiatTransaction,
  ListTransactionsParams,
  ReconReport,
  ReconReportParams,
  TransactionsPage,
} from "./types.js";

export const SANDBOX_BASE_URL = "https://sandbox.api.yellowcard.io";
export const PRODUCTION_BASE_URL = "https://api.yellowcard.io";

export interface YellowCardClientOptions {
  readonly apiKeyId: string;
  readonly secret: string;
  /** Host to call. Defaults to the sandbox. A trailing `/business` is accepted and ignored. */
  readonly baseUrl?: string;
  /** Per-attempt timeout. Default 10 000 ms. */
  readonly timeoutMs?: number;
  /**
   * Retries for 429, 5xx, network errors and timeouts, with exponential
   * backoff and jitter. `Retry-After` is honoured when present (capped at
   * `maxDelayMs`). Defaults: 3 retries, 500 ms base, 30 s cap.
   */
  readonly retry?: { readonly maxRetries?: number; readonly baseDelayMs?: number; readonly maxDelayMs?: number };
  /** Injectable for tests and custom transports. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Injectable for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

type Query = Readonly<Record<string, string | number | undefined>>;

/**
 * A minimal Yellow Card API client: the calls reconciliation (FR-6) and the
 * authoritative fetch (FR-5) need, each signed with `YcHmacV1` (FR-8).
 * Implements {@link TransactionsClient}, so it can be passed to `Processor`.
 */
export class YellowCardClient implements TransactionsClient {
  readonly #apiKeyId: string;
  readonly #secret: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;

  constructor(options: YellowCardClientOptions) {
    if (!options.apiKeyId || !options.secret) throw new TypeError("YellowCardClient: apiKeyId and secret are required.");
    this.#apiKeyId = options.apiKeyId;
    this.#secret = options.secret;
    const base = new URL(options.baseUrl ?? SANDBOX_BASE_URL);
    if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1") {
      throw new TypeError("YellowCardClient: baseUrl must use https.");
    }
    this.#baseUrl = base.origin + base.pathname.replace(/\/+$/, "").replace(/\/business$/, "");
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#maxRetries = options.retry?.maxRetries ?? 3;
    this.#baseDelayMs = options.retry?.baseDelayMs ?? 500;
    this.#maxDelayMs = options.retry?.maxDelayMs ?? 30_000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#random = options.random ?? Math.random;
  }

  /** One page of custody transactions: `GET /business/transactions`. */
  async listTransactions(params: ListTransactionsParams = {}): Promise<TransactionsPage> {
    const body = await this.#get("/business/transactions", { ...params });
    return { ...custodyList(body, "/business/transactions"), pagination: pagination(body, "/business/transactions") };
  }

  /** Every custody transaction matching `params`, following `nextCursor` across pages. */
  async *iterateTransactions(params: Omit<ListTransactionsParams, "cursor"> = {}): AsyncGenerator<CustodyTransaction> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const page = await this.listTransactions({ ...params, ...(cursor ? { cursor } : {}) });
      yield* page.transactions;
      const next = page.pagination.nextCursor;
      if (!next) return;
      if (seen.has(next)) throw new YellowCardApiError("GET", "/business/transactions", 200, "repeated_cursor");
      seen.add(next);
      cursor = next;
    }
  }

  /** One page of the consolidated reconciliation report: `GET /business/recon`. */
  async getReconReport(params: ReconReportParams): Promise<ReconReport> {
    const path = "/business/recon";
    const body = await this.#get(path, { ...params });
    const range = body.dateRange as { from?: unknown; to?: unknown } | undefined;
    return {
      dateRange: {
        from: typeof range?.from === "string" ? range.from : params.startDate,
        to: typeof range?.to === "string" ? range.to : params.endDate,
      },
      openingBalance: balances(body.openingBalance),
      closingBalance: balances(body.closingBalance),
      ...custodyList(body, path),
      pagination: pagination(body, path),
    };
  }

  /** A custody send or receive by id or sequenceId: `GET /business/sends/{id}`. `null` if not found. */
  async getCustodyTransaction(idOrSequenceId: string): Promise<CustodyTransaction | null> {
    const path = `/business/sends/${encodeURIComponent(idOrSequenceId)}`;
    const body = await this.#getOrNull(path);
    if (body === null) return null;
    if (!isCustodyRecord(body)) throw new YellowCardApiError("GET", path, 200, "invalid_response");
    return body;
  }

  /** A fiat send (payment) by id, or by sequenceId with `{ by: "sequenceId" }`. `null` if not found. */
  getSend(id: string, options: { by?: "id" | "sequenceId" } = {}): Promise<FiatTransaction | null> {
    return this.#getFiat("send", id, options.by ?? "id");
  }

  /** A fiat receive (collection) by id, or by sequenceId with `{ by: "sequenceId" }`. `null` if not found. */
  getReceive(id: string, options: { by?: "id" | "sequenceId" } = {}): Promise<FiatTransaction | null> {
    return this.#getFiat("receive", id, options.by ?? "id");
  }

  /**
   * Registers (or replaces) the travel-rule callback endpoint:
   * `POST /business/callback-config`. Yellow Card keeps one endpoint per
   * account, so this is an upsert. `apiKey` is the key id whose secret will
   * sign the callbacks, which your `TravelRuleCallback` verifies with.
   */
  async upsertCallbackConfig(config: CallbackConfigInput): Promise<CallbackConfig> {
    const path = "/business/callback-config";
    const endpoint = new URL(config.endpoint);
    if (endpoint.protocol !== "https:") throw new TypeError("upsertCallbackConfig: endpoint must use https.");
    const body = await this.#request("POST", path, {}, { endpoint: endpoint.toString(), apiKey: config.apiKey ?? this.#apiKeyId });
    return {
      partnerId: typeof body.partnerId === "string" ? body.partnerId : null,
      endpoint: typeof body.endpoint === "string" ? body.endpoint : endpoint.toString(),
      createdAt: typeof body.createdAt === "string" ? body.createdAt : null,
      updatedAt: typeof body.updatedAt === "string" ? body.updatedAt : null,
    };
  }

  /**
   * Subscribes a URL to webhooks: `POST /business/webhooks/`. Omit `state` to
   * receive every event, custody included, or pass one event name such as
   * `CUSTODY.COMPLETE`. Accounts can hold several webhooks.
   */
  async createWebhook(input: CreateWebhookInput): Promise<WebhookSubscription> {
    const url = new URL(input.url);
    if (url.protocol !== "https:") throw new TypeError("createWebhook: url must use https.");
    const body = await this.#request("POST", "/business/webhooks/", {}, {
      url: url.toString(),
      ...(input.state === undefined ? {} : { state: input.state }),
      ...(input.active === undefined ? {} : { active: input.active }),
    });
    return toSubscription(body, "/business/webhooks/");
  }

  /** The account's webhook subscriptions: `GET /business/webhooks/`. */
  async listWebhooks(): Promise<WebhookSubscription[]> {
    const path = "/business/webhooks/";
    const body = await this.#request("GET", path, {}, undefined);
    if (!Array.isArray(body.webhooks)) throw new YellowCardApiError("GET", path, 200, "invalid_response");
    return body.webhooks.map((item: unknown) => toSubscription(item, path));
  }

  /** Removes one webhook subscription: `DELETE /business/webhooks/{id}`. */
  async deleteWebhook(id: string): Promise<void> {
    await this.#request("DELETE", `/business/webhooks/${encodeURIComponent(id)}`, {}, undefined);
  }

  /** {@link TransactionsClient} for the worker's authoritative fetch (FR-5): routes by event kind and family. */
  getTransaction(lookup: TransactionLookup): Promise<YcTransaction | null> {
    if (lookup.kind === "custody") return this.getCustodyTransaction(lookup.id);
    if (lookup.family === "SEND") return this.getSend(lookup.id);
    if (lookup.family === "RECEIVE") return this.getReceive(lookup.id);
    // CRYPTO_SEND, CRYPTO_RECEIVE and CONVERT have no documented single-record endpoint.
    return Promise.reject(new UnsupportedLookupError(`No lookup endpoint for ${lookup.family ?? "unrecognized"} events.`));
  }

  async #getFiat(resource: "send" | "receive", id: string, by: "id" | "sequenceId"): Promise<FiatTransaction | null> {
    const path = `/business/${resource}/${by === "sequenceId" ? "sequence-id/" : ""}${encodeURIComponent(id)}`;
    const body = await this.#getOrNull(path);
    if (body === null) return null;
    if (typeof body.id !== "string" || typeof body.status !== "string") throw new YellowCardApiError("GET", path, 200, "invalid_response");
    return body as FiatTransaction;
  }

  async #getOrNull(path: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.#get(path, {});
    } catch (error) {
      if (error instanceof YellowCardApiError && error.status === 404) return null;
      throw error;
    }
  }

  #get(path: string, query: Query): Promise<Record<string, unknown>> {
    return this.#request("GET", path, query, undefined);
  }

  /**
   * Sends a signed request, retrying retryable failures. Only call it for
   * idempotent operations: GETs, and upserts such as callback-config.
   */
  async #request(method: "GET" | "POST" | "DELETE", path: string, query: Query, json: unknown): Promise<Record<string, unknown>> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") search.set(key, String(value));
    const url = `${this.#baseUrl}${path}${search.size > 0 ? `?${search.toString()}` : ""}`;
    // Serialized once: the signed body hash must match the bytes sent.
    const body = json === undefined ? undefined : JSON.stringify(json);

    for (let attempt = 0; ; attempt++) {
      let error: YellowCardApiError;
      let retryAfterMs: number | undefined;
      try {
        // Re-signed per attempt so the timestamp stays within Yellow Card's ±5 minute window.
        const headers = await signRequest({ apiKeyId: this.#apiKeyId, secret: this.#secret, method, path, body });
        const response = await this.#fetch(url, {
          method,
          headers: { ...headers, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        if (response.status === 204) return {};
        if (response.ok) return await jsonObject(response, method, path);
        error = new YellowCardApiError(method, path, response.status, await errorCode(response));
        retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      } catch (caught) {
        if (caught instanceof YellowCardApiError && caught.status !== null) throw caught; // e.g. invalid JSON on 200
        const timedOut = caught instanceof Error && (caught.name === "TimeoutError" || caught.name === "AbortError");
        error = new YellowCardApiError(method, path, null, timedOut ? "timeout" : "network_error", { cause: caught });
      }
      if (!error.retryable || attempt >= this.#maxRetries) throw error;
      await this.#sleep(this.#delay(attempt, retryAfterMs));
    }
  }

  #delay(attempt: number, retryAfterMs: number | undefined): number {
    if (retryAfterMs !== undefined) return Math.min(retryAfterMs, this.#maxDelayMs);
    const exponential = Math.min(this.#maxDelayMs, this.#baseDelayMs * 2 ** attempt);
    return Math.round(exponential * (0.5 + this.#random() * 0.5));
  }
}

async function jsonObject(response: Response, method: string, path: string): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new YellowCardApiError(method, path, response.status, "invalid_response");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new YellowCardApiError(method, path, response.status, "invalid_response");
  }
  return body as Record<string, unknown>;
}

/** Yellow Card's error code from an error body, if any. The rest of the body is discarded. */
async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { code?: unknown; error?: unknown };
    if (typeof body.code === "string") return body.code;
    if (typeof body.error === "string") return body.error;
  } catch {
    // Not JSON.
  }
  return null;
}

function toSubscription(value: unknown, path: string): WebhookSubscription {
  if (typeof value !== "object" || value === null) throw new YellowCardApiError("GET", path, 200, "invalid_response");
  const w = value as Record<string, unknown>;
  if (typeof w.id !== "string" || typeof w.url !== "string") throw new YellowCardApiError("GET", path, 200, "invalid_response");
  return {
    id: w.id,
    url: w.url,
    state: typeof w.state === "string" ? w.state : "",
    active: w.active !== false,
  };
}

/** `Retry-After` as delta-seconds or an HTTP date, in milliseconds. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function isCustodyRecord(value: unknown): value is CustodyTransaction {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && record.id !== "" && isCustodyStatus(record.status);
}

function custodyList(body: Record<string, unknown>, path: string): { transactions: CustodyTransaction[]; skipped: number } {
  const list: unknown = body.transactions;
  if (!Array.isArray(list)) throw new YellowCardApiError("GET", path, 200, "invalid_response");
  // Items without an id or a known custody status cannot be keyed; they are counted, not returned.
  const transactions = list.filter(isCustodyRecord);
  return { transactions, skipped: list.length - transactions.length };
}

function pagination(body: Record<string, unknown>, path: string): TransactionsPage["pagination"] {
  const value = body.pagination;
  if (typeof value !== "object" || value === null) throw new YellowCardApiError("GET", path, 200, "invalid_response");
  const p = value as Record<string, unknown>;
  return {
    pageSize: typeof p.pageSize === "number" ? p.pageSize : 0,
    nextCursor: typeof p.nextCursor === "string" && p.nextCursor !== "" ? p.nextCursor : null,
    ...(typeof p.total === "number" ? { total: p.total } : {}),
  };
}

function balances(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (typeof value !== "object" || value === null) return result;
  for (const [token, amount] of Object.entries(value)) if (typeof amount === "number") result[token] = amount;
  return result;
}
