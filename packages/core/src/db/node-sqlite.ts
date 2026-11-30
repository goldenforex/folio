/** Node driver: the built-in node:sqlite module (no native compilation). */
import './quiet-sqlite-warning';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database, type DatabaseDriver, type DriverStatement } from './database';

export class NodeSqliteDriver implements DatabaseDriver {
  readonly raw: DatabaseSync;
  private cache = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    if (path !== ':memory:') this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  }
  prepare(sql: string): DriverStatement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s as unknown as DriverStatement;
  }
  exec(sql: string): void {
    this.raw.exec(sql);
  }
  close(): void {
    this.cache.clear();
    this.raw.close();
  }
}

export function openNodeDatabase(path: string): Database {
  return new Database(new NodeSqliteDriver(path));
}
