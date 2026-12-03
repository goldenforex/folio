/**
 * Node platform: node:sqlite database, blobs in SQLite, undici transport with DNS pinning and
 * the bundled source repository read from disk. Used by the server, the desktop launcher and
 * the tests.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { openNodeDatabase } from './db/node-sqlite';
import { DbBlobStore } from './storage/blobs';
import { NodeTransport } from './net/node-transport';
import { createFolioCore, type Folio } from './app';
import { CalibreConverter } from './calibre';
import { PlaywrightBrowserDriver } from './browser';
import type { BundledRepository } from './services/sources';

export interface FolioOptions {
  /** SQLite file path, or ':memory:'. */
  dbPath?: string;
  dataDir?: string;
  /** Directory with the bundled source repository (index.json + definitions). */
  sourcesDir?: string | null;
  background?: boolean;
}

export function directoryRepository(dir: string): BundledRepository {
  const root = resolve(dir);
  return {
    index: () => (existsSync(join(root, 'index.json')) ? readFileSync(join(root, 'index.json'), 'utf8') : null),
    file: (name) => {
      const p = resolve(root, name);
      if (!p.startsWith(root + sep)) throw new Error('Invalid file path in index.');
      return readFileSync(p, 'utf8');
    },
  };
}

export function createFolio(opts: FolioOptions = {}): Folio {
  const dbPath = opts.dbPath ?? join(opts.dataDir ?? join(process.cwd(), 'data'), 'folio.db');
  // browser profiles live next to the database (or in a temp folder for in-memory databases)
  const profilesDir = opts.dataDir ? join(opts.dataDir, 'browser') : dbPath === ':memory:' ? join(tmpdir(), `folio-browser-${process.pid}`) : join(dirname(dbPath), 'browser');
  const db = openNodeDatabase(dbPath);
  return createFolioCore({
    db,
    blobs: new DbBlobStore(db),
    transport: (allowed) => new NodeTransport(allowed),
    bundled: opts.sourcesDir ? directoryRepository(opts.sourcesDir) : null,
    background: opts.background,
    converter: new CalibreConverter(),
    browser: new PlaywrightBrowserDriver({ profilesDir }),
  });
}

export * from './index';
export { openNodeDatabase, NodeSqliteDriver } from './db/node-sqlite';
export { NodeTransport } from './net/node-transport';
export { CalibreConverter } from './calibre';
export { PlaywrightBrowserDriver } from './browser';
