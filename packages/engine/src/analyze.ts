/**
 * Site analysis for source discovery: given any page, report what the engine can see
 * (page type, metadata, chapter link groups, content container, search form, blockers) and
 * suggest extraction rules the user can test, adjust and save as a custom source.
 */
import { Page, textOf, selectorFor } from './dom';
import { extractNovelMetadata, labelledElementSelector } from './metadata';
import { findChapterGroups } from './chapters';
import { extractChapterPage, detectBlocked } from './chapter';
import { findCardGroups, extractListing } from './listing';
import { parseChapterNumber } from './numbers';
import { findJsonLdNode } from './structured';
import { isExtractionError } from './diagnostics';
import { findNextPage } from './pagination';
import type { ChapterRef, ExtractionRules, NovelMetadata, NovelSummary } from './types';

export type PageType = 'novel' | 'chapter' | 'listing' | 'unknown';

export interface SearchSuggestion {
  method: 'GET' | 'POST';
  /** URL with a {query} placeholder (GET) or the form action (POST). */
  url: string;
  /** POST body template with {query}. */
  body?: string;
}

export interface SiteAnalysis {
  url: string;
  title: string;
  pageType: PageType;
  confidence: number;
  blocked?: { code: string; reason: string };
  novel?: { data: NovelMetadata; sources: Record<string, string> };
  novelError?: string;
  chapterGroups: Array<{ selector: string; links: number; chapterLike: number; sample: ChapterRef[] }>;
  content?: { strategy: string; selector?: string; words: number; paragraphs: number; preview: string; nextUrl?: string; prevUrl?: string };
  contentError?: string;
  listing?: { selector: string; count: number; sample: NovelSummary[] };
  nextPage?: string;
  search?: SearchSuggestion;
  suggestedRules: ExtractionRules;
  issues: string[];
}

function detectSearch(page: Page): SearchSuggestion | undefined {
  const forms = Array.from(page.document.querySelectorAll('form'));
  for (const f of forms) {
    const input = f.querySelector('input[type="search"], input[name="s"], input[name="q"], input[name="query"], input[name="keyword"], input[name="keywords"], input[name="search"], input[name="searchkey"], input[name="title"]');
    if (!input) continue;
    const name = input.getAttribute('name');
    if (!name) continue;
    const action = page.resolve(f.getAttribute('action') || page.url) ?? page.url;
    const params = new URLSearchParams();
    f.querySelectorAll('input[type="hidden"][name]').forEach((h) => params.append(h.getAttribute('name')!, h.getAttribute('value') ?? ''));
    params.append(name, '{query}');
    const qs = params.toString().replace('%7Bquery%7D', '{query}');
    if ((f.getAttribute('method') ?? 'get').toLowerCase() === 'post') return { method: 'POST', url: action, body: qs };
    const u = new URL(action);
    u.search = '';
    return { method: 'GET', url: `${u.toString()}?${qs}` };
  }
  return undefined;
}

const FIELD_EXPR: Record<string, Record<string, string>> = {
  title: { 'json-ld': 'jsonld:*.name', opengraph: 'meta:og:title' },
  author: { 'json-ld': 'jsonld:*.author.name', meta: 'meta:book:author' },
  cover: { 'json-ld': 'jsonld:*.image', opengraph: 'meta:og:image' },
  description: { 'json-ld': 'jsonld:*.description', opengraph: 'meta:og:description' },
  genres: { 'json-ld': 'jsonld:*.genre' },
};

export function analyzePage(page: Page): SiteAnalysis {
  const issues: string[] = [];
  const suggested: ExtractionRules = {};
  const analysis: SiteAnalysis = { url: page.url, title: page.title, pageType: 'unknown', confidence: 0, chapterGroups: [], suggestedRules: suggested, issues };

  const blocked = detectBlocked(page);
  if (blocked) {
    analysis.blocked = blocked;
    issues.push(blocked.reason);
    return analysis;
  }
  if (page.bodyTextLength < 100) issues.push('The page has almost no text. It may require JavaScript, a login, or the URL may be wrong.');
  const robotsMeta = page.meta('robots');
  if (robotsMeta && /noindex|nofollow/i.test(robotsMeta)) issues.push(`The page asks robots not to index it (meta robots "${robotsMeta}"). Make sure you are allowed to use it.`);

  // Metadata
  try {
    const n = extractNovelMetadata(page);
    analysis.novel = { data: n.data, sources: n.diagnostics.sources };
    const novelRules: Record<string, string> = {};
    for (const [field, strategy] of Object.entries(n.diagnostics.sources)) {
      const expr = FIELD_EXPR[field]?.[strategy];
      if (expr) novelRules[field] = expr;
      else if (strategy === 'heading' && field === 'title') {
        const h = page.document.querySelector('.novel-title, .book-title, .post-title h1, .post-title, h1.title, h1');
        if (h) novelRules.title = selectorFor(h);
      } else if (strategy === 'label' && (field === 'author' || field === 'status' || field === 'genres' || field === 'tags' || field === 'altTitles')) {
        const sel = labelledElementSelector(page, field as any);
        if (sel) novelRules[field] = sel;
      } else if (strategy === 'heuristic' && field === 'cover') {
        const img = page.document.querySelector('[class*="cover" i] img, [id*="cover" i] img, img[class*="cover" i], .book img, .summary_image img, .thumb img');
        if (img) novelRules.cover = `${selectorFor(img)}@src`;
      } else if (strategy === 'heuristic' && field === 'description') {
        const el = page.document.querySelector('[itemprop="description"], .summary__content, .description, .desc, .synopsis, .summary, #synopsis, #description');
        if (el) novelRules.description = selectorFor(el);
      } else if ((strategy === 'genre-links' || strategy === 'tag-links') && (field === 'genres' || field === 'tags')) {
        novelRules[field] = strategy === 'genre-links' ? 'a[href*="genre"]' : 'a[href*="/tag"]';
      }
    }
    suggested.novel = novelRules;
  } catch (e) {
    analysis.novelError = (e as Error).message;
  }

  // Chapter links
  const groups = findChapterGroups(page).slice(0, 5);
  analysis.chapterGroups = groups.map((g) => ({
    selector: g.selector,
    links: g.links.length,
    chapterLike: g.chapterLike,
    sample: g.links.slice(0, 5).map((l) => ({ url: l.url, title: l.title, ...parseChapterNumber(l.title, l.url) })),
  }));
  const bestGroup = groups.find((g) => g.chapterLike >= 3 && g.chapterLike / g.links.length >= 0.5);
  if (bestGroup) suggested.chapterList = { list: `${bestGroup.selector} a`, url: 'css:self@href', title: 'css:self' };

  // Chapter content
  try {
    const c = extractChapterPage(page);
    const strategy = c.diagnostics.sources.content ?? '';
    let selector: string | undefined;
    if (strategy.startsWith('semantic ')) selector = strategy.slice('semantic '.length);
    else if (strategy.startsWith('heuristic')) {
      const top = page.document.querySelector('[itemprop="articleBody"]');
      selector = top ? '[itemprop="articleBody"]' : undefined;
    }
    analysis.content = {
      strategy,
      selector,
      words: c.data.wordCount,
      paragraphs: c.data.paragraphs,
      preview: c.data.text.slice(0, 700),
      nextUrl: c.data.nextUrl,
      prevUrl: c.data.prevUrl,
    };
    if (selector) suggested.chapter = { content: selector };
  } catch (e) {
    analysis.contentError = isExtractionError(e) ? `${e.code}: ${e.message}` : (e as Error).message;
  }

  // Listing / cards
  const cards = findCardGroups(page)[0];
  if (cards && cards.items.length >= 3) {
    const l = extractListing(page, { list: cards.selector });
    analysis.listing = { selector: cards.selector, count: l.data.length, sample: l.data.slice(0, 5) };
    if (l.data.length >= 3) suggested.listing = { list: cards.selector };
  }

  analysis.search = detectSearch(page);
  analysis.nextPage = findNextPage(page, 'list');

  // Page type
  const chapterLinks = bestGroup?.chapterLike ?? 0;
  const ldBook = findJsonLdNode(page.jsonLd, ['Book', 'BookSeries', 'CreativeWorkSeries']);
  const words = analysis.content?.words ?? 0;
  if (chapterLinks >= 3 && (analysis.novel?.data.description || ldBook)) {
    analysis.pageType = 'novel';
    analysis.confidence = Math.min(1, 0.5 + chapterLinks / 40 + (ldBook ? 0.2 : 0));
  } else if (words >= 100 && (analysis.content?.nextUrl || analysis.content?.prevUrl || /chapter|第/i.test(page.title))) {
    analysis.pageType = 'chapter';
    analysis.confidence = Math.min(1, 0.5 + words / 4000);
  } else if (analysis.listing && analysis.listing.count >= 3) {
    analysis.pageType = 'listing';
    analysis.confidence = Math.min(1, 0.4 + analysis.listing.count / 30);
  } else if (analysis.novel?.data.author && (analysis.novel.data.description || analysis.novel.data.genres.length)) {
    // a novel information page whose chapter list lives elsewhere
    analysis.pageType = 'novel';
    analysis.confidence = 0.45;
  } else if (chapterLinks >= 3) {
    analysis.pageType = 'novel';
    analysis.confidence = 0.4;
  } else if (words >= 300) {
    analysis.pageType = 'chapter';
    analysis.confidence = 0.35;
  }

  if (analysis.pageType === 'unknown') issues.push('Could not recognise this page as a novel page, a chapter page or a listing. Try pasting the URL of a novel\'s main page or of one chapter.');
  if (analysis.pageType === 'novel' && !bestGroup) issues.push('Chapter links were not found with confidence; the chapter list may be loaded by JavaScript or on a separate page.');
  if (!analysis.search) issues.push('No search form was found on this page; search may need a URL template entered by hand.');
  const textLinks = page.document.querySelectorAll('a').length;
  if (textLinks === 0) issues.push('The page has no links.');
  void textOf;
  return analysis;
}
