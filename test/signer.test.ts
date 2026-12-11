import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildSigningMessage, canonicalPath, signRequest } from "../src/index.js";

const apiKeyId = "test-key-id";
const secret = "test-secret-do-not-use";
const timestamp = "2026-12-11T10:00:00.000Z";
const body = JSON.stringify({ amount: 250, token: "USDT_TRC20" });

/*
 * Yellow Card's docs publish no worked example with real values (no key,
 * secret or expected signature), so these vectors are computed independently
 * with node:crypto from the documented construction (Appendix A2). The live
 * sandbox call in M6 is the end-to-end proof.
 */
const PINNED = {
  bodyHash: "Hi/ccNFWgxAaldI12A1g6BX2AkuUr+4y7wFUBR/3KwU=",
  getSignature: "QKUr+neoRYo2WEogujdorEDhm2IsQPKbv2uG8Go75tA=",
  postSignature: "53sVW7pf2K7QPAJ8Fv4i0/vA/D29+RIjtiuwV8uZR08=",
};

describe("buildSigningMessage", () => {
  it("follows the shape of the documented example message: timestamp + path + METHOD", async () => {
    // Docs example: "2022-01-11T15:48:37.424Z/paymentPOST<bodyhash>"
    const message = await buildSigningMessage({ timestamp: "2022-01-11T15:48:37.424Z", path: "/payment", method: "post", body: "{}" });
    expect(message.startsWith("2022-01-11T15:48:37.424Z/paymentPOST")).toBe(true);
  });

  it("omits the body hash for GET", async () => {
    expect(await buildSigningMessage({ timestamp, path: "/business/transactions", method: "GET", body })).toBe(
      `${timestamp}/business/transactionsGET`,
    );
  });

  it("appends base64(sha256(body)) for POST and PUT", async () => {
    expect(PINNED.bodyHash).toBe(createHash("sha256").update(body).digest("base64"));
    for (const method of ["POST", "put"]) {
      expect(await buildSigningMessage({ timestamp, path: "/business/payments", method, body })).toBe(
        `${timestamp}/business/payments${method.toUpperCase()}${PINNED.bodyHash}`,
      );
    }
  });

  it("adds no hash for POST without a body, and hashes an explicit empty body", async () => {
    expect(await buildSigningMessage({ timestamp, path: "/business/x", method: "POST" })).toBe(`${timestamp}/business/xPOST`);
    const emptyHash = createHash("sha256").update("").digest("base64");
    expect(await buildSigningMessage({ timestamp, path: "/business/x", method: "POST", body: "" })).toBe(
      `${timestamp}/business/xPOST${emptyHash}`,
    );
  });
});

describe("canonicalPath", () => {
  it("strips query string, fragment and host", () => {
    expect(canonicalPath("/business/transactions?status=complete&limit=50")).toBe("/business/transactions");
    expect(canonicalPath("/business/transactions#x")).toBe("/business/transactions");
    expect(canonicalPath("https://sandbox.api.yellowcard.io/business/transactions?cursor=abc")).toBe("/business/transactions");
  });

  it("rejects relative paths", () => {
    expect(() => canonicalPath("business/transactions")).toThrow(TypeError);
  });
});

describe("signRequest", () => {
  it("produces the pinned GET signature and headers", async () => {
    const headers = await signRequest({ apiKeyId, secret, method: "GET", path: "/business/transactions?limit=10", timestamp });
    expect(headers).toEqual({
      "X-YC-Timestamp": timestamp,
      Authorization: `YcHmacV1 ${apiKeyId}:${PINNED.getSignature}`,
    });
  });

  it("produces the pinned POST signature", async () => {
    const headers = await signRequest({ apiKeyId, secret, method: "POST", path: "/business/payments", body, timestamp });
    expect(headers.Authorization).toBe(`YcHmacV1 ${apiKeyId}:${PINNED.postSignature}`);
  });

  it("matches node:crypto for the documented construction", async () => {
    const headers = await signRequest({ apiKeyId, secret, method: "put", path: "/business/x", body, timestamp });
    const message = `${timestamp}/business/xPUT${createHash("sha256").update(body).digest("base64")}`;
    const expected = createHmac("sha256", secret).update(message).digest("base64");
    expect(headers.Authorization).toBe(`YcHmacV1 ${apiKeyId}:${expected}`);
  });

  it("uses standard base64, not base64url", async () => {
    const { Authorization } = await signRequest({ apiKeyId, secret, method: "GET", path: "/business/transactions", timestamp });
    const signature = Authorization.slice(Authorization.indexOf(":") + 1);
    expect(signature).toContain("+"); // the pinned GET signature contains '+'
    expect(signature).not.toMatch(/[-_]/);
  });

  it("signs the same timestamp it sends in X-YC-Timestamp", async () => {
    const date = new Date("2026-12-11T10:00:00Z");
    const headers = await signRequest({ apiKeyId, secret, method: "GET", path: "/business/transactions", timestamp: date });
    expect(headers["X-YC-Timestamp"]).toBe(timestamp);
    expect(headers.Authorization).toBe(`YcHmacV1 ${apiKeyId}:${PINNED.getSignature}`);
  });

  it("defaults the timestamp to now in ISO-8601", async () => {
    const before = Date.now();
    const headers = await signRequest({ apiKeyId, secret, method: "GET", path: "/business/transactions" });
    const sent = Date.parse(headers["X-YC-Timestamp"]);
    expect(headers["X-YC-Timestamp"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(sent).toBeGreaterThanOrEqual(before - 1);
    expect(sent).toBeLessThanOrEqual(Date.now());
  });

  it.each([
    ["empty apiKeyId", { apiKeyId: "" }],
    ["apiKeyId with ':'", { apiKeyId: "a:b" }],
    ["empty secret", { secret: "" }],
    ["invalid Date", { timestamp: new Date("nope") }],
  ] as const)("throws on %s", async (_name, override) => {
    await expect(signRequest({ apiKeyId, secret, method: "GET", path: "/business/x", ...override })).rejects.toThrow(TypeError);
  });
});
