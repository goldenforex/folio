/**
 * The non-AI half of the crawler builder: site discovery, a rule generator built on the
 * engine's page analysis, and repair strategies for failed lab checks.
 */
import { engine, type ChapterRef, type Page, type SiteAnalysis } from '@folio/engine';
import { CrawlerRegistry, type SourceDefinition } from '@folio/plugins';
import type { Fetcher } from '../net/fetcher';
import type { LabReport } from './lab';
import type { PageSnapshot } from './snapshot';

/* ------------------------------------------------------------------------------------------ */
/* Selectors                                                                                  */
/* ------------------------------------------------------------------------------------------ */

const UNSTABLE = /\d{3,}|[0-9a-f]{8,}|^(active|current|selected|open|show|hidden|clearfix|row|col(-\w+)*|container|wrapper|inner|content-area)$/i;

const esc = (s: string) => s.replace(/([^\w-])/g, '\\$1');

function unique(page: Page, css: string, el: Element): boolean {
  try {
    const all = page.document.querySelectorAll(css);
    return all.length === 1 && all[0] === el;
  } catch {
    return false;
  }
}

function present(page: Page, css: string): boolean {
  try {
    return !!page.document.querySelector(css);
  } catch {
    return false;
  }
}

/**
 * A short selector that identifies `el` on its page and also exists on every page in `others`
 * (so it describes the layout, not one page). Null when no such selector is found.
 */
export function stableSelector(el: Element, page: Page, others: Page[] = []): string | null {
  const tag = el.tagName.toLowerCase();
  const classes = Array.from(el.classList).filter((c) => !UNSTABLE.test(c));
  const candidates: string[] = [];
  if (el.id && !UNSTABLE.test(el.id)) candidates.push(`#${esc(el.id)}`);
  for (const c of classes) candidates.push(`${tag}.${esc(c)}`, `.${esc(c)}`);
  for (let i = 0; i < classes.length; i++) for (let j = i + 1; j < classes.length; j++) candidates.push(`${tag}.${esc(classes[i])}.${esc(classes[j])}`);
  const parent = el.parentElement;
  if (parent && parent.tagName !== 'BODY') {
    const p = (parent.id && !UNSTABLE.test(parent.id) ? `#${esc(parent.id)}` : null) ?? (Array.from(parent.classList).find((c) => !UNSTABLE.test(c)) ? `${parent.tagName.toLowerCase()}.${esc(Array.from(parent.classList).find((c) => !UNSTABLE.test(c))!)}` : null);
    if (p) {
      candidates.push(`${p} > ${tag}`);
      for (const c of classes) candidates.push(`${p} > ${tag}.${esc(c)}`);
    }
  }
  for (const css of candidates) if (unique(page, css, el) && others.every((o) => present(o, css))) return css;
  return null;
}

/** The element holding most of a chapter's prose: the parent of the most paragraph text. */
export function contentElement(page: Page): Element | null {
  const byParent = new Map<Element, number>();
  page.document.querySelectorAll('p').forEach((p) => {
    const len = (p.textContent ?? '').trim().length;
    if (len < 30 || !p.parentElement || p.closest('nav, header, footer, aside, form, [class*="comment"], [id*="comment"]')) return;
    byParent.set(p.parentElement, (byParent.get(p.parentElement) ?? 0) + len);
  });
  let best: Element | null = null;
  let top = 0;
  for (const [el, len] of byParent) if (len > top) [best, top] = [el, len];
  if (best) return best;
  // text written with <br> instead of <p>: the block element with the most text and few links
  let fallback: Element | null = null;
  let most = 0;
  page.document.querySelectorAll('div, article, section, td').forEach((el) => {
    const text = (el.textContent ?? '').length;
    const links = el.querySelectorAll('a').length;
    const brs = el.querySelectorAll(':scope > br').length;
    if (brs >= 5 && links < 10 && text > most) [fallback, most] = [el, text];
  });
  return fallback;
}

const BOILERPLATE_CLASS = /(^|[-_\s])(ads?|advert\w*|share|sharing|social|related|promo\w*|sponsor\w*|banner|donat\w*|newsletter|subscribe|recommend\w*|rating|comments?)([-_\s]|$)/i;

/** Selectors of ad / share / related boxes inside a content element. */
export function boilerplateInside(content: Element): string[] {
  const out = new Set<string>();
  content.querySelectorAll('[class], [id]').forEach((el) => {
    const tokens = [...Array.from(el.classList), el.id].filter(Boolean);
    const hit = tokens.find((t) => BOILERPLATE_CLASS.test(t) && !UNSTABLE.test(t));
    if (hit) out.add(el.id === hit ? `#${esc(hit)}` : `.${esc(hit)}`);
  });
  return [...out].slice(0, 12);
}

/**
 * A shorter selector for a rule that selects exactly the same elements on the page. Long
 * positional chains ("body.x > div.y > div.z > h1") break when a site adds one wrapper; a short
 * class- or id-based selector survives that. Attribute suffixes ("@src") are kept. Returns the
 * rule unchanged when it is not a plain CSS selector or nothing shorter selects the same set.
 */
export function simplifySelector(page: Page, rule: string): string {
  if (/^(xpath|meta|jsonld|json|regex|const):/.test(rule) || rule.startsWith('$')) return rule;
  const m = /^(?:css:)?(.+?)(@[\w-]+)?$/.exec(rule);
  if (!m || !m[1].includes('>')) return rule;
  const [css, attr = ''] = [m[1].trim(), m[2]];
  let original: Element[];
  try {
    original = Array.from(page.document.querySelectorAll(css));
  } catch {
    return rule;
  }
  if (!original.length) return rule;
  const same = (cand: string) => {
    try {
      const got = Array.from(page.document.querySelectorAll(cand));
      return got.length === original.length && got.every((e, i) => e === original[i]);
    } catch {
      return false;
    }
  };
  const found: string[] = [];
  // 1. the shortest tail of the chain that still selects the same elements
  const steps = css.split('>').map((s) => s.trim());
  for (let k = 1; k < steps.length; k++) {
    const tail = steps.slice(-k).join(' > ');
    // a bare tag ("h1", "img") may be unique on this page but not on the site's other pages
    if (!/[.#]/.test(tail)) continue;
    if (same(tail)) {
      found.push(tail);
      break;
    }
  }
  // 2. one element: its own stable selector
  if (original.length === 1) {
    const s = stableSelector(original[0], page);
    if (s && same(s)) found.push(s);
  } else {
    // 3. several elements (a chapter list): a stable selector for their common container + the last step
    const lastStep = steps[steps.length - 1].split(/\s+/).pop()!;
    let container: Element | null = original[0].parentElement;
    while (container && !original.every((e) => container!.contains(e))) container = container.parentElement;
    for (let el = container; el && el.tagName !== 'BODY'; el = el.parentElement) {
      const s = stableSelector(el, page);
      if (s && same(`${s} ${lastStep}`)) {
        found.push(`${s} ${lastStep}`);
        break;
      }
    }
  }
  if (!found.length) return rule;
  return `${found.sort((a, b) => a.split('>').length - b.split('>').length || a.length - b.length)[0]}${attr}`;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Filters (paragraph regexes) that drop the given boilerplate lines. */
export function filtersFor(lines: string[]): string[] {
  return lines.slice(0, 12).map((l) => `^\\s*${escapeRegex(l.trim()).replace(/\s+/g, '\\s+')}\\s*$`);
}

/* ------------------------------------------------------------------------------------------ */
/* Discovery                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface SamplePage {
  ref: ChapterRef;
  url: string;
  html: string;
}

export interface Discovery {
  inputUrl: string;
  novelUrl: string;
  novelHtml: string;
  analysis: SiteAnalysis;
  chapters: ChapterRef[];
  samples: SamplePage[];
  /** CMS / framework hints and the built-in crawlers whose layout markers matched. */
  framework: string[];
  layoutCandidates: Array<{ id: string; score: number }>;
  notes: string[];
  lang: string;
}

export class DiscoveryFailed extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function frameworkHints(page: Page): string[] {
  const hints: string[] = [];
  const gen = page.meta('generator');
  if (gen) hints.push(`generator: ${gen}`);
  const html = page.html.slice(0, 300_000);
  if (/wp-content\/|wp-includes\//.test(html) || /(^|\s)wp-(theme|custom)-/.test(page.document.body?.className ?? '')) hints.push('WordPress');
  const bodyTheme = /(?:^|\s)wp-theme-([\w-]+)/.exec(page.document.body?.className ?? '')?.[1];
  if (bodyTheme && !/wp-content\/themes\//.test(html)) hints.push(`theme: ${bodyTheme}`);
  if (/wp-content\/themes\/([\w-]+)/.test(html)) hints.push(`theme: ${/wp-content\/themes\/([\w-]+)/.exec(html)![1]}`);
  if (/blogger\.com\/static|<meta[^>]+content="Blogger"/i.test(html)) hints.push('Blogger');
  if (page.document.querySelector('script#__NEXT_DATA__')) hints.push('Next.js (data embedded in the page)');
  if (/window\.__NUXT__/.test(html)) hints.push('Nuxt');
  if (page.jsonLd.length) hints.push(`JSON-LD: ${[...new Set(page.jsonLd.map((n) => String(n['@type'] ?? '?')))].slice(0, 4).join(', ')}`);
  return hints;
}

/**
 * From any URL on a site (a novel page or a chapter), find the novel page, its chapter list and
 * chapters from the start, middle and end of the list. Every request goes through the safe
 * fetcher; pages are stored in the snapshot.
 */
export async function discover(fetcher: Fetcher, inputUrl: string, snapshot: PageSnapshot, registry = new CrawlerRegistry()): Promise<Discovery> {
  const notes: string[] = [];
  const get = async (url: string): Promise<Page> => {
    const cached = snapshot.html(url);
    if (cached) return engine.parse(cached, url);
    const r = await fetcher.fetchText(url);
    snapshot.put(url, undefined, r);
    return engine.parse(r.text, r.url);
  };

  let page = await get(inputUrl);
  let analysis = engine.analyze(page);
  if (analysis.blocked) throw new DiscoveryFailed('BLOCKED', analysis.blocked.reason);
  let novelUrl = page.url;

  // pasted a chapter: look for the novel page (breadcrumbs, "index" links, the parent path)
  if (analysis.pageType === 'chapter' || (analysis.pageType !== 'novel' && !analysis.chapterGroups.some((g) => g.chapterLike >= 3))) {
    const here = new URL(page.url);
    const candidates: string[] = [];
    const push = (href: string | null) => {
      const u = href ? page.resolve(href) : undefined;
      if (u && u !== page.url && new URL(u).host === here.host && !candidates.includes(u)) candidates.push(u);
    };
    page.document.querySelectorAll('.breadcrumb a, .breadcrumbs a, nav[aria-label*="read" i] a, [class*="breadcrumb"] a').forEach((a) => push(a.getAttribute('href')));
    page.document.querySelectorAll('a').forEach((a) => {
      if (/^(table of contents|contents|index|chapter list|all chapters|novel info|toc)$/i.test((a.textContent ?? '').trim())) push(a.getAttribute('href'));
    });
    const parts = here.pathname.replace(/\/+$/, '').split('/');
    for (let i = parts.length - 1; i >= 2; i--) push(`${here.origin}${parts.slice(0, i).join('/')}/`);
    for (const c of candidates.slice(0, 5)) {
      try {
        const p = await get(c);
        const a = engine.analyze(p);
        if (a.chapterGroups.some((g) => g.chapterLike >= 3)) {
          notes.push(`The link was a chapter; the novel page is ${p.url}.`);
          page.dispose();
          page = p;
          analysis = a;
          novelUrl = p.url;
          break;
        }
        p.dispose();
      } catch {
        /* try the next candidate */
      }
    }
  }

  const lang = (/^([a-z]{2,3})/.exec((page.document.documentElement.getAttribute('lang') ?? '').toLowerCase())?.[1]) ?? 'en';
  const framework = frameworkHints(page);
  const layoutCandidates = registry.detect(page).map((m) => ({ id: m.crawler.id, score: m.score }));

  // the chapter list as the universal engine sees it (following list pagination)
  const list = await engine.chapterListAll(page, (u) => get(u), analysis.suggestedRules.chapterList ?? {});
  const chapters = list.data;
  if (!chapters.length) {
    page.dispose();
    throw new DiscoveryFailed('NO_CHAPTERS', 'No chapter list was found on this page. Paste the URL of the novel\'s main page or its table of contents.');
  }
  if (list.diagnostics.paginationFailed) notes.push('A later page of the chapter list could not be loaded.');

  const n = chapters.length;
  const picks = [...new Set([0, Math.min(1, n - 1), Math.floor((n - 1) / 2), n - 1])];
  const samples: SamplePage[] = [];
  for (const i of picks) {
    try {
      const p = await get(chapters[i].url);
      samples.push({ ref: chapters[i], url: p.url, html: p.html });
      p.dispose();
    } catch (e) {
      notes.push(`Chapter ${chapters[i].url} could not be fetched: ${(e as Error).message}`);
    }
  }
  const novelHtml = page.html;
  page.dispose();
  return { inputUrl, novelUrl, novelHtml, analysis, chapters, samples, framework, layoutCandidates, notes, lang };
}

/* ------------------------------------------------------------------------------------------ */
/* Generation                                                                                 */
/* ------------------------------------------------------------------------------------------ */

export interface Base {
  id: string;
  name: string;
  baseUrl: string;
  lang: string;
}

/** Rules for the chapter pages, derived from the sampled chapters together. */
function chapterRules(d: Discovery): { rules: NonNullable<SourceDefinition['chapter']>; notes: string[] } {
  const notes: string[] = [];
  const pages = d.samples.map((s) => engine.parse(s.html, s.url));
  try {
    const rules: NonNullable<SourceDefinition['chapter']> = {};
    // content: the prose container, as a selector that exists on every sample
    const first = pages[0];
    const el = first ? contentElement(first) : null;
    const sel = el ? stableSelector(el, first, pages.slice(1)) : null;
    if (sel) {
      rules.content = sel;
      notes.push(`Chapter text is in "${sel}" on every sampled chapter.`);
      const remove = new Set<string>();
      for (const p of pages) {
        try {
          const c = p.document.querySelector(sel);
          if (c) boilerplateInside(c).forEach((r) => remove.add(r));
        } catch {
          /* ignore */
        }
      }
      if (remove.size) {
        rules.remove = [...remove];
        notes.push(`Ad, share or related boxes inside the text are removed: ${rules.remove.join(', ')}.`);
      }
    } else notes.push('No single content container was found on every chapter; the universal engine will find the text.');

    // title: a heading holding the chapter's title from the list
    const titleSel = (() => {
      if (!first) return null;
      const want = (d.samples[0].ref.title ?? '').toLowerCase().slice(0, 30);
      const heads = Array.from(first.document.querySelectorAll('h1, h2, h3, .chapter-title, .entry-title'));
      const h = heads.find((x) => want && (x.textContent ?? '').toLowerCase().includes(want)) ?? heads.find((x) => /chapter|\d/i.test(x.textContent ?? ''));
      return h ? stableSelector(h, first, pages.slice(1)) : null;
    })();
    if (titleSel) rules.title = titleSel;

    // next / previous: the link on sample 0 that leads to chapter 1 of the list
    const next = d.chapters[1];
    if (first && next) {
      const a = Array.from(first.document.querySelectorAll('a[href]')).find((x) => first.resolve(x.getAttribute('href') ?? '')?.replace(/\/+$/, '') === next.url.replace(/\/+$/, ''));
      const s = a ? stableSelector(a, first, pages.slice(1).filter((p) => p.url !== d.chapters[d.chapters.length - 1]?.url)) : null;
      if (s) rules.next = `${s}@href`;
    }
    const lastIdx = d.chapters.length - 1;
    const lastPage = pages.find((p, i) => d.samples[i].ref.url === d.chapters[lastIdx]?.url);
    const prev = d.chapters[lastIdx - 1];
    if (lastPage && prev) {
      const a = Array.from(lastPage.document.querySelectorAll('a[href]')).find((x) => lastPage.resolve(x.getAttribute('href') ?? '')?.replace(/\/+$/, '') === prev.url.replace(/\/+$/, ''));
      const s = a ? stableSelector(a, lastPage, pages.filter((p) => p !== lastPage && p.url !== d.chapters[0].url)) : null;
      if (s) rules.prev = `${s}@href`;
    }
    return { rules, notes };
  } finally {
    pages.forEach((p) => p.dispose());
  }
}

/** A definition made from the page analysis and the sampled chapters (no AI). */
export function heuristicDefinition(d: Discovery, base: Base): { definition: SourceDefinition; notes: string[] } {
  const notes: string[] = [];
  const def: SourceDefinition = {
    schema: 'folio-source/1',
    id: base.id,
    name: base.name,
    baseUrl: base.baseUrl,
    lang: base.lang,
    version: '1.0.0',
    description: `Built by the Folio crawler builder for ${new URL(base.baseUrl).host}.`,
    // no rateLimit: Folio's per-site default (Settings > Network) and robots.txt Crawl-delay apply
  };
  // keep a suggested metadata rule only when it reproduces what the engine detected for that
  // field (positional selectors can point at the wrong row, e.g. "Alternative" instead of "Author")
  const novel: Record<string, unknown> = {};
  const auto = d.analysis.novel?.data as unknown as Record<string, unknown> | undefined;
  const norm = (v: unknown) => (Array.isArray(v) ? v.map(String).join('|') : String(v ?? '')).replace(/\s+/g, ' ').trim().toLowerCase();
  if (auto) {
    const page = engine.parse(d.novelHtml, d.novelUrl);
    try {
      for (const [field, rule] of Object.entries(d.analysis.suggestedRules.novel ?? {})) {
        let got: unknown;
        try {
          got = (engine.novel(page, { [field]: rule } as never).data as unknown as Record<string, unknown>)[field === 'cover' ? 'coverUrl' : field];
        } catch {
          continue;
        }
        const want = auto[field === 'cover' ? 'coverUrl' : field];
        if (norm(got) && norm(got) === norm(want)) novel[field] = typeof rule === 'string' ? simplifySelector(page, rule) : rule;
        else if (want) notes.push(`Left out the suggested ${field} rule: it gave "${norm(got).slice(0, 40)}" instead of "${norm(want).slice(0, 40)}".`);
      }
    } finally {
      page.dispose();
    }
  }
  // a page heading such as "Table of Contents" is not the novel's title: use the site title
  if (d.analysis.novel && /^(table of )?contents$|^index$/i.test(d.analysis.novel.data.title)) {
    novel.title = ['#site-title a', '.site-title a', '.site-title', 'meta:og:site_name'];
    notes.push('The page heading is "Table of Contents"; the novel title is taken from the site title.');
  }
  if (Object.keys(novel).length) def.novel = novel as SourceDefinition['novel'];
  if (d.analysis.suggestedRules.chapterList) {
    const list = d.analysis.suggestedRules.chapterList;
    const novelPage = engine.parse(d.novelHtml, d.novelUrl);
    try {
      def.chapterList = { ...list, ...(typeof list.list === 'string' ? { list: simplifySelector(novelPage, list.list) } : {}), order: 'auto' };
    } finally {
      novelPage.dispose();
    }
    notes.push(`Chapter links: ${String(def.chapterList.list)}.`);
  }
  const ch = chapterRules(d);
  if (Object.keys(ch.rules).length) def.chapter = ch.rules;
  notes.push(...ch.notes);
  return { definition: def, notes };
}

/** Definitions that build on a built-in crawler whose layout markers matched, even weakly. */
export function templateDefinitions(d: Discovery, base: Base): Array<{ definition: SourceDefinition; note: string }> {
  return d.layoutCandidates
    .filter((c) => c.score >= 0.3)
    .slice(0, 2)
    .map((c) => ({
      definition: { schema: 'folio-source/1', id: base.id, name: base.name, baseUrl: base.baseUrl, lang: base.lang, version: '1.0.0', extends: c.id },
      note: `The site resembles the built-in ${c.id} crawler (layout score ${c.score}).`,
    }));
}

/* ------------------------------------------------------------------------------------------ */
/* Repair strategies                                                                          */
/* ------------------------------------------------------------------------------------------ */

export interface Patch {
  label: string;
  explanation: string;
  apply(def: SourceDefinition): SourceDefinition;
}

const clone = (d: SourceDefinition): SourceDefinition => JSON.parse(JSON.stringify(d));

/**
 * Candidate corrections for the failed checks of a lab report, using the pages in the snapshot
 * (the novel page and the chapters the lab read).
 */
export function repairPatches(report: LabReport, def: SourceDefinition, snapshot: PageSnapshot, analysis?: SiteAnalysis): Patch[] {
  const failed = new Set(report.checks.filter((c) => !c.ok).map((c) => c.id));
  const patches: Patch[] = [];
  const samplePages = report.samples
    .map((s) => {
      const html = snapshot.html(s.url);
      return html ? engine.parse(html, s.url) : null;
    })
    .filter((p): p is Page => !!p);

  try {
    if (failed.has('content.clean') && report.contamination.length) {
      const filters = filtersFor(report.contamination);
      patches.push({
        label: 'Filter repeated boilerplate',
        explanation: `These lines appear in every chapter and are not story text, so they are filtered out: ${report.contamination.slice(0, 3).map((l) => `"${l.slice(0, 50)}"`).join(', ')}.`,
        apply: (d) => {
          const x = clone(d);
          x.chapter = { ...(x.chapter ?? {}), filters: [...(x.chapter?.filters ?? []), ...filters] };
          return x;
        },
      });
    }

    if (['content.samples', 'content.length', 'content.rules'].some((c) => failed.has(c)) && samplePages.length) {
      const el = contentElement(samplePages[0]);
      const sel = el ? stableSelector(el, samplePages[0], samplePages.slice(1)) : null;
      if (sel && sel !== def.chapter?.content) {
        patches.push({
          label: `Use "${sel}" for the chapter text`,
          explanation: `On the current pages the chapter text is inside "${sel}", which exists on every sampled chapter.`,
          apply: (d) => {
            const x = clone(d);
            x.chapter = { ...(x.chapter ?? {}), content: sel };
            return x;
          },
        });
      }
      if ((failed.has('content.samples') || failed.has('content.length')) && (def.chapter?.remove?.length || def.chapter?.filters?.length)) {
        patches.push({
          label: 'Drop the chapter cleaning rules',
          explanation: 'Chapters came out empty or too short; the remove/filter rules may be deleting the story text itself.',
          apply: (d) => {
            const x = clone(d);
            if (x.chapter) {
              delete x.chapter.remove;
              delete x.chapter.filters;
            }
            return x;
          },
        });
      }
      if (def.chapter?.content) {
        patches.push({
          label: 'Let the universal engine find the chapter text',
          explanation: 'The content rule no longer matches; without it the engine finds the text by its own strategies.',
          apply: (d) => {
            const x = clone(d);
            if (x.chapter) delete x.chapter.content;
            return x;
          },
        });
      }
    }

    if (failed.has('chapters.loads') || failed.has('chapters.count')) {
      for (const g of (analysis?.chapterGroups ?? []).filter((g) => g.chapterLike >= 3).slice(0, 2)) {
        const list = `${g.selector} a`;
        if (list === def.chapterList?.list) continue;
        patches.push({
          label: `Read chapter links from "${g.selector}"`,
          explanation: `The novel page has a group of ${g.chapterLike} chapter-like links in "${g.selector}".`,
          apply: (d) => {
            const x = clone(d);
            x.chapterList = { ...(x.chapterList ?? {}), list, url: 'css:self@href', title: 'css:self' };
            return x;
          },
        });
      }
      if (def.chapterList?.list) {
        patches.push({
          label: 'Detect the chapter list automatically',
          explanation: 'The chapter-list rule finds nothing; the engine can detect chapter links on its own.',
          apply: (d) => {
            const x = clone(d);
            delete x.chapterList;
            return x;
          },
        });
      }
    }

    if (failed.has('chapters.order')) {
      const current = def.chapterList?.order ?? 'auto';
      for (const order of (['asc', 'desc', 'auto'] as const).filter((o) => o !== current)) {
        patches.push({
          label: `Chapter order: ${order}`,
          explanation: `The chapters were not in reading order with order "${current}".`,
          apply: (d) => {
            const x = clone(d);
            x.chapterList = { ...(x.chapterList ?? {}), order };
            return x;
          },
        });
      }
    }

    if (failed.has('novel.title') || failed.has('novel.loads')) {
      for (const title of [['h1.entry-title', '.entry-title', 'h1'], ['meta:og:title'], ['#site-title a', '.site-title a', '.site-title', 'meta:og:site_name']]) {
        patches.push({
          label: `Novel title from ${title[0]}`,
          explanation: 'The novel title was missing or generic.',
          apply: (d) => {
            const x = clone(d);
            x.novel = { ...(x.novel ?? {}), title };
            return x;
          },
        });
      }
    }

    if ((failed.has('nav.next') || failed.has('nav.prev')) && (def.chapter?.next || def.chapter?.prev)) {
      patches.push({
        label: 'Detect next/previous links automatically',
        explanation: 'The navigation rules point to the wrong page; the engine detects next/previous links by their text and rel attributes.',
        apply: (d) => {
          const x = clone(d);
          if (x.chapter) {
            delete x.chapter.next;
            delete x.chapter.prev;
          }
          return x;
        },
      });
    }
  } finally {
    samplePages.forEach((p) => p.dispose());
  }
  return patches;
}
