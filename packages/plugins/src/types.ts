/**
 * The plugin interface every novel source implements.
 *
 * The application core talks to sources only through `SourcePlugin`. A plugin never performs
 * raw network I/O: it receives a `SourceContext` whose fetcher enforces URL validation, SSRF
 * protection, rate limits, robots.txt, timeouts and caching on its behalf.
 */
import type {
  ChapterContent,
  ChapterRef,
  Diagnostics,
  ExtractionEngine,
  NovelMetadata,
  NovelSummary,
  Page,
} from '@folio/engine';

export interface SettingDefinition {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  default?: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
  description?: string;
}

export interface SourceCapabilities {
  search: boolean;
  popular: boolean;
  latest: boolean;
  genres: boolean;
}

export interface SourceManifest {
  /** Stable unique id, e.g. "folio.testsite.classic". */
  id: string;
  name: string;
  baseUrl: string;
  /** BCP-47 language code of the content ("en", "zh", "multi"). */
  lang: string;
  version: string;
  description?: string;
  icon?: string;
  nsfw?: boolean;
  kind: 'declarative' | 'builtin';
  capabilities: SourceCapabilities;
  /** Extraction methods the source uses, for display ("css", "xpath", "json-ld", "script"...). */
  extraction: string[];
  settings: SettingDefinition[];
  rateLimit?: { requests: number; perSeconds: number };
  /** Extra hostnames (besides baseUrl's) the source may fetch from, e.g. a CDN or API host. */
  hosts?: string[];
  genres?: Array<{ name: string; value: string }>;
  /** How the source signs in with the user's account: a form, a script hook, or not at all. */
  login?: 'form' | 'script';
  /** Load pages through a real browser by default. */
  browser?: boolean;
}

export interface FetchInit {
  method?: 'GET' | 'POST';
  body?: string;
  headers?: Record<string, string>;
  /** Skip the HTTP cache (used by update checks for fresh chapter lists). */
  fresh?: boolean;
  /** Neither use nor store the HTTP cache (sign-in pages, which set cookies). */
  noStore?: boolean;
}

export interface FetchResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  text: string;
  fromCache: boolean;
}

export interface SourceContext {
  fetch(url: string, init?: FetchInit): Promise<FetchResult>;
  /** Fetch and parse; the caller must dispose() the page. */
  page(url: string, init?: FetchInit): Promise<Page>;
  engine: ExtractionEngine;
  settings: Record<string, unknown>;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  signal?: AbortSignal;
  /** Names and domains of the cookies in the source's session (values are not exposed). */
  cookies?(): Array<{ name: string; domain: string }>;
}

export interface PagedResult<T> {
  items: T[];
  hasNext: boolean;
  diagnostics?: Diagnostics;
}

export interface SourceResult<T> {
  data: T;
  diagnostics?: Diagnostics;
}

export type ListingKind = 'popular' | 'latest';

export interface SourcePlugin {
  readonly manifest: SourceManifest;
  search(ctx: SourceContext, query: string, page: number): Promise<PagedResult<NovelSummary>>;
  listing?(ctx: SourceContext, kind: ListingKind, page: number): Promise<PagedResult<NovelSummary>>;
  genre?(ctx: SourceContext, genre: string, page: number): Promise<PagedResult<NovelSummary>>;
  novel(ctx: SourceContext, url: string): Promise<SourceResult<NovelMetadata>>;
  chapters(ctx: SourceContext, novelUrl: string): Promise<SourceResult<ChapterRef[]>>;
  chapter(ctx: SourceContext, chapterUrl: string, knownTitle?: string): Promise<SourceResult<ChapterContent>>;
  /** Sign in with the user's own account. Throws SourceError('LOGIN_FAILED') on failure. */
  login?(ctx: SourceContext, username: string, password: string): Promise<void>;
  /** True when the URL belongs to this source (used to open pasted links). */
  matches(url: string): boolean;
  /** The canonical form of a novel or chapter URL (alias hosts, tracking parameters...). */
  normalizeUrl?(url: string): string;
  dispose?(): void;
}

export type SourceErrorCode = 'UNSUPPORTED' | 'INVALID_DEFINITION' | 'SCRIPT_ERROR' | 'SCRIPT_TIMEOUT' | 'LOGIN_FAILED';

export class SourceError extends Error {
  constructor(readonly code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'SourceError';
  }
}
