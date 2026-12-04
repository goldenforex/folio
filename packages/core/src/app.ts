/**
 * Composition root: wires the database, storage, network layer, plugin manager and services
 * together. Platform specifics (SQLite driver, blob storage, HTTP transport, bundled sources)
 * are passed in, keeping the core free of Node-specific code.
 */
import { Database } from './db/database';
import { EventBus } from './events';
import { Fetcher } from './net/fetcher';
import type { Transport } from './net/transport';
import type { BlobStore } from './storage/blobs';
import { SettingsService } from './services/settings';
import { SourceManager, type BundledRepository } from './services/sources';
import { NovelService } from './services/novels';
import { LibraryService } from './services/library';
import { ContentService } from './services/content';
import { ReadingService } from './services/reading';
import { DownloadService } from './services/downloads';
import { UpdateService } from './services/updates';
import { DiscoveryService } from './services/discovery';
import { ImageService } from './services/images';
import { ExportService, type EbookConverter } from './services/export';
import type { BrowserDriver } from './net/browser';
import { BackupService } from './services/backup';
import { AuditService } from './services/audit';
import { AiService } from './ai/service';
import { CrawlerVersions } from './services/crawler-versions';
import { CrawlerBuilder } from './services/builder';
import { CrawlerMaintenance } from './services/crawler-maintenance';
import { CrawlerRepository } from './services/crawler-repository';

export interface FolioPlatform {
  db: Database;
  blobs: BlobStore;
  /** Built with access to the live allowlist, so private-host exceptions apply immediately. */
  transport: (allowedPrivateHosts: () => string[]) => Transport;
  bundled?: BundledRepository | null;
  /** Start background workers (downloads, scheduled updates). Default true. */
  background?: boolean;
  /** A real browser for interactive sign-in and browser mode (optional). */
  browser?: BrowserDriver | null;
  /** Converts EPUB exports to other formats (optional). */
  converter?: EbookConverter | null;
  /** Extra cleanup (e.g. flushing a database snapshot). */
  onClose?: () => Promise<void> | void;
}

export type Folio = ReturnType<typeof createFolioCore>;

export function createFolioCore(p: FolioPlatform) {
  const { db, blobs } = p;
  const events = new EventBus();
  const settings = new SettingsService(db);
  const transport = p.transport(() => settings.get().network.allowedPrivateHosts);
  const fetcher = new Fetcher(db, blobs, transport, () => {
    const n = settings.get().network;
    return {
      allowedPrivateHosts: n.allowedPrivateHosts,
      respectRobots: n.respectRobots,
      timeoutMs: n.timeoutSeconds * 1000,
      defaultIntervalMs: Math.round(1000 / n.requestsPerSecond),
      cacheTtlMinutes: n.cacheTtlMinutes,
      maxBytes: n.maxMegabytes * 1024 * 1024,
      userAgent: n.userAgent,
      retries: n.retries,
      maxConcurrentPerHost: n.maxConcurrentPerHost,
    };
  });
  const sources = new SourceManager(db, fetcher, events, p.bundled ?? null, p.browser ?? null, () => settings.get().crawlers);
  const novels = new NovelService(db, sources, events);
  const library = new LibraryService(db, events);
  const content = new ContentService(db, novels, sources, settings, blobs);
  const reading = new ReadingService(db, events);
  const downloads = new DownloadService(db, content, settings, events);
  const updates = new UpdateService(db, novels, sources, downloads, settings, events);
  const discovery = new DiscoveryService(db, fetcher, sources);
  const images = new ImageService(db, fetcher, blobs);
  const exporter = new ExportService(db, novels, content, images, p.converter ?? null);
  const backup = new BackupService(db, settings, sources);
  // crawler builder, versions, maintenance and sharing (AI assistance is optional)
  const audit = new AuditService(db);
  const ai = new AiService(db, settings, audit);
  const versions = new CrawlerVersions(db, sources, blobs, audit, events);
  const builder = new CrawlerBuilder(db, fetcher, sources, settings, ai, versions, audit, events);
  const maintenance = new CrawlerMaintenance(db, fetcher, sources, settings, ai, versions, content, audit);
  const crawlerRepo = new CrawlerRepository(db, sources, versions, audit);

  if (p.background !== false) {
    downloads.start();
    updates.start();
    // housekeeping: text of chapters whose novel was deleted, stale cached pages
    setTimeout(() => {
      content.pruneOrphans().catch(() => undefined);
      fetcher.pruneCache().catch(() => undefined);
    }, 5000);
  }

  return {
    db,
    blobs,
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
    audit,
    ai,
    versions,
    builder,
    maintenance,
    crawlerRepo,
    async close() {
      updates.stop();
      downloads.stop();
      await sources.closeBrowser();
      await fetcher.close();
      await p.onClose?.();
      db.close();
    },
  };
}
