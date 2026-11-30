/**
 * SQLite database layer over a pluggable synchronous driver:
 *   - node-sqlite.ts: Node's built-in node:sqlite (server, desktop, tests)
 *   - sqljs.ts:       SQLite compiled to WebAssembly (the iOS app's WebView)
 * Schema changes are applied through numbered migrations tracked in PRAGMA user_version.
 */
import { MIGRATIONS } from './migrations';

export type Row = Record<string, any>;
export type Param = string | number | bigint | null | Uint8Array;

export interface DriverStatement {
  run(...params: Param[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: Param[]): Row | undefined;
  all(...params: Param[]): Row[];
}

export interface DatabaseDriver {
  /** Prepare (or return a cached) statement. */
  prepare(sql: string): DriverStatement;
  exec(sql: string): void;
  close(): void;
  /** Called after every write; drivers that persist by snapshot use it to schedule a save. */
  onWrite?(): void;
}

export class Database {
  private depth = 0;

  constructor(readonly driver: DatabaseDriver) {
    driver.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  get version(): number {
    return (this.driver.prepare('PRAGMA user_version').get() as Row).user_version as number;
  }

  private migrate(): void {
    for (let v = this.version; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.driver.exec(MIGRATIONS[v]);
        this.driver.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
    const r = this.driver.prepare(sql).run(...params);
    if (this.depth === 0) this.driver.onWrite?.();
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T = Row>(sql: string, ...params: Param[]): T | undefined {
    return this.driver.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: Param[]): T[] {
    return this.driver.prepare(sql).all(...params) as T[];
  }

  exec(sql: string): void {
    this.driver.exec(sql);
    if (this.depth === 0) this.driver.onWrite?.();
  }

  /** Run fn in a transaction (nested calls use savepoints). */
  transaction<T>(fn: () => T): T {
    const sp = `sp${this.depth}`;
    this.driver.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      this.driver.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
      if (this.depth === 0) this.driver.onWrite?.();
      return out;
    } catch (e) {
      this.depth--;
      this.driver.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }

  close(): void {
    this.driver.close();
  }
}

export const now = (): string => new Date().toISOString();

export function json<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
