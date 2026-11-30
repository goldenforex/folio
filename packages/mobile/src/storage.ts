/**
 * On-device storage for the iOS app.
 *
 * - The SQLite database runs in WebAssembly (sql.js) and is saved as a file in the app's
 *   private data directory: written shortly after changes, and immediately when the app is
 *   sent to the background.
 * - Large binary data (chapter text, cached pages, covers) is stored as individual files, with
 *   an index (namespace, key, size) in the database, so the database snapshot stays small.
 */
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import initSqlJs from 'sql.js/dist/sql-wasm-browser.js';
import sqlWasmUrl from 'sql.js/dist/sql-wasm-browser.wasm?url';
import { Database, SqlJsDriver, bytes, type BlobNamespace, type BlobStore } from '@folio/core';

const DB_FILE = 'folio/folio.sqlite';
const DB_TMP = 'folio/folio.sqlite.tmp';

async function readBinary(path: string): Promise<Uint8Array | undefined> {
  try {
    const r = await Filesystem.readFile({ path, directory: Directory.Data });
    if (typeof r.data === 'string') return bytes.fromBase64(r.data);
    return new Uint8Array(await (r.data as Blob).arrayBuffer());
  } catch {
    return undefined;
  }
}

const dirs = new Map<string, Promise<void>>();

/** Create a directory once; concurrent callers share the same promise and "already exists" is fine. */
function ensureDir(path: string, directory: Directory = Directory.Data): Promise<void> {
  const key = `${directory}:${path}`;
  let p = dirs.get(key);
  if (!p) {
    p = Filesystem.mkdir({ path, directory, recursive: true }).catch(async () => {
      // it may already exist (or have been created concurrently): only fail if it is really missing
      await Filesystem.stat({ path, directory });
    });
    p.catch(() => dirs.delete(key));
    dirs.set(key, p);
  }
  return p;
}

async function writeBinary(path: string, data: Uint8Array, directory: Directory = Directory.Data): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf('/'));
  if (dir) await ensureDir(dir, directory);
  await Filesystem.writeFile({ path, directory, data: bytes.toBase64(data) });
}

export interface MobileDatabase {
  db: Database;
  /** Write the snapshot now if anything changed. */
  flush(): Promise<void>;
}

export async function openMobileDatabase(): Promise<MobileDatabase> {
  const SQL = await initSqlJs({ locateFile: () => sqlWasmUrl });
  const existing = await readBinary(DB_FILE);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> | null = null;
  // eslint-disable-next-line prefer-const
  let driver: SqlJsDriver;
  const save = async () => {
    clearTimeout(timer);
    timer = undefined;
    if (!driver.dirty) return;
    if (saving) await saving;
    saving = (async () => {
      const snapshot = driver.export();
      // write-then-rename so an interrupted save never corrupts the database
      await writeBinary(DB_TMP, snapshot);
      await Filesystem.rename({ from: DB_TMP, to: DB_FILE, directory: Directory.Data, toDirectory: Directory.Data });
    })();
    try {
      await saving;
    } finally {
      saving = null;
    }
  };
  driver = new SqlJsDriver(new SQL.Database(existing), () => {
    if (!timer) timer = setTimeout(() => void save().catch((e) => console.error('Saving the Folio database failed', e)), 1500);
  });
  const db = new Database(driver);
  return { db, flush: save };
}

/** Binary data as files under <Data>/folio/blobs/<namespace>/<sha1(key)>; index kept in the `blobs` table. */
export class FileBlobStore implements BlobStore {
  constructor(private readonly db: Database) {}

  private path(ns: BlobNamespace, key: string): string {
    return `folio/blobs/${ns}/${bytes.sha1Hex(key)}`;
  }

  async get(ns: BlobNamespace, key: string): Promise<Uint8Array | undefined> {
    if (!this.db.get('SELECT 1 FROM blobs WHERE ns = ? AND key = ?', ns, key)) return undefined;
    return readBinary(this.path(ns, key));
  }

  async put(ns: BlobNamespace, key: string, data: Uint8Array): Promise<void> {
    await writeBinary(this.path(ns, key), data);
    this.db.run("INSERT INTO blobs (ns, key, data, size) VALUES (?, ?, x'', ?) ON CONFLICT(ns, key) DO UPDATE SET size = excluded.size", ns, key, data.length);
  }

  async delete(ns: BlobNamespace, key: string): Promise<void> {
    this.db.run('DELETE FROM blobs WHERE ns = ? AND key = ?', ns, key);
    await Filesystem.deleteFile({ path: this.path(ns, key), directory: Directory.Data }).catch(() => undefined);
  }

  async clear(ns: BlobNamespace): Promise<number> {
    const n = this.db.run('DELETE FROM blobs WHERE ns = ?', ns).changes;
    await Filesystem.rmdir({ path: `folio/blobs/${ns}`, directory: Directory.Data, recursive: true }).catch(() => undefined);
    dirs.delete(`${Directory.Data}:folio/blobs/${ns}`);
    return n;
  }

  async size(ns: BlobNamespace): Promise<number> {
    return this.db.get<{ s: number | null }>('SELECT SUM(size) AS s FROM blobs WHERE ns = ?', ns)!.s ?? 0;
  }

  async keys(ns: BlobNamespace): Promise<string[]> {
    return this.db.all<{ key: string }>('SELECT key FROM blobs WHERE ns = ?', ns).map((r) => r.key);
  }
}

/** Save an exported file (EPUB, backup) to the cache directory and return its native URI. */
export async function writeShareableFile(name: string, data: Uint8Array): Promise<string> {
  const path = `exports/${name.replace(/[\\/:*?"<>|]+/g, ' ')}`;
  await writeBinary(path, data, Directory.Cache);
  return (await Filesystem.getUri({ path, directory: Directory.Cache })).uri;
}

export { Encoding };
