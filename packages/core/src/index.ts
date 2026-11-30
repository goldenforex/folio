/**
 * @folio/core: database, network layer and application services, platform-neutral.
 * Node entry point (server, tests): '@folio/core/node'. iOS app: '@folio/mobile'.
 */
export { createFolioCore, type Folio, type FolioPlatform } from './app';
export { Database, type DatabaseDriver, type DriverStatement } from './db/database';
export { SqlJsDriver } from './db/sqljs';
export { DbBlobStore, MemoryBlobStore, type BlobStore, type BlobNamespace } from './storage/blobs';
export { EventBus, type FolioEvent } from './events';
export { Fetcher, FetchError, type NetworkSettings } from './net/fetcher';
export type { Transport, TransportRequest, TransportResponse } from './net/transport';
export { validateUrl, isPrivateAddress, isIP, UrlPolicyError } from './net/ssrf';
export { parseRobots, isAllowedByRobots } from './net/robots';
export { RateLimiter } from './net/ratelimit';
export { SettingsService, DEFAULT_SETTINGS, type AppSettings } from './services/settings';
export { SourceManager, SourceCallError, type InstalledSource, type TestStep, type BundledRepository } from './services/sources';
export { AutoSource, AUTO_SOURCE_ID } from './services/auto-source';
export { NovelService, type NovelDTO, type ChapterDTO, type ReadingStatus } from './services/novels';
export { LibraryService, type LibraryQuery, type Category } from './services/library';
export { ContentService, type ReaderChapter } from './services/content';
export { ReadingService } from './services/reading';
export { DownloadService } from './services/downloads';
export { UpdateService } from './services/updates';
export { DiscoveryService, groupWorks } from './services/discovery';
export { ExportService, toXhtml, htmlToText } from './services/export';
export { BackupService } from './services/backup';
export { ImageService } from './services/images';
export * as bytes from './util/bytes';
