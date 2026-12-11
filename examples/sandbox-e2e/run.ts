/**
 * Live sandbox proof (PRD §11): runs the Express example against Yellow
 * Card's sandbox and checks the kit's open risks with real traffic.
 *
 *   npm run sandbox:e2e                        (reads examples/sandbox-e2e/.env)
 *   npm run sandbox:e2e -- --register-travel-rule
 *
 * Needs a public https URL that forwards to this machine (for example
 * `ngrok http 3100`), because Yellow Card must reach the webhook endpoint.
 *
 * What it does, in order:
 *  1. Checks the API key with a signed list call.
 *  2. Subscribes PUBLIC_URL to all webhooks. Only that subscription is
 *     deleted at the end; others on the account are left alone.
 *  3. Creates two custody vaults (or reuses YC_SOURCE_VAULT_ID and
 *     YC_DEST_VAULT_ID) and an INTERNAL send from the unfunded source, which
 *     should emit CUSTODY.CREATED then CUSTODY.FAILED. A funded source
 *     completes instead; either terminal status works.
 *  4. Drops the send's terminal webhook on arrival, then has the reconciler
 *     recover it from the transactions list.
 *  5. Replays a captured webhook with Yellow Card's own signature to prove dedupe.
 *
 * Checks: R1 (raw-byte signature verification), R6 (one id from create to
 * webhook), dedupe, gap recovery, and the ledger's applied-once invariant.
 * A redacted JSON report goes to examples/sandbox-e2e/reports/.
 *
 * Status: written against the documented API but not yet run, because it
 * needs sandbox credentials. Vault and send response shapes are read
 * defensively; adjust YC_TOKEN if the sandbox expects another token code.
 */
import { mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { SANDBOX_BASE_URL, signRequest, verifyWebhookSignature } from "yellowcard-webhook-kit";
import { createYellowCardApp } from "../express/src/app.js";

interface Check {
  readonly name: string;
  ok: boolean | null;
  detail: string;
}

interface Captured {
  readonly receivedAt: string;
  readonly event: string;
  readonly id: string;
  readonly status: string;
  readonly sequenceId: string | null;
  readonly raw: Buffer;
  readonly signature: string | undefined;
  readonly dropped: boolean;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy examples/sandbox-e2e/.env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const apiKeyId = required("YC_API_KEY_ID");
const secret = required("YC_SECRET");
const publicUrl = new URL(required("PUBLIC_URL"));
if (publicUrl.protocol !== "https:") throw new Error("PUBLIC_URL must be https; Yellow Card only delivers to https.");
const baseUrl = process.env.YC_BASE_URL ?? SANDBOX_BASE_URL;
if (baseUrl !== SANDBOX_BASE_URL && process.env.YC_ALLOW_NON_SANDBOX !== "true") {
  throw new Error("Refusing to run against a non-sandbox host. Set YC_ALLOW_NON_SANDBOX=true if you mean it.");
}
const port = Number(process.env.PORT ?? 3100);
const waitMs = Number(process.env.YC_WAIT_MS ?? 180_000);
const token = process.env.YC_TOKEN ?? "USDT";
const registerTravelRule = process.argv.includes("--register-travel-rule");

const runId = `ycwk-e2e-${Date.now().toString(36)}`;
const checks: Check[] = [];
const captured: Captured[] = [];
/** Sequence ids whose first terminal webhook is dropped on arrival. */
const dropTerminal = new Set<string>();

const check = (name: string): Check => {
  const entry: Check = { name, ok: null, detail: "not reached" };
  checks.push(entry);
  return entry;
};
const pass = (c: Check, detail: string) => Object.assign(c, { ok: true, detail });
const fail = (c: Check, detail: string) => Object.assign(c, { ok: false, detail });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, everyMs = 2000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await sleep(everyMs);
  }
}

/** Signed call for endpoints the kit does not wrap (vaults, sends). */
async function api(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
  const json = body === undefined ? undefined : JSON.stringify(body);
  const headers = await signRequest({ apiKeyId, secret, method, path, body: json });
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: { ...headers, ...(json ? { "content-type": "application/json" } : {}) },
    ...(json ? { body: json } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} failed: HTTP ${String(response.status)} ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

const yc = createYellowCardApp({
  apiKeyId,
  secret,
  baseUrl,
  fetchAuthoritative: true,
  pollIntervalMs: 200,
  reconcile: { intervalMs: 60 * 60_000, lookbackMs: 24 * 60 * 60_000, graceMs: 0 },
  logger: {
    log: (level, message, fields) => {
      if (level !== "debug") console.log(`  [${level}] ${message}`, fields ?? "");
    },
  },
  dropWebhook: (raw, signature) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      // Captured as-is; the receiver rejects it.
    }
    const sequenceId = str(payload.sequenceId);
    const status = str(payload.status) ?? "".toLowerCase();
    const dropped = sequenceId !== null && dropTerminal.has(sequenceId) && (status === "complete" || status === "failed");
    if (dropped) dropTerminal.delete(sequenceId);
    captured.push({
      receivedAt: new Date().toISOString(),
      event: str(payload.event) ?? "",
      id: str(payload.id) ?? "",
      status,
      sequenceId,
      raw,
      signature,
      dropped,
    });
    console.log(`  ← ${str(payload.event) ?? "?"} ${str(payload.id) ?? "?"}${dropped ? " (dropped on purpose)" : ""}`);
    return dropped;
  },
});

const server = yc.app.listen(port, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const localWebhookUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/yellowcard/webhooks`;
yc.processor.start();
console.log(`Run ${runId}: listening on ${localWebhookUrl}, public ${publicUrl.origin}`);

let subscriptionId: string | null = null;
try {
  // 1. Credentials.
  const auth = check("API key signs requests (YcHmacV1)");
  await yc.client.listTransactions({ pageSize: 1 });
  pass(auth, "GET /business/transactions accepted");

  // 2. Webhook subscription.
  const subscribe = check("Webhook subscription created");
  const hook = await yc.client.createWebhook({ url: new URL("/yellowcard/webhooks", publicUrl).toString() });
  subscriptionId = hook.id;
  pass(subscribe, `subscription ${hook.id}`);

  if (registerTravelRule) {
    console.warn("  --register-travel-rule: this REPLACES the account's travel-rule callback endpoint.");
    const tr = check("Travel-rule callback registered");
    const config = await yc.client.upsertCallbackConfig({ endpoint: new URL("/yellowcard/travel-rule", publicUrl).toString() });
    pass(tr, `endpoint ${config.endpoint}`);
  }

  // 3. Vaults and an INTERNAL send.
  const vaultId = async (envName: string, name: string) => {
    const existing = process.env[envName];
    if (existing) return existing;
    const vault = await api("POST", "/business/vaults", { name });
    const id = str(vault.id) ?? str(vault.vaultId);
    if (!id) throw new Error(`POST /business/vaults returned no id: ${JSON.stringify(vault).slice(0, 300)}`);
    return id;
  };
  const source = await vaultId("YC_SOURCE_VAULT_ID", `${runId}-source`);
  const destination = await vaultId("YC_DEST_VAULT_ID", `${runId}-dest`);

  const sequenceId = `${runId}-send`;
  dropTerminal.add(sequenceId);
  const sendCheck = check("Custody send created");
  const created = await api("POST", "/business/sends", {
    vaultId: source,
    token,
    amount: Number(process.env.YC_SEND_AMOUNT ?? 1),
    sequenceId,
    destination: { type: "INTERNAL", vaultId: destination },
  });
  const sendId = str(created.id);
  if (!sendId) throw new Error(`POST /business/sends returned no id: ${JSON.stringify(created).slice(0, 300)}`);
  pass(sendCheck, `send ${sendId}, sequenceId ${sequenceId}, status ${String(created.status)}`);

  // 4. Wait for the webhooks, including the terminal one we drop.
  const arrived = check("Webhooks delivered for the send (created + terminal)");
  const terminal = await until(() => captured.find((c) => c.sequenceId === sequenceId && c.dropped), waitMs);
  const forSend = captured.filter((c) => c.sequenceId === sequenceId);
  if (terminal) pass(arrived, forSend.map((c) => c.event).join(" → "));
  else fail(arrived, `after ${String(waitMs / 1000)}s saw: ${forSend.map((c) => c.event).join(" → ") || "nothing"}`);

  // R1: every webhook verifies on its raw bytes with Yellow Card's signature.
  const r1 = check("R1: signatures verify over the raw body bytes");
  const verified = await Promise.all(
    captured.map((c) => verifyWebhookSignature({ rawBody: c.raw, signature: c.signature ?? null, secrets: { [apiKeyId]: secret } })),
  );
  const bad = verified.filter((v) => !v.ok).length;
  if (captured.length === 0) fail(r1, "no webhooks captured");
  else if (bad === 0) pass(r1, `${String(captured.length)} webhook(s) verified`);
  else fail(r1, `${String(bad)} of ${String(captured.length)} failed verification`);

  // R6: the id in the webhooks is the id the create call returned.
  const r6 = check("R6: webhook id equals the send's create-response id");
  const ids = [...new Set(forSend.map((c) => c.id))];
  if (forSend.length === 0) fail(r6, "no webhooks for the send");
  else if (ids.length === 1 && ids[0] === sendId) pass(r6, `all ${String(forSend.length)} webhook(s) carry ${sendId}`);
  else fail(r6, `create returned ${sendId}; webhooks carried ${ids.join(", ")}`);

  // Dedupe: replay a delivered webhook byte-for-byte with Yellow Card's signature.
  const dedupe = check("Dedupe: replayed webhook acknowledged, handled once");
  const original = captured.find((c) => !c.dropped && c.signature);
  if (original) {
    await yc.processor.drain();
    const before = yc.handled.length;
    const replay = await fetch(localWebhookUrl, { method: "POST", headers: { "content-type": "application/json", "x-yc-signature": original.signature ?? "" }, body: new Uint8Array(original.raw) });
    await yc.processor.drain();
    if (replay.status === 200 && yc.handled.length === before) pass(dedupe, `${original.event} replayed: HTTP 200, handler not re-run`);
    else fail(dedupe, `HTTP ${String(replay.status)}, handler runs ${String(before)} → ${String(yc.handled.length)}`);
  } else fail(dedupe, "no delivered webhook to replay");

  // Gap recovery: the dropped terminal webhook comes back through the reconciler.
  const gap = check("Gap recovery: reconciler restores the dropped terminal webhook");
  if (terminal) {
    const recovered = await until(async () => {
      const result = await yc.reconciler.runOnce();
      return result.recovered.find((r) => r.id === sendId);
    }, 120_000, 10_000);
    await yc.processor.drain();
    const entry = yc.ledger.get(sendId);
    if (recovered && entry?.status === terminal.status) pass(gap, `${recovered.status} recovered by the reconciler; ledger status ${entry.status}`);
    else fail(gap, recovered ? `recovered but ledger shows ${entry?.status ?? "nothing"}` : "the transactions list never showed it terminal");
  } else fail(gap, "nothing was dropped");

  const once = check("Ledger: no transaction applied more than once");
  const over = [...yc.ledger.values()].filter((e) => e.applied > 1);
  if (over.length === 0) pass(once, `${String(yc.ledger.size)} transaction(s) in the ledger`);
  else fail(once, `over-applied: ${over.map((e) => e.id).join(", ")}`);
} catch (error) {
  const current = checks.find((c) => c.ok === null);
  if (current) fail(current, error instanceof Error ? error.message : String(error));
  else checks.push({ name: "Unexpected error", ok: false, detail: error instanceof Error ? error.message : String(error) });
} finally {
  if (subscriptionId) {
    await yc.client.deleteWebhook(subscriptionId).catch((error: unknown) => {
      console.warn(`  Could not delete webhook subscription ${subscriptionId ?? ""}; remove it by hand.`, error);
    });
  }
  await yc.stop();
  server.close();
}

// Report. Signatures are left out and apiKey is masked; bodies are otherwise as received.
const report = {
  runId,
  baseUrl,
  finishedAt: new Date().toISOString(),
  checks,
  webhooks: captured.map(({ raw, signature: _signature, ...rest }) => {
    let body: unknown = raw.toString("utf8");
    try {
      body = { ...(JSON.parse(raw.toString("utf8")) as Record<string, unknown>), apiKey: "<masked>" };
    } catch {
      // Keep the text.
    }
    return { ...rest, bytes: raw.length, body };
  }),
};
const dir = new URL("./reports/", import.meta.url);
await mkdir(dir, { recursive: true });
const file = new URL(`${runId}.json`, dir);
await writeFile(file, JSON.stringify(report, null, 2));

console.log("\nResults");
for (const c of checks) console.log(`  ${c.ok === true ? "PASS" : c.ok === false ? "FAIL" : "SKIP"}  ${c.name}: ${c.detail}`);
console.log(`\nReport: ${file.pathname}`);
process.exit(checks.every((c) => c.ok === true) ? 0 : 1);
