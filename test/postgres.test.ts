import { beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryIdempotencyStore, Processor, WebhookReceiver, eventKey } from "../src/index.js";
import {
  PostgresEventQueue,
  PostgresIdempotencyStore,
  type SqlPool,
  type SqlPoolClient,
  migratePostgres,
  postgresSchema,
} from "../src/postgres.js";
import { queueContract } from "./contract/queue-contract.js";
import { fiatPayload } from "./fixtures.js";
import { custodyEvent, secrets, signedWebhook } from "./helpers.js";
import { pglitePool, sharedPglite, uniqueTables } from "./pglite.js";

// Boot PGlite (WASM) once, outside any test's timeout: startup is slow under parallel load.
beforeAll(async () => {
  await sharedPglite();
}, 60_000);

async function setup() {
  const pool = pglitePool(await sharedPglite());
  const tables = uniqueTables();
  await migratePostgres(pool, tables);
  let now = Date.parse("2026-12-11T10:00:00Z");
  const clock = () => new Date(now);
  const queue = new PostgresEventQueue(pool, { tables, now: clock });
  const idempotency = new PostgresIdempotencyStore(pool, { tables });
  return {
    pool,
    tables,
    queue,
    idempotency,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

queueContract("PostgresEventQueue (PGlite)", async () => {
  const { queue, advance } = await setup();
  return {
    queue,
    advance,
    size: () => queue.size(),
    deadLetters: () => queue.deadLetters(),
    requeueDeadLetter: (key) => queue.requeueDeadLetter(key),
  };
});

describe("Postgres schema", () => {
  it("migrates idempotently", async () => {
    const pool = pglitePool(await sharedPglite());
    const tables = uniqueTables();
    await migratePostgres(pool, tables);
    await migratePostgres(pool, tables);
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1) ORDER BY table_name",
      [[tables.processed, tables.queue]],
    );
    expect(rows.map((r) => r.table_name)).toEqual([tables.processed, tables.queue]);
  });

  it("supports schema-qualified table names", async () => {
    const pool = pglitePool(await sharedPglite());
    await pool.query("CREATE SCHEMA IF NOT EXISTS payments");
    const tables = { queue: "payments.yc_queue", processed: "payments.yc_done" };
    await migratePostgres(pool, tables);
    const queue = new PostgresEventQueue(pool, { tables });
    expect((await queue.enqueue({ key: "k", id: "i", status: "s", event: null, source: "webhook", payload: {}, receivedAt: new Date() })).enqueued).toBe(true);
  });

  it.each(["Robert'); DROP TABLE x;--", "a.b.c", "UPPER", "", "x".repeat(64)])("rejects the table name %j", (name) => {
    expect(() => postgresSchema({ queue: name })).toThrow(TypeError);
    expect(() => new PostgresEventQueue({ query: () => Promise.resolve({ rows: [] }) }, { tables: { queue: name } })).toThrow(TypeError);
  });

  it("uses the database clock by default", async () => {
    const pool = pglitePool(await sharedPglite());
    const tables = uniqueTables();
    await migratePostgres(pool, tables);
    const queue = new PostgresEventQueue(pool, { tables });
    await queue.enqueue({ key: "k", id: "i", status: "s", event: null, source: "webhook", payload: {}, receivedAt: new Date() });
    const [lease] = await queue.lease({ max: 1, visibilityTimeoutMs: 60_000 });
    expect(Math.abs((lease?.leaseUntil.getTime() ?? 0) - (Date.now() + 60_000))).toBeLessThan(5_000);
  });
});

describe("PostgresIdempotencyStore", () => {
  const record = (key = "k") => ({
    key,
    id: "tx-1",
    status: "complete",
    sequenceId: "seq-1",
    source: "webhook" as const,
    processedAt: new Date("2026-12-11T10:00:00.000Z"),
  });

  it("records keys and keeps the first record", async () => {
    const { idempotency } = await setup();
    expect(await idempotency.has("k")).toBe(false);
    await idempotency.markProcessed(record());
    await idempotency.markProcessed({ ...record(), source: "reconciler" });
    expect(await idempotency.has("k")).toBe(true);
    expect(await idempotency.get("k")).toEqual(record());
    expect(await idempotency.get("missing")).toBeUndefined();
  });

  describe("runExactlyOnce (atomic mode, D1)", () => {
    it("commits the key and the effect together", async () => {
      const { pool, idempotency } = await setup();
      await pool.query("CREATE TABLE IF NOT EXISTS effects (key text)");
      expect(await idempotency.runExactlyOnce(record("a1"), async (tx) => {
        await tx.query("INSERT INTO effects VALUES ($1)", ["a1"]);
      })).toBe("applied");
      expect(await idempotency.has("a1")).toBe(true);
      expect((await pool.query("SELECT * FROM effects WHERE key = 'a1'")).rows).toHaveLength(1);
    });

    it("does not run the work for a key already recorded", async () => {
      const { idempotency } = await setup();
      await idempotency.markProcessed(record("d1"));
      const work = vi.fn(() => Promise.resolve());
      expect(await idempotency.runExactlyOnce(record("d1"), work)).toBe("duplicate");
      expect(work).not.toHaveBeenCalled();
    });

    it("rolls back the key and the effect when the work throws", async () => {
      const { pool, idempotency } = await setup();
      await pool.query("CREATE TABLE IF NOT EXISTS effects (key text)");
      await expect(
        idempotency.runExactlyOnce(record("r1"), async (tx) => {
          await tx.query("INSERT INTO effects VALUES ($1)", ["r1"]);
          throw new Error("downstream failed");
        }),
      ).rejects.toThrow("downstream failed");
      expect(await idempotency.has("r1")).toBe(false);
      expect((await pool.query("SELECT * FROM effects WHERE key = 'r1'")).rows).toHaveLength(0);
    });

    it("discards a connection that cannot roll back", async () => {
      const release = vi.fn();
      const client: SqlPoolClient = {
        query: (text) => (text === "ROLLBACK" ? Promise.reject(new Error("connection lost")) : Promise.resolve({ rows: [{ event_key: "k" }] as never[] })),
        release,
      };
      const pool: SqlPool = { query: () => Promise.resolve({ rows: [] }), connect: () => Promise.resolve(client) };
      const store = new PostgresIdempotencyStore(pool);
      await expect(store.runExactlyOnce(record(), () => Promise.reject(new Error("work failed")))).rejects.toThrow("work failed");
      expect(release).toHaveBeenCalledWith(expect.objectContaining({ message: "connection lost" }));
    });

    it("needs a pool with connect()", async () => {
      const store = new PostgresIdempotencyStore({ query: () => Promise.resolve({ rows: [] }) });
      await expect(store.runExactlyOnce(record(), () => Promise.resolve())).rejects.toThrow(TypeError);
    });
  });
});

describe("Processor on Postgres", () => {
  it("receives, processes once, and dedupes a redelivery", async () => {
    const { queue, idempotency } = await setup();
    const handler = vi.fn();
    const receiver = new WebhookReceiver({ secrets, queue });
    const processor = new Processor({ queue, idempotency, handler });
    const request = signedWebhook(fiatPayload);

    expect((await receiver.handle(request)).status).toBe(200);
    expect(await processor.drain()).toMatchObject({ processed: 1 });
    expect((await receiver.handle(request)).status).toBe(200);
    expect(await processor.drain()).toMatchObject({ deduped: 1 });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await queue.size()).toBe(0);
  });

  it("atomic mode applies the effect exactly once across a failure after the effect", async () => {
    const { pool, queue, idempotency, advance } = await setup();
    await pool.query("CREATE TABLE IF NOT EXISTS credits (tx_id text, status text)");
    let failAfterEffect = true;
    const processor = new Processor({
      queue,
      idempotency,
      atomic: true,
      random: () => 0,
      handler: async (event, { tx }) => {
        await tx?.query("INSERT INTO credits VALUES ($1, $2)", [event.payload.id, event.payload.status]);
        if (failAfterEffect) {
          failAfterEffect = false;
          throw new Error("crash after the effect, before commit");
        }
      },
    });
    const receiver = new WebhookReceiver({ secrets, queue });
    await receiver.handle(signedWebhook(custodyEvent("complete", { id: "atomic-1" })));

    expect(await processor.drain()).toMatchObject({ retried: 1 });
    advance(60_000);
    expect(await processor.drain()).toMatchObject({ processed: 1 });

    const { rows } = await pool.query("SELECT * FROM credits WHERE tx_id = 'atomic-1'");
    expect(rows).toHaveLength(1);
    expect(await idempotency.has(eventKey("atomic-1", "complete"))).toBe(true);
  });

  it("atomic mode requires an atomic store", () => {
    expect(
      () => new Processor({ queue: { } as never, idempotency: new MemoryIdempotencyStore(), handler: vi.fn(), atomic: true }),
    ).toThrow(TypeError);
  });
});
