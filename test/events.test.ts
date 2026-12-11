import { describe, expect, it } from "vitest";
import { eventKey, isCustodyStatus, normalizeEventName, parseWebhookPayload } from "../src/index.js";
import { custodyPayload, fiatPayload } from "./fixtures.js";

describe("normalizeEventName", () => {
  it("passes v2 names through", () => {
    expect(normalizeEventName("SEND.COMPLETE")).toEqual({ kind: "known", name: "SEND.COMPLETE", family: "SEND", state: "COMPLETE" });
    expect(normalizeEventName("CRYPTO_RECEIVE.PENDING")).toMatchObject({ kind: "known", name: "CRYPTO_RECEIVE.PENDING" });
    expect(normalizeEventName("CUSTODY.PROCESSING")).toMatchObject({ kind: "known", name: "CUSTODY.PROCESSING", family: "CUSTODY" });
  });

  it("maps legacy names to v2 and records the original", () => {
    expect(normalizeEventName("PAYMENT.COMPLETE")).toEqual({
      kind: "known",
      name: "SEND.COMPLETE",
      family: "SEND",
      state: "COMPLETE",
      legacyName: "PAYMENT.COMPLETE",
    });
    expect(normalizeEventName("COLLECTION.FAILED")).toMatchObject({ kind: "known", name: "RECEIVE.FAILED", legacyName: "COLLECTION.FAILED" });
  });

  it("reports legacy SETTLEMENT.* as ambiguous with its candidates", () => {
    expect(normalizeEventName("SETTLEMENT.COMPLETE")).toEqual({
      kind: "ambiguous",
      raw: "SETTLEMENT.COMPLETE",
      state: "COMPLETE",
      candidates: ["CRYPTO_SEND.COMPLETE", "CRYPTO_RECEIVE.COMPLETE", "CONVERT.COMPLETE"],
    });
  });

  it("ignores case and surrounding whitespace", () => {
    expect(normalizeEventName(" payment.complete ")).toMatchObject({ kind: "known", name: "SEND.COMPLETE" });
  });

  it.each(["", "SEND", "SEND.", "SEND.NOT_A_STATE", "CUSTODY.REFUNDED", "FOO.COMPLETE", "SEND.COMPLETE.EXTRA", "SETTLEMENT.BOGUS"])(
    "returns unknown for %j without throwing",
    (raw) => {
      expect(normalizeEventName(raw)).toEqual({ kind: "unknown", raw });
    },
  );
});

describe("eventKey (D6)", () => {
  it("distinguishes statuses of the same transaction", () => {
    const keys = ["created", "processing", "complete"].map((s) => eventKey("tx-1", s));
    expect(new Set(keys).size).toBe(3);
  });

  it("is stable for the same id and status, ignoring status case and whitespace", () => {
    expect(eventKey("tx-1", "COMPLETE ")).toBe(eventKey("tx-1", "complete"));
  });

  it("cannot be confused by separator characters in the id", () => {
    expect(eventKey("a:b", "c")).not.toBe(eventKey("a", "b:c"));
    expect(eventKey('a","b', "c")).not.toBe(eventKey("a", 'b","c'));
  });
});

describe("isCustodyStatus", () => {
  it("accepts only the four lowercase custody statuses", () => {
    expect(["created", "processing", "complete", "failed"].every(isCustodyStatus)).toBe(true);
    expect(isCustodyStatus("COMPLETE")).toBe(false);
    expect(isCustodyStatus("refunded")).toBe(false);
    expect(isCustodyStatus(1)).toBe(false);
  });
});

describe("parseWebhookPayload", () => {
  it("parses the documented fiat example", () => {
    const result = parseWebhookPayload(fiatPayload);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.kind).toBe("fiat");
    expect(result.value.name).toMatchObject({ kind: "known", name: "RECEIVE.FAILED" });
    expect(result.value.payload.errorCode).toBe("REFUSED");
  });

  it("parses the documented custody example", () => {
    const result = parseWebhookPayload(custodyPayload);
    expect(result.ok).toBe(true);
    if (!result.ok || result.value.kind !== "custody") throw new Error("expected custody");
    expect(result.value.name).toMatchObject({ kind: "known", name: "CUSTODY.COMPLETE" });
    expect(result.value.payload.amount).toBe(250);
    expect(result.value.payload.status).toBe("complete");
  });

  it("normalizes legacy event names in fiat payloads", () => {
    const result = parseWebhookPayload({ ...fiatPayload, event: "COLLECTION.FAILED" });
    expect(result.ok && result.value.name).toMatchObject({ name: "RECEIVE.FAILED", legacyName: "COLLECTION.FAILED" });
  });

  it("keeps payloads with unknown event names, flagged as unknown", () => {
    const result = parseWebhookPayload({ ...fiatPayload, event: "RFQ.QUOTE_SENT" });
    expect(result.ok && result.value.name).toEqual({ kind: "unknown", raw: "RFQ.QUOTE_SENT" });
  });

  it("accepts custody payloads without optional fields, or with them null", () => {
    const { networkFee: _fee, transactionHash: _hash, travelRuleData: _trd, sequenceId: _seq, ...minimal } = custodyPayload;
    expect(parseWebhookPayload(minimal).ok).toBe(true);
    expect(parseWebhookPayload({ ...custodyPayload, transactionHash: null, networkFee: null }).ok).toBe(true);
  });

  it("passes unlisted fields through", () => {
    const result = parseWebhookPayload({ ...custodyPayload, newField: "x" });
    expect(result.ok && result.value.payload.newField).toBe("x");
  });

  it.each([
    ["missing id", fiatPayload, { id: undefined }, "id"],
    ["empty status", fiatPayload, { status: "" }, "status"],
    ["non-string event", fiatPayload, { event: 5 }, "event"],
    ["non-string sequenceId", fiatPayload, { sequenceId: 7 }, "sequenceId"],
    ["custody amount as string", custodyPayload, { amount: "250" }, "amount"],
    ["custody missing token", custodyPayload, { token: undefined }, "token"],
    ["custody uppercase status", custodyPayload, { status: "COMPLETE" }, "status"],
    ["custody bad type", custodyPayload, { type: "transfer" }, "type"],
    ["custody travelRuleData as array", custodyPayload, { travelRuleData: [] }, "travelRuleData"],
  ] as const)("rejects %s, naming the field", (_name, base, override, field) => {
    const result = parseWebhookPayload({ ...base, ...override });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ code: "invalid_field", field });
  });

  it("never includes field values in errors", () => {
    const result = parseWebhookPayload({ ...custodyPayload, amount: "Jane Doe" });
    expect(JSON.stringify(result)).not.toContain("Jane");
  });

  it.each([null, "string", 42, []])("rejects non-object input %j", (input) => {
    const result = parseWebhookPayload(input);
    expect(result.ok || result.error.code).toBe("not_an_object");
  });
});
