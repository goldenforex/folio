/**
 * Turns a declarative SourceDefinition (JSON/YAML) into a SourcePlugin.
 *
 * All extraction goes through @folio/engine using the definition's rules, so every engine
 * fallback (semantic containers, JSON-LD, embedded JSON, heuristics) still applies when a rule
 * stops matching. Optional sandboxed script hooks act as source-specific parsers.
 */
import {
  ExtractionError,
  parseChapterNumber,
  parseDate,
  findNextPage,
  evalString,
  orderChapters,
  type ChapterRef,
  type ContentStrategy,
  type NovelMetadata,
  type NovelSummary,
  type Page,
} from '@folio/engine';
import { fillTemplate, listingRules, type ListingDefinition, type SourceDefinition } from './definition';
import { ScriptSandbox } from './sandbox';
import {
  SourceError,
  type FetchInit,
  type ListingKind,
  type PagedResult,
  type SourceContext,
  type SourceManifest,
  type SourcePlugin,
  type SourceResult,
} from './types';

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function manifestFromDefinition(def: SourceDefinition): SourceManifest {
  const extraction = new Set<string>();
  const scan = (v: unknown) => {
    if (typeof v === 'string') {
      const m = /^(css|xpath|meta|jsonld|json|regex):/.exec(v);
      extraction.add(m ? (m[1] === 'json' ? 'embedded-json' : m[1] === 'jsonld' ? 'json-ld' : m[1]) : v.startsWith('$') ? 'embedded-json' : 'css');
    } else if (Array.isArray(v)) v.forEach(scan);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.select === 'string') scan(o.select);
      else Object.entries(o).forEach(([k, x]) => k !== 'url' && k !== 'body' && k !== 'headers' && k !== 'statusMap' && scan(x));
    }
  };
  scan({ search: def.search, popular: def.popular, latest: def.latest, novel: def.novel, chapterList: def.chapterList, chapter: def.chapter });
  extraction.add('auto');
  if (def.script) extraction.add('script');
  return {
    id: def.id,
    name: def.name,
    baseUrl: def.baseUrl,
    lang: def.lang,
    version: def.version,
    description: def.description,
    icon: def.icon,
    nsfw: def.nsfw ?? false,
    kind: 'declarative',
    capabilities: { search: !!def.search, popular: !!def.popular, latest: !!def.latest, genres: !!def.genres },
    extraction: [...extraction].filter((e) => !['GET', 'POST'].includes(e)).sort(),
    settings: def.settings ?? [],
    rateLimit: def.rateLimit,
    hosts: def.hosts,
    genres: def.genres?.options,
  };
}

export class DeclarativeSource implements SourcePlugin {
  readonly manifest: SourceManifest;

  private constructor(readonly definition: SourceDefinition, private readonly sandbox: ScriptSandbox | null) {
    this.manifest = manifestFromDefinition(definition);
  }

  static async create(def: SourceDefinition, opts: { scriptTimeoutMs?: number; log?: (m: string) => void } = {}): Promise<DeclarativeSource> {
    const sandbox = def.script ? await ScriptSandbox.create(def.script, def.id, { timeoutMs: opts.scriptTimeoutMs, log: opts.log }) : null;
    return new DeclarativeSource(def, sandbox);
  }

  matches(url: string): boolean {
    const h = hostOf(url);
    return !!h && (h === hostOf(this.definition.baseUrl) || (this.definition.hosts ?? []).some((x) => x.replace(/^www\./, '') === h));
  }

  private request(t: { url: string; method?: 'GET' | 'POST'; body?: string; headers?: Record<string, string>; zeroBasedPages?: boolean }, ctx: SourceContext, vars: { query?: string; page?: number; genre?: string; novelUrl?: string }): { url: string; init: FetchInit } {
    const base = { baseUrl: this.definition.baseUrl, settings: ctx.settings, zeroBasedPages: t.zeroBasedPages, ...vars };
    const url = fillTemplate(t.url, base);
    const init: FetchInit = { method: t.method ?? 'GET', headers: { ...(this.definition.headers ?? {}), ...(t.headers ?? {}) } };
    if (t.method === 'POST' && t.body !== undefined) {
      init.body = fillTemplate(t.body, base);
      if (!Object.keys(init.headers!).some((k) => k.toLowerCase() === 'content-type')) init.headers!['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    return { url, init };
  }

  private async runListing(ctx: SourceContext, l: ListingDefinition, vars: { query?: string; page: number; genre?: string }): Promise<PagedResult<NovelSummary>> {
    const { url, init } = this.request(l, ctx, vars);
    const page = await ctx.page(url, init);
    try {
      let items: NovelSummary[];
      let diagnostics;
      if (this.sandbox?.has('parseListing') || this.sandbox?.has('parseSearch')) {
        const hook = this.sandbox.has('parseListing') ? 'parseListing' : 'parseSearch';
        const raw = this.sandbox.call<any[]>(hook, page, page.url);
        items = (Array.isArray(raw) ? raw : [])
          .map((r) => ({ ...r, url: page.resolve(r?.url), coverUrl: page.resolve(r?.coverUrl ?? r?.cover) }))
          .filter((r) => r.url && typeof r.title === 'string' && r.title.trim());
      } else {
        const res = ctx.engine.listing(page, listingRules(l));
        items = res.data;
        diagnostics = res.diagnostics;
      }
      let hasNext: boolean;
      if (l.hasMore) {
        const v = (evalString(page, page.document, l.hasMore) ?? '').toLowerCase();
        hasNext = items.length > 0 && v !== '' && v !== 'false' && v !== '0' && v !== 'null';
      } else hasNext = items.length > 0 && !!findNextPage(page, 'list', l.next);
      return { items, hasNext, diagnostics };
    } finally {
      page.dispose();
    }
  }

  async search(ctx: SourceContext, query: string, page: number): Promise<PagedResult<NovelSummary>> {
    if (!this.definition.search) throw new SourceError('UNSUPPORTED', `${this.manifest.name} does not support search.`);
    return this.runListing(ctx, this.definition.search, { query, page });
  }

  async listing(ctx: SourceContext, kind: ListingKind, page: number): Promise<PagedResult<NovelSummary>> {
    const l = this.definition[kind];
    if (!l) throw new SourceError('UNSUPPORTED', `${this.manifest.name} has no ${kind} listing.`);
    return this.runListing(ctx, l, { page });
  }

  async genre(ctx: SourceContext, genre: string, page: number): Promise<PagedResult<NovelSummary>> {
    if (!this.definition.genres) throw new SourceError('UNSUPPORTED', `${this.manifest.name} has no genre browsing.`);
    return this.runListing(ctx, this.definition.genres, { genre, page });
  }

  async novel(ctx: SourceContext, url: string): Promise<SourceResult<NovelMetadata>> {
    const page = await ctx.page(url);
    try {
      let res: SourceResult<NovelMetadata> | undefined;
      let error: unknown;
      try {
        res = ctx.engine.novel(page, this.definition.novel);
      } catch (e) {
        error = e;
      }
      if (this.sandbox?.has('parseNovel')) {
        const patch = this.sandbox.call<Partial<NovelMetadata> | null>('parseNovel', page, page.url) ?? {};
        const base: NovelMetadata = res?.data ?? { url: page.url, title: '', altTitles: [], genres: [], tags: [], status: 'unknown' };
        const merged: NovelMetadata = { ...base, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null && v !== '')) } as NovelMetadata;
        if (merged.coverUrl) merged.coverUrl = page.resolve(merged.coverUrl);
        if (!merged.title) throw error ?? new SourceError('SCRIPT_ERROR', 'parseNovel() returned no title');
        res = { data: merged, diagnostics: res?.diagnostics };
        if (res.diagnostics) res.diagnostics.sources.script = 'parseNovel';
      }
      if (!res) throw error;
      res.data.url = url;
      return res;
    } finally {
      page.dispose();
    }
  }

  async chapters(ctx: SourceContext, novelUrl: string): Promise<SourceResult<ChapterRef[]>> {
    const cl = this.definition.chapterList;
    let target: { url: string; init: FetchInit } = { url: novelUrl, init: { headers: { ...(this.definition.headers ?? {}) } } };
    if (this.sandbox?.has('chapterListUrl')) {
      const u = this.sandbox.call<string>('chapterListUrl', null, novelUrl);
      if (typeof u === 'string' && u) target = { url: new URL(u, novelUrl).toString(), init: target.init };
    } else if (cl?.request) {
      target = this.request(cl.request, ctx, { novelUrl });
    }
    const page = await ctx.page(target.url, { ...target.init, fresh: true });
    try {
      if (this.sandbox?.has('parseChapterList')) {
        const raw = this.sandbox.call<any[]>('parseChapterList', page, page.url, novelUrl);
        const list: ChapterRef[] = (Array.isArray(raw) ? raw : [])
          .map((r) => {
            const url = page.resolve(r?.url);
            const title = String(r?.title ?? '').trim();
            const parsed = parseChapterNumber(title, url);
            return url ? { url, title: title || `Chapter ${r?.number ?? ''}`.trim(), number: typeof r?.number === 'number' ? r.number : parsed.number, volume: parsed.volume, publishedAt: parseDate(r?.date ?? r?.publishedAt) } : null;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        const ordered = orderChapters(list, cl?.order ?? 'auto');
        if (!ordered.length) throw new ExtractionError('NO_CHAPTERS', 'parseChapterList() returned no chapters.', { url: page.url, operation: 'chapterList', steps: [{ strategy: 'parser parseChapterList', ok: false, detail: 'empty result' }], warnings: [], sources: {} });
        return { data: ordered };
      }
      const res = await ctx.engine.chapterListAll(page, (u) => ctx.page(u, { ...target.init, fresh: true }), cl);
      if (!res.data.length) throw new ExtractionError('NO_CHAPTERS', 'No chapters were found for this novel.', res.diagnostics);
      return res;
    } finally {
      page.dispose();
    }
  }

  async chapter(ctx: SourceContext, chapterUrl: string, knownTitle?: string): Promise<SourceResult<{ url: string; title?: string; html: string; text: string; wordCount: number; paragraphs: number; prevUrl?: string; nextUrl?: string; pages: number }>> {
    const page = await ctx.page(chapterUrl);
    try {
      const strategies: ContentStrategy[] = [];
      if (this.sandbox?.has('parseChapter')) {
        const sb = this.sandbox;
        strategies.push({
          name: 'parseChapter',
          position: this.definition.chapter?.parserPosition ?? 'last',
          run: (p: Page) => {
            const out = sb.call<string | null>('parseChapter', p, p.url);
            return typeof out === 'string' && out.trim() ? out : null;
          },
        });
      }
      return await ctx.engine.chapter(page, (u) => ctx.page(u), { rules: this.definition.chapter, strategies, knownTitle });
    } finally {
      page.dispose();
    }
  }

  dispose(): void {
    this.sandbox?.dispose();
  }
}
