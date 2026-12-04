/**
 * The crawler registry: every built-in website crawler, and how one is chosen for a URL.
 *
 * Selection, from most to least specific:
 *  1. domain      the URL's host is mapped to a crawler (its `domains`, or a mapping the user added)
 *  2. fingerprint a page from the URL matches a crawler's layout fingerprint above its threshold
 *  3. none        no crawler applies; the caller uses the universal extraction engine
 *
 * (Installed sources that claim a URL come before all of this; that check lives in the core's
 * SourceManager, which owns installed sources.)
 */
import type { Page } from '@folio/engine';
import { blogger } from './blogger';
import { freewebnovel } from './freewebnovel';
import { madara } from './madara';
import { mangastream } from './mangastream';
import { novelfull } from './novelfull';
import { novelmtl } from './novelmtl';
import { novelpub } from './novelpub';
import { wpcategory } from './wpcategory';
import { wptoc } from './wptoc';
import { detectLayout, type LayoutMatch, type WebsiteCrawler } from './types';

export { detectLayout, type CrawlerFingerprint, type LayoutMatch, type WebsiteCrawler } from './types';

export const BUILTIN_CRAWLERS: readonly WebsiteCrawler[] = [madara, novelfull, novelmtl, novelpub, freewebnovel, mangastream, wpcategory, blogger, wptoc];

export interface CrawlerSelection {
  crawler: WebsiteCrawler | null;
  reason: 'domain' | 'fingerprint' | 'none';
  /** 1 for a domain match, the layout score for a fingerprint match. */
  score: number;
  /** What matched (domain, or layout markers). */
  evidence: string[];
  /** Every crawler that scored above zero, best first, for diagnostics. */
  candidates: Array<{ id: string; score: number }>;
}

/** Lower-case host without "www." and without a default port. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/:(80|443)$/, '');
}

function hostOf(url: string): string {
  try {
    return normalizeHost(new URL(url).host);
  } catch {
    return '';
  }
}

export class CrawlerRegistry {
  private crawlers = new Map<string, WebsiteCrawler>();
  /** host (or "*.suffix") -> crawler id */
  private domains = new Map<string, string>();

  constructor(crawlers: readonly WebsiteCrawler[] = BUILTIN_CRAWLERS) {
    for (const c of crawlers) this.register(c);
  }

  register(crawler: WebsiteCrawler): void {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(crawler.id)) throw new Error(`Invalid crawler id "${crawler.id}"`);
    this.crawlers.set(crawler.id, crawler);
    for (const d of crawler.domains) this.domains.set(normalizeHost(d), crawler.id);
  }

  /** Map hosts to a crawler, e.g. a site the user knows runs the Madara theme. "*.example.com" covers subdomains. */
  addDomains(crawlerId: string, hosts: string[]): void {
    if (!this.crawlers.has(crawlerId)) throw new Error(`Unknown crawler "${crawlerId}"`);
    for (const h of hosts) this.domains.set(normalizeHost(h), crawlerId);
  }

  /** Replace every user mapping with this set (keeps the crawlers' own `domains`). */
  setDomainMap(map: Record<string, string>): void {
    this.domains.clear();
    for (const c of this.crawlers.values()) for (const d of c.domains) this.domains.set(normalizeHost(d), c.id);
    for (const [host, id] of Object.entries(map)) if (this.crawlers.has(id)) this.domains.set(normalizeHost(host), id);
  }

  domainMap(): Record<string, string> {
    return Object.fromEntries(this.domains);
  }

  list(): WebsiteCrawler[] {
    return [...this.crawlers.values()];
  }

  get(id: string): WebsiteCrawler | undefined {
    return this.crawlers.get(id);
  }

  /** The crawler mapped to this URL's host (exact host first, then the closest "*.suffix"). */
  forUrl(url: string): WebsiteCrawler | undefined {
    const host = hostOf(url);
    if (!host) return undefined;
    const exact = this.domains.get(host);
    if (exact) return this.crawlers.get(exact);
    const parts = host.split('.');
    for (let i = 1; i < parts.length - 1; i++) {
      const id = this.domains.get(`*.${parts.slice(i).join('.')}`);
      if (id) return this.crawlers.get(id);
    }
    return undefined;
  }

  /** Every crawler's layout score for a page, best first (ties broken by priority). */
  detect(page: Page): Array<LayoutMatch & { crawler: WebsiteCrawler }> {
    return this.list()
      .map((crawler) => ({ crawler, ...detectLayout(crawler.fingerprint, page) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score || (b.crawler.fingerprint.priority ?? 0) - (a.crawler.fingerprint.priority ?? 0));
  }

  /** Choose a crawler for a URL, using a page from it (when given) to recognise the layout. */
  select(url: string, page?: Page): CrawlerSelection {
    const mapped = this.forUrl(url);
    if (mapped) return { crawler: mapped, reason: 'domain', score: 1, evidence: [`${hostOf(url)} is mapped to ${mapped.id}`], candidates: [{ id: mapped.id, score: 1 }] };
    if (!page) return { crawler: null, reason: 'none', score: 0, evidence: [], candidates: [] };
    const ranked = this.detect(page);
    const candidates = ranked.map((m) => ({ id: m.crawler.id, score: m.score }));
    const best = ranked[0];
    if (best && best.score >= (best.crawler.fingerprint.threshold ?? 0.6)) {
      return { crawler: best.crawler, reason: 'fingerprint', score: best.score, evidence: best.evidence, candidates };
    }
    return { crawler: null, reason: 'none', score: best?.score ?? 0, evidence: best ? [`best match ${best.crawler.id} scored ${best.score}, below its threshold ${best.crawler.fingerprint.threshold ?? 0.6}`] : ['no layout markers matched'], candidates };
  }
}

/** Crawlers by id, for `extends:` in definitions. "wordpress" is lightnovel-crawler's name for Madara. */
export const CRAWLERS_BY_ID: Readonly<Record<string, WebsiteCrawler>> = Object.freeze({
  ...Object.fromEntries(BUILTIN_CRAWLERS.map((c) => [c.id, c])),
  wordpress: madara,
});
