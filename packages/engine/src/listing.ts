/**
 * Listing extraction: search results, "popular", "latest" and genre pages. Each item becomes a
 * NovelSummary (title, URL, cover, author...). Rules first, otherwise repeated "cards" that
 * combine a link with a cover image or heading are detected automatically.
 */
import { Page, textOf, selectorFor } from './dom';
import { DiagnosticsRecorder } from './diagnostics';
import { evalNodes, evalString, JsonScope } from './selectors';
import { CHAPTER_TEXT } from './chapters';
import { normalizeSpace } from './text';
import type { ExtractionResult, ListingRules, NovelSummary } from './types';

function signature(el: Element): string {
  return `${el.tagName}.${[...el.classList].filter((c) => !/\d{2,}|active|first|last|odd|even/.test(c)).sort().join('.')}`;
}

function sigSelector(el: Element): string {
  return el.tagName.toLowerCase() + [...el.classList].filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !/\d{2,}|active|first|last|odd|even/.test(c)).map((c) => '.' + c).join('');
}

export interface CardGroup {
  items: Element[];
  selector: string;
}

/** Find the largest set of sibling elements that each contain a link and an image or heading. */
export function findCardGroups(page: Page): CardGroup[] {
  const groups = new Map<string, { parent: Element; items: Element[] }>();
  const anchors = Array.from(page.document.querySelectorAll('a[href]'));
  for (const a of anchors) {
    if (a.closest('nav, header, footer, aside .widget, .breadcrumb')) continue;
    // climb to the child of the repeating parent
    let item: Element | null = a;
    for (let depth = 0; item && depth < 6; depth++) {
      const parent: Element | null = item.parentElement;
      if (!parent) break;
      const siblings = Array.from(parent.children).filter((c) => signature(c) === signature(item!));
      if (siblings.length >= 2 && (item.querySelector('img') || item.querySelector('h1,h2,h3,h4,h5,.title,[class*="title" i]'))) {
        const key = `${selectorFor(parent)}|${signature(item)}`;
        if (!groups.has(key)) groups.set(key, { parent, items: siblings });
        break;
      }
      item = parent;
    }
  }
  const found = [...groups.values()]
    .map((g) => ({ items: g.items, selector: `${selectorFor(g.parent)} > ${sigSelector(g.items[0])}` }))
    .filter((g) => g.items.length >= 2)
    .sort((a, b) => b.items.length - a.items.length);
  if (found.length) return found;
  // A single result (e.g. a search with one hit): a linked heading with an image nearby.
  const singles: Element[] = [];
  for (const h of Array.from(page.document.querySelectorAll('h2 a[href], h3 a[href], h4 a[href], h5 a[href]'))) {
    if (h.closest('nav, header, footer, aside, .sidebar, .widget, .breadcrumb')) continue;
    let card: Element | null = h.parentElement;
    for (let depth = 0; card && depth < 5 && !card.querySelector('img'); depth++) card = card.parentElement;
    if (card && card.querySelector('img') && card.tagName !== 'BODY' && !singles.some((s) => s.contains(card!) || card!.contains(s))) singles.push(card);
  }
  return singles.length ? [{ items: singles, selector: singles.length === 1 ? selectorFor(singles[0]) : sigSelector(singles[0]) }] : [];
}

function bestLink(item: Element, page: Page): { url?: string; title?: string } {
  const heading = item.querySelector('h1 a[href], h2 a[href], h3 a[href], h4 a[href], h5 a[href], .title a[href], [class*="title" i] a[href], a[href][class*="title" i]');
  const link = heading ?? Array.from(item.querySelectorAll('a[href]')).find((a) => textOf(a).length > 1 && !CHAPTER_TEXT.test(textOf(a))) ?? item.querySelector('a[href]');
  if (!link) return {};
  const title =
    normalizeSpace(textOf(heading ?? item.querySelector('h1,h2,h3,h4,h5,.title,[class*="title" i]'))) ||
    normalizeSpace(link.getAttribute('title')) ||
    normalizeSpace(item.querySelector('img')?.getAttribute('alt')) ||
    textOf(link);
  return { url: page.resolve(link.getAttribute('href')), title };
}

export function extractListing(page: Page, rules: ListingRules = {}): ExtractionResult<NovelSummary[]> {
  const rec = new DiagnosticsRecorder(page.url, 'listing');
  const out: NovelSummary[] = [];

  if (rules.list) {
    const items = evalNodes(page, page.document, rules.list);
    for (const item of items) {
      const json = item instanceof JsonScope;
      const url = page.resolve(evalString(page, item, rules.url ?? (json ? ['$.url', '$.link', '$.href'] : ['css:a@href', 'css:self@href']), 'href'));
      const title = evalString(page, item, rules.title ?? (json ? ['$.title', '$.name'] : ['css:h3', 'css:h2', 'css:.title', 'css:a@title', 'css:a']));
      if (!url || !title) continue;
      const cover = page.resolve(evalString(page, item, rules.cover ?? (json ? ['$.cover', '$.image', '$.thumbnail'] : ['css:img@src']), 'src'));
      out.push({
        url,
        title,
        coverUrl: cover,
        author: evalString(page, item, rules.author ?? (json ? '$.author' : undefined)),
        description: evalString(page, item, rules.description ?? (json ? ['$.description', '$.summary'] : undefined)),
        latestChapter: evalString(page, item, rules.latestChapter),
      });
    }
    rec.step('rule', out.length > 0, `${items.length} items, ${out.length} usable`);
  }

  if (!out.length) {
    const groups = findCardGroups(page);
    const g = groups[0];
    if (g) {
      for (const item of g.items) {
        const { url, title } = bestLink(item, page);
        if (!url || !title) continue;
        const img = item.querySelector('img');
        const cover = img ? page.resolve(evalString(page, img, 'css:self', 'src')) : undefined;
        const authorEl = item.querySelector('[class*="author" i], a[href*="/author" i]');
        const latest = Array.from(item.querySelectorAll('a')).map(textOf).find((t) => CHAPTER_TEXT.test(t));
        const desc = item.querySelector('[class*="desc" i], [class*="summary" i], p');
        out.push({ url, title, coverUrl: cover, author: authorEl ? textOf(authorEl).replace(/^author\s*[:：]\s*/i, '') : undefined, latestChapter: latest, description: desc ? textOf(desc).slice(0, 500) || undefined : undefined });
      }
      rec.step('auto-detect', out.length > 0, `card group "${g.selector}" with ${g.items.length} items`);
    } else rec.step('auto-detect', false, 'no repeated cards found');
  }

  const seen = new Set<string>();
  const deduped = out.filter((n) => (seen.has(n.url) ? false : (seen.add(n.url), true)));
  return { data: deduped, diagnostics: rec.finish() };
}
