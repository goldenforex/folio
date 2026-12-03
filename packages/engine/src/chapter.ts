/**
 * Chapter content extraction with an ordered fallback chain:
 *
 *   1. configured selectors (each fallback in the rule is a separate attempt)
 *   2. semantic HTML / well-known content containers
 *   3. text-density heuristic
 *   4. Mozilla Readability
 *   5. structured metadata (JSON-LD articleBody / text)
 *   6. embedded JSON (Next.js/Nuxt payloads, JS variables holding the chapter HTML)
 *   7. source-specific parsers supplied by the plugin layer
 *   8. otherwise: ExtractionError with every attempt recorded
 *
 * Every candidate is cleaned and quality-checked; a candidate that is empty, too short or
 * looks like a locked-chapter notice never counts as success.
 */
import { Readability } from '@mozilla/readability';
import { Page, textOf } from './dom';
import { DiagnosticsRecorder, ExtractionError } from './diagnostics';
import { assessContent, cleanContent, CleanResult, QualityVerdict, scoreContentCandidates, SEMANTIC_CONTENT_SELECTORS } from './content';
import { evalNodes, evalString, htmlToElement, JsonScope } from './selectors';
import { findJsonLdNode } from './structured';
import { findNextChapter, findNextPage, findPrevChapter } from './pagination';
import { CHAPTER_TEXT } from './chapters';
import { normalizeSpace, stripSiteSuffix } from './text';
import type { ChapterContent, ChapterRules, ExtractionErrorCode, ExtractionResult, FieldRule, RuleObject } from './types';

export interface ContentStrategy {
  name: string;
  /** 'first' runs before every built-in strategy, 'last' (default) after them. */
  position?: 'first' | 'last';
  run(page: Page): Element | string | undefined | null;
}

export interface ChapterOptions {
  rules?: ChapterRules;
  strategies?: ContentStrategy[];
  /** Known chapter title (from the chapter list), used for title fallback and de-duplication. */
  knownTitle?: string;
}

interface Candidate {
  strategy: string;
  el: Element;
  /** Explanation when el is null (strategy produced nothing). */
  detail?: string;
}

function combineSiblings(page: Page, els: Element[]): Element {
  if (els.length === 1) return els[0];
  const wrap = page.document.createElement('div');
  for (const e of els) wrap.appendChild(e.cloneNode(true));
  return wrap;
}

function* ruleCandidates(page: Page, rule: FieldRule): Generator<Candidate> {
  const list = (Array.isArray(rule) ? rule : [rule]) as Array<string | RuleObject>;
  for (const [i, r] of list.entries()) {
    const label = `rule[${i}] ${typeof r === 'string' ? r : r.select}`;
    const nodes = evalNodes(page, page.document, r).filter((n): n is Element => !(n instanceof JsonScope));
    if (!nodes.length) {
      yield { strategy: label, el: null as unknown as Element };
      continue;
    }
    // many sibling paragraphs (e.g. "div.text > p") form one chapter body
    const sameParent = nodes.length > 1 && nodes.every((n) => n.parentElement === nodes[0].parentElement);
    if (sameParent || nodes.every((n) => n.tagName === 'P')) yield { strategy: label, el: combineSiblings(page, nodes) };
    else for (const n of nodes) yield { strategy: label, el: n };
  }
}

function readabilityCandidate(page: Page): Element | undefined {
  const clone = page.document.cloneNode(true) as Document;
  const article = new Readability(clone, { charThreshold: 200, keepClasses: true }).parse();
  if (!article?.content) return undefined;
  return htmlToElement(page, article.content);
}

const CONTENT_KEYS = ['content', 'chapterContent', 'chapter_content', 'body', 'html', 'text', 'contentHtml', 'articleBody'];

/** Deep-scan embedded JSON for the longest string stored under a content-like key. */
function embeddedContent(page: Page): string | undefined {
  const roots: unknown[] = [];
  for (const loc of ['script#__NEXT_DATA__', 'var(window.__NUXT__)', 'var(window.__INITIAL_STATE__)', 'var(__INITIAL_STATE__)', 'var(window.__DATA__)', 'var(chapterData)']) {
    const v = page.embedded(loc);
    if (v !== undefined) roots.push(v);
  }
  page.document.querySelectorAll('script[type="application/json"]').forEach((s) => {
    try {
      roots.push(JSON.parse(s.textContent ?? ''));
    } catch {
      /* not JSON */
    }
  });
  let best: string | undefined;
  const visit = (v: unknown, key: string, depth: number) => {
    if (depth > 30 || v == null) return;
    if (typeof v === 'string') {
      if (CONTENT_KEYS.includes(key) && v.length > 200 && (!best || v.length > best.length)) best = v;
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x) => visit(x, key, depth + 1));
      return;
    }
    if (typeof v === 'object') for (const [k, val] of Object.entries(v as object)) visit(val, k, depth + 1);
  };
  roots.forEach((r) => visit(r, '', 0));
  return best;
}

function* builtInCandidates(page: Page): Generator<Candidate> {
  const doc = page.document;
  const none = (strategy: string, detail: string): Candidate => ({ strategy, el: null as unknown as Element, detail });
  let semantic = 0;
  for (const sel of SEMANTIC_CONTENT_SELECTORS) {
    const el = doc.querySelector(sel);
    if (el && textOf(el).length > 0) {
      semantic++;
      yield { strategy: `semantic ${sel}`, el };
    }
  }
  if (!semantic) yield none('semantic', 'no well-known content container on the page');
  const scored = scoreContentCandidates(doc, 3);
  for (const { el, score } of scored) yield { strategy: `heuristic score=${score.toFixed(0)}`, el };
  if (!scored.length) yield none('heuristic', 'no block of prose found');
  const r = readabilityCandidate(page);
  if (r) yield { strategy: 'readability', el: r };
  else yield none('readability', 'Readability found no article');
  const ld = findJsonLdNode(page.jsonLd, ['Chapter', 'Article', 'CreativeWork', 'BlogPosting', 'NewsArticle', 'WebPage']);
  const body = ld?.articleBody ?? ld?.text;
  if (typeof body === 'string' && body.trim()) yield { strategy: 'json-ld articleBody', el: htmlToElement(page, body) };
  else yield none('json-ld', 'no articleBody in structured data');
  const emb = embeddedContent(page);
  if (emb) yield { strategy: 'embedded-json', el: htmlToElement(page, emb) };
  else yield none('embedded-json', 'no chapter text in embedded JSON');
}

function chapterTitle(page: Page, rules: ChapterRules | undefined, contentEl: Element | undefined, known?: string): { title?: string; strategy: string } {
  if (rules?.title) {
    const t = evalString(page, page.document, rules.title);
    if (t) return { title: t, strategy: 'rule' };
  }
  const doc = page.document;
  const headings = Array.from(doc.querySelectorAll('h1, h2, h3, .chapter-title, .chr-title, .entry-title, .title'));
  const chapterish = headings.find((h) => CHAPTER_TEXT.test(textOf(h)) && textOf(h).length < 200);
  if (chapterish) return { title: textOf(chapterish), strategy: 'heading' };
  if (contentEl) {
    const inner = contentEl.querySelector('h1, h2, h3, h4');
    if (inner && textOf(inner).length < 200) return { title: textOf(inner), strategy: 'content-heading' };
  }
  if (known) return { title: known, strategy: 'chapter-list' };
  const og = page.meta('og:title');
  if (og) return { title: stripSiteSuffix(og, page.meta('og:site_name')), strategy: 'opengraph' };
  if (page.title) return { title: stripSiteSuffix(page.title, page.meta('og:site_name')), strategy: 'document-title' };
  return { strategy: 'none' };
}

const CODE_RANK: Record<string, number> = { CHAPTER_LOCKED: 3, CONTENT_TOO_SHORT: 2, EMPTY_CONTENT: 1 };

/** Extract one page of chapter content. */
export function extractChapterPage(page: Page, opts: ChapterOptions = {}): ExtractionResult<ChapterContent> {
  const rec = new DiagnosticsRecorder(page.url, 'chapter');
  const rules = opts.rules ?? {};
  const minLength = rules.minLength ?? 80;

  // Anti-bot interstitials and JS-only shells are reported, never "extracted".
  const blocked = detectBlocked(page);
  if (blocked) {
    rec.step('preflight', false, blocked.reason);
    throw new ExtractionError(blocked.code, blocked.reason, rec.finish());
  }

  const titleGuess = chapterTitle(page, rules, undefined, opts.knownTitle).title;
  const first = (opts.strategies ?? []).filter((s) => s.position === 'first');
  const last = (opts.strategies ?? []).filter((s) => s.position !== 'first');

  function* allCandidates(): Generator<Candidate> {
    for (const s of first) yield* custom(s);
    if (rules.content) yield* ruleCandidates(page, rules.content);
    yield* builtInCandidates(page);
    for (const s of last) yield* custom(s);
  }
  function* custom(s: ContentStrategy): Generator<Candidate> {
    let out: Element | string | undefined | null;
    try {
      out = s.run(page);
    } catch (e) {
      rec.step(`parser ${s.name}`, false, `threw: ${(e as Error).message}`);
      return;
    }
    if (!out) {
      rec.step(`parser ${s.name}`, false, 'returned nothing');
      return;
    }
    yield { strategy: `parser ${s.name}`, el: typeof out === 'string' ? htmlToElement(page, out) : out };
  }

  let worst: QualityVerdict | undefined;
  let chosen: { cand: Candidate; result: CleanResult } | undefined;
  let attempts = 0;
  const seen = new Set<Element>();
  try {
    for (const cand of allCandidates()) {
      if (!cand.el) {
        rec.step(cand.strategy, false, cand.detail ?? 'selector matched nothing');
        continue;
      }
      if (seen.has(cand.el)) continue;
      seen.add(cand.el);
      if (++attempts > 40) break;
      const result = cleanContent(page, cand.el, { remove: rules.remove, filters: rules.filters, images: rules.images, title: titleGuess });
      const verdict = assessContent(result, minLength);
      rec.step(cand.strategy, verdict.ok, verdict.reason);
      if (verdict.ok) {
        chosen = { cand, result };
        break;
      }
      if (!worst || (CODE_RANK[verdict.code!] ?? 0) > (CODE_RANK[worst.code!] ?? 0)) worst = verdict;
      // A rule that explicitly targets a locked notice is authoritative: stop early.
      if (verdict.code === 'CHAPTER_LOCKED' && cand.strategy.startsWith('rule')) break;
    }
  } catch (e) {
    if ((e as Error).name === 'RuleError') {
      rec.step('rule', false, (e as Error).message);
      throw new ExtractionError('INVALID_RULE', (e as Error).message, rec.finish());
    }
    throw e;
  }

  if (!chosen) {
    const code: ExtractionErrorCode = (worst?.code as ExtractionErrorCode) ?? 'EMPTY_CONTENT';
    const msg =
      code === 'CHAPTER_LOCKED'
        ? 'This chapter is locked or requires an account on the source site. Folio does not bypass access restrictions.'
        : code === 'CONTENT_TOO_SHORT'
          ? `Chapter text could not be extracted: the best candidate had too little text (${worst?.reason}).`
          : 'Chapter text could not be extracted: no strategy found a content container.';
    throw new ExtractionError(code, msg, rec.finish());
  }

  rec.source('content', chosen.cand.strategy);
  const t = chapterTitle(page, rules, chosen.cand.el, opts.knownTitle);
  if (t.title) rec.source('title', t.strategy);
  const nextUrl = findNextChapter(page, rules.next);
  const prevUrl = findPrevChapter(page, rules.prev);
  if (chosen.result.wordCount < 150) rec.warn(`Short chapter: ${chosen.result.wordCount} words.`);

  return {
    data: {
      url: page.url,
      title: t.title,
      html: chosen.result.html,
      text: chosen.result.text,
      wordCount: chosen.result.wordCount,
      paragraphs: chosen.result.paragraphs,
      nextUrl,
      prevUrl,
      pages: 1,
    },
    diagnostics: rec.finish(),
  };
}

export function detectBlocked(page: Page): { code: 'BLOCKED' | 'JS_REQUIRED'; reason: string } | null {
  const title = page.title.toLowerCase();
  const html = page.html.slice(0, 20000);
  if (
    /just a moment|attention required|access denied|ddos-guard|checking your browser|verify you are human/.test(title) ||
    /cf-chl-|challenge-platform|cf_chl_opt|g-recaptcha|h-captcha|hcaptcha\.com|turnstile/.test(html)
  ) {
    return { code: 'BLOCKED', reason: 'The site answered with a "verify you are human" check instead of the chapter. Folio does not solve these automatically: pass it yourself in the source\'s "Sign-in & access" section, and Folio will reuse that session.' };
  }
  const scripts = page.document.querySelectorAll('script').length;
  if (page.bodyTextLength < 200 && scripts >= 3 && page.document.querySelector('#root, #app, #__next, #__nuxt, [data-reactroot]')) {
    const hasData = page.embedded('script#__NEXT_DATA__') !== undefined || page.embedded('var(window.__NUXT__)') !== undefined;
    if (!hasData) return { code: 'JS_REQUIRED', reason: 'The page is rendered by JavaScript in the browser and contains no readable text. Unsupported without a JSON endpoint rule.' };
  }
  return null;
}

/** Loads a URL and returns a parsed page. Supplied by the caller; the engine performs no I/O. */
export type PageLoader = (url: string) => Promise<Page>;

/**
 * Extract a chapter that may be split over several pages, following in-chapter pagination
 * (rule or auto-detected) and merging the pages into one chapter.
 */
export async function extractChapter(first: Page, load: PageLoader, opts: ChapterOptions = {}): Promise<ExtractionResult<ChapterContent>> {
  const res = extractChapterPage(first, opts);
  const pag = opts.rules?.pagination;
  if (pag?.auto === false && !pag.next) return res;
  const maxPages = pag?.maxPages ?? 20;
  const visited = new Set([first.url]);
  const htmlParts = [res.data.html];
  const textParts = [res.data.text];
  let words = res.data.wordCount;
  let paragraphs = res.data.paragraphs;
  let nextChapter = res.data.nextUrl;
  let current = first;
  let pages = 1;
  while (pages < maxPages) {
    const nextPage = findNextPage(current, 'chapter', pag?.next);
    if (!nextPage || visited.has(nextPage) || nextPage === nextChapter) break;
    visited.add(nextPage);
    const p = await load(nextPage);
    try {
      // continuation pages may legitimately be short
      const part = extractChapterPage(p, { ...opts, rules: { ...opts.rules, minLength: 1 }, knownTitle: res.data.title });
      if (part.data.text === textParts[textParts.length - 1]) break; // the site served the same page again
      htmlParts.push(part.data.html);
      textParts.push(part.data.text);
      words += part.data.wordCount;
      paragraphs += part.data.paragraphs;
      if (part.data.nextUrl) nextChapter = part.data.nextUrl;
      res.diagnostics.steps.push({ strategy: `page ${pages + 1}`, ok: true, detail: `${nextPage}: ${part.data.paragraphs} paragraphs` });
      pages++;
    } catch (e) {
      res.diagnostics.steps.push({ strategy: `page ${pages + 1}`, ok: false, detail: `${nextPage}: ${(e as Error).message}` });
      res.diagnostics.warnings.push(`Page ${pages + 1} of this chapter could not be extracted; the chapter may be incomplete.`);
      if (current !== first) current.dispose();
      current = p;
      break;
    }
    if (current !== first) current.dispose();
    current = p;
  }
  if (current !== first) current.dispose();
  res.data = {
    ...res.data,
    html: htmlParts.join('\n'),
    text: textParts.join('\n\n'),
    wordCount: words,
    paragraphs,
    nextUrl: nextChapter,
    pages,
  };
  return res;
}

export function chapterTitleOf(page: Page): string | undefined {
  return normalizeSpace(chapterTitle(page, undefined, undefined).title) || undefined;
}
