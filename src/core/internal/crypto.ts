import type { webcrypto } from "node:crypto";
import { type BinaryInput, bytesToBase64, toBytes } from "./bytes.js";

// WebCrypto (globalThis.crypto) rather than node:crypto, so the core also runs
// on edge runtimes such as Next.js middleware/route handlers.
const HMAC_SHA256 = { name: "HMAC", hash: "SHA-256" } as const;

function importHmacKey(secret: BinaryInput, usage: "sign" | "verify"): Promise<webcrypto.CryptoKey> {
  return crypto.subtle.importKey("raw", toBytes(secret), HMAC_SHA256, false, [usage]);
}

/** base64(HMAC-SHA256(secret, data)). */
export async function hmacSha256Base64(secret: BinaryInput, data: BinaryInput): Promise<string> {
  const key = await importHmacKey(secret, "sign");
  const mac = await crypto.subtle.sign("HMAC", key, toBytes(data));
  return bytesToBase64(new Uint8Array(mac));
}

/**
 * Checks `mac` against HMAC-SHA256(secret, data). WebCrypto's HMAC verify
 * compares in constant time (Node implements it with CRYPTO_memcmp), so the
 * comparison never leaks how many leading bytes matched.
 */
export async function hmacSha256Verify(secret: BinaryInput, data: BinaryInput, mac: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const key = await importHmacKey(secret, "verify");
  return crypto.subtle.verify("HMAC", key, mac, toBytes(data));
}

/** base64(SHA-256(data)). */
export async function sha256Base64(data: BinaryInput): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toBytes(data));
  return bytesToBase64(new Uint8Array(digest));
}
