/**
 * Key/value store for binary data: chapter text ('content'), cached pages ('http') and
 * images ('image'). The default implementation keeps them in the SQLite `blobs` table.
 */
import { Database } from '../db/database';

/** 'snapshot': pages a crawler test fetched, kept for regression tests (see builder/snapshot.ts). */
export type BlobNamespace = 'content' | 'http' | 'image' | 'snapshot';

export interface BlobStore {
  get(ns: BlobNamespace, key: string): Promise<Uint8Array | undefined>;
  put(ns: BlobNamespace, key: string, data: Uint8Array): Promise<void>;
  delete(ns: BlobNamespace, key: string): Promise<void>;
  /** Remove everything in a namespace; returns the number of entries removed. */
  clear(ns: BlobNamespace): Promise<number>;
  /** Total bytes stored in a namespace. */
  size(ns: BlobNamespace): Promise<number>;
  keys(ns: BlobNamespace): Promise<string[]>;
}

export class DbBlobStore implements BlobStore {
  constructor(private readonly db: Database) {}
  async get(ns: BlobNamespace, key: string) {
    const r = this.db.get<{ data: Uint8Array }>('SELECT data FROM blobs WHERE ns = ? AND key = ?', ns, key);
    return r ? new Uint8Array(r.data) : undefined;
  }
  async put(ns: BlobNamespace, key: string, data: Uint8Array) {
    this.db.run('INSERT INTO blobs (ns, key, data, size) VALUES (?, ?, ?, ?) ON CONFLICT(ns, key) DO UPDATE SET data = excluded.data, size = excluded.size', ns, key, data, data.length);
  }
  async delete(ns: BlobNamespace, key: string) {
    this.db.run('DELETE FROM blobs WHERE ns = ? AND key = ?', ns, key);
  }
  async clear(ns: BlobNamespace) {
    return this.db.run('DELETE FROM blobs WHERE ns = ?', ns).changes;
  }
  async size(ns: BlobNamespace) {
    return this.db.get<{ s: number | null }>('SELECT SUM(size) AS s FROM blobs WHERE ns = ?', ns)!.s ?? 0;
  }
  async keys(ns: BlobNamespace) {
    return this.db.all<{ key: string }>('SELECT key FROM blobs WHERE ns = ?', ns).map((r) => r.key);
  }
}

/** In-memory store (tests). */
export class MemoryBlobStore implements BlobStore {
  private m = new Map<string, Uint8Array>();
  async get(ns: BlobNamespace, key: string) {
    return this.m.get(`${ns}/${key}`);
  }
  async put(ns: BlobNamespace, key: string, data: Uint8Array) {
    this.m.set(`${ns}/${key}`, data);
  }
  async delete(ns: BlobNamespace, key: string) {
    this.m.delete(`${ns}/${key}`);
  }
  async clear(ns: BlobNamespace) {
    let n = 0;
    for (const k of [...this.m.keys()]) if (k.startsWith(ns + '/')) (this.m.delete(k), n++);
    return n;
  }
  async size(ns: BlobNamespace) {
    let n = 0;
    for (const [k, v] of this.m) if (k.startsWith(ns + '/')) n += v.length;
    return n;
  }
  async keys(ns: BlobNamespace) {
    return [...this.m.keys()].filter((k) => k.startsWith(ns + '/')).map((k) => k.slice(ns.length + 1));
  }
}
