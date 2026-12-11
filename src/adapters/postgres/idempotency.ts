import type { AtomicIdempotencyStore, ProcessedRecord } from "../../core/process/idempotency.js";
import { type PostgresTableNames, type SqlPool, type SqlPoolClient, type SqlQueryable, type Table, tables } from "./sql.js";

export interface PostgresIdempotencyOptions {
  readonly tables?: PostgresTableNames;
}

/**
 * Durable processed-key ledger on Postgres (FR-4, §9 `yc_processed`).
 *
 * Also an {@link AtomicIdempotencyStore}: with `Processor({ atomic: true })`,
 * the key is inserted in the same transaction as your handler's effect (D1).
 * Atomic mode needs a pool (`connect()`), and your effect must be written
 * through `context.tx` to the same database.
 */
export class PostgresIdempotencyStore implements AtomicIdempotencyStore<SqlPoolClient> {
  readonly #db: SqlQueryable | SqlPool;
  readonly #table: Table;

  constructor(db: SqlQueryable | SqlPool, options: PostgresIdempotencyOptions = {}) {
    this.#db = db;
    this.#table = tables(options.tables).processed;
  }

  async has(key: string): Promise<boolean> {
    const { rows } = await this.#db.query(`SELECT 1 FROM ${this.#table.sql} WHERE event_key = $1`, [key]);
    return rows.length > 0;
  }

  async markProcessed(record: ProcessedRecord): Promise<void> {
    await this.#insert(this.#db, record);
  }

  /** The recorded entry for a key, if any. */
  async get(key: string): Promise<ProcessedRecord | undefined> {
    const { rows } = await this.#db.query<{
      event_key: string;
      id: string;
      status: string;
      sequence_id: string | null;
      source: ProcessedRecord["source"];
      processed_at: Date | string;
    }>(`SELECT * FROM ${this.#table.sql} WHERE event_key = $1`, [key]);
    const row = rows[0];
    if (!row) return undefined;
    return {
      key: row.event_key,
      id: row.id,
      status: row.status,
      sequenceId: row.sequence_id,
      source: row.source,
      processedAt: new Date(row.processed_at),
    };
  }

  /**
   * Inserts the key first, inside a transaction, then runs `work` with that
   * transaction. The insert locks the key: a concurrent worker with the same
   * key waits, then sees the conflict and gets `"duplicate"`.
   */
  async runExactlyOnce(record: ProcessedRecord, work: (tx: SqlPoolClient) => Promise<void>): Promise<"applied" | "duplicate"> {
    if (!("connect" in this.#db) || typeof this.#db.connect !== "function") {
      throw new TypeError("PostgresIdempotencyStore: atomic mode needs a pool with connect(), such as pg.Pool.");
    }
    const client = await this.#db.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      try {
        if (!(await this.#insert(client, record))) {
          await client.query("ROLLBACK");
          return "duplicate";
        }
        await work(client);
        await client.query("COMMIT");
        return "applied";
      } catch (error) {
        await client.query("ROLLBACK").catch((rollbackError: unknown) => {
          // A connection that cannot roll back must not go back to the pool.
          broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
        });
        throw error;
      }
    } finally {
      client.release(broken);
    }
  }

  async #insert(db: SqlQueryable, record: ProcessedRecord): Promise<boolean> {
    const { rows } = await db.query(
      `INSERT INTO ${this.#table.sql} (event_key, id, status, sequence_id, source, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (event_key) DO NOTHING
       RETURNING event_key`,
      [record.key, record.id, record.status, record.sequenceId, record.source, record.processedAt],
    );
    return rows.length === 1;
  }
}
