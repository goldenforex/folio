/**
 * @folio/core: database, network layer and application services, platform-neutral.
 * Node entry point (server, tests): '@folio/core/node'.
 */
export { createFolioCore, type Folio, type FolioPlatform } from './app';
export { Database, type DatabaseDriver, type DriverStatement } from './db/database';
export { DbBlobStore, MemoryBlobStore, type BlobStore, type BlobNamespace } from './storage/blobs';
export { EventBus, type FolioEvent } from './events';
export { Fetcher, FetchError, type NetworkSettings } from './net/fetcher';
export type { Transport, TransportRequest, TransportResponse } from './net/transport';
export { validateUrl, isPrivateAddress, isIP, UrlPolicyError } from './net/ssrf';
export { parseRobots, isAllowedByRobots } from './net/robots';
export { RateLimiter } from './net/ratelimit';
export { CookieJar, parseSetCookie, importCookies, type Cookie } from './net/cookies';
export type { BrowserDriver, BrowserMode, BrowserAvailability, InteractiveWindow } from './net/browser';
export { SessionService, type SessionInfo } from './services/sessions';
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
export { AuditService, type AuditEntry } from './services/audit';
export { AiService, AiTask, type AiStatus, type ProviderFactory } from './ai/service';
export { AnthropicProvider, OpenAICompatibleProvider, createProvider } from './ai/providers';
export { AiError, checkAiEndpoint, type AiProvider, type AiRequest, type AiResponse, type AiConfig } from './ai/types';
export { CrawlerVersions, nextVersion, type CrawlerVersion } from './services/crawler-versions';
export { CrawlerBuilder, type BuildRecord, type BuildReport } from './services/builder';
export { CrawlerMaintenance, type HealthReport, type Proposal, type RepairResult } from './services/crawler-maintenance';
export { CrawlerRepository, type CrawlerPackage, type ImportReview } from './services/crawler-repository';
export { runLab, type LabReport, type LabCheck } from './builder/lab';
export { PageSnapshot } from './builder/snapshot';
export { parseJsonAnswer, sanitizeGenerated } from './builder/ai-generator';
export * as bytes from './util/bytes';
