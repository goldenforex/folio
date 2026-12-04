/** Typed client for the Folio API (served by the Folio server). */
import { useEffect, useState } from 'react';
import { platform } from './platform';

export interface DiagnosticStep {
  strategy: string;
  field?: string;
  ok: boolean;
  detail: string;
}
export interface Diagnostics {
  url: string;
  operation: string;
  steps: DiagnosticStep[];
  warnings: string[];
  sources: Record<string, string>;
  durationMs?: number;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly diagnostics?: Diagnostics, readonly sourceId?: string) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res;
  try {
    res = await platform().request(method, path, body);
  } catch (e) {
    if (platform().kind === 'web') throw new ApiError(0, 'OFFLINE', 'Cannot reach the Folio server. Is it running?');
    throw new ApiError(0, 'INTERNAL', (e as Error)?.message ?? String(e));
  }
  const data = res.json;
  if (res.status < 200 || res.status >= 300) {
    const e = data?.error ?? {};
    if (res.status === 401 && (e.code === 'AUTH_REQUIRED' || e.code === 'SETUP_REQUIRED') && !path.startsWith('/auth/')) {
      window.dispatchEvent(new Event('folio-auth-required'));
    }
    throw new ApiError(res.status, e.code ?? 'HTTP_' + res.status, e.message ?? `Request failed (${res.status})`, e.diagnostics, e.sourceId);
  }
  return data as T;
}

export const api = {
  get: <T>(p: string) => request<T>('GET', p),
  post: <T>(p: string, b?: unknown) => request<T>('POST', p, b ?? {}),
  patch: <T>(p: string, b?: unknown) => request<T>('PATCH', p, b ?? {}),
  put: <T>(p: string, b?: unknown) => request<T>('PUT', p, b ?? {}),
  del: <T>(p: string, b?: unknown) => request<T>('DELETE', p, b),
  upload: <T>(p: string, data: Uint8Array) => request<T>('POST', p, data),
};

export const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '' && v !== false) p.set(k, v === true ? '1' : String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** Route remote images through the local cache (served by the server's image proxy). */
export function useImage(url?: string | null, referer?: string | null): string | undefined {
  const immediate = !url ? undefined : url.startsWith('data:') ? url : platform().imageSrc(url, referer);
  const [resolved, setResolved] = useState<string | undefined>(typeof immediate === 'string' ? immediate : undefined);
  useEffect(() => {
    if (typeof immediate === 'string' || !immediate) {
      setResolved(immediate);
      return;
    }
    let alive = true;
    setResolved(undefined);
    immediate.then((u) => alive && setResolved(u)).catch(() => alive && setResolved(undefined));
    return () => {
      alive = false;
    };
  }, [url, referer]); // eslint-disable-line react-hooks/exhaustive-deps
  return typeof immediate === 'string' ? immediate : resolved;
}

/** Offer an API-generated file (export, backup): downloaded by the browser. */
export function saveApiFile(path: string): Promise<void> {
  return platform().saveFile(path);
}

/* --------------------------------------------------------------------------------- types */

export type ReadingStatus = 'reading' | 'completed' | 'paused' | 'planned' | 'dropped';

export interface Novel {
  id: number;
  sourceId: string;
  sourceName: string | null;
  sourceInstalled: boolean;
  url: string;
  title: string;
  author: string | null;
  coverUrl: string | null;
  description: string | null;
  altTitles: string[];
  genres: string[];
  tags: string[];
  status: string;
  inLibrary: boolean;
  readingStatus: ReadingStatus;
  updateEnabled: boolean;
  categories: number[];
  addedAt: string | null;
  lastReadAt: string | null;
  lastUpdateAt: string | null;
  detailsFetchedAt: string | null;
  chaptersFetchedAt: string | null;
  counts: { total: number; read: number; unread: number; downloaded: number; bookmarks: number };
  progress: number;
}

export interface Chapter {
  id: number;
  novelId: number;
  url: string;
  title: string;
  number: number | null;
  volume: number | null;
  position: number;
  publishedAt: string | null;
  discoveredAt: string;
  read: boolean;
  readAt: string | null;
  progress: number;
  removed: boolean;
  stored: 'download' | 'cache' | null;
  downloadStatus: string | null;
}

export interface Bookmark {
  id: number;
  chapterId: number;
  novelId: number;
  novelTitle: string;
  chapterTitle: string;
  paragraph: number;
  excerpt: string | null;
  note: string | null;
  createdAt: string;
}

export interface NovelDetail {
  novel: Novel;
  chapters: Chapter[];
  continue: { chapterId: number; title: string; progress: number; started: boolean } | null;
  related: Novel[];
  bookmarks: Bookmark[];
}

export interface ReaderData {
  chapter: Chapter;
  novel: { id: number; title: string; sourceId: string; sourceName: string | null; coverUrl: string | null };
  content: { html: string; title: string | null; wordCount: number; paragraphs: number; pages: number; nextUrl: string | null; prevUrl: string | null; kind: string; fetchedAt: string };
  offline: boolean;
  prev: Chapter | null;
  next: Chapter | null;
  bookmarks: Array<{ id: number; paragraph: number; excerpt: string | null; note: string | null; createdAt: string }>;
  anchor: { paragraph: number; offset: number } | null;
}

export interface NovelSummary {
  url: string;
  title: string;
  coverUrl?: string;
  author?: string;
  description?: string;
  latestChapter?: string;
}

export interface SearchHit extends NovelSummary {
  sourceId: string;
  sourceName: string;
  novelId: number | null;
  inLibrary: boolean;
}

export interface WorkGroup {
  key: string;
  title: string;
  author?: string;
  coverUrl?: string;
  description?: string;
  hits: SearchHit[];
}

export interface SettingDefinition {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  default?: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
  description?: string;
}

export interface Manifest {
  id: string;
  name: string;
  baseUrl: string;
  lang: string;
  version: string;
  description?: string;
  icon?: string;
  nsfw?: boolean;
  kind: 'declarative' | 'builtin';
  capabilities: { search: boolean; popular: boolean; latest: boolean; genres: boolean };
  extraction: string[];
  settings: SettingDefinition[];
  rateLimit?: { requests: number; perSeconds: number };
  genres?: Array<{ name: string; value: string }>;
}

export interface Source {
  id: string;
  name: string;
  kind: 'declarative' | 'builtin';
  version: string;
  lang: string;
  baseUrl: string | null;
  origin: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  updateEnabled: boolean;
  updateIntervalHours: number | null;
  installedAt: string;
  updatedAt: string;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  manifest: Manifest | null;
  broken: string | null;
  format: string | null;
  definition?: string | null;
}

export type BrowserMode = 'off' | 'headless' | 'visible';

/** The user's own session with a source's site (GET /sources/:id/session). */
export interface SourceSession {
  cookies: number;
  domains: string[];
  expiresAt: string | null;
  userAgent: string | null;
  method: 'login' | 'browser' | 'pasted' | null;
  username: string | null;
  remembered: boolean;
  browserMode: BrowserMode | null;
  updatedAt: string | null;
  login: 'form' | 'script' | null;
  browserDefault: boolean;
  effectiveBrowserMode: BrowserMode;
  windowOpen: boolean;
  browser: { headless: boolean; visible: boolean; detail: string };
}

export interface RepoEntry {
  id: string;
  name: string;
  lang: string;
  version: string;
  file: string;
  description?: string;
  baseUrl?: string;
  repository: string;
  installedVersion: string | null;
  updateAvailable: boolean;
}

export interface LogEntry {
  id: number;
  operation: string;
  url: string | null;
  ok: boolean;
  code: string | null;
  message: string | null;
  diagnostics: Diagnostics | null;
  durationMs: number | null;
  createdAt: string;
}

export interface TestStep {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
  diagnostics?: Diagnostics;
}

export interface Category {
  id: number;
  name: string;
  sort: number;
  count: number;
}

export interface UpdateEntry {
  id: number;
  novelId: number;
  novelTitle: string;
  coverUrl: string | null;
  chapterId: number;
  chapterTitle: string;
  chapterNumber: number | null;
  foundAt: string;
  seen: boolean;
  read: boolean;
  stored: string | null;
}

export interface DownloadItem {
  id: number;
  chapterId: number;
  novelId: number;
  novelTitle: string;
  chapterTitle: string;
  sourceId: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface HistoryEntry {
  chapterId: number;
  novelId: number;
  novelTitle: string;
  coverUrl: string | null;
  chapterTitle: string;
  readAt: string;
  progress: number;
}

export interface Settings {
  network: { allowedPrivateHosts: string[]; respectRobots: boolean; timeoutSeconds: number; requestsPerSecond: number; cacheTtlMinutes: number; maxMegabytes: number; userAgent: string; retries: number; maxConcurrentPerHost: number };
  crawlers: { autoDetect: boolean; domains: Record<string, string>; validationThreshold: number; minChapterWords: number; autoRepair: boolean };
  ai: { enabled: boolean; provider: 'anthropic' | 'openai-compatible'; model: string; baseUrl: string; effort: 'low' | 'medium' | 'high'; maxTokensPerRequest: number; dailyTokenLimit: number; maxCallsPerTask: number; timeoutSeconds: number };
  updates: { intervalHours: number; autoDownload: boolean; notify: boolean; concurrency: number; lastRunAt: string | null };
  downloads: { concurrency: number; retries: number };
  cache: { maxCachedChapters: number };
  reader: ReaderSettings;
  library: { sort: string; display: 'grid' | 'list'; showUnreadBadge: boolean };
  app: { theme: 'system' | 'light' | 'dark' };
}

export interface ReaderSettings {
  theme: 'light' | 'dark' | 'sepia' | 'black';
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  paragraphSpacing: number;
  margins: number;
  maxWidth: number;
  textAlign: 'left' | 'justify';
  prefetchNext: boolean;
  tapToToggle: boolean;
  pageMode: 'scroll' | 'pages';
  ttsRate: number;
  ttsVoice: string;
  ttsContinue: boolean;
}

/** Which crawler read a novel that was opened from a link, and why (see SourceManager.selectCrawler). */
export interface CrawlerChoice {
  sourceId: string;
  via: 'installed' | 'domain' | 'fingerprint' | 'universal';
  crawler: { id: string; name: string } | null;
  score: number;
  evidence: string[];
  candidates: Array<{ id: string; score: number }>;
  created: boolean;
  url: string;
  fallback?: { from: string; code: string; message: string };
}

/** A one-line, human description of a crawler choice. */
export function describeCrawlerChoice(c: CrawlerChoice): string {
  if (c.fallback) return `The ${c.fallback.from} crawler could not read this site (${c.fallback.message.split('.')[0]}), so the automatic reader was used.`;
  if (c.via === 'fingerprint') return `Recognised the ${c.crawler!.name} layout${c.created ? ' and set up a source for this site' : ''}.`;
  if (c.via === 'domain') return `Read with the ${c.crawler!.name} crawler you mapped to this site.`;
  if (c.via === 'universal') return 'No site-specific crawler matched; read with automatic extraction.';
  return '';
}

export interface HomeData {
  continueReading: Array<HistoryEntry & { target: NovelDetail['continue'] }>;
  updates: UpdateEntry[];
  unseenUpdates: number;
  stats: { novels: number; chapters: number; read: number; downloaded: number; byStatus: Record<string, number> };
  downloads: Record<string, number>;
  sources: Array<{ id: string; name: string; enabled: boolean; lastError: string | null; broken: string | null }>;
}

export interface SiteAnalysis {
  url: string;
  title: string;
  pageType: 'novel' | 'chapter' | 'listing' | 'unknown';
  confidence: number;
  blocked?: { code: string; reason: string };
  novel?: { data: { title: string; author?: string; coverUrl?: string; description?: string; genres: string[]; tags: string[]; status: string; altTitles: string[] }; sources: Record<string, string> };
  novelError?: string;
  chapterGroups: Array<{ selector: string; links: number; chapterLike: number; sample: Array<{ url: string; title: string; number: number | null }> }>;
  content?: { strategy: string; selector?: string; words: number; paragraphs: number; preview: string; nextUrl?: string; prevUrl?: string };
  contentError?: string;
  listing?: { selector: string; count: number; sample: NovelSummary[] };
  nextPage?: string;
  search?: { method: 'GET' | 'POST'; url: string; body?: string };
  suggestedRules: any;
  issues: string[];
}

export interface AuthStatus {
  configured: boolean;
  authenticated: boolean;
  setupAllowed: boolean;
  local: boolean;
  networkAccess: boolean;
  addresses: string[];
}

export interface StorageInfo {
  downloads: { chapters: number; bytes: number };
  cache: { chapters: number; bytes: number };
  httpCacheBytes: number;
  imageBytes: number;
  byNovel: Array<{ novelId: number; title: string; chapters: number; bytes: number }>;
}
