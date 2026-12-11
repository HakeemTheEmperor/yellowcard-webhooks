import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { type EventQueue, MemoryEventQueue, WebhookReceiver, type WebhookReceiverOptions } from "../../src/index.js";
import { TEST_SECRET, fiatPayload } from "../fixtures.js";
import { secrets } from "../helpers.js";

export interface SendRequest {
  readonly body: string;
  readonly headers: Record<string, string>;
}

/** An adapter under test: wraps a receiver and delivers HTTP requests to it. */
export interface AdapterHarness {
  send(request: SendRequest): Promise<number>;
  close(): Promise<void>;
}

export interface AdapterTarget {
  /** Mounts `receiver` in the framework and returns a harness. */
  mount(receiver: WebhookReceiver): Promise<AdapterHarness>;
  /** The peer address the adapter reports for requests from `send`. */
  readonly peerAddress: string;
}

function signed(body: string, secret = TEST_SECRET): SendRequest {
  return {
    body,
    headers: { "content-type": "application/json", "x-yc-signature": createHmac("sha256", secret).update(body).digest("base64") },
  };
}

/** The receiver contract (FR-11): each HTTP adapter must wire FR-1/FR-2 the same way. */
export function receiverContract(name: string, target: AdapterTarget): void {
  describe(`${name}: receiver contract`, () => {
    let harness: AdapterHarness | undefined;
    afterEach(async () => {
      await harness?.close();
      harness = undefined;
    });

    async function mount(options: Partial<WebhookReceiverOptions> = {}) {
      const queue = new MemoryEventQueue();
      harness = await target.mount(new WebhookReceiver({ secrets, queue, ...options }));
      return { queue, send: harness.send.bind(harness) };
    }

    it("acknowledges a signed webhook with 200 and stores it", async () => {
      const { send, queue } = await mount();
      expect(await send(signed(JSON.stringify(fiatPayload)))).toBe(200);
      expect(queue.size).toBe(1);
    });

    it("acknowledges a redelivery with 200 without storing it twice", async () => {
      const { send, queue } = await mount();
      const request = signed(JSON.stringify(fiatPayload));
      await send(request);
      expect(await send(request)).toBe(200);
      expect(queue.size).toBe(1);
    });

    it("verifies the raw bytes, preserving whitespace, key order and unicode", async () => {
      const { send } = await mount();
      const body = `{ "status":"failed",  "apiKey": "${fiatPayload.apiKey}", "id": "x-1", "note": "Adébáyọ̀ 🎉" }`;
      expect(await send(signed(body))).toBe(200);
    });

    it("rejects a tampered body with 401", async () => {
      const { send, queue } = await mount();
      const request = signed(JSON.stringify(fiatPayload));
      expect(await send({ ...request, body: request.body.replace("failed", "complete") })).toBe(401);
      expect(queue.size).toBe(0);
    });

    it("rejects a missing signature with 401", async () => {
      const { send } = await mount();
      expect(await send({ body: JSON.stringify(fiatPayload), headers: { "content-type": "application/json" } })).toBe(401);
    });

    it("enforces the IP allowlist", async () => {
      const allowed = await mount({ allowlistIps: [target.peerAddress] });
      expect(await allowed.send(signed(JSON.stringify(fiatPayload)))).toBe(200);
      await harness?.close();
      const blocked = await mount({ allowlistIps: ["192.0.2.1"] });
      expect(await blocked.send(signed(JSON.stringify(fiatPayload)))).toBe(403);
    });

    it("answers 503 when the event cannot be stored", async () => {
      const failing = { enqueue: () => Promise.reject(new Error("db down")) } as unknown as EventQueue;
      const { send } = await mount({ queue: failing });
      expect(await send(signed(JSON.stringify(fiatPayload)))).toBe(503);
    });
  });
}
