# Folio

A self-hosted light novel reader in the spirit of Tachimanga and Tachiyomi. Run it on your PC
(or in Docker on a home server) and read in any browser: on the computer itself, or on your
phone, where you can add it to the home screen like an app.

It is built around a **universal text extraction engine** and a **plugin system for sources**.
You add a website by installing or writing a source definition (JSON or YAML, optionally with a
sandboxed script). You never change the application's code to do it. Many sites run on a
handful of common themes, so most sources are a few lines that extend a ready-made template.

- **Extraction engine:** CSS, XPath, JSON-LD, embedded JSON (`__NEXT_DATA__`, JS variables),
  meta tags, regex, DOM heuristics and Mozilla Readability, with ordered fallbacks and full
  diagnostics. It never returns an empty chapter without saying why.
- **Sources as plugins:** declarative definitions, site-theme templates (Madara/WordPress,
  NovelFull, NovelMTL, NovelPub, FreeWebNovel, MangaStream, WordPress categories, Blogger),
  a QuickJS sandbox for custom parsers and crawler-style hooks, repositories, a test runner,
  an extraction log, and an editor in the browser.
- **Source discovery:** paste any URL. Folio analyses the page, suggests rules, previews them
  live and saves the result as a custom source.
- **Reader:** scroll or page-turn mode (tap, swipe or keys), read-aloud with voice, speed and
  automatic next chapter, themes (light, sepia, dark, black), fonts, size, spacing, margins,
  width, full-screen and distraction-free modes, table of contents, bookmarks, exact position
  restore, progress tracking, next-chapter prefetch.
- **Library:** categories, reading status, sort, filter and search, history, chapters grouped
  by volume, cross-source duplicate detection ("also available from").
- **Offline:** persistent download queue, compressed local storage, storage manager.
- **Updates:** scheduled and manual checks, conditional HTTP requests, notifications, optional
  auto-download, per-novel and per-source switches.
- **Export and backup:** EPUB 3, TXT, HTML and metadata JSON; with
  [Calibre](https://calibre-ebook.com) installed also AZW3, MOBI, PDF, DOCX, FB2 and RTF.
  Gzip backup and merge-restore.
- **Your accounts and "verify you are human" checks:** sign in to sites with your own account,
  or in a real browser window where you also pass Cloudflare/CAPTCHA checks yourself; Folio
  keeps the session per source. Optionally load a site's pages through Chrome or Edge.
- **Private by default:** one owner password, HttpOnly session cookies, login throttling.
  Without a password Folio only answers on the computer it runs on.
- **Responsible by design:** SSRF protection, robots.txt, rate limits, timeouts and size caps.
  Folio never gets around paywalls or logins, and never solves CAPTCHAs or checks for you.

## Run it on a Windows PC

Requires [Node.js](https://nodejs.org/) 22.13 or newer and Git. In PowerShell:

```powershell
git clone https://github.com/goldenforex/folio.git; cd folio
```

```powershell
powershell -ExecutionPolicy Bypass -File desktop\create-shortcut.ps1
```

The script installs and builds Folio, asks you to choose a password (needed for your phone),
and puts a **Folio** shortcut on the desktop and in the Start menu. Double-click it: the server
starts in a minimised window and Folio opens in an app window. Close the minimised window to
stop Folio. Run the script again after `git pull` to rebuild.

| Option | Effect |
| --- | --- |
| `-Startup` | Also start Folio (without a window) when you sign in, so your phone can always reach it |
| `-LocalOnly` | Only this PC can open Folio; no password needed |
| `-NoStartMenu` | Skip the Start menu shortcut |

On macOS or Linux, run `bash desktop/create-shortcut.sh`.

### As a desktop app (Folio.exe)

```powershell
npm install; npm run desktop:package
```

This downloads Electron the first time and builds `release\Folio-win32-x64\`. Double-click `Folio.exe` in it (or pin it to the taskbar):
it starts the Folio server in the background, opens Folio in its own window, and stops the server
when you close the window. No separate Node.js install is needed to run it, and the folder can be
copied to another Windows PC. The library is kept in `%APPDATA%\Folio\data`, the server log in
`%APPDATA%\Folio\logs\server.log`. The app only answers on this computer; set `FOLIO_HOST=0.0.0.0`
(and a password) before starting it to reach it from your phone. If a Folio server is already
running on port 4300, the app opens that one instead of starting its own. Run the package command
again after `git pull` to rebuild (close Folio first).

`npm run desktop` runs the same app straight from the source folder (using the repo's `data/`).

### On your phone

With Folio running and the phone on the same Wi-Fi, open the address the script printed (for
example `http://192.168.1.20:4300/`) and sign in. In Safari tap **Share › Add to Home Screen**;
on Android use **Install app** in Chrome's menu. The first time, Windows asks whether Node.js
may use the network: allow it on **private** networks. Settings › Security shows the addresses,
lets you change the password and signs out other devices.

Away from home, use a private network such as [Tailscale](https://tailscale.com/) (install it
on the PC and the phone, then open `http://<pc-name>:4300/`) rather than opening a port on your
router.

## Run it with Docker

```bash
echo "FOLIO_PASSWORD=choose-a-long-password" > .env
```

```bash
docker compose up -d --build
```

Open `http://<server>:4300/` and sign in. Data lives in the `folio-data` volume. Add Calibre
for the extra export formats with `docker compose build --build-arg WITH_CALIBRE=1`, and
Chromium for loading pages through a browser with `--build-arg WITH_BROWSER=1` (background
mode only: a container has no screen for the sign-in window, so paste cookies instead). If you put
Folio behind a reverse proxy with HTTPS, forward the `Host` header unchanged.

## Development

```bash
npm install
```

```bash
npm run dev
```

`npm run dev` starts the API, the Vite dev server with hot reload on :5173 and the **local test
site** on :4100, allows that address in the network settings and installs its three bundled
sources, so everything can be tried straight away.

| Command | What it does |
| --- | --- |
| `npm run dev` | API server (with the test site) plus Vite with hot reload on :5173 |
| `npm start` | Build the interface and serve it on :4300 |
| `npm run serve` | Serve the built interface on :4300 (this computer only) |
| `npm run serve:lan` | Same, reachable from other devices (set a password first) |
| `npm run serve:dev` | Serve with the test site and its sources |
| `npm run password` | Set or change the owner password |
| `npm test` | All automated tests (engine, plugins, core, API, auth) |
| `npm run typecheck` | TypeScript checks for every package |

Environment variables: `FOLIO_PORT` (4300), `FOLIO_HOST` (127.0.0.1; `0.0.0.0` for other
devices), `FOLIO_DATA_DIR` (`./data`), `FOLIO_PASSWORD` (sets the password at start-up),
`FOLIO_ALLOWED_HOSTS` (extra Host names), `FOLIO_EBOOK_CONVERT` (path to Calibre's
`ebook-convert`), `FOLIO_BROWSER` (path to Chrome, Edge or Chromium), `FOLIO_HTTPS_PROXY`, `FOLIO_DEV=1` and `FOLIO_TESTSITE_PORT` (4100).

## Adding sources

Open **Extensions › Add source**, pick the theme the site uses under "Start from a site
template", fill in its name and address, then **Validate** and **Install**. Run the test on
the source's page, and adjust the definition on its **Definition** tab if something is missing.
For any other site, use **Create from a website** or write a definition by hand: see
[docs/PLUGIN_GUIDE.md](docs/PLUGIN_GUIDE.md).

If a site needs your account or shows a "verify you are human" check, open the source's
**Sign-in & access** tab: sign in with your username and password, open a browser window on
the PC to sign in or pass the check yourself, or paste cookies from your browser. For sites
behind Cloudflare, also set "Load pages through a real browser" there.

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
| UI | React 19, React Router, TanStack Query, Vite | Mobile-first installable web app |

## Layout

```
folio/
  packages/
    engine/     @folio/engine    universal extraction engine (pure: no I/O, no DB, no UI)
    plugins/    @folio/plugins   plugin SDK: definition schema, site templates, QuickJS sandbox
    core/       @folio/core      database, safe fetcher and every application service
    server/     @folio/server    HTTP API, login, Server-Sent Events, static UI hosting
    web/        @folio/web       React web app
    testsite/   @folio/testsite  authorised local website with three different layouts
  sources/      bundled source repository (index.json + definitions + template)
  desktop/      Windows / macOS / Linux launcher scripts
  docs/         ARCHITECTURE.md, PLUGIN_GUIDE.md
  Dockerfile, compose.yml
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, their interfaces and the data flow.
- [docs/PLUGIN_GUIDE.md](docs/PLUGIN_GUIDE.md): writing sources, templates, the selector
  language, sandboxed scripts, repositories and testing.
- [sources/template.yaml](sources/template.yaml): an annotated source template to copy.
- [NOTICE](NOTICE): third-party work Folio builds on.

## Responsible use

Use Folio with public content and with sites you are allowed to read. Exports and downloads are
for content you may keep or reproduce. The fetcher identifies itself, respects robots.txt by
default, spaces requests per site and backs off on HTTP 429 and 503. Folio only uses access
your own account has: it signs in with your credentials or the session you created, and
"verify you are human" checks are passed by you, never solved automatically. The controlled
browser runs as itself (no disguise) and cannot reach your local network.
