/**
 * WebAssembly driver (sql.js) used by the iOS app. The database lives in memory and is
 * persisted as a snapshot: `onWrite` marks it dirty and the owner saves `export()` to disk.
 * Large binary data (chapter text, cached pages, images) is kept out of SQLite in the
 * BlobStore, so the snapshot stays small.
 */
import type { Database as SqlJsDatabase, Statement as SqlJsStatement, SqlValue } from 'sql.js';
import type { DatabaseDriver, DriverStatement, Param, Row } from './database';

export class SqlJsDriver implements DatabaseDriver {
  private cache = new Map<string, SqlJsStatement>();
  dirty = false;

  constructor(readonly db: SqlJsDatabase, private readonly changed?: () => void) {}

  private stmt(sql: string): SqlJsStatement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  prepare(sql: string): DriverStatement {
    const bind = (s: SqlJsStatement, params: Param[]) => {
      s.reset();
      if (params.length) s.bind(params.map((p) => (typeof p === 'bigint' ? Number(p) : p)) as SqlValue[]);
    };
    return {
      run: (...params: Param[]) => {
        const s = this.stmt(sql);
        bind(s, params);
        s.step();
        s.reset();
        const changes = this.db.getRowsModified();
        const id = this.db.exec('SELECT last_insert_rowid() AS id')[0]?.values[0]?.[0] ?? 0;
        return { changes, lastInsertRowid: Number(id) };
      },
      get: (...params: Param[]) => {
        const s = this.stmt(sql);
        bind(s, params);
        const row = s.step() ? (s.getAsObject() as Row) : undefined;
        s.reset();
        return row;
      },
      all: (...params: Param[]) => {
        const s = this.stmt(sql);
        bind(s, params);
        const rows: Row[] = [];
        while (s.step()) rows.push(s.getAsObject() as Row);
        s.reset();
        return rows;
      },
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  onWrite(): void {
    this.dirty = true;
    this.changed?.();
  }

  /** Snapshot of the database file. Prepared statements are released by sql.js and re-created lazily. */
  export(): Uint8Array {
    for (const s of this.cache.values()) s.free();
    this.cache.clear();
    this.dirty = false;
    return this.db.export();
  }

  close(): void {
    for (const s of this.cache.values()) s.free();
    this.cache.clear();
    this.db.close();
  }
}
