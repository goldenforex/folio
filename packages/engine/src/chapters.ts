/**
 * Chapter list extraction.
 *
 * Rules first; otherwise every link on the page is classified as chapter-like or not, links
 * are grouped by the container they live in, and the container with the strongest chapter
 * signal wins. Numbers, volumes and dates are parsed, duplicates removed and the list put in
 * ascending reading order.
 */
import { Page, textOf, selectorFor } from './dom';
import { DiagnosticsRecorder, ExtractionError } from './diagnostics';
import { evalNodes, evalString, JsonScope } from './selectors';
import { parseChapterNumber, parseDate } from './numbers';
import { normalizeSpace } from './text';
import type { ChapterListRules, ChapterRef, ExtractionResult } from './types';

export const CHAPTER_TEXT =
  /\b(?:chapter|chap|ch\.?|episode|ep\.?|part|prologue|epilogue|side ?story|extra|interlude|afterword|vol(?:ume)?|cap[ií]tulo|chapitre|kapitel|chương|bab)\b\s*[\d\p{L}]?|第\s*[零〇一二两兩三四五六七八九十百千万萬\d]+\s*[章话話回节節]/iu;
export const CHAPTER_HREF = /(?:chapter|chap|ch|episode|ep|capitulo|chapitre)[-_/]?\d+|\/\d+(?:\.html?)?\/?$|[?&](?:chapter|ch|c)=\d+/i;

export interface ChapterGroup {
  container: Element;
  selector: string;
  links: Array<{ el: Element; url: string; title: string }>;
  chapterLike: number;
}

/** Group chapter-like links by their nearest list-ish container. */
export function findChapterGroups(page: Page): ChapterGroup[] {
  const groups = new Map<Element, ChapterGroup>();
  const anchors = Array.from(page.document.querySelectorAll('a[href]'));
  for (const a of anchors) {
    const url = page.resolve(a.getAttribute('href'));
    if (!url) continue;
    if (a.closest('nav, header, footer, .breadcrumb, .breadcrumbs')) continue;
    const title = normalizeSpace(a.getAttribute('title') && textOf(a).length < 2 ? a.getAttribute('title') : textOf(a));
    if (!title || title.length > 200) continue;
    const container = a.closest('ul, ol, table, tbody, dl, .chapter-list, .chapters, [class*="chapter" i], [id*="chapter" i], .list, section, div') ?? page.document.body;
    // climb from li/tr to its list so that siblings group together
    let c: Element = container;
    if (c.tagName === 'LI' || c.tagName === 'TR' || c.tagName === 'DD') c = c.parentElement ?? c;
    if (!groups.has(c)) groups.set(c, { container: c, selector: '', links: [], chapterLike: 0 });
    const g = groups.get(c)!;
    g.links.push({ el: a, url, title });
    if (CHAPTER_TEXT.test(title) || CHAPTER_HREF.test(new URL(url).pathname + new URL(url).search)) g.chapterLike++;
  }
  const result = [...groups.values()]
    .filter((g) => g.chapterLike >= 1)
    .sort((a, b) => b.chapterLike - a.chapterLike || b.links.length - a.links.length);
  for (const g of result) g.selector = selectorFor(g.container);
  return result;
}

function itemDate(item: Element): string | null {
  const time = item.querySelector('time[datetime]');
  if (time) return parseDate(time.getAttribute('datetime'));
  const dated = item.querySelector('[class*="date" i], [class*="time" i], .chapter-release-date, .post-on, i, small');
  if (dated) {
    const d = parseDate(textOf(dated));
    if (d) return d;
  }
  return parseDate(textOf(item).match(/(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|[A-Z][a-z]{2,8}\.? \d{1,2},? \d{4}|\d{1,2} [A-Z][a-z]{2,8} \d{4}|\d+ (?:second|minute|hour|day|week|month|year)s? ago)/)?.[0]);
}

/** Put chapters in ascending order and drop duplicate URLs. */
export function orderChapters(chapters: ChapterRef[], order: 'auto' | 'asc' | 'desc' = 'auto'): ChapterRef[] {
  const seen = new Set<string>();
  let list = chapters.filter((c) => {
    const key = c.url.replace(/#.*$/, '').replace(/\/$/, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  let reverse = order === 'desc';
  if (order === 'auto') {
    const nums = list.map((c) => c.number).filter((n): n is number => n !== null);
    if (nums.length >= 2) {
      let down = 0;
      let up = 0;
      for (let i = 1; i < nums.length; i++) {
        if (nums[i] < nums[i - 1]) down++;
        else if (nums[i] > nums[i - 1]) up++;
      }
      reverse = down > up;
    } else {
      const dates = list.map((c) => c.publishedAt).filter(Boolean) as string[];
      if (dates.length >= 2) reverse = dates[0] > dates[dates.length - 1];
    }
  }
  if (reverse) list = list.reverse();
  return list;
}

export interface ChapterListOptions {
  rules?: ChapterListRules;
  /** Return chapters in page order without de-duplication/ordering (used when merging pages). */
  pageOrder?: boolean;
}

/** Extract the chapter links of one page (pagination is followed by the caller). */
export function extractChapterList(page: Page, opts: ChapterListOptions = {}): ExtractionResult<ChapterRef[]> {
  const rec = new DiagnosticsRecorder(page.url, 'chapterList');
  const r = opts.rules ?? {};
  let chapters: ChapterRef[] = [];

  if (r.list) {
    const items = evalNodes(page, page.document, r.list);
    for (const item of items) {
      const scope = item;
      const isJson = item instanceof JsonScope;
      const url = page.resolve(evalString(page, scope, r.url ?? (isJson ? ['$.url', '$.href', '$.link', '$.slug'] : ['css:self@href', 'css:a@href']), 'href'));
      const title = evalString(page, scope, r.title ?? (isJson ? ['$.title', '$.name'] : ['css:self', 'css:a'])) ?? '';
      if (!url) continue;
      const parsed = parseChapterNumber(title, url);
      const numRaw = r.number ? evalString(page, scope, r.number) : undefined;
      const number = numRaw !== undefined && Number.isFinite(parseFloat(numRaw)) ? parseFloat(numRaw) : parsed.number;
      const dateRaw = r.date ? evalString(page, scope, r.date, 'text') : undefined;
      const publishedAt = r.date ? parseDate(dateRaw) : isJson ? null : itemDate(item as Element);
      chapters.push({ url, title: title || `Chapter ${number ?? chapters.length + 1}`, number, volume: parsed.volume, publishedAt });
    }
    rec.step('rule', chapters.length > 0, `${items.length} items matched, ${chapters.length} chapters with URLs`);
    if (chapters.length) rec.source('chapters', 'rule');
  }

  if (!chapters.length) {
    const groups = findChapterGroups(page);
    const best = groups.find((g) => g.chapterLike >= 2 && g.chapterLike / g.links.length >= 0.4) ?? groups.find((g) => g.chapterLike >= 1);
    if (best) {
      for (const l of best.links) {
        const parsed = parseChapterNumber(l.title, l.url);
        const item = l.el.closest('li, tr, dd, .chapter-item, .wp-manga-chapter') ?? l.el;
        chapters.push({ url: l.url, title: l.title, number: parsed.number, volume: parsed.volume, publishedAt: itemDate(item) });
      }
      rec.step('auto-detect', true, `container "${best.selector}" with ${best.chapterLike}/${best.links.length} chapter-like links`);
      rec.source('chapters', 'auto-detect');
    } else {
      rec.step('auto-detect', false, 'no group of chapter-like links found');
    }
  }

  if (!chapters.length) {
    // structured data: JSON-LD hasPart / embedded chapter arrays
    const parts = page.jsonLd.flatMap((n) => (Array.isArray(n.hasPart) ? n.hasPart : []));
    for (const p of parts) {
      const url = page.resolve(typeof p.url === 'string' ? p.url : undefined);
      if (url) {
        const title = normalizeSpace(p.name ?? p.headline ?? '');
        const parsed = parseChapterNumber(title, url);
        chapters.push({ url, title, number: parsed.number, volume: parsed.volume, publishedAt: parseDate(p.datePublished) });
      }
    }
    rec.step('json-ld', chapters.length > 0, `${chapters.length} chapters in hasPart`);
    if (chapters.length) rec.source('chapters', 'json-ld');
  }

  const ordered = opts.pageOrder ? chapters : orderChapters(chapters, r.order ?? 'auto');
  return { data: ordered, diagnostics: rec.finish() };
}

/** Same as extractChapterList, but throws NO_CHAPTERS when nothing was found. */
export function requireChapterList(page: Page, opts: ChapterListOptions = {}): ExtractionResult<ChapterRef[]> {
  const res = extractChapterList(page, opts);
  if (!res.data.length) throw new ExtractionError('NO_CHAPTERS', 'No chapter links were found on this page.', res.diagnostics);
  return res;
}
