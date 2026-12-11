/**
 * A fake Yellow Card for offline end-to-end tests. It implements the slice
 * of the API the kit touches, from Yellow Card's docs, independently of the
 * kit (node:crypto and node:http only):
 *
 * - every API call must carry a valid YcHmacV1 signature and a timestamp
 *   within 5 minutes, or it gets 401;
 * - custody sends move CREATED → PROCESSING → COMPLETE (or straight to FAILED
 *   on insufficient balance), with a signed webhook per status, delivered
 *   once with no retry;
 * - EXTERNAL sends first call the registered travel-rule callback, with a
 *   10-second timeout; a non-2xx or malformed answer fails the send;
 * - any webhook can be dropped on purpose, to simulate a missed delivery.
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeTransaction {
  id: string;
  sequenceId: string;
  partnerId: string;
  amount: number;
  networkFee: number;
  token: string;
  currency: string;
  network: string;
  type: "send" | "receive";
  destinationType: "EXTERNAL" | "INTERNAL" | "USD_BALANCE";
  status: "created" | "processing" | "complete" | "failed";
  createdAt: string;
  updatedAt: string;
  sourceVaultId: string | null;
  destinationVaultId: string | null;
  destinationAddress: string | null;
  transactionHash: string | null;
  error: string | null;
  countryCode: string | null;
}

export interface DeliveredWebhook {
  readonly url: string;
  readonly body: string;
  readonly signature: string;
  readonly event: string;
  readonly transactionId: string;
  readonly dropped: boolean;
  readonly responseStatus: number | null;
}

export interface TravelRuleCall {
  readonly vaultId: string;
  readonly status: number | null;
  readonly body: unknown;
  readonly ms: number;
}

const PARTNER = "partner-e2e";
const TOKENS: Readonly<Record<string, { currency: string; network: string }>> = {
  USDT_TRC20: { currency: "USDT", network: "TRC20" },
  USDC_ERC20: { currency: "USDC", network: "ERC20" },
};

export class FakeYellowCard {
  readonly apiKeyId: string;
  readonly #secret: string;
  readonly transactions = new Map<string, FakeTransaction>();
  readonly balances = new Map<string, number>();
  readonly webhooks: { id: string; url: string; state: string; active: boolean }[] = [];
  callbackEndpoint: string | null = null;
  readonly delivered: DeliveredWebhook[] = [];
  readonly travelRuleCalls: TravelRuleCall[] = [];
  /** API calls that failed authentication. */
  readonly unauthorized: string[] = [];
  /** Return true to drop (never send) a webhook. */
  dropWebhook: (event: string, tx: FakeTransaction) => boolean = () => false;
  #server: Server | undefined;
  #pending: Promise<unknown>[] = [];

  constructor(apiKeyId: string, secret: string) {
    this.apiKeyId = apiKeyId;
    this.#secret = secret;
  }

  async listen(): Promise<string> {
    this.#server = createServer((req, res) => void this.#route(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${String(port)}`;
  }

  async close(): Promise<void> {
    await this.settled();
    await new Promise<void>((resolve) => this.#server?.close(() => { resolve(); }));
  }

  /** Waits for every in-flight lifecycle (webhook deliveries, callbacks) to finish. */
  async settled(): Promise<void> {
    while (this.#pending.length > 0) {
      const pending = this.#pending;
      this.#pending = [];
      await Promise.allSettled(pending);
    }
  }

  /** Simulates an inbound on-chain deposit into a vault: one CUSTODY.COMPLETE receive. */
  deposit(vaultId: string, amount: number, token = "USDT_TRC20"): FakeTransaction {
    const tx = this.#newTransaction({ type: "receive", amount, token, destinationType: "EXTERNAL", sequenceId: `dep-${randomUUID()}` });
    tx.destinationVaultId = vaultId;
    tx.status = "complete";
    tx.transactionHash = createHash("sha256").update(tx.id).digest("hex");
    this.balances.set(vaultId, (this.balances.get(vaultId) ?? 0) + amount);
    this.#track(this.#emit("CUSTODY.COMPLETE", tx));
    return tx;
  }

  // ---------------------------------------------------------------- HTTP

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    if (!this.#authenticated(req, url.pathname, method, body)) {
      this.unauthorized.push(`${method} ${url.pathname}`);
      json(res, 401, { code: "AuthenticationError", message: "invalid apiKey signature combination" });
      return;
    }

    const send = /^\/business\/sends\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && url.pathname === "/business/transactions") {
      this.#list(url, res);
      return;
    }
    if (method === "GET" && send?.[1]) {
      const ref = decodeURIComponent(send[1]);
      const tx = this.transactions.get(ref) ?? [...this.transactions.values()].find((t) => t.sequenceId === ref);
      if (tx) json(res, 200, tx);
      else json(res, 404, { code: "NotFoundError" });
      return;
    }
    if (method === "POST" && url.pathname === "/business/sends") {
      this.#createSend(JSON.parse(body) as Record<string, unknown>, res);
      return;
    }
    if (method === "POST" && url.pathname === "/business/webhooks/") {
      const input = JSON.parse(body) as { url: string; state?: string; active?: boolean };
      const hook = { id: randomUUID(), url: input.url, state: input.state ?? "", active: input.active ?? true };
      this.webhooks.push(hook);
      json(res, 200, { ...hook, partnerId: PARTNER });
      return;
    }
    if (method === "GET" && url.pathname === "/business/webhooks/") {
      json(res, 200, { webhooks: this.webhooks });
      return;
    }
    const del = /^\/business\/webhooks\/([^/]+)$/.exec(url.pathname);
    if (method === "DELETE" && del?.[1]) {
      const index = this.webhooks.findIndex((w) => w.id === del[1]);
      if (index >= 0) this.webhooks.splice(index, 1);
      res.writeHead(204).end();
      return;
    }
    if (method === "POST" && url.pathname === "/business/callback-config") {
      const input = JSON.parse(body) as { endpoint: string; apiKey: string };
      this.callbackEndpoint = input.endpoint;
      const now = new Date().toISOString();
      json(res, 200, { partnerId: PARTNER, endpoint: input.endpoint, createdAt: now, updatedAt: now });
      return;
    }
    json(res, 404, { code: "NotFound" });
  }

  /** Independent YcHmacV1 check: timestamp + path + METHOD (+ base64(sha256(body)) for POST/PUT). */
  #authenticated(req: IncomingMessage, path: string, method: string, body: string): boolean {
    const timestamp = header(req, "x-yc-timestamp");
    const match = /^YcHmacV1 ([^:\s]+):(\S+)$/.exec(header(req, "authorization") ?? "");
    if (!timestamp || !match || match[1] !== this.apiKeyId) return false;
    if (Math.abs(Date.parse(timestamp) - Date.now()) > 5 * 60_000) return false;
    let message = timestamp + path + method;
    if ((method === "POST" || method === "PUT") && body) message += createHash("sha256").update(body).digest("base64");
    return match[2] === createHmac("sha256", this.#secret).update(message).digest("base64");
  }

  #list(url: URL, res: ServerResponse): void {
    const pageSize = Math.min(100, Number(url.searchParams.get("pageSize") ?? 15));
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const from = url.searchParams.get("startDate");
    const all = [...this.transactions.values()].filter((t) => !from || t.createdAt.slice(0, 10) >= from);
    const page = all.slice(start, start + pageSize);
    const next = start + pageSize < all.length ? String(start + pageSize) : null;
    json(res, 200, { transactions: page, pagination: { pageSize, nextCursor: next, total: all.length } });
  }

  #createSend(input: Record<string, unknown>, res: ServerResponse): void {
    const destination = (input.destination ?? {}) as { type?: string; address?: string; vaultId?: string };
    const type = destination.type === "EXTERNAL" || destination.type === "INTERNAL" ? destination.type : "USD_BALANCE";
    if (typeof input.vaultId !== "string" || typeof input.amount !== "number" || typeof input.sequenceId !== "string") {
      json(res, 400, { code: "ValidationError" });
      return;
    }
    const tx = this.#newTransaction({ type: "send", amount: input.amount, token: String(input.token), destinationType: type, sequenceId: input.sequenceId });
    tx.sourceVaultId = input.vaultId;
    tx.destinationAddress = destination.address ?? null;
    tx.destinationVaultId = destination.vaultId ?? null;
    tx.countryCode = typeof input.countryCode === "string" ? input.countryCode : null;
    json(res, 201, tx);
    this.#track(this.#runSend(tx));
  }

  async #runSend(tx: FakeTransaction): Promise<void> {
    await this.#emit("CUSTODY.CREATED", tx);
    const vault = tx.sourceVaultId ?? "";
    if (tx.destinationType === "EXTERNAL") {
      const ok = await this.#travelRule(vault);
      if (!ok) return this.#transition(tx, "failed", "TRAVEL_RULE_FAILED");
    }
    const balance = this.balances.get(vault) ?? 0;
    if (balance < tx.amount) return this.#transition(tx, "failed", "INSUFFICIENT_BALANCE"); // skips PROCESSING
    this.balances.set(vault, balance - tx.amount);
    await this.#transition(tx, "processing");
    tx.transactionHash = createHash("sha256").update(tx.id).digest("hex");
    await this.#transition(tx, "complete");
  }

  async #transition(tx: FakeTransaction, status: FakeTransaction["status"], error?: string): Promise<void> {
    tx.status = status;
    tx.updatedAt = new Date().toISOString();
    if (error) tx.error = error;
    await this.#emit(`CUSTODY.${status.toUpperCase()}`, tx);
  }

  /** Calls the registered travel-rule callback with Yellow Card's 10-second timeout. */
  async #travelRule(vaultId: string): Promise<boolean> {
    if (!this.callbackEndpoint) return false;
    const body = JSON.stringify({ vaultId });
    const started = Date.now();
    try {
      const response = await fetch(this.callbackEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-yc-api-key": this.apiKeyId, "x-yc-signature": this.#sign(body) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      const parsed: unknown = text ? JSON.parse(text) : null;
      this.travelRuleCalls.push({ vaultId, status: response.status, body: parsed, ms: Date.now() - started });
      if (response.status !== 200 || typeof parsed !== "object" || parsed === null) return false;
      const { firstname, lastname, country } = parsed as Record<string, unknown>;
      return typeof firstname === "string" && typeof lastname === "string" && typeof country === "string" && /^[A-Z]{2}$/.test(country);
    } catch {
      this.travelRuleCalls.push({ vaultId, status: null, body: null, ms: Date.now() - started });
      return false;
    }
  }

  /** Delivers one signed webhook to every matching subscription, once, with no retry. */
  async #emit(event: string, tx: FakeTransaction): Promise<void> {
    const body = JSON.stringify({ ...tx, event, apiKey: this.apiKeyId });
    const signature = this.#sign(body);
    for (const hook of this.webhooks.filter((w) => w.active && (w.state === "" || w.state === event))) {
      const dropped = this.dropWebhook(event, tx);
      let responseStatus: number | null = null;
      if (!dropped) {
        try {
          const response = await fetch(hook.url, { method: "POST", headers: { "content-type": "application/json", "x-yc-signature": signature }, body });
          responseStatus = response.status;
        } catch {
          // Delivered once; a failure is simply lost, as in production.
        }
      }
      this.delivered.push({ url: hook.url, body, signature, event, transactionId: tx.id, dropped, responseStatus });
    }
  }

  #sign(body: string): string {
    return createHmac("sha256", this.#secret).update(body).digest("base64");
  }

  #newTransaction(input: Pick<FakeTransaction, "type" | "amount" | "token" | "destinationType" | "sequenceId">): FakeTransaction {
    const now = new Date().toISOString();
    const token = TOKENS[input.token] ?? { currency: "USDT", network: "TRC20" };
    const tx: FakeTransaction = {
      id: randomUUID(),
      partnerId: PARTNER,
      networkFee: 0.5,
      ...token,
      ...input,
      status: "created",
      createdAt: now,
      updatedAt: now,
      sourceVaultId: null,
      destinationVaultId: null,
      destinationAddress: null,
      transactionHash: null,
      error: null,
      countryCode: null,
    };
    this.transactions.set(tx.id, tx);
    return tx;
  }

  #track(work: Promise<unknown>): void {
    this.#pending.push(work);
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
