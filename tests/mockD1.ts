import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';

type SqlValue = string | number | bigint | Uint8Array | null;

class MockPreparedStatement {
  #db: DatabaseSync;
  #sql: string;
  #params: SqlValue[];

  constructor(db: DatabaseSync, sql: string, params: SqlValue[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]) {
    return new MockPreparedStatement(
      this.#db,
      this.#sql,
      values.map((v) => (v === undefined ? null : (v as SqlValue)))
    );
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const stmt = this.#db.prepare(this.#sql);
    const row = stmt.get(...this.#params) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    if (column) {
      return (row[column] as T) ?? null;
    }
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true }> {
    const stmt = this.#db.prepare(this.#sql);
    const rows = stmt.all(...this.#params) as Array<Record<string, unknown>>;
    return { results: rows.map((row) => ({ ...row }) as T), success: true };
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    const stmt = this.#db.prepare(this.#sql);
    const info = stmt.run(...this.#params);
    return { success: true, meta: { changes: Number(info.changes ?? 0) } };
  }

  _executeSync() {
    const stmt = this.#db.prepare(this.#sql);
    stmt.run(...this.#params);
  }
}

export function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const schemaPath = resolve(process.cwd(), 'migrations', '0001_initial.sql');
  const schemaSql = readFileSync(schemaPath, 'utf8');
  sqlite.exec(schemaSql);

  const mock = {
    prepare(sql: string) {
      return new MockPreparedStatement(sqlite, sql);
    },
    async batch(statements: MockPreparedStatement[]) {
      sqlite.exec('BEGIN IMMEDIATE;');
      try {
        const results = [];
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        sqlite.exec('COMMIT;');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK;');
        throw err;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    }
  };

  return mock as unknown as D1Database;
}
