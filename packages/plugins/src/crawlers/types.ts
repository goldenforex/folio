/**
 * Website-specific crawlers.
 *
 * A crawler holds everything Folio knows about one website layout: which hosts use it, how to
 * recognise its pages, its metadata / chapter-list / chapter selectors, pagination and
 * next/previous navigation, URL normalisation and site-specific cleaning. It is mostly
 * declarative (a partial source definition); layouts that need more (AJAX chapter lists, form
 * searches, hidden promo lines) add a script that runs in the QuickJS sandbox, never with
 * Node.js privileges.
 *
 * A crawler becomes a working source when a definition `extends` it (installed by the user, or
 * created automatically when the registry recognises a site), so every source service
 * (updates, downloads, sign-in, logs, health) applies unchanged. Anything a crawler's rules miss
 * falls back to the universal extraction engine, and the fallback is reported in diagnostics.
 */
import type { Page } from '@folio/engine';
import type { SourceDefinition } from '../definition';

/**
 * How to recognise a layout from one of its pages. Each matched marker adds its weight to the
 * score (capped at 1). Weights are chosen so that markers unique to the layout reach the
 * threshold together, while generic ones (a WordPress path, a common class) only support them.
 */
export interface CrawlerFingerprint {
  /** CSS selectors present on the page. */
  selectors?: Array<[selector: string, weight: number]>;
  /** Regexes over the page's raw HTML (theme paths, generator tags, script names). */
  html?: Array<[pattern: string, weight: number]>;
  /** Regexes over the page URL. */
  url?: Array<[pattern: string, weight: number]>;
  /** At least `min` elements match the selector (e.g. a table of contents full of links). */
  counts?: Array<[selector: string, min: number, weight: number]>;
  /** Minimum score for choosing this crawler on a site it has no domain entry for. Default 0.6. */
  threshold?: number;
  /** Breaks ties between equal scores; generic layouts use a negative priority. Default 0. */
  priority?: number;
}

export interface WebsiteCrawler {
  /** Stable id, used as `extends:` in definitions, e.g. "madara". */
  id: string;
  name: string;
  description: string;
  /**
   * Hosts known to use this layout. The built-in crawlers ship without domain lists: they are
   * chosen by fingerprint, or for the hosts the user maps to them.
   */
  domains: string[];
  fingerprint: CrawlerFingerprint;
  /** Default values of `params` for the crawler's script. */
  params: Record<string, unknown>;
  /** The crawler's configuration: selectors, pagination, navigation, URL rules, cleaning, script. */
  definition: Partial<SourceDefinition>;
}

export interface LayoutMatch {
  score: number;
  evidence: string[];
}

/** Score how well a page matches a crawler's layout. */
export function detectLayout(fp: CrawlerFingerprint, page: Page): LayoutMatch {
  const evidence: string[] = [];
  let score = 0;
  const doc = page.document;
  const html = page.html.length > 400_000 ? page.html.slice(0, 400_000) : page.html;
  for (const [sel, w] of fp.selectors ?? []) {
    let hit = false;
    try {
      hit = !!doc.querySelector(sel);
    } catch {
      hit = false; // an invalid selector never matches
    }
    if (hit) {
      score += w;
      evidence.push(`element ${sel}`);
    }
  }
  for (const [re, w] of fp.html ?? []) {
    if (new RegExp(re, 'i').test(html)) {
      score += w;
      evidence.push(`markup /${re}/`);
    }
  }
  for (const [re, w] of fp.url ?? []) {
    if (new RegExp(re, 'i').test(page.url)) {
      score += w;
      evidence.push(`URL /${re}/`);
    }
  }
  for (const [sel, min, w] of fp.counts ?? []) {
    let n = 0;
    try {
      n = doc.querySelectorAll(sel).length;
    } catch {
      n = 0;
    }
    if (n >= min) {
      score += w;
      evidence.push(`${n} × ${sel}`);
    }
  }
  return { score: Math.min(1, Math.round(score * 100) / 100), evidence };
}
