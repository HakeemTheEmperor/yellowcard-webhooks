import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { TravelRuleCallback } from "../../src/index.js";
import { TEST_API_KEY_ID, TEST_SECRET } from "../fixtures.js";
import { secrets } from "../helpers.js";

export interface CallbackResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly text: string;
}

export interface CallbackHarness {
  readonly send: (request: { body: string; headers: Record<string, string> }) => Promise<CallbackResponse>;
  readonly close: () => Promise<void>;
}

export interface CallbackTarget {
  mount(callback: TravelRuleCallback): Promise<CallbackHarness>;
}

const VAULT = "330d2479-61a4-4277-8a30-7063c1587d17";
const customerRecord = { firstname: "Amina", lastname: "Okafor", country: "ke", email: "amina@example.com" };

function signed(body: string, secret = TEST_SECRET) {
  return {
    body,
    headers: {
      "content-type": "application/json",
      "x-yc-api-key": TEST_API_KEY_ID,
      "x-yc-signature": createHmac("sha256", secret).update(body).digest("base64"),
    },
  };
}

/** The travel-rule contract (FR-7) as seen over HTTP: every adapter must serve it identically. */
export function travelRuleContract(name: string, target: CallbackTarget): void {
  describe(`${name}: travel-rule callback contract`, () => {
    let harness: CallbackHarness | undefined;
    afterEach(async () => {
      await harness?.close();
      harness = undefined;
    });

    async function mount() {
      const callback = new TravelRuleCallback({
        secrets,
        // An over-full customer record, with lowercase country: only the contract fields may go out.
        resolver: (vaultId) => (vaultId === VAULT ? customerRecord : null),
      });
      harness = await target.mount(callback);
      return harness;
    }

    it("answers 200 with exactly the lowercase, alpha-2 JSON contract", async () => {
      const { send } = await mount();
      const response = await send(signed(JSON.stringify({ vaultId: VAULT })));
      expect(response.status).toBe(200);
      expect(response.contentType).toMatch(/^application\/json/);
      expect(JSON.parse(response.text)).toEqual({ firstname: "Amina", lastname: "Okafor", country: "KE" });
    });

    it("answers an unknown vault with 404 and no customer data", async () => {
      const { send } = await mount();
      const response = await send(signed(JSON.stringify({ vaultId: "unknown" })));
      expect(response.status).toBe(404);
      expect(response.text).not.toMatch(/Amina|Okafor|firstname/);
    });

    it("rejects a bad signature with 401 and no customer data", async () => {
      const { send } = await mount();
      const response = await send(signed(JSON.stringify({ vaultId: VAULT }), "wrong-secret"));
      expect(response.status).toBe(401);
      expect(response.text).not.toMatch(/Amina|Okafor|firstname/);
    });
  });
}
