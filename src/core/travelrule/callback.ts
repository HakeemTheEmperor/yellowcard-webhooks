import { type HeadersInput, readHeader } from "../internal/headers.js";
import type { BinaryInput } from "../internal/bytes.js";
import { type LogFields, type LogLevel, type Logger, type MetricName, type Metrics, noopLogger, noopMetrics, safely } from "../obs/hooks.js";
import { isIpAllowed } from "../signature/ip.js";
import { type SecretLookup, resolveSecret } from "../signature/secrets.js";
import { SIGNATURE_HEADER, verifySignature } from "../signature/verify.js";
import { toIsoAlpha2 } from "./countries.js";

/** The header carrying the API key id on the travel-rule callback (unlike webhooks, where it is in the body). */
export const API_KEY_HEADER = "X-YC-API-Key";

/** Yellow Card abandons the callback, and fails the send, after 10 seconds (Appendix A8). */
export const TRAVEL_RULE_TIMEOUT_MS = 10_000;

/**
 * The originator Yellow Card needs: exactly these three fields, lowercase
 * keys, `country` as ISO 3166-1 alpha-2 (e.g. `KE`, not `KEN` or `Kenya`).
 */
export interface TravelRuleOriginator {
  readonly firstname: string;
  readonly lastname: string;
  readonly country: string;
}

/**
 * Looks up the end customer who owns a custody vault. Use an indexed lookup;
 * the whole callback has a 10-second budget. Return `null` if the vault has
 * no known owner: never a placeholder, default or company identity.
 *
 * `signal` aborts when the callback's time budget runs out.
 */
export type VaultOwnerResolver = (
  vaultId: string,
  context: { readonly signal: AbortSignal },
) => Promise<TravelRuleOriginator | null | undefined> | TravelRuleOriginator | null | undefined;

export interface TravelRuleCallbackOptions {
  /** API key id → secret. The key id comes from the `X-YC-API-Key` header. */
  readonly secrets: SecretLookup;
  readonly resolver: VaultOwnerResolver;
  /**
   * How long the resolver may take before the callback fails closed.
   * Default 5000 ms, leaving headroom within Yellow Card's 10-second timeout
   * for the network and your framework. Must be under 10 000 ms.
   */
  readonly timeoutMs?: number;
  /** Yellow Card's static IP(s). When set, requests from other addresses are rejected. */
  readonly allowlistIps?: readonly string[];
  readonly logger?: Logger;
  readonly metrics?: Metrics;
}

export type TravelRuleRejectCode =
  | "ip_not_allowed"
  | "missing_api_key"
  | "duplicate_header"
  | "unknown_api_key"
  | "missing_signature"
  | "signature_mismatch"
  | "invalid_body";

export type TravelRuleErrorCode = "secret_lookup_failed" | "resolver_failed" | "resolver_timeout" | "invalid_owner";

/**
 * What to answer Yellow Card with. Only `resolved` carries a body; send it as
 * JSON. Every other outcome must go out with no body, so no customer data
 * leaves on a failure.
 */
export type TravelRuleResult =
  | { readonly outcome: "resolved"; readonly status: 200; readonly body: TravelRuleOriginator }
  | { readonly outcome: "not_found"; readonly status: 404 }
  | { readonly outcome: "rejected"; readonly status: 400 | 401 | 403; readonly code: TravelRuleRejectCode }
  | { readonly outcome: "error"; readonly status: 500 | 503 | 504; readonly code: TravelRuleErrorCode };

export interface IncomingCallback {
  /** The exact request body bytes as received. */
  readonly rawBody: BinaryInput;
  readonly headers: HeadersInput;
  /** The peer address, required when `allowlistIps` is set. */
  readonly remoteAddress?: string | null;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The travel-rule originator-resolution callback (FR-7, Appendix A8).
 *
 * Yellow Card calls it during a custody send with `{ vaultId }` and expects
 * `{ firstname, lastname, country }` within 10 seconds; anything else fails
 * the send. This handler:
 *
 * - verifies `X-YC-Signature` over the raw body with the secret of the key id
 *   in `X-YC-API-Key`, before reading the body or calling the resolver;
 * - answers 404 with no body for an unknown vault;
 * - gives the resolver a time budget and fails closed (504) when it runs out;
 * - validates the resolver's answer and sends exactly the three documented
 *   fields, so extra fields on your customer record never leak;
 * - never throws: every failure maps to a status with no customer data.
 */
export class TravelRuleCallback {
  readonly #secrets: SecretLookup;
  readonly #resolver: VaultOwnerResolver;
  readonly #timeoutMs: number;
  readonly #allowlistIps: readonly string[] | undefined;
  readonly #logger: Logger;
  readonly #metrics: Metrics;

  constructor(options: TravelRuleCallbackOptions) {
    const timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs >= TRAVEL_RULE_TIMEOUT_MS) {
      throw new TypeError(`TravelRuleCallback: timeoutMs must be between 0 and ${String(TRAVEL_RULE_TIMEOUT_MS)} (exclusive).`);
    }
    this.#secrets = options.secrets;
    this.#resolver = options.resolver;
    this.#timeoutMs = timeoutMs;
    this.#allowlistIps = options.allowlistIps;
    this.#logger = options.logger ?? noopLogger;
    this.#metrics = options.metrics ?? noopMetrics;
  }

  async handle(request: IncomingCallback): Promise<TravelRuleResult> {
    const started = Date.now();
    this.#count("travelrule.received");
    const result = await this.#handle(request);
    safely(() => { this.#metrics.timing("travelrule.latency_ms", Date.now() - started, { outcome: result.outcome }); });
    return result;
  }

  async #handle(request: IncomingCallback): Promise<TravelRuleResult> {
    if (this.#allowlistIps && !isIpAllowed(request.remoteAddress, this.#allowlistIps)) return this.#reject(403, "ip_not_allowed");

    const keyHeader = readHeader(request.headers, API_KEY_HEADER);
    const signatureHeader = readHeader(request.headers, SIGNATURE_HEADER);
    if (keyHeader.kind === "multiple" || signatureHeader.kind === "multiple") return this.#reject(401, "duplicate_header");
    if (keyHeader.kind === "absent" || keyHeader.value.trim() === "") return this.#reject(401, "missing_api_key");
    if (signatureHeader.kind === "absent" || signatureHeader.value === "") return this.#reject(401, "missing_signature");

    let secret: string | undefined;
    try {
      secret = await resolveSecret(this.#secrets, keyHeader.value.trim());
    } catch {
      return this.#fail(503, "secret_lookup_failed");
    }
    if (secret === undefined) return this.#reject(401, "unknown_api_key");
    if (!(await verifySignature(request.rawBody, signatureHeader.value, secret))) return this.#reject(401, "signature_mismatch");

    // Verified: now the body may be read.
    const vaultId = readVaultId(request.rawBody);
    if (vaultId === undefined) return this.#reject(400, "invalid_body");

    let owner: TravelRuleOriginator | null | undefined;
    try {
      owner = await this.#resolveWithin(vaultId);
    } catch (error) {
      if (error instanceof ResolverTimeout) return this.#fail(504, "resolver_timeout", { vaultId });
      return this.#fail(500, "resolver_failed", { vaultId, error: error instanceof Error ? error.name : typeof error });
    }

    if (owner === null || owner === undefined) {
      this.#count("travelrule.not_found");
      this.#log("warn", "Travel-rule callback: vault owner unknown.", { vaultId });
      return { outcome: "not_found", status: 404 };
    }

    const body = toOriginator(owner);
    if (!body) return this.#fail(500, "invalid_owner", { vaultId });
    this.#count("travelrule.resolved");
    return { outcome: "resolved", status: 200, body };
  }

  async #resolveWithin(vaultId: string): Promise<TravelRuleOriginator | null | undefined> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new ResolverTimeout());
        reject(new ResolverTimeout());
      }, this.#timeoutMs);
    });
    try {
      return await Promise.race([Promise.resolve(this.#resolver(vaultId, { signal: controller.signal })), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  #reject(status: 400 | 401 | 403, code: TravelRuleRejectCode): TravelRuleResult {
    safely(() => { this.#metrics.increment("travelrule.rejected", 1, { code }); });
    this.#log("warn", "Travel-rule callback rejected.", { code, status });
    return { outcome: "rejected", status, code };
  }

  #fail(status: 500 | 503 | 504, code: TravelRuleErrorCode, fields: LogFields = {}): TravelRuleResult {
    safely(() => { this.#metrics.increment("travelrule.failed", 1, { code }); });
    this.#log("error", "Travel-rule callback failed closed; the send will fail.", { ...fields, code, status });
    return { outcome: "error", status, code };
  }

  #count(name: MetricName): void {
    safely(() => { this.#metrics.increment(name); });
  }

  #log(level: LogLevel, message: string, fields?: LogFields): void {
    safely(() => { this.#logger.log(level, message, fields); });
  }
}

class ResolverTimeout extends Error {
  override readonly name = "ResolverTimeout";
}

function readVaultId(rawBody: BinaryInput): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof rawBody === "string" ? rawBody : utf8.decode(rawBody));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const vaultId = (parsed as Record<string, unknown>).vaultId;
  return typeof vaultId === "string" && vaultId.trim() !== "" ? vaultId : undefined;
}

/** Copies exactly the three documented fields, normalizing country to alpha-2, or returns undefined if any is unusable. */
function toOriginator(owner: TravelRuleOriginator): TravelRuleOriginator | undefined {
  const candidate = owner as Partial<Record<keyof TravelRuleOriginator, unknown>>;
  const { firstname, lastname, country } = candidate;
  if (typeof firstname !== "string" || typeof lastname !== "string" || typeof country !== "string") return undefined;
  const first = firstname.trim();
  const last = lastname.trim();
  const iso = toIsoAlpha2(country);
  if (!first || !last || !iso) return undefined;
  return { firstname: first, lastname: last, country: iso };
}
