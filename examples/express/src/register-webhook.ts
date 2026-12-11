/**
 * Subscribes a public https URL to Yellow Card webhooks, or lists and removes
 * subscriptions:
 *
 *   npm run example:register-webhook -- https://abc.ngrok.app
 *   npm run example:register-webhook -- --list
 *   npm run example:register-webhook -- --delete <subscription-id>
 *
 * The URL is the server's base URL; `/yellowcard/webhooks` is appended.
 * Uses YC_API_KEY_ID, YC_SECRET and YC_BASE_URL from the environment.
 */
import { YellowCardClient } from "yellowcard-webhook-kit";

const apiKeyId = process.env.YC_API_KEY_ID;
const secret = process.env.YC_SECRET;
if (!apiKeyId || !secret) {
  console.error("Set YC_API_KEY_ID and YC_SECRET in examples/express/.env.");
  process.exit(1);
}
const client = new YellowCardClient({ apiKeyId, secret, ...(process.env.YC_BASE_URL ? { baseUrl: process.env.YC_BASE_URL } : {}) });
const [first, second] = process.argv.slice(2);

if (first === "--list") {
  const hooks = await client.listWebhooks();
  if (hooks.length === 0) console.log("No webhook subscriptions.");
  for (const hook of hooks) console.log(`${hook.id}  ${hook.active ? "active  " : "inactive"}  ${hook.state || "all events"}  ${hook.url}`);
} else if (first === "--delete" && second) {
  await client.deleteWebhook(second);
  console.log(`Deleted ${second}.`);
} else if (first?.startsWith("https://")) {
  const url = new URL("/yellowcard/webhooks", first).toString();
  const hook = await client.createWebhook({ url });
  console.log(`Subscribed ${hook.url} to all events (subscription ${hook.id}).`);
  console.log("Remove it later with: npm run example:register-webhook -- --delete " + hook.id);
} else {
  console.error("Usage: npm run example:register-webhook -- <https base URL> | --list | --delete <id>");
  process.exit(1);
}
