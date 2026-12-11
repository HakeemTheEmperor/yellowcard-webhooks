import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isIpAllowed, resolveSecret, signWebhookBody, verifySignature, verifyWebhookSignature } from "../src/index.js";
import { TEST_API_KEY_ID, TEST_SECRET, fiatRawBody, fiatSignature } from "./fixtures.js";

const secrets = { [TEST_API_KEY_ID]: TEST_SECRET };

function oracle(body: string | Uint8Array, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64");
}

describe("signWebhookBody", () => {
  it("matches the pinned vector", async () => {
    expect(await signWebhookBody(fiatRawBody, TEST_SECRET)).toBe(fiatSignature);
  });

  it("matches node:crypto for string and byte input, including non-ASCII", async () => {
    for (const body of ['{"a":1}', '{"name":"Adébáyọ̀ 🎉"}', "", new Uint8Array([0, 255, 10, 13])]) {
      expect(await signWebhookBody(body, "s3cr3t")).toBe(oracle(body, "s3cr3t"));
    }
  });
});

describe("verifyWebhookSignature", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("verifies a correctly signed body and returns the parsed payload", async () => {
    const result = await verifyWebhookSignature({ rawBody: fiatRawBody, signature: fiatSignature, secrets });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.apiKeyId).toBe(TEST_API_KEY_ID);
    expect(result.value.payload.id).toBe("00e97bc4-1429-4ce7-acb5-841f9d9ed059");
  });

  it("verifies byte input identically to string input", async () => {
    const result = await verifyWebhookSignature({
      rawBody: new TextEncoder().encode(fiatRawBody),
      signature: fiatSignature,
      secrets,
    });
    expect(result.ok).toBe(true);
  });

  it("verifies the raw bytes, not a re-serialization", async () => {
    // Same JSON value, different bytes: whitespace and key order matter.
    const rawBody = '{ "apiKey": "' + TEST_API_KEY_ID + '",   "id": "x", "status": "complete" }';
    const signature = oracle(rawBody, TEST_SECRET);
    expect((await verifyWebhookSignature({ rawBody, signature, secrets })).ok).toBe(true);

    const reserialized = JSON.stringify(JSON.parse(rawBody));
    const result = await verifyWebhookSignature({ rawBody: reserialized, signature, secrets });
    expect(result.ok || result.error.code).toBe("signature_mismatch");
  });

  it("rejects a tampered body", async () => {
    const tampered = fiatRawBody.replace('"failed"', '"complete"');
    const result = await verifyWebhookSignature({ rawBody: tampered, signature: fiatSignature, secrets });
    expect(result.ok || result.error.code).toBe("signature_mismatch");
  });

  it("rejects a signature made with the wrong secret", async () => {
    const signature = oracle(fiatRawBody, "wrong-secret");
    const result = await verifyWebhookSignature({ rawBody: fiatRawBody, signature, secrets });
    expect(result.ok || result.error.code).toBe("signature_mismatch");
  });

  it("selects the secret by the payload's apiKey among several keys", async () => {
    const multi = { other: "other-secret", [TEST_API_KEY_ID]: TEST_SECRET };
    expect((await verifyWebhookSignature({ rawBody: fiatRawBody, signature: fiatSignature, secrets: multi })).ok).toBe(true);

    // Signed with the other key's secret, but the payload names TEST_API_KEY_ID.
    const signature = oracle(fiatRawBody, "other-secret");
    const result = await verifyWebhookSignature({ rawBody: fiatRawBody, signature, secrets: multi });
    expect(result.ok || result.error.code).toBe("signature_mismatch");
  });

  it("accepts an async secret lookup", async () => {
    const lookup = (id: string) => Promise.resolve(id === TEST_API_KEY_ID ? TEST_SECRET : undefined);
    expect((await verifyWebhookSignature({ rawBody: fiatRawBody, signature: fiatSignature, secrets: lookup })).ok).toBe(true);
  });

  it.each([
    ["missing signature", { signature: undefined }, "missing_signature"],
    ["empty signature", { signature: "" }, "missing_signature"],
    ["base64url signature", { signature: "QKUr-neoRYo2WEogujdorEDhm2IsQPKbv2uG8Go75tA=" }, "malformed_signature"],
    ["unpadded signature", { signature: fiatSignature.replace(/=+$/, "") }, "malformed_signature"],
    ["non-JSON body", { rawBody: "not json" }, "invalid_json"],
    ["JSON array body", { rawBody: "[1,2]" }, "invalid_json"],
    ["invalid UTF-8 bytes", { rawBody: new Uint8Array([0xff, 0xfe]) }, "invalid_json"],
    ["missing apiKey", { rawBody: '{"id":"x"}' }, "missing_api_key"],
    ["non-string apiKey", { rawBody: '{"apiKey":42}' }, "missing_api_key"],
    ["unknown apiKey", { rawBody: '{"apiKey":"nope"}' }, "unknown_api_key"],
    ["prototype-polluting apiKey", { rawBody: '{"apiKey":"__proto__"}' }, "unknown_api_key"],
    ["inherited apiKey", { rawBody: '{"apiKey":"constructor"}' }, "unknown_api_key"],
  ] as const)("rejects %s", async (_name, override, code) => {
    const input = { rawBody: fiatRawBody, signature: fiatSignature, secrets, ...override };
    const result = await verifyWebhookSignature(input);
    expect(result.ok || result.error.code).toBe(code);
  });

  it("never echoes body content in failure messages", async () => {
    const rawBody = JSON.stringify({ apiKey: "nope", name: "Jane Doe", secretish: "sk_live_123" });
    const result = await verifyWebhookSignature({ rawBody, signature: fiatSignature, secrets });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/Jane|sk_live|nope/);
  });

  it("compares with WebCrypto's constant-time HMAC verify, not string equality", async () => {
    const verify = vi.spyOn(crypto.subtle, "verify");
    await verifyWebhookSignature({ rawBody: fiatRawBody, signature: fiatSignature, secrets });
    expect(verify).toHaveBeenCalledWith("HMAC", expect.anything(), expect.any(Uint8Array), expect.any(Uint8Array));
  });
});

describe("verifySignature (known secret)", () => {
  it("accepts a valid signature and rejects bad ones", async () => {
    expect(await verifySignature(fiatRawBody, fiatSignature, TEST_SECRET)).toBe(true);
    expect(await verifySignature(fiatRawBody + " ", fiatSignature, TEST_SECRET)).toBe(false);
    expect(await verifySignature(fiatRawBody, fiatSignature, "wrong")).toBe(false);
    expect(await verifySignature(fiatRawBody, "%%%", TEST_SECRET)).toBe(false);
    expect(await verifySignature(fiatRawBody, null, TEST_SECRET)).toBe(false);
    expect(await verifySignature(fiatRawBody, "AAAA", TEST_SECRET)).toBe(false); // wrong length
  });
});

describe("resolveSecret", () => {
  it("treats empty or non-string secrets as unknown", async () => {
    expect(await resolveSecret({ a: "" }, "a")).toBeUndefined();
    expect(await resolveSecret(() => null, "a")).toBeUndefined();
    expect(await resolveSecret(() => "s", "a")).toBe("s");
  });
});

describe("isIpAllowed", () => {
  const allowlist = ["203.0.113.7"];

  it("matches exact and IPv4-mapped IPv6 addresses", () => {
    expect(isIpAllowed("203.0.113.7", allowlist)).toBe(true);
    expect(isIpAllowed("::ffff:203.0.113.7", allowlist)).toBe(true);
    expect(isIpAllowed(" 203.0.113.7 ", allowlist)).toBe(true);
  });

  it("rejects other or missing addresses", () => {
    expect(isIpAllowed("203.0.113.8", allowlist)).toBe(false);
    expect(isIpAllowed("203.0.113.70", allowlist)).toBe(false);
    expect(isIpAllowed(undefined, allowlist)).toBe(false);
    expect(isIpAllowed("203.0.113.7", [])).toBe(false);
  });
});
