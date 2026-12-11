import { type Result, type YcError, ok } from "../result.js";
import { CUSTODY_EVENT_FAMILY, type NormalizedEventName, normalizeEventName } from "./names.js";
import { type CustodyStatus, isCustodyStatus } from "./status.js";

/**
 * Webhook payload types (FR-9, Appendix A4). Field types follow the examples
 * in Yellow Card's webhooks docs (verified 2026-12-11), which state no types
 * themselves. Only the fields the kit relies on are required; the rest are
 * optional because Yellow Card omits fields that have no value. Optional
 * fields may also be `null`. Unlisted fields pass through unchanged.
 */

/** Fiat (and general-format) webhook: SEND.*, RECEIVE.*, etc. */
export interface YcFiatWebhookPayload {
  readonly id: string;
  /** Lowercase status, e.g. `complete`, `failed`. */
  readonly status: string;
  /** API key id whose secret signed the webhook. Absent on events the reconciler recovered. */
  readonly apiKey?: string | null;
  readonly event: string;
  /** Your own reference. Used for correlation only (D5). */
  readonly sequenceId?: string | null;
  readonly errorCode?: string | null;
  readonly sessionId?: string | null;
  /** ISO-8601. */
  readonly executedAt?: string | null;
  readonly [field: string]: unknown;
}

/** Custody webhook: the full custody transaction record plus `event` (CUSTODY.*). */
export interface YcCustodyWebhookPayload {
  readonly id: string;
  readonly status: CustodyStatus;
  /** API key id whose secret signed the webhook. Absent on events the reconciler recovered. */
  readonly apiKey?: string | null;
  readonly event: string;
  readonly type: "send" | "receive";
  readonly amount: number;
  /** e.g. `USDT_TRC20`. */
  readonly token: string;
  /** e.g. `USDT`. */
  readonly currency: string;
  /** e.g. `TRC20`. */
  readonly network: string;
  /** ISO-8601. */
  readonly createdAt: string;
  /** ISO-8601. */
  readonly updatedAt: string;
  /** Your own reference. Used for correlation only (D5). */
  readonly sequenceId?: string | null;
  readonly partnerId?: string | null;
  readonly endUserId?: string | null;
  readonly externalId?: string | null;
  /** `EXTERNAL`, `INTERNAL` or `USD_BALANCE`. */
  readonly destinationType?: string | null;
  /** ISO-3166-1 alpha-2. */
  readonly countryCode?: string | null;
  readonly networkFee?: number | null;
  readonly transactionHash?: string | null;
  readonly sourceVaultId?: string | null;
  readonly sourceAddress?: string | null;
  readonly destinationVaultId?: string | null;
  readonly destinationAddress?: string | null;
  readonly destinationTag?: string | null;
  /** PII. Keys are whatever was submitted with the send. */
  readonly travelRuleData?: Readonly<Record<string, unknown>> | null;
  /** Failure reason, present on failed transactions. Yellow Card does not document its shape. */
  readonly error?: unknown;
  readonly [field: string]: unknown;
}

export type YcWebhookEvent =
  | { readonly kind: "fiat"; readonly name: NormalizedEventName; readonly payload: YcFiatWebhookPayload }
  | { readonly kind: "custody"; readonly name: NormalizedEventName; readonly payload: YcCustodyWebhookPayload };

export type PayloadErrorCode = "not_an_object" | "invalid_field";

export interface PayloadError extends YcError<PayloadErrorCode> {
  /** The offending field. Messages name fields but never include values, so they are safe to log. */
  readonly field?: string;
}

type FieldType = "string" | "number" | "object";
type FieldSpec = Readonly<Record<string, FieldType>>;

const CORE_REQUIRED: FieldSpec = { id: "string", status: "string", event: "string" };

const FIAT_OPTIONAL: FieldSpec = { apiKey: "string", sequenceId: "string", errorCode: "string", sessionId: "string", executedAt: "string" };

const CUSTODY_REQUIRED: FieldSpec = {
  ...CORE_REQUIRED,
  type: "string",
  amount: "number",
  token: "string",
  currency: "string",
  network: "string",
  createdAt: "string",
  updatedAt: "string",
};

const CUSTODY_OPTIONAL: FieldSpec = {
  apiKey: "string",
  sequenceId: "string",
  partnerId: "string",
  endUserId: "string",
  externalId: "string",
  destinationType: "string",
  countryCode: "string",
  networkFee: "number",
  transactionHash: "string",
  sourceVaultId: "string",
  sourceAddress: "string",
  destinationVaultId: "string",
  destinationAddress: "string",
  destinationTag: "string",
  travelRuleData: "object",
};

function matches(value: unknown, type: FieldType): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

function fieldError(field: string, message: string): PayloadError {
  return { code: "invalid_field", field, message };
}

function invalid(field: string, message: string): { readonly ok: false; readonly error: PayloadError } {
  return { ok: false, error: fieldError(field, message) };
}

function checkFields(payload: Record<string, unknown>, required: FieldSpec, optional: FieldSpec): PayloadError | undefined {
  for (const [field, type] of Object.entries(required)) {
    const value = payload[field];
    if (!matches(value, type) || value === "") return fieldError(field, `Required field "${field}" must be a non-empty ${type}.`);
  }
  for (const [field, type] of Object.entries(optional)) {
    const value = payload[field];
    if (value !== undefined && value !== null && !matches(value, type)) {
      return fieldError(field, `Optional field "${field}" must be a ${type} when present.`);
    }
  }
  return undefined;
}

/**
 * Validates a verified webhook body and classifies it as fiat or custody, with
 * its event name normalized to v2 (FR-9). Expects the payload returned by
 * `verifyWebhookSignature`; never call it on unverified input.
 *
 * A failed parse means the shape differs from Yellow Card's documented format;
 * callers must keep the raw event rather than drop it.
 */
export function parseWebhookPayload(input: unknown): Result<YcWebhookEvent, PayloadError> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, error: { code: "not_an_object", message: "Payload is not a JSON object." } };
  }
  const payload = input as Record<string, unknown>;

  const coreError = checkFields(payload, CORE_REQUIRED, {});
  if (coreError) return { ok: false, error: coreError };

  const event = payload.event as string;
  const name = normalizeEventName(event);
  const isCustody = event.trim().toUpperCase().startsWith(`${CUSTODY_EVENT_FAMILY}.`);

  if (!isCustody) {
    const fiatError = checkFields(payload, {}, FIAT_OPTIONAL);
    if (fiatError) return { ok: false, error: fiatError };
    return ok({ kind: "fiat", name, payload: payload as YcFiatWebhookPayload });
  }

  const custodyError = checkFields(payload, CUSTODY_REQUIRED, CUSTODY_OPTIONAL);
  if (custodyError) return { ok: false, error: custodyError };
  if (!isCustodyStatus(payload.status)) {
    return invalid("status", 'Custody "status" must be one of created, processing, complete, failed.');
  }
  if (payload.type !== "send" && payload.type !== "receive") {
    return invalid("type", 'Custody "type" must be "send" or "receive".');
  }
  return ok({ kind: "custody", name, payload: payload as unknown as YcCustodyWebhookPayload });
}
