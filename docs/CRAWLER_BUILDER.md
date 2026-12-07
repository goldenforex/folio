# Crawler builder, repair and maintenance

Folio can build a website-specific crawler for a site it does not know, test it, repair it when
the site changes, and suggest improvements backed by evidence. AI assistance is optional: the
builder works without it, and nothing it produces is installed without your approval.

Open it from **Extensions › Crawler lab** (route `/crawlers`).

## How a build works

```
URL ─▶ existing crawler? ─▶ discover ─▶ candidates ─▶ test lab ─▶ repair rounds ─▶ report ─▶ approve ─▶ installed as a version
```

1. **Existing crawlers.** An installed source that claims the site, or a built-in crawler whose
   layout matches, is reported. You can still build a dedicated crawler.
2. **Discovery** (`builder/heuristics.ts`). From a novel page or a chapter link, Folio finds the
   novel page (breadcrumbs, "Table of contents" links, parent paths), reads the chapter list with
   the universal engine (following list pagination) and fetches chapters from the start, middle
   and end. It notes the CMS (WordPress, Blogger, Next.js, JSON-LD) and the built-in crawlers whose
   layout markers matched.
3. **Candidates.**
   - *Heuristic*: rules from the engine's page analysis. Metadata rules are kept only when they
     reproduce what the engine detected; the chapter text container, chapter title and
     next/previous links are selectors that exist on every sampled chapter.
   - *Template*: definitions that `extends` a built-in crawler the site resembles.
   - *AI draft* (when AI is on and the others fall short).
4. **Test lab** (`builder/lab.ts`). Each candidate runs the way Folio uses it: novel details, the
   full chapter list, and chapters from the start, middle and end. Weighted checks cover the title
   (critical), author, description, cover, genres, status, chapter list (critical), count
   (critical), duplicates, same-site links, titles, reading order, list pagination, chapter
   extraction (critical), length, boilerplate, whether the crawler's own rules matched, chapter
   titles and next/previous navigation. A crawler is **validated** only when no critical check
   fails, enough chapters were read and the score reaches the threshold (Settings › AI & testing,
   default 85%). Locked or members-only chapters are skipped and a neighbour is read instead.
   Boilerplate means lines at the start or end of every chapter; repeated lines inside the text
   are story and are never filtered.
5. **Repair rounds.** For each failed check, explained corrections are tried (filter boilerplate,
   a better content container, another chapter-link group, automatic detection, chapter order,
   title rules, navigation), building on the best candidate until it validates and while a round
   still improves the score. With AI on, the model gets the failed checks and fixes them.
6. **Report.** Discovery, every candidate and its score, the lab results, the generated
   definition and the AI usage. **Approve** installs it as a new source with version history;
   a crawler that did not validate is installed only if you explicitly accept that.

Pages fetched during a build are kept as a compressed snapshot, so candidates are re-tested
without fetching the site again, and later repairs can run regression tests against them.

## Versions and rollback

Every install by the builder, a repair, an improvement, a rollback or an import is a version
(`crawler_versions`) with its definition, explanation, test report and page snapshot. The first
change to a source records what was installed before as a **baseline**. Version numbers only go
up: a rollback installs the old definition under a new number, so the history is never lost.

## Self-repair

**Health › Repair** (or `POST /api/crawlers/:id/repair`):

1. The installed version is tested first, revalidating cached pages. If it passes, nothing changes.
2. Today's pages are compared with the pages of the last validated version: the report lists
   selectors that matched the same page then and match nothing now.
3. Corrections are generated (heuristic, then AI) and tested on today's pages, in rounds.
4. **Regression:** the best correction is also run on the stored pages of the last validated
   version. If those pages did not change but the correction fails on them, it is rejected.
5. A validated correction that scores at least as well as the installed version becomes a
   **proposal**. Applying it installs a new version. With **auto-repair** on, validated repairs are
   applied automatically; unvalidated ones never are.

## Health

`GET /api/crawlers/health` (the Health tab) reports per crawler, from the extraction log:
success and failure rates, chapter-list discovery rate, metadata accuracy (calls without
fallbacks), empty-chapter rate, response errors by code, average time and requests per operation,
the last success and failure, the last validation, and the last detected layout change
(`STRUCTURE_CHANGED`).

## Improvements

**Health › ✨** (`POST /api/crawlers/:id/improve`) looks for evidence and turns each finding into a
proposal tested against the installed version:

| Evidence | Proposal |
| --- | --- |
| A rule fell back to the universal engine 3+ times (`STRUCTURE_CHANGED`) | Use the strategy that worked, or drop the broken rule |
| Chapter lists out of reading order 2+ times (`ORDER_SUSPECT`) | Set the chapter order |
| Chapters take 2+ requests although none spans several pages | Stop following in-chapter pagination |
| The same lines start or end most stored chapters | Filter them |
| The crawler has problems and the site now matches a built-in crawler | Build on that crawler |

Without evidence nothing is proposed. A proposal without a measurable benefit (higher score, or
fewer requests at the same score) is recorded as rejected, not offered for installation.

## Sharing

**Share › Export** writes a `folio-crawler/1` package: the definition, its SHA-256, the latest test
results and compatibility information. **Import** verifies the hash, the format, the Folio
version and the built-in crawler it builds on, validates the definition and compiles its script
in the sandbox, and lists what it may do beyond reading its own site (scripts, extra hosts,
sign-in forms, headers, browser mode, fast request rates) and any conflict with an installed
source. It installs only after you approve that review, and the hash is checked again then.
Repository indexes may publish a `sha256` per source; Folio refuses a file that does not match.

## AI providers

Settings › AI & testing. Off by default.

| Provider | For | Notes |
| --- | --- | --- |
| `anthropic` | Claude through the Anthropic API | Official `@anthropic-ai/sdk`; default model `claude-opus-5-5`; effort setting; server-side refusal fallbacks on models that support them; the SDK retries rate limits and server errors |
| `openai-compatible` | OpenAI, and locally hosted models: Ollama (`http://localhost:11434/v1`), LM Studio, a llama.cpp server | Chat-completions protocol; no key needed for most local servers |

Limits: tokens per request, tokens per day, AI calls per build or repair, request timeout. Usage
is counted per day and every call is audited (provider, model, token counts; never prompts, page
content or keys).

The model sees compact outlines of the site's pages (tags, ids, classes, short text samples), the
current definition and the failed checks. Its answer is untrusted: it is parsed defensively, given
the builder's own id and site, stripped of anything that could widen access (`hosts`, `headers`,
`login`, `browser`, `rateLimit`, `settings`), validated, compiled in the sandbox and tested in the
lab. A repair can change only `extends`, `params`, `novel`, `chapterList`, `chapter`, `urls` and
`script`; everything else is kept from the installed definition.

## Security

- Generated and imported scripts run in the QuickJS sandbox: no file system, no processes, no
  Node.js, network only through the safe fetcher and only to the source's own hosts. The sandbox's
  host bridge is locked, so a script cannot replace it.
- Every request (builds, lab, repairs) goes through the fetcher: SSRF policy with DNS pinning,
  robots.txt, per-host rate limits and concurrency, retries with backoff, timeouts, size caps.
- AI endpoints: https anywhere; plain http only to this computer, or to any host when no key would
  be sent. Keys are stored in the `secrets` table, never returned by the API, never in backups.
- Nothing is installed without approval except validated repairs with auto-repair turned on.
- The audit log (`GET /api/audit`, the Audit tab) records builds, AI calls, installs, repairs,
  improvements, rollbacks and imports.
- Folio never bypasses CAPTCHAs, sign-in, paywalls or access controls; locked chapters are skipped.

## API

| Method | Path | |
| --- | --- | --- |
| GET | `/api/ai` | AI status (no key) |
| PUT | `/api/ai/key` | `{ key }` or `{ key: null }` |
| POST | `/api/ai/test` | Connection test |
| GET / POST | `/api/builder/builds` | List / start `{ url, useAi }` (progress as `crawler-build` events) |
| GET | `/api/builder/builds/:id` | Build and report |
| POST | `/api/builder/builds/:id/approve` | `{ acceptUnvalidated? }` |
| POST | `/api/builder/builds/:id/discard` | |
| GET | `/api/crawlers/health`, `/api/crawlers/:id/health` | Health |
| GET | `/api/crawlers/:id/versions` | Version history |
| POST | `/api/crawlers/:id/rollback` | `{ versionId }` |
| POST | `/api/crawlers/:id/repair` | `{ novelUrl?, useAi? }` |
| POST | `/api/crawlers/:id/improve` | `{ novelUrl? }` |
| GET | `/api/crawlers/:id/export` | Package download |
| GET | `/api/proposals` | `?sourceId=` |
| POST | `/api/proposals/:id/apply`, `/reject` | |
| POST | `/api/crawler-imports` | `{ package }` → review |
| POST | `/api/crawler-imports/:id/approve`, `/reject` | |
| GET | `/api/audit` | `?limit=&target=` |

## Limitations

- The builder reads server-rendered HTML. Sites that render chapters with JavaScript need a JSON
  rule, a script, or the source's "load pages through a real browser" mode, which the builder does
  not switch on by itself.
- The lab checks that metadata is present and plausible, not that it is correct; review the
  values in the report (the heuristic generator does cross-check its rules against the engine).
- Search, popular and latest listings are not generated; add them on the source's Definition tab.
- AI answers vary between models; a weak or local model mostly helps less, it cannot do harm
  (everything is validated, sandboxed and tested).
