/** Text or raw bytes. Strings are encoded as UTF-8. */
export type BinaryInput = string | Uint8Array;

const encoder = new TextEncoder();

/** Encodes input as bytes backed by a plain ArrayBuffer (a copy for Uint8Array input). */
export function toBytes(input: BinaryInput): Uint8Array<ArrayBuffer> {
  return typeof input === "string" ? encoder.encode(input) : new Uint8Array(input);
}

/** Standard base64 (RFC 4648 §4, with padding). Intended for short values such as digests. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Canonical padded base64 only: base64url, whitespace and missing padding are rejected.
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Decodes strict standard base64, or returns `null` if the input is not valid base64. */
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64.test(value)) return null;
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
