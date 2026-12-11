/**
 * Integration tests against a real Postgres server through `pg`. Skipped
 * unless YC_TEST_DATABASE_URL is set, e.g.:
 *
 *   docker run --rm -p 5432:5432 -e POSTGRES_PASSWORD=test postgres:17
 *   YC_TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/postgres npm test
 */
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  PostgresEventQueue,
  PostgresIdempotencyStore,
  type SqlPool,
  type SqlPoolClient,
  type SqlQueryable,
  migratePostgres,
} from "../src/postgres.js";
import { newEvent, queueContract } from "./contract/queue-contract.js";

// Compile-time check: pg's own types satisfy the store's interfaces.
export const pgSatisfiesInterfaces = (pool: pg.Pool, client: pg.PoolClient, single: pg.Client): [SqlPool, SqlPoolClient, SqlQueryable] => [
  pool,
  client,
  single,
];

const url = process.env.YC_TEST_DATABASE_URL;
const run = `t${Date.now().toString(36)}`;
let counter = 0;
const pools: pg.Pool[] = [];

function newPool(): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  pools.push(pool);
  return pool;
}

async function freshTables(pool: pg.Pool) {
  counter++;
  const tables = { queue: `${run}_q${String(counter)}`, processed: `${run}_p${String(counter)}` };
  await migratePostgres(pool, tables);
  return tables;
}

afterAll(async () => {
  for (const pool of pools) {
    await pool.query(
      `DO $$ DECLARE t text; BEGIN
         FOR t IN SELECT tablename FROM pg_tables WHERE tablename LIKE '${run}_%' LOOP EXECUTE 'DROP TABLE ' || quote_ident(t); END LOOP;
       END $$`,
    );
    break;
  }
  await Promise.all(pools.map((pool) => pool.end()));
});

describe.runIf(url)("Postgres store on a real server (pg)", () => {
  queueContract("PostgresEventQueue (pg)", async () => {
    const pool = newPool();
    const tables = await freshTables(pool);
    let now = Date.parse("2026-12-11T10:00:00Z");
    const queue = new PostgresEventQueue(pool, { tables, now: () => new Date(now) });
    return {
      queue,
      advance: (ms) => {
        now += ms;
      },
      size: () => queue.size(),
      deadLetters: () => queue.deadLetters(),
      requeueDeadLetter: (key) => queue.requeueDeadLetter(key),
    };
  });

  it("never leases one event to two concurrent workers (SKIP LOCKED)", async () => {
    const pool = newPool();
    const tables = await freshTables(pool);
    const queue = new PostgresEventQueue(pool, { tables });
    for (let i = 0; i < 60; i++) await queue.enqueue(newEvent(`tx-${String(i)}`, "complete"));

    const leasedBy = new Map<string, number>();
    await Promise.all(
      [0, 1, 2, 3].map(async (worker) => {
        for (;;) {
          const leases = await queue.lease({ max: 4, visibilityTimeoutMs: 60_000 });
          if (leases.length === 0) return;
          for (const lease of leases) {
            expect(leasedBy.has(lease.event.key)).toBe(false);
            leasedBy.set(lease.event.key, worker);
          }
        }
      }),
    );
    expect(leasedBy.size).toBe(60);
  });

  it("applies concurrent atomic runs for one key exactly once", async () => {
    const setupPool = newPool();
    const tables = await freshTables(setupPool);
    await setupPool.query(`CREATE TABLE ${run}_effects (key text)`);
    const stores = [new PostgresIdempotencyStore(newPool(), { tables }), new PostgresIdempotencyStore(newPool(), { tables })];
    const record = { key: "same", id: "tx", status: "complete", sequenceId: null, source: "webhook" as const, processedAt: new Date() };

    const outcomes = await Promise.all(
      stores.map((store) =>
        store.runExactlyOnce(record, async (tx) => {
          await tx.query(`INSERT INTO ${run}_effects VALUES ('same')`);
          await new Promise((r) => setTimeout(r, 50)); // hold the transaction open
        }),
      ),
    );
    expect(outcomes.sort()).toEqual(["applied", "duplicate"]);
    expect((await setupPool.query(`SELECT count(*)::int AS n FROM ${run}_effects`)).rows[0]).toEqual({ n: 1 });
    await setupPool.query(`DROP TABLE ${run}_effects`);
  });
});
