import { describe, expect, it, vi } from "vitest";
import { type EventQueue, MemoryEventQueue, MemoryIdempotencyStore, Processor, WebhookReceiver, eventKey } from "../src/index.js";
import { TEST_SECRET, fiatPayload } from "./fixtures.js";
import { RecordingLogger, RecordingMetrics, custodyEvent, secrets, signedWebhook } from "./helpers.js";

function setup(overrides: Partial<ConstructorParameters<typeof WebhookReceiver>[0]> = {}) {
  const queue = new MemoryEventQueue();
  const metrics = new RecordingMetrics();
  const logger = new RecordingLogger();
  const receiver = new WebhookReceiver({ secrets, queue, metrics, logger, ...overrides });
  return { queue, metrics, logger, receiver };
}

describe("WebhookReceiver", () => {
  it("verifies, stores and acknowledges with 200", async () => {
    const { receiver, queue } = setup();
    const result = await receiver.handle(signedWebhook(fiatPayload));
    expect(result).toEqual({ outcome: "accepted", status: 200, key: eventKey(fiatPayload.id, fiatPayload.status) });
    const [lease] = await queue.lease({ max: 1, visibilityTimeoutMs: 1000 });
    expect(lease?.event).toMatchObject({ id: fiatPayload.id, status: "failed", event: "RECEIVE.FAILED", source: "webhook", payload: fiatPayload });
  });

  it("acknowledges a redelivered event with 200 without storing it twice", async () => {
    const { receiver, queue, metrics } = setup();
    const request = signedWebhook(fiatPayload);
    await receiver.handle(request);
    expect(await receiver.handle(request)).toMatchObject({ outcome: "duplicate", status: 200 });
    expect(queue.size).toBe(1);
    expect(metrics.count("webhook.duplicate")).toBe(1);
  });

  it("stores every status of one custody send (D6)", async () => {
    const { receiver, queue } = setup();
    for (const status of ["created", "processing", "complete"] as const) {
      expect((await receiver.handle(signedWebhook(custodyEvent(status)))).outcome).toBe("accepted");
    }
    expect(queue.size).toBe(3);
  });

  it("reads the signature header case-insensitively, from records and fetch Headers", async () => {
    const { receiver } = setup();
    const { rawBody, headers } = signedWebhook(fiatPayload);
    const signature = headers["x-yc-signature"];
    expect((await receiver.handle({ rawBody, headers: { "X-YC-Signature": signature } })).status).toBe(200);
    expect((await receiver.handle({ rawBody, headers: new Headers({ "x-yc-signature": signature }) })).outcome).toBe("duplicate");
    expect((await receiver.handle({ rawBody, headers: { "x-yc-signature": [signature] } })).outcome).toBe("duplicate");
  });

  it("accepts the raw body as bytes", async () => {
    const { receiver } = setup();
    const { rawBody, headers } = signedWebhook(fiatPayload);
    expect((await receiver.handle({ rawBody: new TextEncoder().encode(rawBody), headers })).status).toBe(200);
  });

  it.each([
    ["a bad signature", { "x-yc-signature": "AAAA" }, "signature_mismatch"],
    ["a missing signature", {}, "missing_signature"],
    ["repeated signature headers", { "x-yc-signature": ["a", "b"] }, "duplicate_signature_header"],
  ])("rejects %s with 401 and stores nothing", async (_name, headers, code) => {
    const { receiver, queue } = setup();
    const result = await receiver.handle({ rawBody: JSON.stringify(fiatPayload), headers });
    expect(result).toEqual({ outcome: "rejected", status: 401, code });
    expect(queue.size).toBe(0);
  });

  it("rejects a signature made with another key's secret", async () => {
    const { receiver } = setup();
    expect(await receiver.handle(signedWebhook(fiatPayload, "wrong-secret"))).toMatchObject({ status: 401, code: "signature_mismatch" });
  });

  it("enforces the IP allowlist before verifying", async () => {
    const { receiver } = setup({ allowlistIps: ["203.0.113.7"] });
    const request = signedWebhook(fiatPayload);
    expect(await receiver.handle({ ...request, remoteAddress: "198.51.100.1" })).toMatchObject({ status: 403, code: "ip_not_allowed" });
    expect(await receiver.handle(request)).toMatchObject({ status: 403, code: "ip_not_allowed" });
    expect(await receiver.handle({ ...request, remoteAddress: "::ffff:203.0.113.7" })).toMatchObject({ status: 200 });
  });

  it("rejects an authentic payload with no id or status with 400", async () => {
    const { receiver, queue } = setup();
    const { id: _id, ...noId } = fiatPayload;
    expect(await receiver.handle(signedWebhook(noId))).toMatchObject({ status: 400, code: "unkeyable_payload" });
    expect(await receiver.handle(signedWebhook({ ...fiatPayload, status: "" }))).toMatchObject({ status: 400 });
    expect(queue.size).toBe(0);
  });

  it("answers 503 when the queue cannot store the event", async () => {
    const queue = { enqueue: () => Promise.reject(new Error("db down")) } as unknown as EventQueue;
    const { receiver, metrics } = setup({ queue });
    expect(await receiver.handle(signedWebhook(fiatPayload))).toEqual({ outcome: "error", status: 503, code: "enqueue_failed" });
    expect(metrics.count("webhook.enqueue_failed")).toBe(1);
  });

  it("answers 503 when the secret lookup throws", async () => {
    const { receiver } = setup({ secrets: () => Promise.reject(new Error("vault down")) });
    expect(await receiver.handle(signedWebhook(fiatPayload))).toMatchObject({ status: 503, code: "secret_lookup_failed" });
  });

  it("calls onEnqueued only for newly stored events, and survives it throwing", async () => {
    const onEnqueued = vi.fn(() => {
      throw new Error("listener bug");
    });
    const { receiver } = setup({ onEnqueued });
    const request = signedWebhook(fiatPayload);
    expect((await receiver.handle(request)).status).toBe(200);
    await receiver.handle(request);
    expect(onEnqueued).toHaveBeenCalledTimes(1);
    expect(onEnqueued).toHaveBeenCalledWith(eventKey(fiatPayload.id, fiatPayload.status));
  });

  it("survives a throwing logger and metrics sink", async () => {
    const broken = () => {
      throw new Error("sink down");
    };
    const { receiver } = setup({ logger: { log: broken }, metrics: { increment: broken, timing: broken } });
    expect((await receiver.handle(signedWebhook(fiatPayload))).status).toBe(200);
    expect((await receiver.handle({ rawBody: "{}", headers: {} })).status).toBe(401);
  });

  it("counts received, verified, enqueued and rejected", async () => {
    const { receiver, metrics } = setup();
    await receiver.handle(signedWebhook(fiatPayload));
    await receiver.handle({ rawBody: "{}", headers: {} });
    expect(metrics.count("webhook.received")).toBe(2);
    expect(metrics.count("webhook.verified")).toBe(1);
    expect(metrics.count("webhook.enqueued")).toBe(1);
    expect(metrics.count("webhook.rejected")).toBe(1);
    expect(metrics.tagged.find((m) => m.name === "webhook.rejected")?.tags).toEqual({ code: "missing_signature" });
  });

  it("never logs payload content, signatures or secrets", async () => {
    const { receiver, logger } = setup();
    const request = signedWebhook(custodyEvent("complete"));
    await receiver.handle(request);
    await receiver.handle(request);
    await receiver.handle({ ...request, headers: { "x-yc-signature": "AAAA" } });
    const dump = logger.dump();
    expect(logger.entries.length).toBeGreaterThan(0);
    for (const secretish of ["Jane Doe", "TDestinationAddress", request.headers["x-yc-signature"], TEST_SECRET]) {
      expect(dump).not.toContain(secretish);
    }
  });

  it("acknowledges without waiting for the handler (fast-ack)", async () => {
    const queue = new MemoryEventQueue();
    const receiver = new WebhookReceiver({ secrets, queue });
    let release!: () => void;
    const handlerGate = new Promise<void>((resolve) => (release = resolve));
    const handler = vi.fn(() => handlerGate);
    const processor = new Processor({ queue, idempotency: new MemoryIdempotencyStore(), handler, pollIntervalMs: 5 });
    processor.start();

    const started = performance.now();
    await receiver.handle(signedWebhook(fiatPayload));
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(100);
    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalled();
    });
    release();
    await processor.stop();
  });
});
