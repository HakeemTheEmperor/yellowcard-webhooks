import { type BinaryInput, base64ToBytes } from "../internal/bytes.js";
import { hmacSha256Base64, hmacSha256Verify } from "../internal/crypto.js";
import { type Result, type YcError, err, ok } from "../result.js";
import { type SecretLookup, resolveSecret } from "./secrets.js";

/** The header Yellow Card puts the signature in (webhooks and the travel-rule callback). */
export const SIGNATURE_HEADER = "X-YC-Signature";

/**
 * Computes the value Yellow Card sends in `X-YC-Signature`:
 * `base64(HMAC-SHA256(secret, rawBody))` (Appendix A1).
 *
 * Useful for tests and local mocks that need to produce validly signed requests.
 */
export function signWebhookBody(rawBody: BinaryInput, secret: string): Promise<string> {
  return hmacSha256Base64(secret, rawBody);
}

/**
 * Checks an `X-YC-Signature` value against the raw body with a known secret,
 * in constant time. Use this when the key id is known up front (the
 * travel-rule callback carries it in a header); for webhooks, use
 * {@link verifyWebhookSignature}, which finds the key id in the payload.
 *
 * `rawBody` must be the exact bytes received, not a re-serialized object.
 */
export async function verifySignature(
  rawBody: BinaryInput,
  signature: string | null | undefined,
  secret: string,
): Promise<boolean> {
  if (!signature) return false;
  const mac = base64ToBytes(signature);
  if (!mac) return false;
  return hmacSha256Verify(secret, rawBody, mac);
}

export type WebhookVerifyErrorCode =
  | "missing_signature"
  | "malformed_signature"
  | "invalid_json"
  | "missing_api_key"
  | "unknown_api_key"
  | "signature_mismatch";

export type WebhookVerifyError = YcError<WebhookVerifyErrorCode>;

export interface VerifyWebhookInput {
  /** The exact request body bytes as received. A string must be the unmodified raw body. */
  readonly rawBody: BinaryInput;
  /** The `X-YC-Signature` header value. */
  readonly signature: string | null | undefined;
  /** API key id → secret. The key id is read from the payload's `apiKey` field. */
  readonly secrets: SecretLookup;
}

export interface VerifiedWebhook {
  /** The API key id whose secret verified the signature. */
  readonly apiKeyId: string;
  /** The parsed body. Only returned once the signature has verified. */
  readonly payload: Readonly<Record<string, unknown>>;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Verifies an inbound webhook (FR-1, Appendix A1).
 *
 * The secret is chosen by the `apiKey` id inside the body, so the body has to
 * be parsed before it is trusted. That parse reads `apiKey` and nothing else;
 * the payload is only handed back once the signature over the raw bytes has
 * verified. Failures carry a code and a fixed message, never body content, so
 * they are safe to log.
 */
export async function verifyWebhookSignature(input: VerifyWebhookInput): Promise<Result<VerifiedWebhook, WebhookVerifyError>> {
  const { rawBody, signature, secrets } = input;

  if (!signature) return err("missing_signature", `Missing ${SIGNATURE_HEADER} header.`);
  const mac = base64ToBytes(signature);
  if (!mac) return err("malformed_signature", `${SIGNATURE_HEADER} is not valid base64.`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof rawBody === "string" ? rawBody : utf8.decode(rawBody));
  } catch {
    return err("invalid_json", "Body is not valid UTF-8 JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return err("invalid_json", "Body is not a JSON object.");
  }

  // The only field read before verification.
  const apiKeyId: unknown = (parsed as Record<string, unknown>).apiKey;
  if (typeof apiKeyId !== "string" || apiKeyId.length === 0) {
    return err("missing_api_key", "Body has no apiKey to select a secret with.");
  }

  const secret = await resolveSecret(secrets, apiKeyId);
  if (secret === undefined) return err("unknown_api_key", "No secret is configured for the body's apiKey.");

  if (!(await hmacSha256Verify(secret, rawBody, mac))) {
    return err("signature_mismatch", `${SIGNATURE_HEADER} does not match the body.`);
  }
  return ok({ apiKeyId, payload: parsed as Record<string, unknown> });
}
