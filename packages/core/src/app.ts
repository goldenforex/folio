/**
 * Composition root: wires the database, network layer, plugin manager and services together.
 * Every module receives only the dependencies it needs, so each can be tested in isolation.
 */
import { join } from 'node:path';
import { Database } from './db/database';
import { EventBus } from './events';
import { Fetcher } from './net/fetcher';
import { SettingsService } from './services/settings';
import { SourceManager } from './services/sources';
import { NovelService } from './services/novels';
import { LibraryService } from './services/library';
import { ContentService } from './services/content';
import { ReadingService } from './services/reading';
import { DownloadService } from './services/downloads';
import { UpdateService } from './services/updates';
import { DiscoveryService } from './services/discovery';
import { ImageService } from './services/images';
import { ExportService } from './services/export';
import { BackupService } from './services/backup';

export interface FolioOptions {
  /** SQLite file path, or ':memory:'. */
  dbPath?: string;
  dataDir?: string;
  /** Directory with the bundled source repository (index.json + definitions). */
  sourcesDir?: string | null;
  /** Start background workers (downloads, scheduled updates). Default true. */
  background?: boolean;
}

export type Folio = ReturnType<typeof createFolio>;

export function createFolio(opts: FolioOptions = {}) {
  const dbPath = opts.dbPath ?? join(opts.dataDir ?? join(process.cwd(), 'data'), 'folio.db');
  const db = new Database(dbPath);
  const events = new EventBus();
  const settings = new SettingsService(db);
  const fetcher = new Fetcher(db, () => {
    const n = settings.get().network;
    return {
      allowedPrivateHosts: n.allowedPrivateHosts,
      respectRobots: n.respectRobots,
      timeoutMs: n.timeoutSeconds * 1000,
      defaultIntervalMs: Math.round(1000 / n.requestsPerSecond),
      cacheTtlMinutes: n.cacheTtlMinutes,
      maxBytes: n.maxMegabytes * 1024 * 1024,
      userAgent: n.userAgent,
    };
  });
  const sources = new SourceManager(db, fetcher, events, opts.sourcesDir ?? null);
  const novels = new NovelService(db, sources, events);
  const library = new LibraryService(db, events);
  const content = new ContentService(db, novels, sources, settings);
  const reading = new ReadingService(db, events);
  const downloads = new DownloadService(db, content, settings, events);
  const updates = new UpdateService(db, novels, sources, downloads, settings, events);
  const discovery = new DiscoveryService(db, fetcher, sources);
  const images = new ImageService(db, fetcher);
  const exporter = new ExportService(db, novels, content, images);
  const backup = new BackupService(db, settings, sources);

  if (opts.background !== false) {
    downloads.start();
    updates.start();
  }

  return {
    db,
    events,
    settings,
    fetcher,
    sources,
    novels,
    library,
    content,
    reading,
    downloads,
    updates,
    discovery,
    images,
    exporter,
    backup,
    async close() {
      updates.stop();
      downloads.stop();
      await fetcher.close();
      db.close();
    },
  };
}
