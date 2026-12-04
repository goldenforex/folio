/**
 * @folio/engine: the universal text extraction engine.
 *
 * Independent of the database, network layer, plugins and UI. Inputs are HTML strings (or a
 * PageLoader callback for multi-page documents) plus optional declarative rules.
 */
import { Page } from './dom';
import { extractNovelMetadata } from './metadata';
import { extractChapterList, orderChapters } from './chapters';
import { extractChapter, extractChapterPage, type ChapterOptions, type PageLoader } from './chapter';
import { extractListing } from './listing';
import { analyzePage } from './analyze';
import { findNextPage } from './pagination';
import { DiagnosticsRecorder } from './diagnostics';
import type { ChapterListRules, ChapterRef, ExtractionResult, ListingRules, NovelRules, NovelSummary } from './types';

export * from './types';
export { Page, selectorFor, textOf } from './dom';
export { ExtractionError, isExtractionError, DiagnosticsRecorder } from './diagnostics';
export { evalString, evalStrings, evalNodes, selectAll, parseExpr, validateRule, JsonScope, RuleError } from './selectors';
export { cleanContent, assessContent, SEMANTIC_CONTENT_SELECTORS } from './content';
export { extractNovelMetadata, parseStatus } from './metadata';
export { extractChapterList, requireChapterList, orderChapters, findChapterGroups } from './chapters';
export { extractChapter, extractChapterPage, detectBlocked, type ChapterOptions, type ContentStrategy, type PageLoader } from './chapter';
export { extractListing, findCardGroups } from './listing';
export { analyzePage, type SiteAnalysis, type SearchSuggestion, type PageType } from './analyze';
export { findNextPage, findNextChapter, findPrevChapter, pageNumberOf } from './pagination';
export { parseChapterNumber, parseDate, chineseToNumber } from './numbers';
export { jsonPath, jsonPathAll, extractJsonLd, findEmbeddedJson } from './structured';
export { normalizeSpace, normalizeTitle, countWords, escapeHtml, splitList } from './text';

/**
 * Follow chapter-list pagination (rule or auto-detected) and merge every page's chapters.
 */
export async function extractChapterListAll(first: Page, load: PageLoader, rules: ChapterListRules = {}): Promise<ExtractionResult<ChapterRef[]>> {
  const res = extractChapterList(first, { rules, pageOrder: true });
  const pag = rules.pagination;
  if (pag?.auto === false && !pag.next) {
    res.data = orderChapters(res.data, rules.order ?? 'auto');
    return res;
  }
  const maxPages = pag?.maxPages ?? 100;
  const visited = new Set([first.url]);
  // Gather in page order first, then order the whole list once.
  const all: ChapterRef[] = [...res.data];
  let current = first;
  let pages = 1;
  while (pages < maxPages) {
    const next = findNextPage(current, 'list', pag?.next);
    if (!next || visited.has(next)) break;
    visited.add(next);
    let p: Page;
    try {
      p = await load(next);
    } catch (e) {
      // keep what was found so far, and say the list may be incomplete
      res.diagnostics.steps.push({ strategy: `page ${pages + 1}`, ok: false, detail: `${next}: ${(e as Error).message}` });
      res.diagnostics.warnings.push(`Chapter list page ${pages + 1} could not be loaded (${(e as Error).message}); the chapter list may be incomplete.`);
      res.diagnostics.paginationFailed = true;
      break;
    }
    const part = extractChapterList(p, { rules, pageOrder: true });
    res.diagnostics.steps.push({ strategy: `page ${pages + 1}`, ok: part.data.length > 0, detail: `${next}: ${part.data.length} chapters` });
    if (current !== first) current.dispose();
    current = p;
    if (!part.data.length) break;
    const known = new Set(all.map((c) => c.url));
    const fresh = part.data.filter((c) => !known.has(c.url));
    if (!fresh.length) break;
    all.push(...fresh);
    pages++;
  }
  if (current !== first) current.dispose();
  res.data = orderChapters(all, rules.order ?? 'auto');
  return res;
}

/** Facade bundling the engine operations behind one object (what plugins receive). */
export class ExtractionEngine {
  parse(html: string, url: string): Page {
    return new Page(html, url);
  }
  novel(page: Page, rules?: NovelRules) {
    return extractNovelMetadata(page, { rules });
  }
  chapterList(page: Page, rules?: ChapterListRules) {
    return extractChapterList(page, { rules });
  }
  chapterListAll(page: Page, load: PageLoader, rules?: ChapterListRules) {
    return extractChapterListAll(page, load, rules);
  }
  chapterPage(page: Page, opts?: ChapterOptions) {
    return extractChapterPage(page, opts);
  }
  chapter(page: Page, load: PageLoader, opts?: ChapterOptions) {
    return extractChapter(page, load, opts);
  }
  listing(page: Page, rules?: ListingRules): ExtractionResult<NovelSummary[]> {
    return extractListing(page, rules);
  }
  analyze(page: Page) {
    return analyzePage(page);
  }
  recorder(url: string, op: string) {
    return new DiagnosticsRecorder(url, op);
  }
}

export const engine = new ExtractionEngine();
