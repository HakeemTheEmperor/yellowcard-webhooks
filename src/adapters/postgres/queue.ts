import type { EventQueue, EventSource, Lease, LeaseOptions, NewQueuedEvent, QueuedEvent } from "../../core/receive/queue.js";
import { type PostgresTableNames, type SqlQueryable, type Table, tables } from "./sql.js";

export interface PostgresStoreOptions {
  readonly tables?: PostgresTableNames;
  /**
   * Clock for lease and retry times. By default the database clock (`now()`)
   * is used, so workers on different hosts agree. Override only in tests.
   */
  readonly now?: () => Date;
}

interface QueueRow {
  event_key: string;
  id: string;
  status: string;
  event: string | null;
  source: EventSource;
  payload: Record<string, unknown> | string;
  received_at: Date | string;
  seq: string | number;
  visible_at: Date | string;
  lease_token: string | null;
  attempts: number;
  dead_reason: string | null;
  dead_at: Date | string | null;
}

export interface PostgresDeadLetter {
  readonly event: QueuedEvent;
  readonly reason: string;
  readonly deadAt: Date;
}

/**
 * Durable {@link EventQueue} on Postgres (FR-3, §9). Safe with many workers:
 * leases use `FOR UPDATE SKIP LOCKED`, so concurrent workers never claim the
 * same event, and every lease carries a fresh token.
 *
 * Run `migratePostgres(pool)` (or apply `postgresSchema()`) first.
 */
export class PostgresEventQueue implements EventQueue {
  readonly #db: SqlQueryable;
  readonly #table: Table;
  readonly #now: (() => Date) | undefined;

  constructor(db: SqlQueryable, options: PostgresStoreOptions = {}) {
    this.#db = db;
    this.#table = tables(options.tables).queue;
    this.#now = options.now;
  }

  async enqueue(event: NewQueuedEvent): Promise<{ readonly enqueued: boolean }> {
    const { rows } = await this.#db.query(
      `INSERT INTO ${this.#table.sql} (event_key, id, status, event, source, payload, received_at, visible_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, coalesce($8::timestamptz, now()))
       ON CONFLICT (event_key) DO NOTHING
       RETURNING event_key`,
      [event.key, event.id, event.status, event.event, event.source, JSON.stringify(event.payload), event.receivedAt, this.#clock()],
    );
    return { enqueued: rows.length === 1 };
  }

  async lease(options: LeaseOptions): Promise<readonly Lease[]> {
    const { rows } = await this.#db.query<QueueRow>(
      `UPDATE ${this.#table.sql} AS q
       SET state = 'leased',
           lease_token = gen_random_uuid(),
           attempts = q.attempts + 1,
           visible_at = coalesce($3::timestamptz, now()) + make_interval(secs => $2::double precision / 1000)
       FROM (
         SELECT event_key FROM ${this.#table.sql}
         WHERE state <> 'dead' AND visible_at <= coalesce($3::timestamptz, now())
         ORDER BY seq
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ) AS picked
       WHERE q.event_key = picked.event_key
       RETURNING q.*`,
      [options.max, options.visibilityTimeoutMs, this.#clock()],
    );
    return rows
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map((row) => ({ event: toEvent(row), token: row.lease_token ?? "", leaseUntil: new Date(row.visible_at) }));
  }

  async ack(lease: Lease): Promise<boolean> {
    const { rows } = await this.#db.query(
      `DELETE FROM ${this.#table.sql} WHERE event_key = $1 AND lease_token = $2::uuid AND state = 'leased' RETURNING event_key`,
      [lease.event.key, lease.token],
    );
    return rows.length === 1;
  }

  async release(lease: Lease, options: { readonly delayMs: number }): Promise<boolean> {
    const { rows } = await this.#db.query(
      `UPDATE ${this.#table.sql}
       SET state = 'ready', lease_token = NULL,
           visible_at = coalesce($3::timestamptz, now()) + make_interval(secs => $4::double precision / 1000)
       WHERE event_key = $1 AND lease_token = $2::uuid AND state = 'leased'
       RETURNING event_key`,
      [lease.event.key, lease.token, this.#clock(), Math.max(0, options.delayMs)],
    );
    return rows.length === 1;
  }

  async deadLetter(lease: Lease, reason: string): Promise<boolean> {
    const { rows } = await this.#db.query(
      `UPDATE ${this.#table.sql}
       SET state = 'dead', lease_token = NULL, dead_reason = $3, dead_at = coalesce($4::timestamptz, now())
       WHERE event_key = $1 AND lease_token = $2::uuid AND state = 'leased'
       RETURNING event_key`,
      [lease.event.key, lease.token, reason, this.#clock()],
    );
    return rows.length === 1;
  }

  /** Dead-lettered events, oldest first. */
  async deadLetters(limit = 100): Promise<readonly PostgresDeadLetter[]> {
    const { rows } = await this.#db.query<QueueRow>(
      `SELECT * FROM ${this.#table.sql} WHERE state = 'dead' ORDER BY dead_at, seq LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({ event: toEvent(row), reason: row.dead_reason ?? "", deadAt: new Date(row.dead_at ?? 0) }));
  }

  /** Makes a dead-lettered event leasable again, with its attempt count reset. Returns whether it was found. */
  async requeueDeadLetter(key: string): Promise<boolean> {
    const { rows } = await this.#db.query(
      `UPDATE ${this.#table.sql}
       SET state = 'ready', attempts = 0, dead_reason = NULL, dead_at = NULL, visible_at = coalesce($2::timestamptz, now())
       WHERE event_key = $1 AND state = 'dead'
       RETURNING event_key`,
      [key, this.#clock()],
    );
    return rows.length === 1;
  }

  /** Number of stored events that are not dead-lettered (pending or leased). */
  async size(): Promise<number> {
    const { rows } = await this.#db.query<{ count: string | number }>(`SELECT count(*) AS count FROM ${this.#table.sql} WHERE state <> 'dead'`);
    return Number(rows[0]?.count ?? 0);
  }

  #clock(): Date | null {
    return this.#now ? this.#now() : null;
  }
}

function toEvent(row: QueueRow): QueuedEvent {
  return {
    key: row.event_key,
    id: row.id,
    status: row.status,
    event: row.event,
    source: row.source,
    payload: typeof row.payload === "string" ? (JSON.parse(row.payload) as Record<string, unknown>) : row.payload,
    receivedAt: new Date(row.received_at),
    attempts: row.attempts,
  };
}
