import type { BinaryInput } from "../internal/bytes.js";
import { hmacSha256Base64, sha256Base64 } from "../internal/crypto.js";

export const AUTH_SCHEME = "YcHmacV1";
export const TIMESTAMP_HEADER = "X-YC-Timestamp";

/** Methods whose body hash is part of the signed message (Appendix A2). */
const BODY_SIGNED_METHODS = new Set(["POST", "PUT"]);

export interface SigningMessageInput {
  /** ISO-8601 timestamp; must be the exact value sent in `X-YC-Timestamp`. */
  readonly timestamp: string;
  /** Request path including the `/business` prefix. A query string or full URL is accepted and reduced to the path. */
  readonly path: string;
  /** HTTP method, any case. */
  readonly method: string;
  /** Raw request body exactly as sent. Hashed into the message for POST and PUT only. */
  readonly body?: BinaryInput | undefined;
}

export interface SignRequestInput extends Omit<SigningMessageInput, "timestamp"> {
  readonly apiKeyId: string;
  readonly secret: string;
  /** Defaults to now. Yellow Card rejects timestamps more than 5 minutes from its clock. */
  readonly timestamp?: string | Date | undefined;
}

export interface SignedRequestHeaders {
  readonly [TIMESTAMP_HEADER]: string;
  readonly Authorization: string;
}

/**
 * Reduces a path or absolute URL to the part Yellow Card signs: the path only,
 * without host, query string or fragment. `/business` is not added; the caller
 * passes it as part of the path.
 */
export function canonicalPath(pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return new URL(pathOrUrl).pathname;
  const end = pathOrUrl.search(/[?#]/);
  const path = end === -1 ? pathOrUrl : pathOrUrl.slice(0, end);
  if (!path.startsWith("/")) throw new TypeError(`YcHmacV1: path must start with "/", got "${path}".`);
  return path;
}

/**
 * Builds the message `YcHmacV1` signs (Appendix A2):
 * `timestamp + path + METHOD`, plus `base64(sha256(body))` for POST/PUT with a body.
 * No delimiters. Exported for debugging signature mismatches.
 *
 * Yellow Card's docs do not say how a POST/PUT with no body is signed. Here,
 * `body: undefined` adds no hash, while `body: ""` adds the hash of empty input.
 */
export async function buildSigningMessage(input: SigningMessageInput): Promise<string> {
  const method = input.method.toUpperCase();
  let message = input.timestamp + canonicalPath(input.path) + method;
  if (BODY_SIGNED_METHODS.has(method) && input.body !== undefined) {
    message += await sha256Base64(input.body);
  }
  return message;
}

/**
 * Signs an outbound Yellow Card API request (FR-8) and returns the two headers
 * to send: `X-YC-Timestamp` and `Authorization: YcHmacV1 <apiKeyId>:<signature>`,
 * where `signature = base64(HMAC-SHA256(secret, message))` (standard base64, not base64url).
 */
export async function signRequest(input: SignRequestInput): Promise<SignedRequestHeaders> {
  const { apiKeyId, secret } = input;
  if (!apiKeyId || apiKeyId.includes(":") || /\s/.test(apiKeyId)) {
    throw new TypeError("YcHmacV1: apiKeyId must be a non-empty string without ':' or whitespace.");
  }
  if (!secret) throw new TypeError("YcHmacV1: secret must be a non-empty string.");

  const timestamp = toTimestamp(input.timestamp);
  const message = await buildSigningMessage({ timestamp, path: input.path, method: input.method, body: input.body });
  const signature = await hmacSha256Base64(secret, message);
  return { [TIMESTAMP_HEADER]: timestamp, Authorization: `${AUTH_SCHEME} ${apiKeyId}:${signature}` };
}

function toTimestamp(value: string | Date | undefined): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value === "string") {
    if (!value) throw new TypeError("YcHmacV1: timestamp must not be empty.");
    return value;
  }
  if (Number.isNaN(value.getTime())) throw new TypeError("YcHmacV1: timestamp is an invalid Date.");
  return value.toISOString();
}
