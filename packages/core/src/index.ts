/**
 * @folio/core: database, network layer and application services.
 * The HTTP server and any other frontend (CLI, desktop shell) build on createFolio().
 */
export { createFolio, type Folio, type FolioOptions } from './app';
export { Database } from './db/database';
export { EventBus, type FolioEvent } from './events';
export { Fetcher, FetchError, type NetworkSettings } from './net/fetcher';
export { validateUrl, isPrivateAddress, UrlPolicyError } from './net/ssrf';
export { parseRobots, isAllowedByRobots } from './net/robots';
export { RateLimiter } from './net/ratelimit';
export { SettingsService, DEFAULT_SETTINGS, type AppSettings } from './services/settings';
export { SourceManager, SourceCallError, type InstalledSource, type TestStep } from './services/sources';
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
