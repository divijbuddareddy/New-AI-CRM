import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';

/**
 * Database access layer.
 *
 * - Uses real PostgreSQL semantics everywhere. In development it runs PostgreSQL in-process
 *   via PGlite (zero install); in production set DATABASE_URL to use a PostgreSQL server via `pg`.
 * - SQL uses `?` placeholders which are rewritten to $1..$n. Never put a literal `?` in SQL text.
 * - `tx()` opens a transaction; every `query()` made inside its async scope automatically runs in
 *   that transaction (AsyncLocalStorage), so services do not need to pass a client around.
 * - `afterCommit()` registers work (e.g. waking the outbox dispatcher) that runs only if the
 *   transaction commits: no event is processed for a transaction that rolled back.
 */

type Row = Record<string, any>;

interface Driver {
  query(sql: string, params: any[]): Promise<Row[]>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (q: (sql: string, params: any[]) => Promise<Row[]>) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface TxStore {
  q: (sql: string, params: any[]) => Promise<Row[]>;
  afterCommit: Array<() => void>;
}

const NUMERIC = 1700;
const INT8 = 20;
const DATE = 1082; // keep DATE as 'YYYY-MM-DD' strings (no timezone shifting)

function toPositional(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function normalizeParams(params: any[]): any[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (p === null || p instanceof Date || Buffer.isBuffer(p) || Array.isArray(p)) return p;
    if (typeof p === 'object') return JSON.stringify(p);
    return p;
  });
}

async function createPgliteDriver(dataDir: string | null): Promise<Driver> {
  const { PGlite } = require('@electric-sql/pglite');
  if (dataDir) fs.mkdirSync(path.resolve(dataDir), { recursive: true });
  const opts = {
    parsers: { [NUMERIC]: (v: string) => parseFloat(v), [INT8]: (v: string) => parseInt(v, 10), [DATE]: (v: string) => v },
  };
  // NB: PGlite treats a non-string first argument as the options object, so `new PGlite(undefined, opts)`
  // silently drops `opts` (NUMERIC would come back as strings and sums would concatenate).
  const db = dataDir ? new PGlite(path.resolve(dataDir), opts) : new PGlite(opts);
  await db.waitReady;
  return {
    async query(sql, params) {
      const r = await db.query(sql, params);
      return r.rows as Row[];
    },
    async exec(sql) {
      await db.exec(sql);
    },
    async transaction(fn) {
      return db.transaction(async (tx: any) => fn(async (sql, params) => (await tx.query(sql, params)).rows));
    },
    async close() {
      await db.close();
    },
  };
}

async function createPgDriver(url: string): Promise<Driver> {
  const pg = require('pg');
  pg.types.setTypeParser(NUMERIC, (v: string) => parseFloat(v));
  pg.types.setTypeParser(INT8, (v: string) => parseInt(v, 10));
  pg.types.setTypeParser(DATE, (v: string) => v);
  const pool = new pg.Pool({ connectionString: url, max: 15 });
  return {
    async query(sql, params) {
      return (await pool.query(sql, params)).rows;
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await fn(async (sql, params) => (await client.query(sql, params)).rows);
        await client.query('COMMIT');
        return res;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

export class Db {
  private als = new AsyncLocalStorage<TxStore>();
  private constructor(private driver: Driver, public readonly kind: 'pglite' | 'postgres') {}

  static async connect(opts: { memory?: boolean } = {}): Promise<Db> {
    if (config.databaseUrl && !opts.memory) return new Db(await createPgDriver(config.databaseUrl), 'postgres');
    return new Db(await createPgliteDriver(opts.memory ? null : config.pgliteDir), 'pglite');
  }

  inTx(): boolean {
    return !!this.als.getStore();
  }

  async query<T = Row>(sql: string, params: any[] = []): Promise<T[]> {
    const store = this.als.getStore();
    const text = toPositional(sql);
    const p = normalizeParams(params);
    if (store) return (await store.q(text, p)) as T[];
    return (await this.driver.query(text, p)) as T[];
  }

  async one<T = Row>(sql: string, params: any[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  async exec(sql: string): Promise<void> {
    await this.driver.exec(sql);
  }

  /** Run fn in a transaction. Nested calls reuse the outer transaction. */
  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.als.getStore()) return fn();
    const after: Array<() => void> = [];
    const result = await this.driver.transaction(async (q) => this.als.run({ q, afterCommit: after }, fn));
    for (const cb of after) {
      try {
        cb();
      } catch {
        /* after-commit hooks must never break the request */
      }
    }
    return result;
  }

  afterCommit(cb: () => void) {
    const store = this.als.getStore();
    if (store) store.afterCommit.push(cb);
    else setImmediate(cb);
  }

  async close() {
    await this.driver.close();
  }
}
