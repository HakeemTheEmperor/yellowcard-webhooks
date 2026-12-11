/**
 * Offline end-to-end proof (PRD §11): the Express example app, wired exactly
 * as users wire it, against a fake Yellow Card over real HTTP. The fake
 * checks every API call's YcHmacV1 signature on its own, signs its webhooks
 * and travel-rule callbacks, and delivers each webhook once with no retry.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { YellowCardApiError, YellowCardClient, signRequest } from "yellowcard-webhook-kit";
import { type YellowCardApp, createYellowCardApp } from "../../examples/express/src/app.js";
import { FakeYellowCard, type FakeTransaction } from "./fake-yellowcard.js";

const KEY_ID = "e2e-key";
const SECRET = "e2e-secret-value";

let fake: FakeYellowCard;
let api: string;
let kit: YellowCardApp;
let server: Server;
let appUrl: string;

beforeEach(async () => {
  fake = new FakeYellowCard(KEY_ID, SECRET);
  api = await fake.listen();
  kit = createYellowCardApp({
    apiKeyId: KEY_ID,
    secret: SECRET,
    baseUrl: api,
    fetchAuthoritative: true,
    pollIntervalMs: 20,
    // Reconcile on demand in tests; recover anything terminal at once.
    reconcile: { intervalMs: 60 * 60_000, graceMs: 0 },
    vaultOwners: new Map([["vault-alice", { firstname: "Ada", lastname: "Obi", country: "NG" }]]),
  });
  server = kit.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  appUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  // Registered on the fake directly: the client only registers https URLs.
  fake.webhooks.push({ id: "local", url: `${appUrl}/yellowcard/webhooks`, state: "", active: true });
  fake.callbackEndpoint = `${appUrl}/yellowcard/travel-rule`;
  kit.processor.start();
});

afterEach(async () => {
  await fake.close();
  await kit.stop();
  await new Promise((resolve) => server.close(resolve));
});

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Creates a custody send. Not a kit feature; signed with the kit's signer like any other call. */
async function createSend(body: Record<string, unknown>): Promise<FakeTransaction> {
  const json = JSON.stringify(body);
  const headers = await signRequest({ apiKeyId: KEY_ID, secret: SECRET, method: "POST", path: "/business/sends", body: json });
  const response = await fetch(`${api}/business/sends`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: json });
  expect(response.status).toBe(201);
  return (await response.json()) as FakeTransaction;
}

const send = (vaultId: string, amount: number, destination: Record<string, unknown>) =>
  createSend({ vaultId, amount, token: "USDT_TRC20", sequenceId: `seq-${crypto.randomUUID()}`, destination });

describe("end to end against a fake Yellow Card", () => {
  it("processes an on-chain deposit once", async () => {
    const tx = fake.deposit("vault-alice", 100);
    await fake.settled();
    await waitFor(() => kit.ledger.get(tx.id)?.applied === 1);

    expect(fake.delivered).toHaveLength(1);
    expect(fake.delivered[0]?.responseStatus).toBe(200);
    expect(kit.ledger.get(tx.id)).toMatchObject({ type: "receive", status: "complete", applied: 1 });
    expect(fake.unauthorized).toEqual([]); // the authoritative fetch was signed correctly
  });

  it("acknowledges a redelivered webhook as a duplicate and applies it once", async () => {
    const tx = fake.deposit("vault-alice", 50);
    await fake.settled();
    await waitFor(() => kit.ledger.get(tx.id)?.applied === 1);

    const original = fake.delivered[0];
    if (!original) throw new Error("no delivery");
    for (let i = 0; i < 3; i++) {
      const replay = await fetch(original.url, { method: "POST", headers: { "content-type": "application/json", "x-yc-signature": original.signature }, body: original.body });
      expect(replay.status).toBe(200);
    }
    await kit.processor.drain();

    expect(kit.handled.filter((h) => h.key.includes(tx.id))).toHaveLength(1);
    expect(kit.ledger.get(tx.id)?.applied).toBe(1);
  });

  it("rejects a tampered webhook and never processes it", async () => {
    fake.dropWebhook = () => true; // capture the signed webhook without delivering it
    const tx = fake.deposit("vault-alice", 10);
    await fake.settled();
    const original = fake.delivered[0];
    if (!original) throw new Error("no delivery");
    const tampered = original.body.replace('"amount":10', '"amount":10000');

    const response = await fetch(original.url, { method: "POST", headers: { "content-type": "application/json", "x-yc-signature": original.signature }, body: tampered });
    expect(response.status).toBe(401);
    await kit.processor.drain();
    expect(kit.ledger.has(tx.id)).toBe(false);
  });

  it("recovers a dropped webhook through the reconciler", async () => {
    fake.dropWebhook = (event) => event === "CUSTODY.COMPLETE";
    const tx = fake.deposit("vault-alice", 75);
    await fake.settled();
    await kit.processor.drain();
    expect(kit.ledger.has(tx.id)).toBe(false);

    const result = await kit.reconciler.runOnce();
    expect(result.recovered.map((r) => r.id)).toEqual([tx.id]);
    await waitFor(() => kit.ledger.get(tx.id)?.applied === 1);
    expect(kit.handled.find((h) => h.key.includes(tx.id))?.source).toBe("reconciler");

    // A second pass finds nothing to do.
    const again = await kit.reconciler.runOnce();
    expect(again.recovered).toEqual([]);
    expect(again.alreadyProcessed).toBeGreaterThan(0);
  });

  it("follows a send through CREATED, PROCESSING and a recovered COMPLETE", async () => {
    fake.deposit("vault-alice", 500);
    await fake.settled();
    fake.dropWebhook = (event, tx) => event === "CUSTODY.COMPLETE" && tx.type === "send";

    const created = await send("vault-alice", 120, { type: "INTERNAL", vaultId: "vault-bob" });
    await fake.settled();
    await waitFor(() => kit.ledger.get(created.id)?.status === "processing");
    expect(kit.ledger.get(created.id)?.applied).toBe(0);

    await kit.reconciler.runOnce();
    await waitFor(() => kit.ledger.get(created.id)?.status === "complete");
    expect(kit.ledger.get(created.id)).toMatchObject({ type: "send", applied: 1, history: ["created", "processing", "complete"] });
    // R6: the id in every webhook equals the id the create call returned.
    const ids = new Set(fake.delivered.filter((d) => (JSON.parse(d.body) as FakeTransaction).sequenceId === created.sequenceId).map((d) => d.transactionId));
    expect([...ids]).toEqual([created.id]);
  });

  it("records an unfunded send as CREATED then FAILED, with nothing applied", async () => {
    const created = await send("vault-empty", 5, { type: "INTERNAL", vaultId: "vault-bob" });
    await fake.settled();
    await waitFor(() => kit.ledger.get(created.id)?.status === "failed");

    expect(fake.delivered.map((d) => d.event)).toEqual(["CUSTODY.CREATED", "CUSTODY.FAILED"]);
    expect(kit.ledger.get(created.id)).toMatchObject({ history: ["created", "failed"], applied: 0 });
  });

  it("answers the travel-rule callback within Yellow Card's budget, so an EXTERNAL send completes", async () => {
    fake.deposit("vault-alice", 200);
    await fake.settled();

    const created = await send("vault-alice", 25, { type: "EXTERNAL", address: "TXyz-external" });
    await fake.settled();
    await waitFor(() => kit.ledger.get(created.id)?.status === "complete");

    expect(fake.travelRuleCalls).toHaveLength(1);
    const call = fake.travelRuleCalls[0];
    expect(call).toMatchObject({ vaultId: "vault-alice", status: 200, body: { firstname: "Ada", lastname: "Obi", country: "NG" } });
    expect(call?.ms).toBeLessThan(10_000);
  });

  it("fails closed on an unknown vault, so Yellow Card fails the EXTERNAL send", async () => {
    fake.balances.set("vault-stranger", 100);
    const created = await send("vault-stranger", 25, { type: "EXTERNAL", address: "TXyz-external" });
    await fake.settled();
    await waitFor(() => kit.ledger.get(created.id)?.status === "failed");

    expect(fake.travelRuleCalls[0]?.status).not.toBe(200);
    expect(kit.ledger.get(created.id)?.applied).toBe(0);
  });

  it("never applies a transaction more than once across every path", async () => {
    fake.deposit("vault-alice", 1000);
    await fake.settled();
    fake.dropWebhook = (_event, tx) => tx.amount === 2; // lose every webhook for one send
    await send("vault-alice", 1, { type: "INTERNAL", vaultId: "vault-bob" });
    await send("vault-alice", 2, { type: "INTERNAL", vaultId: "vault-bob" });
    await send("vault-empty", 3, { type: "INTERNAL", vaultId: "vault-bob" });
    await fake.settled();
    for (const d of fake.delivered.filter((x) => !x.dropped)) {
      await fetch(d.url, { method: "POST", headers: { "content-type": "application/json", "x-yc-signature": d.signature }, body: d.body });
    }
    await kit.reconciler.runOnce();
    await kit.reconciler.runOnce();
    await waitFor(() => [...fake.transactions.values()].every((t) => kit.ledger.get(t.id)?.status === t.status));

    for (const entry of kit.ledger.values()) {
      expect(entry.applied).toBe(entry.status === "complete" ? 1 : 0);
    }
    expect(kit.ledger.size).toBe(4);
  });

  it("registers webhooks and the travel-rule callback through signed API calls", async () => {
    const hook = await kit.client.createWebhook({ url: "https://example.com/yc", state: "CUSTODY.COMPLETE", active: false });
    expect(hook).toMatchObject({ url: "https://example.com/yc", state: "CUSTODY.COMPLETE", active: false });
    expect((await kit.client.listWebhooks()).map((w) => w.id)).toContain(hook.id);
    await kit.client.deleteWebhook(hook.id);
    expect((await kit.client.listWebhooks()).map((w) => w.id)).not.toContain(hook.id);

    const config = await kit.client.upsertCallbackConfig({ endpoint: "https://example.com/travel-rule" });
    expect(config.endpoint).toBe("https://example.com/travel-rule");
    expect(fake.unauthorized).toEqual([]);
  });

  it("is rejected by Yellow Card when signed with the wrong secret", async () => {
    const wrong = new YellowCardClient({ apiKeyId: KEY_ID, secret: "not-the-secret", baseUrl: api, retry: { maxRetries: 0 } });
    await expect(wrong.listTransactions()).rejects.toBeInstanceOf(YellowCardApiError);
    expect(fake.unauthorized).toEqual(["GET /business/transactions"]);
  });
});
