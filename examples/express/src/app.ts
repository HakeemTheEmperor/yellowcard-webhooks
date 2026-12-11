/**
 * A complete Yellow Card integration on Express, using every part of the kit:
 * fast-ack receiver, exactly-once worker, reconciler, and travel-rule callback.
 *
 * `createYellowCardApp` is a factory so the same wiring runs in `server.ts`,
 * in the offline end-to-end tests, and in the sandbox runner.
 */
import express from "express";
import {
  type EventQueue,
  type IdempotencyStore,
  type Logger,
  MemoryEventQueue,
  MemoryIdempotencyStore,
  Processor,
  Reconciler,
  TravelRuleCallback,
  type TravelRuleOriginator,
  WebhookReceiver,
  type YcWebhookEvent,
  YellowCardClient,
} from "yellowcard-webhook-kit";
import { yellowCardTravelRule, yellowCardWebhook } from "yellowcard-webhook-kit/express";

export interface YellowCardAppConfig {
  readonly apiKeyId: string;
  readonly secret: string;
  /** Yellow Card API host. Defaults to the sandbox. */
  readonly baseUrl?: string;
  /** Durable stores in production (e.g. from `yellowcard-webhook-kit/postgres`). Defaults to in-memory. */
  readonly queue?: EventQueue;
  readonly idempotency?: IdempotencyStore;
  /** Fetch the latest Get Transaction record before handling each event (FR-5). */
  readonly fetchAuthoritative?: boolean;
  readonly allowlistIps?: readonly string[];
  /** Vault id → owner, for the travel-rule callback. In production this is an indexed DB lookup. */
  readonly vaultOwners?: ReadonlyMap<string, TravelRuleOriginator>;
  readonly reconcile?: { readonly intervalMs?: number; readonly lookbackMs?: number; readonly graceMs?: number };
  readonly pollIntervalMs?: number;
  readonly logger?: Logger;
  /**
   * Test hook, called with every inbound webhook before the receiver sees it.
   * Return true to drop it (acknowledged, never stored), to simulate a missed delivery.
   */
  readonly dropWebhook?: (rawBody: Buffer, signature: string | undefined) => boolean;
}

/** What the handler records per transaction. Stands in for your own database. */
export interface LedgerEntry {
  readonly id: string;
  readonly sequenceId: string | null;
  readonly type: "send" | "receive" | "fiat";
  status: string;
  /** Every status the handler applied, in order. */
  readonly history: string[];
  /** Times the money movement was applied. Must never exceed 1. */
  applied: number;
}

const TERMINAL = new Set(["complete", "failed"]);

export function createYellowCardApp(config: YellowCardAppConfig) {
  const secrets = { [config.apiKeyId]: config.secret };
  const queue = config.queue ?? new MemoryEventQueue();
  const idempotency = config.idempotency ?? new MemoryIdempotencyStore();
  const client = new YellowCardClient({ apiKeyId: config.apiKeyId, secret: config.secret, ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}) });
  const ledger = new Map<string, LedgerEntry>();
  /** Every handler invocation, for inspection. */
  const handled: { key: string; source: string; status: string }[] = [];

  // Your business logic. Idempotent (D1) and monotonic: a late non-terminal
  // status never overwrites a terminal one.
  const handler = (event: YcWebhookEvent, context: { key: string; source: string }) => {
    const { payload } = event;
    handled.push({ key: context.key, source: context.source, status: payload.status });
    const type = event.kind === "custody" ? event.payload.type : "fiat";
    const entry =
      ledger.get(payload.id) ??
      ({ id: payload.id, sequenceId: payload.sequenceId ?? null, type, status: payload.status, history: [], applied: 0 } satisfies LedgerEntry);
    ledger.set(payload.id, entry);
    entry.history.push(payload.status);
    if (TERMINAL.has(entry.status) && !TERMINAL.has(payload.status)) return; // stale, ignore
    entry.status = payload.status;
    if (payload.status === "complete" && entry.applied === 0) {
      entry.applied++; // e.g. credit the user for a receive, mark a payout settled for a send
    }
    config.logger?.log("info", "Handled event.", { id: payload.id, status: payload.status, source: context.source, applied: entry.applied });
  };

  const processor = new Processor({
    queue,
    idempotency,
    handler,
    ...(config.fetchAuthoritative ? { fetchAuthoritative: true, transactions: client } : {}),
    ...(config.pollIntervalMs ? { pollIntervalMs: config.pollIntervalMs } : {}),
    ...(config.logger ? { logger: config.logger } : {}),
  });

  const receiver = new WebhookReceiver({
    secrets,
    queue,
    onEnqueued: () => {
      processor.notify();
    },
    ...(config.allowlistIps ? { allowlistIps: config.allowlistIps } : {}),
    ...(config.logger ? { logger: config.logger } : {}),
  });

  const reconciler = new Reconciler({
    transactions: client,
    idempotency,
    queue,
    onEnqueued: () => {
      processor.notify();
    },
    ...(config.reconcile?.intervalMs ? { intervalMs: config.reconcile.intervalMs } : {}),
    ...(config.reconcile?.lookbackMs ? { lookbackMs: config.reconcile.lookbackMs } : {}),
    ...(config.reconcile?.graceMs !== undefined ? { graceMs: config.reconcile.graceMs } : {}),
    ...(config.logger ? { logger: config.logger } : {}),
  });

  const vaultOwners = config.vaultOwners ?? new Map<string, TravelRuleOriginator>();
  const travelRule = new TravelRuleCallback({
    secrets,
    resolver: (vaultId) => vaultOwners.get(vaultId) ?? null,
    ...(config.allowlistIps ? { allowlistIps: config.allowlistIps } : {}),
    ...(config.logger ? { logger: config.logger } : {}),
  });

  const app = express();
  const raw = express.raw({ type: "*/*", limit: "1mb" });
  const webhookRoute = yellowCardWebhook(receiver);
  app.post("/yellowcard/webhooks", raw, (req, res, next) => {
    if (config.dropWebhook && Buffer.isBuffer(req.body) && config.dropWebhook(req.body, req.get("x-yc-signature"))) {
      res.status(200).end(); // simulated loss: acknowledged, never stored
      return;
    }
    webhookRoute(req, res, next);
  });
  app.post("/yellowcard/travel-rule", raw, yellowCardTravelRule(travelRule));
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  return {
    app,
    client,
    receiver,
    processor,
    reconciler,
    travelRule,
    queue,
    idempotency,
    ledger,
    handled,
    /** Starts the worker and reconciler loops. */
    start() {
      processor.start();
      reconciler.start();
    },
    async stop() {
      await Promise.all([reconciler.stop(), processor.stop()]);
    },
  };
}

export type YellowCardApp = ReturnType<typeof createYellowCardApp>;
