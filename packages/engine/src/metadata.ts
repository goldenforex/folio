/**
 * Novel metadata extraction with per-field fallbacks:
 *   configured rule -> JSON-LD -> embedded JSON -> OpenGraph/meta -> microdata -> DOM heuristics
 */
import { Page, textOf, selectorFor } from './dom';
import { DiagnosticsRecorder, ExtractionError } from './diagnostics';
import { evalStrings, paragraphText } from './selectors';
import { findJsonLdNode, jsonToText, jsonPathAll } from './structured';
import { normalizeSpace, splitList, stripSiteSuffix, uniq } from './text';
import type { ExtractionResult, NovelMetadata, NovelRules, NovelStatus } from './types';

type Field = 'title' | 'author' | 'cover' | 'description' | 'altTitles' | 'genres' | 'tags' | 'status';

const BOOK_TYPES = ['Book', 'BookSeries', 'CreativeWorkSeries', 'CreativeWork', 'Novel', 'WebPage', 'Article'];

const LABELS: Record<'author' | 'status' | 'altTitles' | 'genres' | 'tags', RegExp> = {
  author: /^(?:authors?|writer|written by|author\(s\)|auteur|autor|作者|著者)\s*[:：]?$/i,
  status: /^(?:status|novel status|publication status|state|statut|estado|状态|狀態)\s*[:：]?$/i,
  altTitles: /^(?:alternative(?: titles?| names?)?|alt(?:ernate)? titles?|associated names?|other names?|aliases|also known as|别名|別名)\s*[:：]?$/i,
  genres: /^(?:genres?(?:\(s\))?|categor(?:y|ies)|类型|類型|分类)\s*[:：]?$/i,
  tags: /^(?:tags?(?:\(s\))?|keywords|标签|標籤)\s*[:：]?$/i,
};

const STATUS_WORDS: Array<[RegExp, NovelStatus]> = [
  [/\b(completed?|complete|finished|ended|end|完结|完結|完本|terminé|completo)\b/i, 'completed'],
  [/\b(ongoing|on-?going|publishing|serialization|serialized|updating|连载|連載|en cours|en curso|active)\b/i, 'ongoing'],
  [/\b(hiatus|on hold|paused|suspended|休刊)\b/i, 'hiatus'],
  [/\b(cancell?ed|dropped|discontinued|abandoned)\b/i, 'cancelled'],
];

export function parseStatus(raw: string | undefined, map?: Record<string, NovelStatus>): NovelStatus {
  if (!raw) return 'unknown';
  const lower = normalizeSpace(raw).toLowerCase();
  if (map) {
    for (const [k, v] of Object.entries(map)) if (lower.includes(k.toLowerCase())) return v;
  }
  for (const [re, s] of STATUS_WORDS) if (re.test(lower)) return s;
  return 'unknown';
}

/** Find "Label: value" pairs anywhere in the document. */
function labelledValue(page: Page, label: RegExp, list = false): { values: string[]; el?: Element } {
  const doc = page.document;
  const candidates = Array.from(doc.querySelectorAll('b, strong, span, dt, th, label, h3, h4, h5, div, li, p, td')).slice(0, 4000);
  for (const el of candidates) {
    const own = normalizeSpace(Array.from(el.childNodes).filter((n) => n.nodeType === 3 || (n as Element).tagName === 'SPAN' || (n as Element).tagName === 'B' || (n as Element).tagName === 'STRONG').map((n) => n.textContent).join(' '));
    const full = textOf(el);
    // Case 1: the element is the label itself ("<b>Author:</b>" or "<dt>Author</dt>").
    if (label.test(full)) {
      let valueEl: Element | null = el.nextElementSibling;
      if (el.tagName === 'DT') valueEl = el.nextElementSibling;
      if (el.tagName === 'TH') valueEl = el.nextElementSibling;
      const links = valueEl ? Array.from(valueEl.querySelectorAll('a')).map(textOf).filter(Boolean) : [];
      if (valueEl && list && links.length) return { values: uniq(links), el: valueEl };
      let value = valueEl ? textOf(valueEl) : '';
      if (!value && el.parentElement) {
        // label and value share a parent: "<p><b>Author:</b> Name</p>"
        const parent = el.parentElement;
        const pl = Array.from(parent.querySelectorAll('a')).map(textOf).filter(Boolean);
        if (list && pl.length) return { values: uniq(pl), el: parent };
        value = normalizeSpace(textOf(parent).replace(full, ''));
        if (value) return { values: list ? splitList(value) : [value], el: parent };
      }
      if (value) return { values: list ? splitList(value) : [value], el: valueEl ?? undefined };
      continue;
    }
    // Case 2: inline "Author: Name" inside one element.
    const m = /^([^:：]{2,30})[:：]\s*(.+)$/.exec(full);
    if (m && label.test(m[1].trim() + ':') && full.length < 400 && el.children.length < 30) {
      if (list) {
        const links = Array.from(el.querySelectorAll('a')).map(textOf).filter(Boolean);
        if (links.length) return { values: uniq(links), el };
      }
      const v = normalizeSpace(m[2]);
      if (v) return { values: list ? splitList(v) : [v], el };
    }
    void own;
  }
  return { values: [] };
}

function linkTexts(page: Page, hrefPattern: RegExp, limit = 30): string[] {
  const out: string[] = [];
  page.document.querySelectorAll('a[href]').forEach((a) => {
    if (out.length >= limit) return;
    if (a.closest('nav, header, footer, aside, .menu, .navbar, #menu')) return;
    const href = a.getAttribute('href') ?? '';
    const t = textOf(a);
    if (hrefPattern.test(href) && t && t.length < 50) out.push(t.replace(/\s*\(\d+\)$/, ''));
  });
  return uniq(out);
}

/** Embedded JSON objects that look like a novel record (Next.js / Nuxt payloads). */
function embeddedNovelObject(page: Page): Record<string, unknown> | undefined {
  for (const locator of ['script#__NEXT_DATA__', 'var(window.__NUXT__)', 'var(window.__INITIAL_STATE__)', 'var(__INITIAL_STATE__)', 'var(window.__DATA__)']) {
    const root = page.embedded(locator);
    if (!root || typeof root !== 'object') continue;
    const stack: unknown[] = [root];
    let guard = 0;
    while (stack.length && guard++ < 5000) {
      const v = stack.shift();
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v)) {
        stack.push(...v.slice(0, 50));
        continue;
      }
      const o = v as Record<string, unknown>;
      const hasTitle = typeof o.title === 'string' || typeof o.name === 'string' || typeof o.bookName === 'string';
      const hasOther = ['author', 'authorName', 'description', 'synopsis', 'summary', 'cover', 'coverUrl'].some((k) => k in o);
      if (hasTitle && hasOther) return o;
      stack.push(...Object.values(o));
    }
  }
  return undefined;
}

export interface MetadataOptions {
  rules?: NovelRules;
}

/** "Author: Name" -> "Name" when the prefix is this field's label (rules often select the whole line). */
function stripLabel(field: Field, v: string): string {
  const label = (LABELS as Record<string, RegExp>)[field];
  if (!label) return v;
  const m = /^([^:：]{1,30})[:：]\s*(.+)$/s.exec(v);
  return m && label.test(m[1].trim() + ':') ? m[2].trim() : v;
}

function pick(rec: DiagnosticsRecorder, field: Field, attempts: Array<[string, () => string[] | string | undefined]>): string[] {
  const norm = field === 'description' ? (v: string) => v.replace(/[ \t\u00A0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim() : normalizeSpace;
  for (const [strategy, fn] of attempts) {
    let values: string[] = [];
    try {
      const r = fn();
      // a source rule that is set but matches nothing is recorded, so a fallback can be reported
      if (strategy === 'rule' && Array.isArray(r) && !r.length) {
        rec.step('rule', false, 'the source rule matched nothing', field);
        continue;
      }
      values = (Array.isArray(r) ? r : r ? [r] : []).map((v) => stripLabel(field, norm(v))).filter(Boolean);
      if (field === 'genres' || field === 'tags' || field === 'altTitles') values = values.flatMap((v) => (values.length === 1 && /[,/;|]/.test(v) ? splitList(v) : [v]));
    } catch (e) {
      rec.step(strategy, false, `error: ${(e as Error).message}`, field);
      continue;
    }
    if (values.length) {
      rec.step(strategy, true, values.slice(0, 3).join(' | ').slice(0, 160), field);
      rec.source(field, strategy);
      return values;
    }
  }
  rec.step('all strategies', false, 'not found', field);
  return [];
}

/** Extract novel metadata from a novel details page. Throws NO_TITLE when no title is found. */
export function extractNovelMetadata(page: Page, opts: MetadataOptions = {}): ExtractionResult<NovelMetadata> {
  const rec = new DiagnosticsRecorder(page.url, 'novel');
  const r = opts.rules ?? {};
  const ld = findJsonLdNode(page.jsonLd, BOOK_TYPES);
  const emb = embeddedNovelObject(page);
  const siteName = page.meta('og:site_name');
  const doc = page.document;
  const rule = (field: keyof NovelRules, attr?: string, all = false) => () =>
    r[field] ? evalStrings(page, doc, r[field] as any, { attr, all }) : undefined;

  const title = pick(rec, 'title', [
    ['rule', rule('title')],
    ['json-ld', () => jsonToText(ld?.name) ?? jsonToText(ld?.headline)],
    ['embedded-json', () => (emb ? jsonToText(emb.title ?? emb.name ?? emb.bookName) : undefined)],
    ['microdata', () => textOf(doc.querySelector('[itemtype*="Book"] [itemprop="name"], [itemprop="name"]'))],
    ['opengraph', () => (page.meta('og:title') ? stripSiteSuffix(page.meta('og:title')!, siteName) : undefined)],
    ['heading', () => textOf(doc.querySelector('.novel-title, .book-title, .post-title h1, .post-title, h1.title, h1'))],
    ['document-title', () => (page.title ? stripSiteSuffix(page.title, siteName) : undefined)],
  ])[0];

  if (!title) {
    rec.warn('No title could be found with any strategy.');
    throw new ExtractionError('NO_TITLE', 'Could not find the novel title on this page.', rec.finish());
  }

  const author = pick(rec, 'author', [
    ['rule', rule('author')],
    ['json-ld', () => jsonToText(ld?.author)],
    ['embedded-json', () => (emb ? jsonToText(emb.author ?? emb.authorName) : undefined)],
    ['meta', () => page.meta('book:author', 'author', 'article:author')],
    ['microdata', () => textOf(doc.querySelector('[itemprop="author"] [itemprop="name"], [itemprop="author"]'))],
    ['label', () => labelledValue(page, LABELS.author).values[0]],
    ['author-link', () => linkTexts(page, /\/(author|authors|writer|autor)s?\//i, 3)[0]],
  ])[0];

  const coverRaw = pick(rec, 'cover', [
    ['rule', rule('cover', 'src')],
    ['json-ld', () => jsonToText(Array.isArray(ld?.image) ? ld.image[0] : ld?.image)],
    ['embedded-json', () => (emb ? jsonToText(emb.cover ?? emb.coverUrl ?? emb.image ?? emb.thumbnail) : undefined)],
    ['opengraph', () => page.meta('og:image', 'twitter:image')],
    ['microdata', () => doc.querySelector('[itemprop="image"]')?.getAttribute('src') ?? doc.querySelector('[itemprop="image"]')?.getAttribute('content') ?? undefined],
    [
      'heuristic',
      () => {
        const img = doc.querySelector(
          '[class*="cover" i] img, [id*="cover" i] img, img[class*="cover" i], .book img, .novel-thumb img, .summary_image img, .thumb img, [class*="poster" i] img'
        );
        if (!img) return undefined;
        return evalStrings(page, img, 'self', { attr: 'src' })[0];
      },
    ],
  ])[0];
  const coverUrl = page.resolve(coverRaw);

  const description = pick(rec, 'description', [
    ['rule', rule('description', 'paragraphs')],
    ['json-ld', () => jsonToText(ld?.description)],
    ['embedded-json', () => (emb ? jsonToText(emb.description ?? emb.synopsis ?? emb.summary) : undefined)],
    [
      'heuristic',
      () => {
        const el = doc.querySelector(
          '[itemprop="description"], .summary__content, .description, .desc, .synopsis, .summary, #synopsis, #description, #intro, .intro, .novel-summary, .book-intro, [class*="synopsis" i], [class*="description" i]'
        );
        const t = el ? paragraphText(el) : '';
        return t.length > 20 ? t : undefined;
      },
    ],
    ['opengraph', () => page.meta('og:description', 'description', 'twitter:description')],
  ]);
  const descText = description.length
    ? description[0]
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean)
        .join('\n\n')
    : undefined;

  const altTitles = pick(rec, 'altTitles', [
    ['rule', rule('altTitles', undefined, true)],
    ['json-ld', () => {
      const v = ld?.alternateName ?? ld?.alternativeHeadline;
      return Array.isArray(v) ? v.map(jsonToText).filter(Boolean) as string[] : jsonToText(v) ? splitList(jsonToText(v)!) : undefined;
    }],
    ['label', () => labelledValue(page, LABELS.altTitles, true).values],
  ]).filter((t) => t.toLowerCase() !== title.toLowerCase());

  const genres = pick(rec, 'genres', [
    ['rule', rule('genres', undefined, true)],
    ['json-ld', () => {
      const g = ld?.genre;
      if (!g) return undefined;
      return (Array.isArray(g) ? g : [g]).flatMap((x) => splitList(jsonToText(x) ?? ''));
    }],
    ['embedded-json', () => (emb ? jsonPathAll(emb, 'genres[*]').map(jsonToText).filter(Boolean) as string[] : undefined)],
    ['label', () => labelledValue(page, LABELS.genres, true).values],
    ['genre-links', () => linkTexts(page, /\/(genre|genres|category|categories)\b/i)],
  ]);

  const tags = pick(rec, 'tags', [
    ['rule', rule('tags', undefined, true)],
    ['json-ld', () => (ld?.keywords ? splitList(Array.isArray(ld.keywords) ? ld.keywords.join(',') : String(ld.keywords)) : undefined)],
    ['embedded-json', () => (emb ? jsonPathAll(emb, 'tags[*]').map(jsonToText).filter(Boolean) as string[] : undefined)],
    ['label', () => labelledValue(page, LABELS.tags, true).values],
    ['tag-links', () => linkTexts(page, /\/(tag|tags)\//i)],
  ]).filter((t) => !genres.includes(t));

  const statusRaw = pick(rec, 'status', [
    ['rule', rule('status')],
    ['json-ld', () => jsonToText(ld?.creativeWorkStatus)],
    ['embedded-json', () => (emb ? jsonToText(emb.status ?? emb.state) : undefined)],
    ['label', () => labelledValue(page, LABELS.status).values[0]],
  ])[0];
  const status = parseStatus(statusRaw, r.statusMap);
  if (statusRaw && status === 'unknown') rec.warn(`Unrecognised status wording "${statusRaw}". Add it to statusMap.`);

  const data: NovelMetadata = {
    url: page.url,
    title,
    author,
    coverUrl,
    description: descText,
    altTitles: uniq(altTitles),
    genres: uniq(genres),
    tags: uniq(tags),
    status,
  };
  return { data, diagnostics: rec.finish() };
}

/** Exposed for the site analyser: CSS selector of the element a label-based lookup found. */
export function labelledElementSelector(page: Page, field: keyof typeof LABELS): string | undefined {
  const r = labelledValue(page, LABELS[field], field !== 'author' && field !== 'status');
  return r.el ? selectorFor(r.el) : undefined;
}
