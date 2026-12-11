/**
 * The slice of a Postgres client the store needs. `pg`'s `Pool`, `Client` and
 * `PoolClient` satisfy it, as do drivers with the same `query(text, params)`
 * shape (e.g. PGlite). The kit never imports a driver itself.
 */
export interface SqlQueryable {
  // Generic like pg's own `query<R>`, so `pg.Pool` and friends are assignable.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  query<Row = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}

/** A pooled connection, checked out for a transaction. */
export interface SqlPoolClient extends SqlQueryable {
  /** Returns the connection; pass an error to discard it instead. */
  release(error?: Error | boolean): void;
}

/** A pool that hands out dedicated connections. Needed for atomic mode. */
export interface SqlPool extends SqlQueryable {
  connect(): Promise<SqlPoolClient>;
}

export interface PostgresTableNames {
  /** Default `yc_webhook_queue`. May be schema-qualified, e.g. `payments.yc_webhook_queue`. */
  readonly queue?: string;
  /** Default `yc_processed`. May be schema-qualified. */
  readonly processed?: string;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export interface Table {
  /** Quoted, possibly schema-qualified name for use in SQL. */
  readonly sql: string;
  /** Unqualified name, for deriving index names. */
  readonly bare: string;
}

/** Validates a table name (lowercase identifiers only) and quotes it. Names are never taken from untrusted input, but are still checked. */
export function table(name: string): Table {
  const parts = name.split(".");
  if (parts.length > 2 || !parts.every((part) => IDENTIFIER.test(part))) {
    throw new TypeError(`Postgres store: invalid table name "${name}". Use lowercase letters, digits and underscores, optionally schema-qualified.`);
  }
  return { sql: parts.map((part) => `"${part}"`).join("."), bare: parts[parts.length - 1] ?? name };
}

export function tables(names: PostgresTableNames = {}): { queue: Table; processed: Table } {
  return { queue: table(names.queue ?? "yc_webhook_queue"), processed: table(names.processed ?? "yc_processed") };
}

/**
 * DDL for both tables (§9). Idempotent: safe to run on every start, or copy
 * into your migration tool. Requires Postgres 13+ (`gen_random_uuid`).
 */
export function postgresSchema(names: PostgresTableNames = {}): string {
  const { queue, processed } = tables(names);
  return `
CREATE TABLE IF NOT EXISTS ${queue.sql} (
  event_key    text PRIMARY KEY,
  id           text NOT NULL,
  status       text NOT NULL,
  event        text,
  source       text NOT NULL CHECK (source IN ('webhook', 'reconciler')),
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL,
  seq          bigserial,
  state        text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'leased', 'dead')),
  visible_at   timestamptz NOT NULL DEFAULT now(),
  lease_token  uuid,
  attempts     integer NOT NULL DEFAULT 0,
  dead_reason  text,
  dead_at      timestamptz
);
CREATE INDEX IF NOT EXISTS "${queue.bare}_available_idx" ON ${queue.sql} (visible_at, seq) WHERE state <> 'dead';
CREATE INDEX IF NOT EXISTS "${queue.bare}_dead_idx" ON ${queue.sql} (dead_at) WHERE state = 'dead';

CREATE TABLE IF NOT EXISTS ${processed.sql} (
  event_key    text PRIMARY KEY,
  id           text NOT NULL,
  status       text NOT NULL,
  sequence_id  text,
  source       text NOT NULL CHECK (source IN ('webhook', 'reconciler')),
  processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "${processed.bare}_id_idx" ON ${processed.sql} (id);
CREATE INDEX IF NOT EXISTS "${processed.bare}_sequence_id_idx" ON ${processed.sql} (sequence_id) WHERE sequence_id IS NOT NULL;
`.trim();
}

/** Creates the tables and indexes if they do not exist. */
export async function migratePostgres(db: SqlQueryable, names: PostgresTableNames = {}): Promise<void> {
  // One statement per call: some drivers reject multi-statement strings with parameters.
  for (const statement of postgresSchema(names).split(/;\s*\n/)) {
    const sql = statement.trim().replace(/;$/, "");
    if (sql) await db.query(sql);
  }
}
