/**
 * Link discovery: next/previous chapter and next page (for paginated chapter lists, search
 * results and chapters split over several pages).
 */
import { Page, textOf } from './dom';
import { evalString } from './selectors';
import type { FieldRule } from './types';

const PAGER_SELECTOR =
  '.pagination, .pager, .page-links, .wp-pagenavi, .nav-links, .pages, .paging, .page-nav, nav[aria-label*="page" i], [class*="paginat"], [class*="pagenav"]';

const NEXT_WORD = /^(?:next(?:\s+page)?|more|older(?:\s+posts)?|load more|下一页|下页|suivant|page suivante|siguiente|weiter|próxima|›|»|>|>>|→|⟩|❯)$/i;
const PREV_WORD = /^(?:prev(?:ious)?(?:\s+page)?|newer(?:\s+posts)?|上一页|précédent|anterior|zurück|‹|«|<|<<|←|⟨|❮)$/i;
const NEXT_CHAPTER = /(?:^|\b)(?:next(?:\s+(?:chapter|chap|ch|episode|part))?|下一章|下一话|chapter suivant|siguiente cap[ií]tulo|n[aä]chstes kapitel)(?:\b|$)|^(?:›|»|→|>>|❯)$/i;
const PREV_CHAPTER = /(?:^|\b)(?:prev(?:ious)?(?:\s+(?:chapter|chap|ch|episode|part))?|上一章|上一话|chapitre pr[ée]c[ée]dent|cap[ií]tulo anterior|vorheriges kapitel)(?:\b|$)|^(?:‹|«|←|<<|❮)$/i;

function cleanLabel(s: string): string {
  return s.replace(/[\s ]+/g, ' ').replace(/^[\s«‹<←]+(?=\w)|(?<=\w)[\s»›>→]+$/g, '').trim();
}

function sameDocument(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.toString() === y.toString();
  } catch {
    return a === b;
  }
}

function sameSite(a: string, b: string): boolean {
  try {
    const x = new URL(a).hostname.replace(/^www\./, '');
    const y = new URL(b).hostname.replace(/^www\./, '');
    return x === y;
  } catch {
    return false;
  }
}

/** Page number encoded in a URL (?page=3, /page/3/, _3.html, -p3), or null. */
export function pageNumberOf(url: string): number | null {
  try {
    const u = new URL(url);
    for (const k of ['page', 'p', 'pg', 'paged', 'pageNum', 'pagenum', 'currentPage']) {
      const v = u.searchParams.get(k);
      if (v && /^\d+$/.test(v)) return Number(v);
    }
    const path = u.pathname;
    const m = /\/page[/-](\d+)\/?$/i.exec(path) ?? /[_-]p?(\d{1,3})\.html?$/i.exec(path) ?? /\/p(\d{1,3})\/?$/i.exec(path);
    if (m) return Number(m[1]);
  } catch {
    /* ignore */
  }
  return null;
}

interface LinkInfo {
  el: Element;
  url: string;
  text: string;
  label: string;
  rel: string;
  inPager: boolean;
}

function collectLinks(page: Page): LinkInfo[] {
  const out: LinkInfo[] = [];
  page.document.querySelectorAll('a[href], link[rel][href]').forEach((el) => {
    const url = page.resolve(el.getAttribute('href'));
    if (!url || sameDocument(url, page.url)) return;
    if (el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true') return;
    const text = cleanLabel(textOf(el));
    const label = [text, el.getAttribute('title'), el.getAttribute('aria-label'), el.getAttribute('class'), el.getAttribute('id')]
      .filter(Boolean)
      .join(' ');
    out.push({ el, url, text, label, rel: (el.getAttribute('rel') ?? '').toLowerCase(), inPager: !!el.closest(PAGER_SELECTOR) });
  });
  return out;
}

function currentPageNumber(page: Page): number {
  const fromUrl = pageNumberOf(page.url);
  if (fromUrl) return fromUrl;
  const cur = page.document.querySelector(
    `${PAGER_SELECTOR.split(',').map((s) => `${s.trim()} .current, ${s.trim()} .active, ${s.trim()} [aria-current]`).join(', ')}`
  );
  const n = Number(textOf(cur));
  return Number.isFinite(n) && n > 0 ? n : 1;
}

export type PageKind = 'list' | 'chapter';

/**
 * Find the link to the next page of the same logical document.
 *  - 'list': chapter lists, search results, listings (rel=next is trusted)
 *  - 'chapter': a chapter split over several pages (rel=next is NOT trusted, because on chapter
 *    pages it usually points at the next chapter)
 */
export function findNextPage(page: Page, kind: PageKind, rule?: FieldRule): string | undefined {
  if (rule) {
    const v = page.resolve(evalString(page, page.document, rule, 'href'));
    return v && !sameDocument(v, page.url) ? v : undefined;
  }
  const links = collectLinks(page).filter((l) => sameSite(l.url, page.url) && !/chapter|章|episode|\bch\b/i.test(l.text));
  const current = currentPageNumber(page);

  const byWord = links.find((l) => NEXT_WORD.test(l.text) && (kind === 'list' || l.inPager || pageNumberOf(l.url) !== null));
  if (byWord) return byWord.url;
  const numbered = links.find((l) => (l.inPager || pageNumberOf(l.url) !== null) && /^\d+$/.test(l.text) && Number(l.text) === current + 1);
  if (numbered) return numbered.url;
  const byLabel = links.find(
    (l) => l.inPager && /\bnext\b/i.test(l.label) && !/chapter|part|episode/i.test(l.label) && (kind === 'list' || pageNumberOf(l.url) !== null)
  );
  if (byLabel) return byLabel.url;
  if (kind === 'list') {
    const rel = links.find((l) => l.rel.split(/\s+/).includes('next'));
    if (rel) return rel.url;
  } else {
    const rel = links.find((l) => l.rel.split(/\s+/).includes('next') && pageNumberOf(l.url) === current + 1);
    if (rel) return rel.url;
  }
  return undefined;
}

/** All page links of a numbered pager (for parallel fetching of a paginated chapter list). */
export function findPagerLinks(page: Page): string[] {
  const urls = new Set<string>();
  page.document.querySelectorAll(PAGER_SELECTOR).forEach((pager) => {
    pager.querySelectorAll('a[href]').forEach((a) => {
      const u = page.resolve(a.getAttribute('href'));
      if (u && /^\d+$/.test(textOf(a)) && !sameDocument(u, page.url)) urls.add(u);
    });
  });
  return [...urls];
}

function chapterLink(page: Page, dir: 'next' | 'prev', rule?: FieldRule): string | undefined {
  if (rule) {
    const v = page.resolve(evalString(page, page.document, rule, 'href'));
    return v && !sameDocument(v, page.url) ? v : undefined;
  }
  const wordRe = dir === 'next' ? NEXT_CHAPTER : PREV_CHAPTER;
  const classRe = dir === 'next' ? /(?:^|[\s_-])next(?:$|[\s_-])|nextchap|next_chap|btn-next/i : /(?:^|[\s_-])prev(?:ious)?(?:$|[\s_-])|prevchap|prev_chap|btn-prev/i;
  let best: { url: string; score: number } | undefined;
  for (const l of collectLinks(page)) {
    if (!sameSite(l.url, page.url)) continue;
    if (/\bpage\b|下一页|上一页/i.test(l.text)) continue;
    if (/^(?:index|toc|table of contents|chapters?|目录|home)$/i.test(l.text)) continue;
    let score = 0;
    if (l.rel.split(/\s+/).includes(dir)) score += 3;
    if (wordRe.test(l.text)) score += 4;
    else if (wordRe.test(cleanLabel(l.el.getAttribute('title') ?? '')) || wordRe.test(cleanLabel(l.el.getAttribute('aria-label') ?? ''))) score += 3;
    const cls = `${l.el.getAttribute('class') ?? ''} ${l.el.getAttribute('id') ?? ''}`;
    if (classRe.test(cls)) score += 2;
    if (l.inPager && pageNumberOf(l.url) !== null) score -= 4;
    if (score >= 3 && (!best || score > best.score)) best = { url: l.url, score };
  }
  return best?.url;
}

export function findNextChapter(page: Page, rule?: FieldRule): string | undefined {
  return chapterLink(page, 'next', rule);
}

export function findPrevChapter(page: Page, rule?: FieldRule): string | undefined {
  return chapterLink(page, 'prev', rule);
}

export { PREV_WORD };
