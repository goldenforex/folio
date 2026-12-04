# Architecture

```
 ┌────────────┐  HTTP/JSON + SSE   ┌──────────────────────────── @folio/server ─┐
 │  @folio/web │ ─────────────────▶ │ routes · login · Host/Origin checks · proxy│
 └────────────┘                     └───────────────┬────────────────────────────┘
                                                    │ createFolio()
 ┌──────────────────────────────── @folio/core ─────▼───────────────────────────────┐
 │ LibraryService  NovelService  ContentService  ReadingService  DownloadService     │
 │ UpdateService   DiscoveryService  ExportService  BackupService  ImageService      │
 │                         │                                                         │
 │                  SourceManager ── isolation, timeouts, logs, health, repos        │
 │                         │ SourceContext (fetch bound to the plugin's own hosts)   │
 │   Fetcher (SSRF, robots, rate limit, cache)        Database (SQLite + migrations) │
 └─────────────────────────┼─────────────────────────────────────────────────────────┘
                           │ SourcePlugin interface
 ┌──────────── @folio/plugins ──────────────┐     ┌──────────── @folio/engine ─────────┐
 │ DeclarativeSource (JSON/YAML definition)  │ ──▶ │ Page · selectors · metadata ·      │
 │ ScriptSandbox (QuickJS hooks)             │     │ chapters · content · pagination ·  │
 │ AutoSource / built-in TS plugins          │     │ listing · analyze · diagnostics    │
 └───────────────────────────────────────────┘     └────────────────────────────────────┘
```

Dependencies point downwards only. The engine knows nothing about plugins, databases or HTTP.
Plugins know the engine and an abstract `SourceContext`. The core composes everything.

## 1. Universal extraction engine (`packages/engine`)

Pure functions over parsed HTML. Network access is injected as a `PageLoader` callback for
multi-page documents.

```ts
const page = new Page(html, url);                  // jsdom, scripts never run
extractNovelMetadata(page, { rules? })             // -> { data: NovelMetadata, diagnostics }
extractChapterList(page, { rules? })               // one page
extractChapterListAll(page, load, rules?)          // follows TOC pagination
extractChapterPage(page, { rules?, strategies?, knownTitle? })
extractChapter(page, load, opts)                   // merges multi-page chapters
extractListing(page, rules?)                       // search, popular, latest, genre results
analyzePage(page)                                  // discovery report + suggested rules
```

Every result carries `Diagnostics { steps[], warnings[], sources{field: strategy}, fallbacks?, paginationFailed? }`.
`fallbacks` lists fields where the source's own rule failed and a universal strategy filled in
(logged as `STRUCTURE_CHANGED`); a chapter-list page that fails to load keeps the chapters found so
far and sets `paginationFailed`. A failure
throws `ExtractionError { code, message, diagnostics }` with one of these codes: `NO_TITLE`,
`NO_CHAPTERS`, `EMPTY_CONTENT`, `CONTENT_TOO_SHORT`, `CHAPTER_LOCKED`, `BLOCKED`, `JS_REQUIRED`,
`INVALID_RULE`.

**Chapter fallback chain** (`chapter.ts`): source parsers marked `first`, then each configured
rule alternative, then well-known semantic containers, then the text-density heuristic, then
Readability, then JSON-LD `articleBody`, then embedded JSON, then source parsers marked `last`.
Each candidate is cleaned and quality-checked, so a navigation block or a "log in to read"
notice never counts as a chapter.

**Cleaning** (`content.ts`) removes scripts, forms, nav, asides, hidden elements, ad and share
containers (guarded so a class-name heuristic can never delete most of the text), user
`remove` selectors and navigation lines. It rebuilds the text as whitelisted blocks (p, h2–h4,
blockquote, lists, pre, hr, figure/img) with inline emphasis and ruby text, turns
`<br>`-separated text into paragraphs, converts scene breaks to `<hr>`, drops consecutive
duplicate paragraphs and a repeated title, and normalises whitespace and entities.

**Metadata** (`metadata.ts`) tries per field: rule, JSON-LD (Book, CreativeWork…), embedded
JSON (Next.js and Nuxt payloads), OpenGraph and meta tags, microdata, "Label: value" pairs in
several languages, then link heuristics (`/genre/`, `/tag/`, `/author/`).

**Chapter lists** (`chapters.ts`) group chapter-like links by container, parse numbers
(including Chinese numerals and volumes) and dates (absolute and relative), remove duplicates
and normalise the order to ascending.

## 2. Plugin system (`packages/plugins`)

```ts
interface SourcePlugin {
  manifest: SourceManifest;                    // id, name, baseUrl, lang, version, capabilities, settings, rateLimit
  search(ctx, query, page): Promise<PagedResult<NovelSummary>>;
  listing?(ctx, 'popular' | 'latest', page);
  genre?(ctx, genre, page);
  novel(ctx, url): Promise<SourceResult<NovelMetadata>>;
  chapters(ctx, novelUrl): Promise<SourceResult<ChapterRef[]>>;
  chapter(ctx, url, knownTitle?): Promise<SourceResult<ChapterContent>>;
  matches(url): boolean;
}
interface SourceContext { fetch; page; engine; settings; log; signal }
```

- `DeclarativeSource` turns a JSON or YAML definition into a plugin. Every field goes through
  the engine, so the automatic fallbacks still apply when a rule breaks.
- `ScriptSandbox` runs optional hooks in QuickJS with a memory cap (32 MB), a CPU deadline per
  execution slice, and no file system, timers or direct network. Parse hooks (`parseSearch`,
  `parseListing`, `parseNovel`, `parseChapterList`, `parseChapter`, `chapterListUrl`) receive a
  page the host already fetched. Crawler hooks (`search`, `listing`, `genre`, `getNovel`,
  `getChapterList`, `getChapter`) may request more pages with `fetchText`, `fetchJson` and
  `fetchDoc`; those calls go through the plugin's `SourceContext`, so the SSRF guard, robots.txt,
  rate limits, the cache and the plugin's host allowlist all apply. Scripts query documents
  through a handle-based bridge (`select`, `xpath`, `value`, `jsonLd`, `embedded`…).
- Definitions can `extends` a site-theme template (`templates.ts`: Madara, NovelFull, NovelMTL,
  NovelPub, FreeWebNovel, MangaStream, WordPress categories, Blogger) and set `params`; the
  template's rules and script are merged with the definition's own. The templates port the
  crawling approach of lightnovel-crawler (see NOTICE).
- **Website crawlers** (`crawlers/`, one module per layout: Madara, NovelFull, NovelMTL, NovelPub,
  FreeWebNovel, MangaStream, WordPress category, Blogger, WordPress table of contents) hold the
  site-specific knowledge: selectors, chapter-list strategy, pagination, next/previous navigation,
  URL rules (`urls.ts`), cleaning, and a declarative layout fingerprint. They are the templates a
  definition `extends`. `CrawlerRegistry` chooses one for a URL by host mapping, then by
  fingerprint; the core's `SourceManager.selectCrawler` puts installed sources first, installs a
  `detected.<host>` source for a chosen crawler, and falls back to `AutoSource` when nothing fits
  or the chosen crawler cannot read the site. Script hooks may return `null` to hand a page back to
  the rules.
- `AutoSource` (built in) reads any pasted URL using automatic extraction only.
- Trusted first-party TypeScript plugins can be registered with
  `SourceManager.registerBuiltin()`.

## 3. Core services (`packages/core`)

| Module | Responsibility |
| --- | --- |
| `db/` | `Database` wrapper with prepared-statement cache, savepoint transactions and `PRAGMA user_version` migrations |
| `net/fetcher.ts` | URL validation, SSRF guard (blocks private, loopback, link-local, CGNAT and IPv4-mapped addresses, and pins the checked address at connect time), robots.txt (RFC 9309, one shared fetch per site), per-host rate limiting and Crawl-delay, Retry-After backoff, at most `maxConcurrentPerHost` requests in flight per host, retries of GET requests after network errors, timeouts and HTTP 500/502/503/504 with exponential backoff and jitter (never for "verify you are human" pages), timeouts, 15 MB cap, charset decoding, HTTP cache with ETag/Last-Modified revalidation |
| `net/cookies.ts`, `services/sessions.ts` | Per-source cookie jar (RFC 6265 domain/path/secure rules), the user's stored credentials for re-sign-in, browser mode. Kept out of backups. |
| `services/sources.ts` | Install, update (keeps settings, refuses downgrades), remove, enable, configure, self-test, extraction log, health, repositories. Every call runs with a timeout and error classification. A broken plugin is marked and isolated. Declarative plugins may only fetch their own hosts. |
| `services/novels.ts` | Metadata manager and chapter manager: upsert by (source, URL), chapter-list sync by URL (new, renamed, removed), neighbours, cross-source matching by normalised title |
| `services/library.ts` | Library membership, categories, reading status, sort, filter and search, stats |
| `services/content.ts` | Compressed chapter store (`download` kept, `cache` LRU-evicted) and the reader view |
| `services/reading.ts` | Progress with exact anchors (paragraph and offset), completion, history, bookmarks, "continue" target |
| `services/downloads.ts` | Persistent queue, one job per source at a time, retries with backoff, cancellation, no duplicates (cached chapters are promoted without refetching) |
| `services/updates.ts` | Scheduler, per-source grouping and intervals, updates feed, notifications, auto-download |
| `services/discovery.ts` | URL analysis, rule preview, definition builder, multi-source search grouped by work |
| `services/export.ts` | EPUB 3 (+NCX), TXT, HTML, metadata JSON; other formats through an injected `EbookConverter` (Calibre's `ebook-convert` in `calibre.ts`) |
| `services/backup.ts` | gzip JSON backup and idempotent merge-restore |
| `services/builder.ts`, `builder/*` | Crawler builder: discovery and heuristic generation (`heuristics.ts`), the test lab (`lab.ts`), page snapshots (`snapshot.ts`), page outlines (`outline.ts`), AI generation and answer sanitising (`ai-generator.ts`). See [CRAWLER_BUILDER.md](CRAWLER_BUILDER.md) |
| `services/crawler-versions.ts` | Version history, baselines, rollback, snapshots in the blob store |
| `services/crawler-maintenance.ts` | Health from the extraction log, self-repair with structure comparison and regression tests, evidence-based improvement proposals |
| `services/crawler-repository.ts` | Crawler packages: export with SHA-256, reviewed import |
| `ai/*`, `services/audit.ts` | Optional AI providers (Anthropic SDK, OpenAI-compatible), budgets and usage; the audit log |

### Database schema

`sources`, `novels` (unique source+url, `title_key` for cross-source matching), `categories`,
`novel_categories`, `chapters` (unique novel+url, position, read state, progress, anchor,
`removed` flag), `chapter_content` (deflate-compressed HTML, kind download or cache),
`bookmarks`, `history`, `downloads`, `updates`, `settings`, `http_cache`, `images`,
`extraction_logs`, `repositories`, `blobs`, `auth` (owner password hash) and `sessions`
(SHA-256 of session tokens). Foreign keys cascade from novels to chapters to content.
Novels are not deleted when their source is uninstalled, so downloads stay readable offline.

## 4. Server (`packages/server`)

REST endpoints under `/api` (the shared router in `packages/core/src/api/router.ts`), Server-Sent Events at `/api/events` for
downloads, update progress and library changes, an image proxy with a sandbox CSP, and file
responses for exports and backups.

Access (`auth.ts`): one owner password, stored as a scrypt hash. Signing in sets a random
256-bit session token in an HttpOnly, SameSite=Lax cookie (30 days, sliding); only its SHA-256
is stored. Failed logins are throttled per address. Until a password exists, the API only
answers requests made on the computer itself (loopback address, local `Host`, no proxy
headers), which also blocks DNS rebinding; the first password can only be set from there, or
with `npm run password` / `FOLIO_PASSWORD`. With a password, any Host is accepted and every
request needs a session. Mutating requests must be same-origin JSON (CSRF).

## 5. Platform layer

The core has no Node built-ins of its own. `createFolioCore(platform)` takes the pieces that
depend on where it runs; `@folio/core/node` supplies them for Node:

| Platform piece | Node implementation |
| --- | --- |
| `DatabaseDriver` | `node:sqlite` |
| `BlobStore` (chapter text, cached pages, images) | SQLite `blobs` table |
| `Transport` (one HTTP exchange, no redirects) | undici with pinned, SSRF-checked DNS |
| HTML parser (`#html` import condition in the engine) | jsdom (`DOMParser` in browsers) |
| `EbookConverter` (optional) | Calibre's `ebook-convert`, run without a shell in a temporary folder |
| `BrowserDriver` (optional) | playwright-core driving the installed Chrome/Edge/Chromium (`browser.ts`): a profile per source, a visible window for the user to sign in or pass checks, and background page loading. All browser traffic goes through `guard-proxy.ts`, a loopback proxy that applies the private-network rule to every connection, redirects included (HTTPS stays end to end). |
| Bundled repository | `sources/` on disk |

The API routes live in `@folio/core/api` (a framework-free router) and the server mounts them
under `/api`. Deployment: `desktop/` launchers for a PC, or the `Dockerfile` / `compose.yml`.

## 6. Frontend (`packages/web`)

Mobile-first, installable React web app (manifest and home-screen icons) with bottom
navigation (a side rail on wide screens): Home, Discover, Library, Updates, Extensions,
Settings, plus the novel page, reader, source detail (with the definition editor), source
creator, downloads and history screens. TanStack Query caches API data and SSE events
invalidate it. A 401 from the API shows the sign-in screen. The reader scrolls or turns pages
(CSS columns in a one-column-wide scroller), and reads aloud with the browser's speech
synthesis.

## Adding a new website

1. **No code:** Discover > Add website. Analyse a page, adjust and preview the rules, save.
2. **Site template:** Extensions > Add source > "Start from a site template", fill in the
   name and address. Adjust later on the source's Definition tab.
3. **Definition file:** copy `sources/template.yaml`, fill in selectors, then install it from
   Extensions > Add source (or publish it in a repository index).
4. **Hard cases:** add a `script` with parse or crawler hooks. It still runs sandboxed.
5. **First-party TypeScript plugin:** implement `SourcePlugin` and register it with
   `registerBuiltin`.

None of these paths touches the engine or the application core.
