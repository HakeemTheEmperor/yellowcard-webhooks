import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { UnsupportedLookupError, YellowCardApiError, YellowCardClient, type YellowCardClientOptions, parseRetryAfter } from "../src/index.js";
import { custodyPayload } from "./fixtures.js";

const apiKeyId = "key-123";
const secret = "test-secret-do-not-use";
const { event: _event, apiKey: _apiKey, ...custodyTx } = custodyPayload;

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch stub that replays `replies` in order and records each request. */
function stubFetch(...replies: Reply[]) {
  const requests: { url: string; method: string; body: string | undefined; headers: Record<string, string> }[] = [];
  const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: url instanceof Request ? url.url : url.toString(),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
      headers: { ...(init?.headers as Record<string, string>) },
    });
    const reply = replies.shift() ?? { status: 500 };
    if (reply instanceof Error) return Promise.reject(reply);
    const body = reply.body === undefined ? null : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return Promise.resolve(new Response(body, { status: reply.status ?? 200, headers: reply.headers }));
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests, calls: fetch };
}

function client(fetch: typeof globalThis.fetch, overrides: Partial<YellowCardClientOptions> = {}) {
  const sleep = vi.fn((_ms: number) => Promise.resolve());
  const c = new YellowCardClient({ apiKeyId, secret, fetch, sleep, random: () => 0, ...overrides });
  return { client: c, sleep };
}

const page = (transactions: unknown[], nextCursor: string | null = null) => ({
  body: { transactions, pagination: { pageSize: 100, nextCursor, total: transactions.length } },
});

describe("YellowCardClient", () => {
  describe("request signing (FR-8)", () => {
    it("signs path + method with YcHmacV1, excluding the query string", async () => {
      const { fetch, requests } = stubFetch(page([]));
      await client(fetch).client.listTransactions({ startDate: "2026-12-08", pageSize: 100, token: undefined });

      const [request] = requests;
      expect(request?.url).toBe("https://sandbox.api.yellowcard.io/business/transactions?startDate=2026-12-08&pageSize=100");
      const timestamp = request?.headers["X-YC-Timestamp"] ?? "";
      const expected = createHmac("sha256", secret).update(`${timestamp}/business/transactionsGET`).digest("base64");
      expect(request?.headers.Authorization).toBe(`YcHmacV1 ${apiKeyId}:${expected}`);
      expect(Math.abs(Date.parse(timestamp) - Date.now())).toBeLessThan(5_000);
    });

    it("normalizes the base URL and rejects plain http", () => {
      const { fetch, requests } = stubFetch(page([]));
      void client(fetch, { baseUrl: "https://api.yellowcard.io/business/" }).client.listTransactions();
      return vi.waitFor(() => {
        expect(requests[0]?.url).toBe("https://api.yellowcard.io/business/transactions");
      }).then(() => {
        expect(() => client(fetch, { baseUrl: "http://api.yellowcard.io" })).toThrow(TypeError);
        expect(() => client(fetch, { baseUrl: "http://localhost:4010" })).not.toThrow();
      });
    });

    it("requires credentials", () => {
      expect(() => new YellowCardClient({ apiKeyId: "", secret })).toThrow(TypeError);
    });
  });

  describe("listing", () => {
    it("returns transactions and pagination, counting items it cannot key", async () => {
      const { fetch } = stubFetch(page([custodyTx, { id: "", status: "complete" }, { id: "x", status: "weird" }], "c2"));
      const result = await client(fetch).client.listTransactions();
      expect(result.transactions).toEqual([custodyTx]);
      expect(result.skipped).toBe(2);
      expect(result.pagination).toEqual({ pageSize: 100, nextCursor: "c2", total: 3 });
    });

    it("rejects a malformed list response", async () => {
      const { fetch } = stubFetch({ body: { data: [] } });
      await expect(client(fetch).client.listTransactions()).rejects.toMatchObject({ code: "invalid_response" });
    });

    it("iterates every page by cursor", async () => {
      const a = { ...custodyTx, id: "a" };
      const b = { ...custodyTx, id: "b" };
      const { fetch, requests } = stubFetch(page([a], "c1"), page([b], null));
      const ids: string[] = [];
      for await (const tx of client(fetch).client.iterateTransactions({ vaultId: "v1" })) ids.push(tx.id);
      expect(ids).toEqual(["a", "b"]);
      expect(requests[1]?.url).toContain("cursor=c1");
      expect(requests[1]?.url).toContain("vaultId=v1");
    });

    it("stops on a repeated cursor instead of looping forever", async () => {
      const { fetch } = stubFetch(page([custodyTx], "same"), page([custodyTx], "same"));
      const iterate = async () => {
        for await (const _ of client(fetch).client.iterateTransactions()) {
          /* drain */
        }
      };
      await expect(iterate()).rejects.toMatchObject({ code: "repeated_cursor" });
    });

    it("reads the reconciliation report", async () => {
      const { fetch, requests } = stubFetch({
        body: {
          dateRange: { from: "2026-12-01", to: "2026-12-10" },
          openingBalance: { USDT_TRC20: 100 },
          closingBalance: { USDT_TRC20: 350, bad: "x" },
          transactions: [custodyTx],
          pagination: { pageSize: 15, nextCursor: null, total: 1 },
        },
      });
      const report = await client(fetch).client.getReconReport({ startDate: "2026-12-01", endDate: "2026-12-10" });
      expect(requests[0]?.url).toBe("https://sandbox.api.yellowcard.io/business/recon?startDate=2026-12-01&endDate=2026-12-10");
      expect(report).toMatchObject({ openingBalance: { USDT_TRC20: 100 }, closingBalance: { USDT_TRC20: 350 }, skipped: 0 });
      expect(report.transactions).toHaveLength(1);
    });
  });

  describe("single lookups", () => {
    it("gets a custody transaction by id or sequenceId, URL-encoding it", async () => {
      const { fetch, requests } = stubFetch({ body: custodyTx });
      expect(await client(fetch).client.getCustodyTransaction("partner ref/1")).toEqual(custodyTx);
      expect(requests[0]?.url).toBe("https://sandbox.api.yellowcard.io/business/sends/partner%20ref%2F1");
    });

    it("returns null on 404", async () => {
      const { fetch } = stubFetch({ status: 404, body: { code: "NotFoundError" } });
      expect(await client(fetch).client.getCustodyTransaction("missing")).toBeNull();
    });

    it("routes fiat send and receive lookups by id and sequenceId", async () => {
      const record = { id: "f1", status: "complete" };
      const { fetch, requests } = stubFetch({ body: record }, { body: record }, { body: record }, { body: record });
      const c = client(fetch).client;
      await c.getSend("f1");
      await c.getSend("seq-1", { by: "sequenceId" });
      await c.getReceive("f1");
      await c.getReceive("seq-1", { by: "sequenceId" });
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
        "/business/send/f1",
        "/business/send/sequence-id/seq-1",
        "/business/receive/f1",
        "/business/receive/sequence-id/seq-1",
      ]);
    });

    it("implements TransactionsClient by event kind and family", async () => {
      const record = { id: "t", status: "complete" };
      const { fetch, requests } = stubFetch({ body: custodyTx }, { body: record }, { body: record });
      const c = client(fetch).client;
      await c.getTransaction({ id: "t", sequenceId: null, kind: "custody", family: "CUSTODY" });
      await c.getTransaction({ id: "t", sequenceId: null, kind: "fiat", family: "SEND" });
      await c.getTransaction({ id: "t", sequenceId: null, kind: "fiat", family: "RECEIVE" });
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual(["/business/sends/t", "/business/send/t", "/business/receive/t"]);
      await expect(c.getTransaction({ id: "t", sequenceId: null, kind: "fiat", family: "CONVERT" })).rejects.toBeInstanceOf(UnsupportedLookupError);
      await expect(c.getTransaction({ id: "t", sequenceId: null, kind: "fiat", family: null })).rejects.toBeInstanceOf(UnsupportedLookupError);
    });

    it("rejects a record without an id or status", async () => {
      const { fetch } = stubFetch({ body: { id: "x" } }, { body: { status: "complete" } });
      const c = client(fetch).client;
      await expect(c.getCustodyTransaction("x")).rejects.toMatchObject({ code: "invalid_response" });
      await expect(c.getSend("x")).rejects.toMatchObject({ code: "invalid_response" });
    });
  });

  describe("retries and errors", () => {
    it("honours Retry-After on 429, re-signing each attempt", async () => {
      const { fetch, requests } = stubFetch({ status: 429, headers: { "Retry-After": "2" } }, page([]));
      const { client: c, sleep } = client(fetch);
      await c.listTransactions();
      expect(sleep).toHaveBeenCalledWith(2000);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.headers.Authorization).toMatch(/^YcHmacV1 key-123:/);
    });

    it("caps Retry-After at maxDelayMs", async () => {
      const { fetch } = stubFetch({ status: 429, headers: { "Retry-After": "3600" } }, page([]));
      const { client: c, sleep } = client(fetch, { retry: { maxDelayMs: 10_000 } });
      await c.listTransactions();
      expect(sleep).toHaveBeenCalledWith(10_000);
    });

    it("backs off exponentially on 5xx and network errors", async () => {
      const { fetch } = stubFetch({ status: 503 }, new TypeError("fetch failed"), { status: 502 }, page([]));
      const { client: c, sleep } = client(fetch, { retry: { baseDelayMs: 500 } });
      await c.listTransactions();
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500, 1000]); // 500·2^n × jitter 0.5
    });

    it("gives up after maxRetries with a retryable error", async () => {
      const { fetch, calls } = stubFetch({ status: 500 }, { status: 500 }, { status: 500 });
      const error = await client(fetch, { retry: { maxRetries: 2 } }).client.listTransactions().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(YellowCardApiError);
      expect(error).toMatchObject({ status: 500, retryable: true });
      expect(calls).toHaveBeenCalledTimes(3);
    });

    it("does not retry client errors, and reports Yellow Card's code", async () => {
      const { fetch, calls } = stubFetch({ status: 401, body: { code: "AuthenticationError", message: "bad sig" } });
      await expect(client(fetch).client.listTransactions()).rejects.toMatchObject({ status: 401, code: "AuthenticationError", retryable: false });
      expect(calls).toHaveBeenCalledTimes(1);
    });

    it("reports timeouts", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const { fetch } = stubFetch(timeout);
      await expect(client(fetch, { retry: { maxRetries: 0 } }).client.listTransactions()).rejects.toMatchObject({
        status: null,
        code: "timeout",
      });
    });

    it("never puts response bodies in error messages", async () => {
      const { fetch } = stubFetch({ status: 400, body: { code: "ValidationError", sender: { name: "Jane Doe" } } });
      const error = (await client(fetch).client.getSend("x").catch((e: unknown) => e)) as Error;
      expect(error.message).toBe("Yellow Card API GET /business/send/x failed: HTTP 400 (ValidationError).");
      expect(JSON.stringify(error)).not.toContain("Jane");
    });
  });
});

describe("upsertCallbackConfig (travel-rule registration)", () => {
  it("POSTs the endpoint and key id, signing the hash of the exact body sent", async () => {
    const { fetch, requests } = stubFetch({
      body: { partnerId: "p1", endpoint: "https://example.com/yc/travel-rule", createdAt: "2026-12-11T10:00:00Z", updatedAt: "2026-12-11T10:00:00Z" },
    });
    const config = await client(fetch).client.upsertCallbackConfig({ endpoint: "https://example.com/yc/travel-rule" });
    expect(config).toEqual({ partnerId: "p1", endpoint: "https://example.com/yc/travel-rule", createdAt: "2026-12-11T10:00:00Z", updatedAt: "2026-12-11T10:00:00Z" });

    const [request] = requests;
    expect(request?.url).toBe("https://sandbox.api.yellowcard.io/business/callback-config");
    expect(request?.method).toBe("POST");
    expect(JSON.parse(request?.body ?? "")).toEqual({ endpoint: "https://example.com/yc/travel-rule", apiKey: apiKeyId });
    expect(request?.headers["Content-Type"]).toBe("application/json");

    const timestamp = request?.headers["X-YC-Timestamp"] ?? "";
    const bodyHash = createHash("sha256").update(request?.body ?? "").digest("base64");
    const expected = createHmac("sha256", secret).update(`${timestamp}/business/callback-configPOST${bodyHash}`).digest("base64");
    expect(request?.headers.Authorization).toBe(`YcHmacV1 ${apiKeyId}:${expected}`);
  });

  it("can register a different signing key id", async () => {
    const { fetch, requests } = stubFetch({ body: {} });
    await client(fetch).client.upsertCallbackConfig({ endpoint: "https://example.com/tr", apiKey: "other-key" });
    expect(JSON.parse(requests[0]?.body ?? "")).toMatchObject({ apiKey: "other-key" });
  });

  it("refuses a non-https endpoint", async () => {
    const { fetch, calls } = stubFetch();
    await expect(client(fetch).client.upsertCallbackConfig({ endpoint: "http://example.com/tr" })).rejects.toThrow(TypeError);
    expect(calls).not.toHaveBeenCalled();
  });
});

describe("webhook subscriptions", () => {
  it("creates a subscription with a signed POST to /business/webhooks/", async () => {
    const { fetch, requests } = stubFetch({
      body: { id: "wh-1", partnerId: "p1", url: "https://example.com/yc", state: "CUSTODY.COMPLETE", active: true, createdAt: "x", updatedAt: "x" },
    });
    const hook = await client(fetch).client.createWebhook({ url: "https://example.com/yc", state: "CUSTODY.COMPLETE" });
    expect(hook).toEqual({ id: "wh-1", url: "https://example.com/yc", state: "CUSTODY.COMPLETE", active: true });

    const [request] = requests;
    expect(request?.url).toBe("https://sandbox.api.yellowcard.io/business/webhooks/");
    expect(request?.method).toBe("POST");
    expect(JSON.parse(request?.body ?? "")).toEqual({ url: "https://example.com/yc", state: "CUSTODY.COMPLETE" });
    const timestamp = request?.headers["X-YC-Timestamp"] ?? "";
    const bodyHash = createHash("sha256").update(request?.body ?? "").digest("base64");
    const expected = createHmac("sha256", secret).update(`${timestamp}/business/webhooks/POST${bodyHash}`).digest("base64");
    expect(request?.headers.Authorization).toBe(`YcHmacV1 ${apiKeyId}:${expected}`);
  });

  it("omits state for an all-events subscription and refuses a non-https url", async () => {
    const { fetch, requests, calls } = stubFetch({ body: { id: "wh-2", url: "https://example.com/yc" } });
    const hook = await client(fetch).client.createWebhook({ url: "https://example.com/yc" });
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({ url: "https://example.com/yc" });
    expect(hook).toMatchObject({ state: "", active: true });

    await expect(client(fetch).client.createWebhook({ url: "http://example.com/yc" })).rejects.toThrow(TypeError);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("lists subscriptions and rejects a malformed list", async () => {
    const { fetch } = stubFetch(
      { body: { webhooks: [{ id: "wh-1", url: "https://a.example/yc", state: "", active: false }] } },
      { body: { items: [] } },
    );
    const c = client(fetch).client;
    expect(await c.listWebhooks()).toEqual([{ id: "wh-1", url: "https://a.example/yc", state: "", active: false }]);
    await expect(c.listWebhooks()).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("deletes a subscription, accepting an empty 204", async () => {
    const { fetch, requests } = stubFetch({ status: 204 });
    await expect(client(fetch).client.deleteWebhook("wh/1")).resolves.toBeUndefined();
    expect(requests[0]?.method).toBe("DELETE");
    expect(requests[0]?.url).toBe("https://sandbox.api.yellowcard.io/business/webhooks/wh%2F1");
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("5")).toBe(5000);
    expect(parseRetryAfter("Thu, 10 Dec 2026 10:00:30 GMT", Date.parse("2026-12-10T10:00:00Z"))).toBe(30_000);
    expect(parseRetryAfter("Thu, 10 Dec 2026 09:00:00 GMT", Date.parse("2026-12-10T10:00:00Z"))).toBe(0);
  });

  it("ignores missing or invalid values", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});
