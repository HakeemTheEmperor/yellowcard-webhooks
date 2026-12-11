type MaybePromise<T> = T | Promise<T>;

/**
 * Maps an API key id to its secret: a function (for a secret manager) or a
 * plain record. Return `undefined`/`null` for an unknown key id.
 *
 * Key ids come from untrusted input (the webhook body or a request header), so
 * record lookups only consider the record's own properties: an id such as
 * `__proto__` or `constructor` never resolves to an inherited value.
 */
export type SecretLookup =
  | ((apiKeyId: string) => MaybePromise<string | undefined | null>)
  | Readonly<Record<string, string>>;

/** Resolves a key id to a non-empty secret, or `undefined` if unknown. */
export async function resolveSecret(secrets: SecretLookup, apiKeyId: string): Promise<string | undefined> {
  let secret: unknown;
  if (typeof secrets === "function") {
    secret = await secrets(apiKeyId);
  } else if (Object.hasOwn(secrets, apiKeyId)) {
    secret = secrets[apiKeyId];
  }
  return typeof secret === "string" && secret.length > 0 ? secret : undefined;
}
