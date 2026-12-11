/**
 * Runs the example integration: `npm run example` from the repo root.
 *
 * Environment:
 *   YC_API_KEY_ID, YC_SECRET   your Yellow Card API key id and secret (required)
 *   YC_BASE_URL                defaults to the sandbox
 *   DATABASE_URL               use the Postgres store instead of in-memory
 *   YC_FETCH_AUTHORITATIVE     "true" to fetch Get Transaction before each event
 *   YC_ALLOWLIST_IPS           comma-separated static webhook IPs
 *   PORT                       defaults to 3000
 */
import type { EventQueue, IdempotencyStore } from "yellowcard-webhook-kit";
import { createYellowCardApp } from "./app.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy examples/express/.env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

async function stores(): Promise<{ queue?: EventQueue; idempotency?: IdempotencyStore; close?: () => Promise<void> }> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.warn("No DATABASE_URL: using in-memory stores. Events are lost on restart; do not use this in production.");
    return {};
  }
  const { default: pg } = await import("pg");
  const { PostgresEventQueue, PostgresIdempotencyStore, migratePostgres } = await import("yellowcard-webhook-kit/postgres");
  const pool = new pg.Pool({ connectionString: url });
  await migratePostgres(pool);
  return { queue: new PostgresEventQueue(pool), idempotency: new PostgresIdempotencyStore(pool), close: () => pool.end() };
}

const store = await stores();
const yc = createYellowCardApp({
  apiKeyId: required("YC_API_KEY_ID"),
  secret: required("YC_SECRET"),
  ...(process.env.YC_BASE_URL ? { baseUrl: process.env.YC_BASE_URL } : {}),
  ...(store.queue && store.idempotency ? { queue: store.queue, idempotency: store.idempotency } : {}),
  fetchAuthoritative: process.env.YC_FETCH_AUTHORITATIVE === "true",
  ...(process.env.YC_ALLOWLIST_IPS ? { allowlistIps: process.env.YC_ALLOWLIST_IPS.split(",").map((ip) => ip.trim()) } : {}),
  logger: {
    log: (level, message, fields) => {
      console[level === "debug" ? "log" : level](`[${level}] ${message}`, fields ?? "");
    },
  },
});

const port = Number(process.env.PORT ?? 3000);
const server = yc.app.listen(port, () => {
  console.log(`Listening on http://localhost:${String(port)}`);
  console.log("  POST /yellowcard/webhooks      webhook receiver");
  console.log("  POST /yellowcard/travel-rule   travel-rule callback");
});
yc.start();

async function shutdown() {
  server.close();
  await yc.stop();
  await store.close?.();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
