# Folio

A local-first light novel reader in the spirit of Tachimanga and Tachiyomi, built around a
**universal text extraction engine** and a **plugin system for sources**. You add a website by
installing or writing a source definition (JSON or YAML, optionally with a sandboxed script).
You never change the application's code to do it.

- **Extraction engine:** CSS, XPath, JSON-LD, embedded JSON (`__NEXT_DATA__`, JS variables),
  meta tags, regex, DOM heuristics and Mozilla Readability, with ordered fallbacks and full
  diagnostics. It never returns an empty chapter without saying why.
- **Sources as plugins:** declarative definitions, a QuickJS sandbox for custom parser hooks,
  repositories, enable/disable, update, a built-in test runner and an extraction log per source.
- **Source discovery:** paste any URL. Folio analyses the page, suggests rules, previews them
  live and saves the result as a custom source.
- **Reader:** themes (light, sepia, dark, black), fonts, size, spacing, margins, width,
  full-screen and distraction-free modes, table of contents, bookmarks, exact position restore,
  automatic progress and completion tracking, next-chapter prefetch, keyboard shortcuts.
- **Library:** categories, reading status, sort, filter and search, history,
  cross-source duplicate detection ("also available from").
- **Offline:** persistent download queue, compressed local storage, storage manager.
- **Updates:** scheduled and manual checks, conditional HTTP requests, notifications, optional
  auto-download, per-novel and per-source switches.
- **Export and backup:** EPUB 3, TXT, HTML and metadata JSON; gzip backup and merge-restore.
- **Responsible by design:** SSRF protection, robots.txt, rate limits, timeouts and size caps.
  Folio never bypasses logins, paywalls, CAPTCHAs or anti-bot systems.

## Quick start

Requires Node.js 22.13 or newer. There are no native build steps (SQLite is Node's built-in
`node:sqlite`).

```bash
git clone https://github.com/goldenforex/folio.git && cd folio
```

```bash
npm install
```

```bash
npm run build:web
```

```bash
npm run serve:dev
```

Open http://127.0.0.1:4300/. `serve:dev` also starts the **local test site** on
http://127.0.0.1:4100/, allows that address in the network settings and installs its three
bundled sources, so you can try everything straight away.

### Desktop shortcut

On Windows, run this once from the Folio folder:

```powershell
powershell -ExecutionPolicy Bypass -File desktop\create-shortcut.ps1
```

It installs dependencies and builds the interface if needed, then puts a **Folio** shortcut on
your desktop and in the Start menu. The shortcut starts Node.js directly (a signed program, so
Smart App Control allows it), runs the server in a minimised window and opens Folio in an
Edge or Chrome app window. Close the minimised window to stop Folio. On macOS or Linux, run
`bash desktop/create-shortcut.sh`.

| Command | What it does |
| --- | --- |
| `npm run dev` | API server (with the test site) plus the Vite dev server with hot reload on :5173 |
| `npm run serve` | Production server on :4300 serving the built UI (no test site) |
| `npm run serve:dev` | Same, plus the test site and its sources |
| `npm run testsite` | Only the test site |
| `npm test` | All automated tests (engine, plugins, core, API) |
| `npm run test:sqljs` | Core and API tests on the WebAssembly database used by the iOS app |
| `npm run test:ios-browser` | The iOS build end to end in an iPhone-sized browser |
| `npm run ios:build` / `npm run ios:open` | Build the iOS app bundle / open it in Xcode (Mac only) |
| `npm run typecheck` | TypeScript checks for every package |

Server settings come from environment variables: `FOLIO_PORT` (4300), `FOLIO_HOST`
(127.0.0.1), `FOLIO_DATA_DIR` (`./data`), `FOLIO_ALLOWED_HOSTS` (extra Host names, for example
for LAN access), `FOLIO_DEV=1` and `FOLIO_TESTSITE_PORT` (4100).

## iPhone and iPad

The iOS app runs the whole of Folio on the device: engine, sources, database, downloads and
updates, with offline reading. Build it on a Mac with Xcode:

```bash
npm install && npm run ios:build && npm run ios:open
```

No Mac? GitHub builds and uploads it to the App Store for you: see
[docs/PUBLISHING.md](docs/PUBLISHING.md). See [docs/IOS.md](docs/IOS.md) for signing, running on your phone, trying it with the test site
and App Store notes.

## Technology

| Layer | Choice | Why |
| --- | --- | --- |
| Language | TypeScript everywhere | One language for the engine, plugins, server and UI |
| HTML parsing | jsdom (parse5) | WHATWG-compliant repair of malformed HTML, CSS and XPath on one DOM, no script execution |
| Fallback extraction | @mozilla/readability | Proven article detection |
| Plugin sandbox | QuickJS compiled to WebAssembly | A real isolation boundary, unlike `node:vm` |
| Database | SQLite via `node:sqlite` | Local-first, transactional, no native compile |
| Networking | undici with a pinned DNS lookup | SSRF-safe connections, proxy support |
| Server | Fastify | Fast, small, typed |
| UI | React 19, React Router, TanStack Query, Vite | Mobile-first interface shared by the browser and the iOS app |
| iOS | Capacitor 8, sql.js (SQLite in WebAssembly), native HTTP and file storage | The full core runs on the device |

## Layout

```
folio/
  packages/
    engine/     @folio/engine    universal extraction engine (pure: no I/O, no DB, no UI)
    plugins/    @folio/plugins   plugin SDK: interfaces, definition schema, QuickJS sandbox
    core/       @folio/core      database, safe fetcher and every application service
    server/     @folio/server    HTTP API, Server-Sent Events, static UI hosting
    web/        @folio/web       React frontend (browser build and iOS build)
    mobile/     @folio/mobile    iOS platform layer and Xcode project (Capacitor)
    testsite/   @folio/testsite  authorised local website with three different layouts
  sources/      bundled source repository (index.json + definitions + template)
  docs/         ARCHITECTURE.md, PLUGIN_GUIDE.md
  scripts/      dev runner
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, their interfaces and the data flow.
- [docs/IOS.md](docs/IOS.md): building and running the iPhone/iPad app.
- [docs/PLUGIN_GUIDE.md](docs/PLUGIN_GUIDE.md): writing sources, the selector language,
  sandboxed scripts, repositories and testing.
- [sources/template.yaml](sources/template.yaml): an annotated source template to copy.

## Responsible use

Use Folio with public content and with sites you are allowed to read. Exports and downloads are
for content you may keep or reproduce. The fetcher identifies itself, respects robots.txt by
default, spaces requests per site and backs off on HTTP 429 and 503. Access-control responses
(401 and 403), locked chapters and CAPTCHA or anti-bot pages are reported as errors, never worked
around.
