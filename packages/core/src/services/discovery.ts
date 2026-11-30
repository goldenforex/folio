/**
 * Source discovery and cross-source novel search.
 *
 *  - analyze(url): fetch a public page and report what the engine can extract, with
 *    suggested rules (see @folio/engine analyzePage)
 *  - preview(): run user-edited rules against a page and show the result and diagnostics
 *  - buildDefinition()/save(): turn the tested rules into a custom source plugin
 *  - searchAll(): search every enabled source in parallel and group the same work
 */
import { engine, isExtractionError, normalizeTitle, type ExtractionRules, type NovelSummary, type SiteAnalysis } from '@folio/engine';
import { fillTemplate, listingRules, validateDefinition, type ListingDefinition, type SourceDefinition } from '@folio/plugins';
import { Database } from '../db/database';
import { Fetcher, FetchError } from '../net/fetcher';
import { SourceManager, SourceCallError, type InstalledSource } from './sources';
import { AUTO_SOURCE_ID } from './auto-source';
import { normalizeUrl } from './novels';

export interface DiscoveryError {
  code: string;
  message: string;
  diagnostics?: unknown;
}

export type PreviewKind = 'novel' | 'chapterList' | 'chapter' | 'listing';

export interface SearchHit extends NovelSummary {
  sourceId: string;
  sourceName: string;
  novelId: number | null;
  inLibrary: boolean;
}

export interface WorkGroup {
  key: string;
  title: string;
  author?: string;
  coverUrl?: string;
  description?: string;
  hits: SearchHit[];
}

function toError(e: unknown): DiscoveryError {
  if (e instanceof FetchError) return { code: e.code, message: e.message };
  if (isExtractionError(e)) return { code: e.code, message: e.message, diagnostics: e.diagnostics };
  if (e instanceof SourceCallError) return { code: e.code, message: e.message, diagnostics: e.diagnostics };
  return { code: 'INTERNAL', message: (e as Error)?.message ?? String(e) };
}

export class DiscoveryService {
  constructor(private readonly db: Database, private readonly fetcher: Fetcher, private readonly sources: SourceManager) {}

  async analyze(url: string): Promise<{ ok: true; analysis: SiteAnalysis; claimedBy: string | null } | { ok: false; error: DiscoveryError }> {
    try {
      const res = await this.fetcher.fetchText(url, { fresh: true });
      const page = engine.parse(res.text, res.url);
      try {
        return { ok: true, analysis: engine.analyze(page), claimedBy: await this.sources.findForUrl(res.url) };
      } finally {
        page.dispose();
      }
    } catch (e) {
      return { ok: false, error: toError(e) };
    }
  }

  /** Run rules against one page (fetched through the cache, so repeated previews are fast). */
  async preview(input: { url: string; kind: PreviewKind; rules: ExtractionRules; method?: 'GET' | 'POST'; body?: string }): Promise<{ ok: true; data: unknown; diagnostics: unknown } | { ok: false; error: DiscoveryError }> {
    try {
      const res = await this.fetcher.fetchText(input.url, { method: input.method, body: input.body, headers: input.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined });
      const page = engine.parse(res.text, res.url);
      try {
        switch (input.kind) {
          case 'novel': {
            const r = engine.novel(page, input.rules.novel);
            return { ok: true, data: r.data, diagnostics: r.diagnostics };
          }
          case 'chapterList': {
            const r = engine.chapterList(page, input.rules.chapterList);
            return { ok: true, data: r.data, diagnostics: r.diagnostics };
          }
          case 'chapter': {
            const r = engine.chapterPage(page, { rules: input.rules.chapter });
            return { ok: true, data: r.data, diagnostics: r.diagnostics };
          }
          case 'listing': {
            const r = engine.listing(page, input.rules.listing);
            return { ok: true, data: r.data, diagnostics: r.diagnostics };
          }
        }
      } finally {
        page.dispose();
      }
    } catch (e) {
      return { ok: false, error: toError(e) };
    }
  }

  /** Assemble a source definition from tested rules. Returns validation errors if any. */
  buildDefinition(input: {
    id?: string;
    name: string;
    baseUrl: string;
    lang?: string;
    rules: ExtractionRules;
    search?: { url: string; method?: 'GET' | 'POST'; body?: string };
    popular?: { url: string };
    rateLimit?: { requests: number; perSeconds: number };
  }): { definition?: SourceDefinition; errors: string[] } {
    let host = 'site';
    try {
      host = new URL(input.baseUrl).hostname.replace(/^www\./, '');
    } catch {
      /* validation reports it */
    }
    const listing = (t: { url: string; method?: 'GET' | 'POST'; body?: string }): ListingDefinition => {
      const l = input.rules.listing ?? {};
      return { url: t.url, method: t.method, body: t.body, list: l.list, link: l.url, title: l.title, cover: l.cover, author: l.author, description: l.description, latestChapter: l.latestChapter };
    };
    const def: SourceDefinition = {
      schema: 'folio-source/1',
      id: input.id ?? `custom.${host.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`.slice(0, 64),
      name: input.name,
      baseUrl: input.baseUrl.replace(/\/$/, ''),
      lang: input.lang ?? 'en',
      version: '1.0.0',
      description: `Custom source for ${host}, created with the Folio source creator.`,
      rateLimit: input.rateLimit ?? { requests: 1, perSeconds: 1 },
      ...(input.search?.url ? { search: listing(input.search) } : {}),
      ...(input.popular?.url ? { popular: listing(input.popular) } : {}),
      ...(input.rules.novel && Object.keys(input.rules.novel).length ? { novel: input.rules.novel } : {}),
      ...(input.rules.chapterList && Object.keys(input.rules.chapterList).length ? { chapterList: input.rules.chapterList } : {}),
      ...(input.rules.chapter && Object.keys(input.rules.chapter).length ? { chapter: input.rules.chapter } : {}),
    };
    return validateDefinition(def);
  }

  async save(def: SourceDefinition): Promise<InstalledSource> {
    return this.sources.install(JSON.stringify(def, null, 2), 'discovery', { allowDowngrade: true });
  }

  /** Try a search template of an unsaved definition. */
  async previewSearch(template: { url: string; method?: 'GET' | 'POST'; body?: string }, baseUrl: string, query: string, rules: ExtractionRules) {
    const vars = { baseUrl, query, page: 1 };
    const url = fillTemplate(template.url, vars);
    const body = template.body ? fillTemplate(template.body, vars) : undefined;
    return this.preview({ url, kind: 'listing', rules: { listing: rules.listing }, method: template.method, body });
  }

  /** Search all enabled searchable sources (or the given ones) in parallel. */
  async searchAll(query: string, sourceIds?: string[]): Promise<{ groups: WorkGroup[]; perSource: Array<{ sourceId: string; sourceName: string; count: number; error?: DiscoveryError; hasNext: boolean }> }> {
    const targets = this.sources
      .list()
      .filter((s) => s.enabled && s.id !== AUTO_SOURCE_ID && s.manifest?.capabilities.search && (!sourceIds || sourceIds.includes(s.id)));
    const perSource: Array<{ sourceId: string; sourceName: string; count: number; error?: DiscoveryError; hasNext: boolean }> = [];
    const hits: SearchHit[] = [];
    const queue = [...targets];
    const worker = async () => {
      while (queue.length) {
        const s = queue.shift()!;
        try {
          const r = await this.sources.search(s.id, query, 1, { timeoutMs: 45_000 });
          for (const item of r.items) hits.push(this.annotate(s, item));
          perSource.push({ sourceId: s.id, sourceName: s.name, count: r.items.length, hasNext: r.hasNext });
        } catch (e) {
          perSource.push({ sourceId: s.id, sourceName: s.name, count: 0, error: toError(e), hasNext: false });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    return { groups: groupWorks(hits), perSource };
  }

  annotate(s: { id: string; name: string }, item: NovelSummary): SearchHit {
    const row = this.db.get<{ id: number; in_library: number; cover_url: string | null; author: string | null }>('SELECT id, in_library, cover_url, author FROM novels WHERE source_id = ? AND url = ?', s.id, normalizeUrl(item.url));
    // sources whose result lists carry no cover still show the cover Folio already knows
    return { ...item, coverUrl: item.coverUrl ?? row?.cover_url ?? undefined, author: item.author ?? row?.author ?? undefined, sourceId: s.id, sourceName: s.name, novelId: row?.id ?? null, inLibrary: !!row?.in_library };
  }
}

/** Group hits of the same work (same normalised title, compatible author) across sources. */
export function groupWorks(hits: SearchHit[]): WorkGroup[] {
  const groups: WorkGroup[] = [];
  for (const h of hits) {
    const key = normalizeTitle(h.title);
    const author = h.author ? normalizeTitle(h.author) : '';
    const g = groups.find((x) => x.key === key && (!author || !x.author || normalizeTitle(x.author) === author));
    if (g) {
      if (!g.hits.some((x) => x.sourceId === h.sourceId && x.url === h.url)) g.hits.push(h);
      g.coverUrl ??= h.coverUrl;
      g.author ??= h.author;
      g.description ??= h.description;
    } else groups.push({ key, title: h.title, author: h.author, coverUrl: h.coverUrl, description: h.description, hits: [h] });
  }
  return groups;
}

export { listingRules };
