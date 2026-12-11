import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  TravelRuleCallback,
  type TravelRuleCallbackOptions,
  type TravelRuleOriginator,
  type VaultOwnerResolver,
  toIsoAlpha2,
} from "../src/index.js";
import { TEST_API_KEY_ID, TEST_SECRET } from "./fixtures.js";
import { RecordingLogger, RecordingMetrics, secrets } from "./helpers.js";

const VAULT = "330d2479-61a4-4277-8a30-7063c1587d17";
const AMINA: TravelRuleOriginator = { firstname: "Amina", lastname: "Okafor", country: "KE" };

/** A callback request signed the way Yellow Card signs it: key id in the header, HMAC over the raw body. */
export function signedCallback(body: string = JSON.stringify({ vaultId: VAULT }), { keyId = TEST_API_KEY_ID, secret = TEST_SECRET } = {}) {
  return {
    rawBody: body,
    headers: {
      "content-type": "application/json",
      "x-yc-api-key": keyId,
      "x-yc-signature": createHmac("sha256", secret).update(body).digest("base64"),
    },
  };
}

function setup(resolver: VaultOwnerResolver = (id) => (id === VAULT ? AMINA : null), options: Partial<TravelRuleCallbackOptions> = {}) {
  const metrics = new RecordingMetrics();
  const logger = new RecordingLogger();
  const spy = vi.fn(resolver);
  const callback = new TravelRuleCallback({ secrets, resolver: spy, metrics, logger, ...options });
  return { callback, resolver: spy, metrics, logger };
}

describe("TravelRuleCallback (FR-7)", () => {
  it("answers a known vault with exactly { firstname, lastname, country }", async () => {
    const { callback, resolver } = setup();
    const result = await callback.handle(signedCallback());
    expect(result).toEqual({ outcome: "resolved", status: 200, body: AMINA });
    expect(Object.keys(result.outcome === "resolved" ? result.body : {})).toEqual(["firstname", "lastname", "country"]);
    const [vaultId, context] = resolver.mock.calls[0] ?? [];
    expect(vaultId).toBe(VAULT);
    expect(context?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends only the three documented fields, whatever the resolver returns", async () => {
    const record = { ...AMINA, email: "amina@example.com", dateOfBirth: "1990-01-01", id: 42 };
    const { callback } = setup(() => record);
    const result = await callback.handle(signedCallback());
    expect(result.outcome === "resolved" && result.body).toEqual(AMINA);
  });

  it("normalizes the country to uppercase alpha-2 and trims names", async () => {
    const { callback } = setup(() => ({ firstname: " Amina ", lastname: "Okafor ", country: "ke" }));
    expect(await callback.handle(signedCallback())).toMatchObject({ body: AMINA });
  });

  it.each([
    ["an alpha-3 country", { ...AMINA, country: "KEN" }],
    ["a country name", { ...AMINA, country: "Kenya" }],
    ["an unassigned code", { ...AMINA, country: "XX" }],
    ["a reserved code", { ...AMINA, country: "UK" }],
    ["an empty first name", { ...AMINA, firstname: "  " }],
    ["a missing last name", { firstname: "Amina", country: "KE" }],
    ["camelCase keys", { firstName: "Amina", lastName: "Okafor", country: "KE" }],
  ])("fails closed (500, no body) on %s", async (_name, owner) => {
    const { callback } = setup(() => owner as unknown as TravelRuleOriginator);
    const result = await callback.handle(signedCallback());
    expect(result).toEqual({ outcome: "error", status: 500, code: "invalid_owner" });
  });

  it("answers an unknown vault with 404 and no data", async () => {
    const { callback, metrics } = setup();
    const result = await callback.handle(signedCallback(JSON.stringify({ vaultId: "unknown-vault" })));
    expect(result).toEqual({ outcome: "not_found", status: 404 });
    expect(metrics.count("travelrule.not_found")).toBe(1);
  });

  it("treats undefined from the resolver as unknown", async () => {
    const { callback } = setup(() => undefined);
    expect((await callback.handle(signedCallback())).status).toBe(404);
  });

  describe("verification happens before the resolver runs", () => {
    it.each([
      ["a tampered body", () => ({ ...signedCallback(), rawBody: JSON.stringify({ vaultId: "other" }) }), 401, "signature_mismatch"],
      ["a wrong secret", () => signedCallback(undefined, { secret: "wrong" }), 401, "signature_mismatch"],
      ["an unknown key id", () => signedCallback(undefined, { keyId: "nope" }), 401, "unknown_api_key"],
      ["an inherited key id", () => signedCallback(undefined, { keyId: "__proto__" }), 401, "unknown_api_key"],
      [
        "a missing key header",
        () => {
          const { "x-yc-api-key": _k, ...headers } = signedCallback().headers;
          return { ...signedCallback(), headers };
        },
        401,
        "missing_api_key",
      ],
      [
        "a missing signature",
        () => {
          const { "x-yc-signature": _s, ...headers } = signedCallback().headers;
          return { ...signedCallback(), headers };
        },
        401,
        "missing_signature",
      ],
      [
        "repeated key headers",
        () => ({ ...signedCallback(), headers: { ...signedCallback().headers, "x-yc-api-key": [TEST_API_KEY_ID, "other"] } }),
        401,
        "duplicate_header",
      ],
      ["a signed but malformed body", () => signedCallback("not json"), 400, "invalid_body"],
      ["a signed body without vaultId", () => signedCallback(JSON.stringify({ vault: VAULT })), 400, "invalid_body"],
      ["a signed empty vaultId", () => signedCallback(JSON.stringify({ vaultId: " " })), 400, "invalid_body"],
    ] as const)("rejects %s without calling the resolver", async (_name, request, status, code) => {
      const { callback, resolver } = setup();
      expect(await callback.handle(request())).toEqual({ outcome: "rejected", status, code });
      expect(resolver).not.toHaveBeenCalled();
    });

    it("selects the secret by the X-YC-API-Key header, not by any body field", async () => {
      const { callback } = setup();
      const body = JSON.stringify({ vaultId: VAULT, apiKey: "some-other-key" });
      expect((await callback.handle(signedCallback(body))).status).toBe(200);
    });

    it("rejects a bad signature even when the body is also malformed (signature first)", async () => {
      const { callback } = setup();
      expect(await callback.handle({ ...signedCallback(), rawBody: "not json" })).toMatchObject({ status: 401 });
    });
  });

  describe("time budget", () => {
    it("fails closed with 504 when the resolver is too slow, and aborts it", async () => {
      let signal: AbortSignal | undefined;
      const { callback, metrics } = setup(
        (_id, ctx) => {
          signal = ctx.signal;
          return new Promise(() => undefined); // never resolves
        },
        { timeoutMs: 50 },
      );
      const started = performance.now();
      const result = await callback.handle(signedCallback());
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result).toEqual({ outcome: "error", status: 504, code: "resolver_timeout" });
      expect(signal?.aborted).toBe(true);
      expect(metrics.count("travelrule.failed")).toBe(1);
    });

    it("answers normally when the resolver finishes inside the budget", async () => {
      const { callback } = setup(() => new Promise((r) => setTimeout(() => { r(AMINA); }, 10)), { timeoutMs: 1000 });
      expect((await callback.handle(signedCallback())).status).toBe(200);
    });

    it.each([0, -1, 10_000, 15_000, Number.NaN])("rejects timeoutMs %s", (timeoutMs) => {
      expect(() => new TravelRuleCallback({ secrets, resolver: () => null, timeoutMs })).toThrow(TypeError);
    });
  });

  it("fails closed with 500 when the resolver throws", async () => {
    const { callback } = setup(() => {
      throw new Error("db down for Amina Okafor");
    });
    expect(await callback.handle(signedCallback())).toEqual({ outcome: "error", status: 500, code: "resolver_failed" });
  });

  it("fails closed with 503 when the secret lookup throws", async () => {
    const { callback, resolver } = setup(undefined, { secrets: () => Promise.reject(new Error("vault down")) });
    expect(await callback.handle(signedCallback())).toMatchObject({ status: 503, code: "secret_lookup_failed" });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("enforces the IP allowlist", async () => {
    const { callback } = setup(undefined, { allowlistIps: ["203.0.113.7"] });
    expect((await callback.handle({ ...signedCallback(), remoteAddress: "198.51.100.1" })).status).toBe(403);
    expect((await callback.handle({ ...signedCallback(), remoteAddress: "203.0.113.7" })).status).toBe(200);
  });

  it("accepts the raw body as bytes", async () => {
    const { callback } = setup();
    const request = signedCallback();
    expect((await callback.handle({ ...request, rawBody: new TextEncoder().encode(request.rawBody) })).status).toBe(200);
  });

  it("records latency per outcome and never logs customer data", async () => {
    const { callback, metrics, logger } = setup((id) => {
      if (id === "boom") throw new Error("Amina Okafor not reachable");
      return id === VAULT ? AMINA : null;
    });
    await callback.handle(signedCallback());
    await callback.handle(signedCallback(JSON.stringify({ vaultId: "missing" })));
    await callback.handle(signedCallback(JSON.stringify({ vaultId: "boom" })));
    await callback.handle({ ...signedCallback(), headers: { ...signedCallback().headers, "x-yc-signature": "AAAA" } });

    expect(metrics.timings.filter((t) => t.name === "travelrule.latency_ms")).toHaveLength(4);
    expect(metrics.count("travelrule.resolved")).toBe(1);
    expect(metrics.count("travelrule.rejected")).toBe(1);
    const dump = logger.dump();
    for (const pii of ["Amina", "Okafor", signedCallback().headers["x-yc-signature"], TEST_SECRET]) expect(dump).not.toContain(pii);
  });
});

describe("toIsoAlpha2", () => {
  it("accepts assigned codes in any case and rejects everything else", () => {
    expect(["NG", "ke", " za ", "GB", "US"].map(toIsoAlpha2)).toEqual(["NG", "KE", "ZA", "GB", "US"]);
    expect(["UK", "EU", "XK", "KEN", "Nigeria", "", "N"].map(toIsoAlpha2)).toEqual(Array(7).fill(undefined));
  });
});
