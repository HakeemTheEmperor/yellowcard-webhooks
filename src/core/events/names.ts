/**
 * Event names (FR-9, Appendix A5). A name is `<FAMILY>.<STATE>`.
 *
 * Source: Yellow Card's webhooks and events docs, verified 2026-12-11. The docs
 * list family prefixes, the fiat state table and the custody states, but not
 * which states each fiat family actually emits, so every fiat family accepts
 * the full fiat state table. Names outside these tables normalize to
 * `{ kind: "unknown" }` instead of throwing.
 */

/** v2 (current) families that use the fiat state table. */
export const FIAT_EVENT_FAMILIES = ["SEND", "RECEIVE", "CRYPTO_SEND", "CRYPTO_RECEIVE", "CONVERT"] as const;
export type FiatEventFamily = (typeof FIAT_EVENT_FAMILIES)[number];

export const CUSTODY_EVENT_FAMILY = "CUSTODY";

export const EVENT_FAMILIES = [...FIAT_EVENT_FAMILIES, CUSTODY_EVENT_FAMILY] as const;
export type EventFamily = (typeof EVENT_FAMILIES)[number];

/** Deprecated families, still sent during Yellow Card's migration window. */
export const LEGACY_EVENT_FAMILIES = ["PAYMENT", "COLLECTION", "SETTLEMENT"] as const;
export type LegacyEventFamily = (typeof LEGACY_EVENT_FAMILIES)[number];

/** States from Yellow Card's fiat events table. */
export const FIAT_EVENT_STATES = [
  "CREATED",
  "PENDING_APPROVAL",
  "PROCESS",
  "PROCESSING",
  "PENDING_LIQUIDITY",
  "PENDING",
  "PENDING_SETTLEMENT",
  "PENDING_CONFIRMATION",
  "SETTLEMENT_PENDING",
  "SETTLEMENT_PROCESSING",
  "SETTLEMENT_COMPLETE",
  "COMPLETE",
  "FAILED",
  "PENDING_REFUND",
  "REFUND_PROCESSING",
  "REFUND_FAILED",
  "REFUNDED",
  "CANCELLED",
  "EXPIRED",
] as const;
export type FiatEventState = (typeof FIAT_EVENT_STATES)[number];

export const CUSTODY_EVENT_STATES = ["CREATED", "PROCESSING", "COMPLETE", "FAILED"] as const;
export type CustodyEventState = (typeof CUSTODY_EVENT_STATES)[number];

/** A canonical (v2) event name, e.g. `SEND.COMPLETE` or `CUSTODY.FAILED`. */
export type YcEventName = `${FiatEventFamily}.${FiatEventState}` | `${typeof CUSTODY_EVENT_FAMILY}.${CustodyEventState}`;

/** Legacy families with a one-to-one v2 equivalent. */
const LEGACY_TO_V2 = { PAYMENT: "SEND", COLLECTION: "RECEIVE" } as const satisfies Partial<Record<LegacyEventFamily, FiatEventFamily>>;

/**
 * Legacy `SETTLEMENT.*` split into three v2 families, and Yellow Card documents
 * no rule to tell them apart from the name alone.
 */
const SETTLEMENT_CANDIDATES = ["CRYPTO_SEND", "CRYPTO_RECEIVE", "CONVERT"] as const satisfies readonly FiatEventFamily[];

export type NormalizedEventName =
  | {
      readonly kind: "known";
      /** Canonical v2 name. */
      readonly name: YcEventName;
      readonly family: EventFamily;
      readonly state: FiatEventState | CustodyEventState;
      /** The original name, when a legacy name was translated. */
      readonly legacyName?: string;
    }
  | {
      /** A legacy `SETTLEMENT.*` name: one of several v2 names, which the name alone cannot decide. */
      readonly kind: "ambiguous";
      readonly raw: string;
      readonly state: FiatEventState;
      readonly candidates: readonly YcEventName[];
    }
  | { readonly kind: "unknown"; readonly raw: string };

const FIAT_FAMILIES: ReadonlySet<string> = new Set(FIAT_EVENT_FAMILIES);
const FIAT_STATES: ReadonlySet<string> = new Set(FIAT_EVENT_STATES);
const CUSTODY_STATES: ReadonlySet<string> = new Set(CUSTODY_EVENT_STATES);

function isFiatState(state: string): state is FiatEventState {
  return FIAT_STATES.has(state);
}

/**
 * Maps a raw event name to its canonical v2 form: `PAYMENT.COMPLETE` becomes
 * `SEND.COMPLETE` and `COLLECTION.FAILED` becomes `RECEIVE.FAILED`. Matching
 * ignores case and surrounding whitespace. Never throws.
 */
export function normalizeEventName(raw: string): NormalizedEventName {
  const unknown = { kind: "unknown", raw } as const;
  const parts = raw.trim().toUpperCase().split(".");
  if (parts.length !== 2) return unknown;
  const [family = "", state = ""] = parts;

  if (family === CUSTODY_EVENT_FAMILY) {
    if (!CUSTODY_STATES.has(state)) return unknown;
    const custodyState = state as CustodyEventState;
    return { kind: "known", name: `${CUSTODY_EVENT_FAMILY}.${custodyState}`, family, state: custodyState };
  }

  if (!isFiatState(state)) return unknown;

  if (FIAT_FAMILIES.has(family)) {
    const fiatFamily = family as FiatEventFamily;
    return { kind: "known", name: `${fiatFamily}.${state}`, family: fiatFamily, state };
  }
  if (family === "PAYMENT" || family === "COLLECTION") {
    const v2 = LEGACY_TO_V2[family];
    return { kind: "known", name: `${v2}.${state}`, family: v2, state, legacyName: raw };
  }
  if (family === "SETTLEMENT") {
    return { kind: "ambiguous", raw, state, candidates: SETTLEMENT_CANDIDATES.map((f) => `${f}.${state}` as const) };
  }
  return unknown;
}
