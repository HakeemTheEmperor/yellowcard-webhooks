import { PGlite } from "@electric-sql/pglite";
import type { SqlPool, SqlPoolClient } from "../src/postgres.js";

/**
 * A `pg.Pool`-shaped wrapper around PGlite (real Postgres compiled to WASM)
 * for tests. PGlite has a single connection, so `connect()` and pool-level
 * queries are serialized: a checked-out client holds the connection until
 * released, like a one-connection pool.
 */
export function pglitePool(db: PGlite): SqlPool & { readonly db: PGlite } {
  let tail: Promise<void> = Promise.resolve();

  function acquire(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const ready = tail.then(() => release);
    tail = tail.then(() => held);
    return ready;
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- mirrors SqlQueryable.query
  const run = <Row>(text: string, params?: unknown[]) => db.query<Row>(text, params).then((r) => ({ rows: r.rows }));

  return {
    db,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- mirrors SqlQueryable.query
    async query<Row>(text: string, params?: unknown[]) {
      const release = await acquire();
      try {
        return await run<Row>(text, params);
      } finally {
        release();
      }
    },
    async connect(): Promise<SqlPoolClient> {
      const release = await acquire();
      let released = false;
      return {
        query: run,
        release: () => {
          if (!released) {
            released = true;
            release();
          }
        },
      };
    },
  };
}

let shared: PGlite | undefined;

/** One PGlite instance per test file; tests isolate themselves with unique table names. */
export async function sharedPglite(): Promise<PGlite> {
  shared ??= await PGlite.create();
  return shared;
}

let counter = 0;
/** Unique table names for one test. */
export function uniqueTables(): { queue: string; processed: string } {
  counter++;
  return { queue: `q_${String(counter)}`, processed: `p_${String(counter)}` };
}
