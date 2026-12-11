/**
 * Sends a correctly signed test webhook to your local server, to check the
 * wiring without Yellow Card: `npm run example:send-test-webhook`.
 *
 * Uses YC_API_KEY_ID and YC_SECRET from the environment, like the server.
 * Pass --tamper to send a bad signature and see it rejected.
 */
import { randomUUID } from "node:crypto";
import { signWebhookBody } from "yellowcard-webhook-kit";

const apiKeyId = process.env.YC_API_KEY_ID;
const secret = process.env.YC_SECRET;
if (!apiKeyId || !secret) {
  console.error("Set YC_API_KEY_ID and YC_SECRET (the same values the server uses).");
  process.exit(1);
}
const url = process.argv.find((arg) => arg.startsWith("http")) ?? `http://localhost:${process.env.PORT ?? "3000"}/yellowcard/webhooks`;
const now = new Date().toISOString();

// A custody deposit, shaped like Yellow Card's documented CUSTODY.COMPLETE payload.
const body = JSON.stringify({
  id: randomUUID(),
  sequenceId: `test-${Date.now().toString(36)}`,
  amount: 25,
  networkFee: 0,
  token: "USDT_TRC20",
  currency: "USDT",
  network: "TRC20",
  type: "receive",
  destinationType: "EXTERNAL",
  status: "complete",
  event: "CUSTODY.COMPLETE",
  apiKey: apiKeyId,
  createdAt: now,
  updatedAt: now,
});

const signature = await signWebhookBody(body, process.argv.includes("--tamper") ? `${secret}-wrong` : secret);
const response = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", "x-yc-signature": signature },
  body,
});
console.log(`POST ${url} -> ${String(response.status)}`);
console.log(response.status === 200 ? "Accepted. The server log shows the worker processing it." : "Rejected, as expected for a bad signature.");
