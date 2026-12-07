# Writing Folio sources

A source is a JSON or YAML document (`schema: folio-source/1`). There are three ways to start:

1. **Site template** (quickest): many novel sites run on a common WordPress or CMS theme.
   Extensions > Add source > "Start from a site template" writes a definition that `extends`
   it; you only fill in the name and address. See [Site templates](#site-templates).
2. **From a website:** Discover > Add website analyses a page and generates rules.
3. **By hand:** copy [`sources/template.yaml`](../sources/template.yaml).

Installed sources can be edited on their **Definition** tab (Ctrl+S saves), then checked with
**Run test**. The three bundled test-site sources show each style:

| File | Shows |
| --- | --- |
| `testsite-classic.json` | CSS rules, lazy images, descending TOC, locked-chapter handling |
| `testsite-modern.yaml` | JSON search API (`json:$body`), JSON-LD metadata, paginated TOC, chapter text from `__NEXT_DATA__`, XPath |
| `testsite-archive.yaml` | POST search, a separate TOC page read by a sandboxed script, two-page chapters merged automatically |

## Top-level fields

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | 3–64 chars, `[a-z0-9._-]`, unique |
| `name`, `baseUrl`, `lang`, `version` | yes | `version` is semver; updates must not go down |
| `description`, `icon`, `nsfw` | no | Display only |
| `hosts` | no | Extra hostnames the source may fetch (CDN, API). Requests to anything else are refused. |
| `headers` | no | Added to every request (`Host`, `Content-Length` and hop-by-hop headers are refused) |
| `rateLimit` | no | `{ requests, perSeconds }`. The global default is 1 request per second per host. |
| `settings` | no | `[{ key, label, type: string\|number\|boolean\|select, default, options }]`, usable as `{setting.key}` |
| `search`, `popular`, `latest`, `genres` | no | Listing definitions (see below). `genres` also needs `options: [{ name, value }]`. |
| `novel`, `chapterList`, `chapter` | no | Extraction rules. Anything you leave out is detected automatically. |
| `script` | no | Sandboxed parse and crawler hooks (max 256 KB) |
| `extends` | no | Name of a [site template](#site-templates) to build on |
| `params` | no | Values for the template's (or your own script's) settings, readable in scripts as `params` |
| `listings` | no | `[popular, latest]`: listings provided by a script's `listing()` hook |
| `login` | no | How to sign in with the user's own account (see [Signing in](#signing-in)) |
| `browser` | no | `true`: load this site's pages through a real browser by default (JavaScript-rendered sites) |

## Listings (search, popular, latest, genres)

```yaml
search:
  url: "{baseUrl}/search?q={query}&page={page}"   # or POST with body:
  method: GET
  body: "keyword={query}"
  list: .result          # item selector (omit to auto-detect result cards)
  link: a@href           # novel URL in the item
  title: h3
  cover: img@src
  author: .author
  description: .summary
  latestChapter: .latest a
  next: a.next@href      # next-page link (auto-detected when omitted)
  hasMore: json:$body::hasMore   # for JSON APIs
```

Template variables: `{baseUrl} {query} {page} {pageIndex} {genre} {novelUrl} {novelPath}
{novelSlug} {setting.KEY}`. Values are URL-encoded. `zeroBasedPages: true` makes `{page}`
start at 0.

## Site templates

```yaml
schema: folio-source/1
id: com.example.novels
name: Example Novels
baseUrl: https://novels.example.com
lang: en
version: 1.0.0
extends: madara
params:
  listPath: series          # this site uses /series/<slug>/ instead of /novel/<slug>/
```

| Template | For sites that… | Params (defaults) |
| --- | --- | --- |
| `madara` (alias `wordpress`) | run the WordPress Madara theme: `li.wp-manga-chapter`, `/ajax/chapters/` | `listPath: novel`, `chapterListSelector: "li.wp-manga-chapter a"`, `bodyFromParagraphs: false` |
| `novelfull` | use the NovelFull / ReadNovelFull layout: `#list-page`, `/ajax/chapter-archive` | `chapterListOnNovelPage: false` |
| `novelmtl` | use a POST search form and a paginated `ul.chapter-list` | — |
| `novelpub` | use the NovelPub / LightNovelPub layout: token search, `/chapters/page-N` | — |
| `freewebnovel` | use the FreeWebNovel layout: POST search, `#idData` chapter list | — |
| `mangastream` | run a MangaStream-family theme: `.eplister` chapter lists | — |
| `wpcategory` | are WordPress blogs where a novel is a category and each chapter a post (read through the WP REST API) | `apiRoot`, `novelUrlPattern`, `postsPerPage: 100`, `landingLinkSelector` |
| `blogger` | are Blogger blogs where a novel is a label (read through the JSON feed) | `pageSize: 500`, `nonNovelLabels` |
| `wptoc` | are self-published serials on WordPress: a "Table of Contents" page linking to chapter posts | `minChapters: 3` |

Each template is a website crawler (`packages/plugins/src/crawlers/<id>.ts`): its selectors,
chapter-list strategy, pagination, next/previous navigation, URL rules, cleaning and a layout
fingerprint. Folio picks one automatically when you paste a link (see
[Automatic crawler selection](#automatic-crawler-selection)), so you only need a definition of your
own to adjust a site that almost fits.

Anything you write next to `extends` wins over the template, field by field: a rule such as
`novel.title` or `chapter.content` replaces the template's rule for that field only, `remove` and `filters` lists are
added to the template's, and functions in your `script` replace the template's functions of the
same name. If a site almost fits, override just the part that differs. If no template fits,
write the definition without `extends`.

## URL rules

Sites often serve one chapter under several addresses (a mobile host, `?style=paged`, AMP pages,
tracking parameters, with or without a trailing slash). `urls` normalises every novel and chapter
URL, so the library has no duplicates and a chapter list mixing formats is de-duplicated:

```yaml
urls:
  aliases: [m.novels.example.com, old-novels.example.com]   # rewritten to baseUrl's host
  stripParams: [style, ref]        # dropped; utm_*, fbclid and gclid are always dropped
  rewrite: [["/amp/?$", "/"]]      # [regex, replacement], applied in order
  trailingSlash: add               # keep (default) | add | remove
```

Aliases also count as the source's own hosts when a pasted link is matched to a source.

## Automatic crawler selection

When you paste a link, Folio chooses who reads it, in this order:

1. **An installed source** whose `baseUrl` (or `hosts`, or `urls.aliases`) matches the link.
2. **A crawler you mapped the host to** in Settings (`crawlers.domains`, e.g.
   `{"novels.example.com": "madara"}`; `*.example.com` covers subdomains), or through
   `PUT /api/crawlers/domains`.
3. **A crawler whose layout fingerprint matches** the page (turn off with
   `crawlers.autoDetect: false`). Each crawler scores the page by markers only its layout uses;
   the best score above the crawler's threshold wins.
4. **The universal engine** (the built-in "Any website" source).

For 2 and 3 Folio installs an ordinary source for the site, `detected.<host>`, that `extends` the
crawler: you can open, edit, test, sign in to or remove it like any other. If that crawler cannot
read the site at all (no details, or no chapters), the source is removed again and the universal
engine is used. The choice and its evidence are written to the source's log (`SELECT_*`,
`FALLBACK`). `POST /api/crawlers/detect {"url": …}` shows what would be chosen without installing
anything.

When a source's own selector stops matching but the universal engine still finds the content, the
result is used and the log records `STRUCTURE_CHANGED` with the field, the rule that missed and the
strategy that filled in: the site has probably changed its layout and the rule needs updating.

### Adding a website crawler

1. Create `packages/plugins/src/crawlers/<id>.ts` exporting a `WebsiteCrawler`: `domains` (hosts
   known to use it, may be empty), a `fingerprint` (selectors, markup and URL patterns with
   weights, a `threshold`), `params`, and a `definition` with `novel`, `chapterList`, `chapter`
   (`content`, `title`, `remove`, `filters`, `next`, `prev`), `urls`, and a sandboxed `script` only
   for what rules cannot express (AJAX lists, form searches). A script hook that returns `null`
   hands that page back to the rules.
2. Add it to `BUILTIN_CRAWLERS` in `crawlers/index.ts`.
3. Add HTML fixtures under `packages/plugins/test/fixtures/crawlers/<id>/` (novel page, chapter
   list, chapter, and a redesigned chapter) and a test like the existing ones in
   `packages/plugins/test/crawlers/`: metadata, chapter order, pagination, duplicates, content
   cleaning, navigation, the fallback on a redesign, and that the registry recognises the pages as
   this crawler and no other (`registry.test.ts` checks every fixture against every crawler).
   Tests never use live websites.

## Signing in

Sites that need an account work with the user's own sign-in. Every source has a
**Sign-in & access** tab with three ways in, whatever the definition says:

- **Sign in with your account** (when the definition has `login` or a `login()` hook).
- **Browser window:** Folio opens Chrome/Edge on the computer it runs on; the user signs in or
  passes a "verify you are human" check there, and Folio keeps the session's cookies.
- **Paste cookies** exported from the user's browser (a Cookie header, cookies.txt or JSON).

A sign-in form, declared:

```yaml
login:
  url: "{baseUrl}/wp-login.php"     # fetched first: collects cookies and the form's hidden fields
  form: "#loginform"                # the <form>; its action and hidden inputs are used
  usernameField: log                # default "username"
  passwordField: pwd                # default "password"
  fields: { rememberme: forever }   # extra fields
  successCookie: "^wordpress_logged_in_"   # signed in when such a cookie exists afterwards
  failureText: "password you entered"      # or: wrong credentials when the reply says this
```

Without `form`, the credentials are POSTed to `action` (default: `url`). `successText` checks
the reply instead of a cookie. The WordPress templates (`madara`, `mangastream`, `wpcategory`)
already include WordPress's standard form. For anything else write a hook:

```js
async function login(username, password) {
  const r = await fetchJson(baseUrl + '/api/login', { json: { email: username, password: password }, noStore: true });
  return r.ok === true;   // false = wrong credentials
}
```

Cookies the site sets are kept per source and sent only to the hosts that set them. If the
user ticked "remember", Folio signs in again by itself when a page answers 401/403. Cookies and
passwords are stored on the computer running Folio and never included in backups.

**"Verify you are human" checks** (Cloudflare, DDoS-Guard, CAPTCHAs) are recognised and
reported as `CHALLENGE`, with a button to the Sign-in & access tab. Folio never solves them
automatically: the user passes the check in the browser window (or their own browser and pastes
the cookies). Such cookies are usually tied to the browser and network they were made on, so
for these sites choose **Load pages through a real browser** on the same tab: the pages are then
loaded by the same browser profile the user passed the check in.

## Selector language

Every rule is an expression string, an object, or a list of either. A list means "try these in
order".

| Expression | Meaning |
| --- | --- |
| `div.title` / `css:div.title` | CSS selector, text content |
| `a.cover@href`, `img@src`, `.x@html`, `.x@ownText` | Attribute, inner HTML, or the element's own text. `@src` understands lazy-loading attributes. |
| `xpath://h1/text()` | XPath 1.0 (relative paths like `.//span` work inside list items) |
| `meta:og:title` | `<meta property/name>` content |
| `jsonld:Book.author.name` | First JSON-LD node of that `@type` (`*` = any), then a path |
| `json:script#__NEXT_DATA__::props.pageProps.novel.title` | JSON inside an element |
| `json:var(window.__DATA__)::chapters[*].title` | JSON assigned to a JS variable |
| `json:$body::results` | The whole response is JSON (APIs) |
| `$.title` | Path relative to the current JSON list item |
| `regex:/"bookId":(\d+)/` | Regex over the raw HTML (group 1) |
| `const:value` | A literal |

JSON paths support `a.b`, `a[0]`, `a[*]`, `*` and deep search `**.key`.

Object form:

```yaml
author: { select: "xpath://p[starts-with(., 'Author')]", regex: "Author:\\s*(.+)" }
genres: { select: .genres a, all: true }
tags:   { select: .tags, split: "," }
title:  { select: h1, replace: [["\\s*\\(novel\\)$", ""]], default: Untitled }
```

A leading "Author:"-style label matching the field is stripped automatically.

## Rules

```yaml
novel:
  title, author, cover, description, altTitles, genres, tags, status
  statusMap: { "en cours": ongoing, "terminé": completed }   # ongoing|completed|hiatus|cancelled

chapterList:
  request: { url: "{novelUrl}/chapters" }   # when the list is on another URL
  list: ul.chapters li
  url: a@href
  title: a
  number: .num          # optional; otherwise parsed from the title/URL
  date: time@datetime
  order: auto           # auto | asc | desc (order as listed on the page)
  pagination: { next: a.next@href, maxPages: 100 }   # auto-detected when omitted

chapter:
  content: [.chapter-content, article]
  title: h1
  remove: [.ads, .translator-note]
  filters: ["^Translator:", "Read more at"]   # paragraph regexes to drop
  next: a.next@href
  prev: a.prev@href
  pagination: { next: a.next-page@href }     # chapters split over pages
  minLength: 80
  images: true
  parserPosition: last  # where script parseChapter runs in the fallback chain
```

## Sandboxed scripts

```yaml
script: |
  function chapterListUrl(novelUrl) { return novelUrl + 'index.html'; }
  function parseChapterList(url, novelUrl) {
    return select('dl.chapterlist dd a').map(function (a) {
      return { url: a.attrs.href, title: a.text };
    });
  }
  function parseChapter(url) {
    return select('.part').map(htmlOf).join('');   // HTML string; it is still cleaned by the engine
  }
```

**Parse hooks** work on a page Folio already fetched (the current document is the default for
`select` and friends): `parseSearch(url)` / `parseListing(url)` →
`[{ url, title, cover?, author? }]`, `parseNovel(url)` → partial metadata merged over the
automatic result, `parseChapterList(url, novelUrl)` → `[{ url, title, number?, volume?, date? }]`,
`parseChapter(url)` → HTML, `chapterListUrl(novelUrl)` → URL.

**Crawler hooks** are `async` and may fetch more pages, for sites where one page is not enough
(an AJAX chapter list, a JSON API, a paginated table of contents):

```js
async function search(query, page) {
  const doc = await fetchDoc(baseUrl + '/?s=' + encodeURIComponent(query) + '&paged=' + page);
  const items = select('.c-tabs-item__content', doc).map(function (el) {
    const a = selectOne('.post-title a', el);
    return { url: a.attrs.href, title: a.text, cover: value('img@data-src|img@src', el) };
  });
  return { items: items, hasNext: items.length >= 10 };
}
async function getChapterList(novelUrl) {
  const res = await fetchText(novelUrl.replace(/\/?$/, '/') + 'ajax/chapters/', { method: 'POST' });
  const doc = parse(res.text, res.url);
  return select('li.wp-manga-chapter a', doc).map(function (a) { return { url: a.attrs.href, title: a.text }; }).reverse();
}
```

| Hook | Returns |
| --- | --- |
| `search(query, page)`, `genre(genre, page)` | `[items]` or `{ items, hasNext }` |
| `listing(kind, page)` | same; list the kinds in `listings: [popular, latest]` |
| `getNovel(url)` | partial metadata (the novel page is the default document) |
| `getChapterList(novelUrl)` | `[{ url, title, number?, volume?, date? }]` |
| `getChapter(url)` | chapter HTML (the chapter page is the default document) |

Network helpers, only inside crawler hooks: `fetchText(url, opts?)` →
`{ url, status, headers, text }`, `fetchJson(url, opts?)`, `fetchDoc(url, opts?)` → a document
for `select(…, doc)`. `opts`: `method`, `body`, `form` (object, sent url-encoded), `json`,
`headers`, `fresh` (skip the cache). Requests go through Folio's fetcher, so they follow the
source's `hosts` allowlist, robots.txt, the rate limit and the cache, and a 401/403, CAPTCHA
or "verify you are human" page fails the hook with a clear error (and a way for the user to
sign in or pass the check themselves) rather than being worked around.
`parse(html, url)` turns a string into a document; `form(obj)` url-encodes an object. Globals:
`baseUrl` (without a trailing slash) and `params`.

Helpers: `select(css, within?)`, `selectOne`, `xpath`, `value(rule, within?)`, `values`,
`textOf`, `htmlOf`, `outerHtmlOf`, `attr(el, name)`, `resolve(href)`, `jsonLd()`,
`embedded(locator, path?)`, `pageHtml()`, `chapterNumber(title, url)`, `parseDate(text)`,
`log(...)`. Elements are plain objects `{ id, tag, text, attrs }`. Every helper that reads a
document takes the document (from `fetchDoc` or `parse`) as an optional last argument.

Limits: 48 MB of memory and 2 s of CPU per execution slice (time spent waiting for the network
does not count). There is no direct network, file system, timers or host object access. Exceptions and timeouts are reported as `SCRIPT_ERROR` / `SCRIPT_TIMEOUT` in
the source's extraction log, and other sources are not affected.

## Repositories

A repository is a JSON index that Folio fetches over http(s):

```json
{ "name": "My sources", "sources": [
  { "id": "my.site", "name": "My Site", "lang": "en", "version": "1.2.0", "file": "my-site.yaml", "description": "…" }
] }
```

`file` is resolved relative to the index URL. Add the index in Extensions > Repositories. Newer
versions show up as updates.

## Testing a source

- Extensions > the source > **Run test**: a listing or search, then novel details, then the
  chapter list, then the first chapter, with timings and diagnostics for each step.
- **Extraction log**: every failed call with the strategies that were tried.
- In code: see `packages/core/test/sources.test.ts`, which runs the bundled sources against the
  test site (`startTestSite(0)` gives you an isolated instance on a random port).
