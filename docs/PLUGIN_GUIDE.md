# Writing Folio sources

A source is a JSON or YAML document (`schema: folio-source/1`). Start from
[`sources/template.yaml`](../sources/template.yaml), or let Discover > Add website generate one
for you. The three bundled test-site sources show each style:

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
| `script` | no | Sandboxed parser hooks (max 256 KB) |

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

Hooks: `parseSearch(url)` / `parseListing(url)` → `[{ url, title, cover?, author? }]`,
`parseNovel(url)` → partial metadata merged over the automatic result,
`parseChapterList(url, novelUrl)` → `[{ url, title, number?, date? }]`, `parseChapter(url)` →
HTML, `chapterListUrl(novelUrl)` → URL.

Helpers: `select(css, within?)`, `selectOne`, `xpath`, `value(rule, within?)`, `values`,
`textOf`, `htmlOf`, `outerHtmlOf`, `attr(el, name)`, `resolve(href)`, `jsonLd()`,
`embedded(locator, path?)`, `pageHtml()`, `chapterNumber(title, url)`, `parseDate(text)`,
`log(...)`. Elements are plain objects `{ id, tag, text, attrs }`.

Limits: 32 MB of memory and 2 s per call. There is no network, file system, timers or host
object access. Exceptions and timeouts are reported as `SCRIPT_ERROR` / `SCRIPT_TIMEOUT` in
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
