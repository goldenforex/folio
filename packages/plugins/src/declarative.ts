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
import { fillTemplate, listingRules, resolveTemplate, type ListingDefinition, type SourceDefinition } from './definition';
import { ScriptSandbox } from './sandbox';
import { hostMatches, normalizeSourceUrl } from './urls';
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

/** Capabilities from the definition plus any crawler-style script hooks it defines. */
export function manifestFromDefinition(def: SourceDefinition, hooks?: ReadonlySet<string>): SourceManifest {
  const has = (h: string) => hooks?.has(h) ?? (def.script ? new RegExp(`function\\s+${h}\\s*\\(`).test(def.script) : false);
  const extraction = new Set<string>();
  const scan = (v: unknown) => {
    if (typeof v === 'string') {
      const m = /^(css|xpath|meta|jsonld|json|regex):/.exec(v);
      extraction.add(m ? (m[1] === 'json' ? 'embedded-json' : m[1] === 'jsonld' ? 'json-ld' : m[1]) : v.startsWith('$') ? 'embedded-json' : 'css');
    } else if (Array.isArray(v)) v.forEach(scan);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.select === 'string') scan(o.select);
      else Object.entries(o).forEach(([k, x]) => k !== 'url' && k !== 'body' && k !== 'headers' && k !== 'statusMap' && k !== 'method' && scan(x));
    }
  };
  scan({ search: def.search, popular: def.popular, latest: def.latest, novel: def.novel, chapterList: def.chapterList, chapter: def.chapter });
  extraction.add('auto');
  if (def.script) extraction.add('script');
  if (def.extends) extraction.add(`template:${def.extends}`);
  const listing = (k: 'popular' | 'latest') => !!def[k] || (has('listing') && (def.listings ?? []).includes(k));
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
    capabilities: { search: !!def.search || has('search'), popular: listing('popular'), latest: listing('latest'), genres: !!def.genres || (has('genre') && !!def.genres) },
    extraction: [...extraction].filter((e) => !['GET', 'POST'].includes(e)).sort(),
    settings: def.settings ?? [],
    rateLimit: def.rateLimit,
    hosts: def.hosts,
    genres: def.genres?.options,
    login: has('login') ? 'script' : def.login ? 'form' : undefined,
    browser: def.browser || undefined,
  };
}

function normalizeChapters(raw: unknown, base: string): ChapterRef[] {
  const resolve = (u: unknown) => {
    try {
      return typeof u === 'string' && u.trim() ? new URL(u.trim(), base).toString() : undefined;
    } catch {
      return undefined;
    }
  };
  return (Array.isArray(raw) ? raw : [])
    .map((r: any) => {
      const url = resolve(r?.url);
      const title = String(r?.title ?? '').replace(/\s+/g, ' ').trim();
      const parsed = parseChapterNumber(title, url);
      return url
        ? { url, title: title || `Chapter ${r?.number ?? ''}`.trim(), number: typeof r?.number === 'number' ? r.number : parsed.number, volume: typeof r?.volume === 'number' ? r.volume : parsed.volume, publishedAt: parseDate(r?.date ?? r?.publishedAt) }
        : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

function noChapters(url: string, hook: string): ExtractionError {
  return new ExtractionError('NO_CHAPTERS', `${hook}() returned no chapters.`, { url, operation: 'chapterList', steps: [{ strategy: `parser ${hook}`, ok: false, detail: 'empty result' }], warnings: [], sources: {} });
}

export class DeclarativeSource implements SourcePlugin {
  readonly manifest: SourceManifest;

  private constructor(readonly definition: SourceDefinition, private readonly sandbox: ScriptSandbox | null) {
    this.manifest = manifestFromDefinition(definition, sandbox?.hooks);
  }

  static async create(def: SourceDefinition, opts: { scriptTimeoutMs?: number; log?: (m: string) => void } = {}): Promise<DeclarativeSource> {
    const d = resolveTemplate(def);
    const sandbox = d.script
      ? await ScriptSandbox.create(d.script, d.id, { timeoutMs: opts.scriptTimeoutMs, log: opts.log, globals: { params: d.params ?? {}, baseUrl: d.baseUrl.replace(/\/$/, '') } })
      : null;
    return new DeclarativeSource(d, sandbox);
  }

  matches(url: string): boolean {
    const h = hostOf(url);
    return !!h && hostMatches(h, this.definition.baseUrl, [...(this.definition.hosts ?? []), ...(this.definition.urls?.aliases ?? [])]);
  }

  /** The canonical form of a novel or chapter URL under the definition's `urls` rules. */
  normalizeUrl(url: string): string {
    return normalizeSourceUrl(url, this.definition.urls, this.definition.baseUrl);
  }

  private canonical(refs: ChapterRef[]): ChapterRef[] {
    // alternative formats of the same chapter URL collapse to one entry (orderChapters de-duplicates)
    return orderChapters(refs.map((c) => ({ ...c, url: this.normalizeUrl(c.url) })), 'asc');
  }

  /** The definition's headers with {setting.KEY} filled in; empty values (an unset cookie) are left out. */
  private headers(ctx: SourceContext): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.definition.headers ?? {})) {
      const filled = fillTemplate(v, { baseUrl: this.definition.baseUrl, settings: ctx.settings }, false).trim();
      if (filled) out[k] = filled;
    }
    return out;
  }

  /** A context whose every request (rules, scripts, pagination) carries the definition's headers. */
  private wrap(ctx: SourceContext): SourceContext {
    const headers = this.headers(ctx);
    const fetch: SourceContext['fetch'] = (url, init = {}) => ctx.fetch(url, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
    return {
      ...ctx,
      fetch,
      page: async (url, init) => {
        const r = await fetch(url, init);
        return ctx.engine.parse(r.text, r.url);
      },
    };
  }

  private request(t: { url: string; method?: 'GET' | 'POST'; body?: string; headers?: Record<string, string>; zeroBasedPages?: boolean }, ctx: SourceContext, vars: { query?: string; page?: number; genre?: string; novelUrl?: string }): { url: string; init: FetchInit } {
    const base = { baseUrl: this.definition.baseUrl, settings: ctx.settings, zeroBasedPages: t.zeroBasedPages, ...vars };
    const url = fillTemplate(t.url, base);
    const init: FetchInit = { method: t.method ?? 'GET', headers: { ...(t.headers ?? {}) } };
    if (t.method === 'POST' && t.body !== undefined) {
      init.body = fillTemplate(t.body, base);
      if (!Object.keys(init.headers!).some((k) => k.toLowerCase() === 'content-type')) init.headers!['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    return { url, init };
  }

  private normalizeListing(raw: any): PagedResult<NovelSummary> {
    const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    const base = this.definition.baseUrl;
    const abs = (u: unknown) => {
      try {
        return typeof u === 'string' && u.trim() ? new URL(u.trim(), base).toString() : undefined;
      } catch {
        return undefined;
      }
    };
    const items = list
      .map((r) => ({
        url: abs(r?.url) as string,
        title: String(r?.title ?? '').replace(/\s+/g, ' ').trim(),
        coverUrl: abs(r?.coverUrl ?? r?.cover),
        author: r?.author ? String(r.author) : undefined,
        description: r?.description ? String(r.description) : undefined,
        latestChapter: r?.latestChapter ?? r?.info ? String(r.latestChapter ?? r.info) : undefined,
      }))
      .filter((r) => r.url && r.title);
    return { items, hasNext: items.length > 0 && !!(raw && !Array.isArray(raw) && raw.hasNext) };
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

  /**
   * Sign in with the user's own account: a `login` script hook, or the definition's login form.
   * Cookies the site sets go into the source's session (handled by the host's fetcher).
   */
  async login(ctx: SourceContext, username: string, password: string): Promise<void> {
    const c = this.wrap(ctx);
    if (this.sandbox?.has('login')) {
      const ok = await this.sandbox.callAsync<unknown>('login', c, null, username, password);
      if (ok === false) throw new SourceError('LOGIN_FAILED', `${this.manifest.name} did not accept that username and password.`);
      return;
    }
    const l = this.definition.login;
    if (!l) throw new SourceError('UNSUPPORTED', `${this.manifest.name} has no sign-in form. Sign in through the browser window or paste your cookies instead.`);
    const vars = { baseUrl: this.definition.baseUrl, settings: ctx.settings };
    const loginUrl = fillTemplate(l.url, vars, false);
    const first = await c.fetch(loginUrl, { fresh: true, noStore: true });
    const fields: Record<string, string> = {};
    let action = l.action ? fillTemplate(l.action, vars, false) : first.url;
    if (l.form) {
      const page = ctx.engine.parse(first.text, first.url);
      try {
        const form = page.document.querySelector(l.form);
        if (!form) throw new SourceError('LOGIN_FAILED', `The sign-in page of ${this.manifest.name} has no form matching "${l.form}". The site may have changed; check the source's login settings.`);
        for (const input of Array.from(form.querySelectorAll('input[name], select[name], textarea[name]'))) {
          const type = (input.getAttribute('type') ?? '').toLowerCase();
          if (type === 'checkbox' || type === 'radio') {
            if (input.hasAttribute('checked')) fields[input.getAttribute('name')!] = input.getAttribute('value') ?? 'on';
          } else if (type !== 'submit' && type !== 'button' && type !== 'image') fields[input.getAttribute('name')!] = (input as HTMLInputElement).getAttribute('value') ?? '';
        }
        const a = form.getAttribute('action');
        if (a && !l.action) action = new URL(a, first.url).toString();
      } finally {
        page.dispose();
      }
    }
    Object.assign(fields, l.fields ?? {});
    fields[l.usernameField ?? 'username'] = username;
    fields[l.passwordField ?? 'password'] = password;
    const body = Object.entries(fields).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    let res;
    try {
      res = await c.fetch(action, { method: 'POST', body, fresh: true, noStore: true, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: first.url } });
    } catch (e: any) {
      if (e?.code === 'ACCESS_DENIED') throw new SourceError('LOGIN_FAILED', `${this.manifest.name} did not accept that username and password.`);
      throw e;
    }
    if (l.failureText && new RegExp(l.failureText, 'i').test(res.text)) throw new SourceError('LOGIN_FAILED', `${this.manifest.name} did not accept that username and password.`);
    const cookieOk = l.successCookie ? (ctx.cookies?.() ?? []).some((k) => new RegExp(l.successCookie!).test(k.name)) : undefined;
    const textOk = l.successText ? new RegExp(l.successText, 'i').test(res.text) : undefined;
    if (cookieOk === false && textOk !== true) throw new SourceError('LOGIN_FAILED', `${this.manifest.name} did not sign you in (no session cookie was set). Check the username and password.`);
    if (textOk === false && cookieOk !== true) throw new SourceError('LOGIN_FAILED', `${this.manifest.name} did not confirm the sign-in. Check the username and password.`);
  }

  async search(ctx: SourceContext, query: string, page: number): Promise<PagedResult<NovelSummary>> {
    const c = this.wrap(ctx);
    if (this.sandbox?.has('search')) return this.normalizeListing(await this.sandbox.callAsync('search', c, null, query, page));
    if (!this.definition.search) throw new SourceError('UNSUPPORTED', `${this.manifest.name} does not support search.`);
    return this.runListing(c, this.definition.search, { query, page });
  }

  async listing(ctx: SourceContext, kind: ListingKind, page: number): Promise<PagedResult<NovelSummary>> {
    const c = this.wrap(ctx);
    const l = this.definition[kind];
    if (l) return this.runListing(c, l, { page });
    if (this.sandbox?.has('listing') && (this.definition.listings ?? []).includes(kind)) return this.normalizeListing(await this.sandbox.callAsync('listing', c, null, kind, page));
    throw new SourceError('UNSUPPORTED', `${this.manifest.name} has no ${kind} listing.`);
  }

  async genre(ctx: SourceContext, genre: string, page: number): Promise<PagedResult<NovelSummary>> {
    const c = this.wrap(ctx);
    if (this.sandbox?.has('genre')) return this.normalizeListing(await this.sandbox.callAsync('genre', c, null, genre, page));
    if (!this.definition.genres) throw new SourceError('UNSUPPORTED', `${this.manifest.name} has no genre browsing.`);
    return this.runListing(c, this.definition.genres, { genre, page });
  }

  async novel(ctx: SourceContext, url: string): Promise<SourceResult<NovelMetadata>> {
    const c = this.wrap(ctx);
    const page = await c.page(url);
    try {
      let res: SourceResult<NovelMetadata> | undefined;
      let error: unknown;
      try {
        res = c.engine.novel(page, this.definition.novel);
      } catch (e) {
        error = e;
      }
      const patches: Array<[string, Partial<NovelMetadata> | null]> = [];
      if (this.sandbox?.has('parseNovel')) patches.push(['parseNovel', this.sandbox.call<Partial<NovelMetadata> | null>('parseNovel', page, page.url)]);
      if (this.sandbox?.has('getNovel')) patches.push(['getNovel', await this.sandbox.callAsync<Partial<NovelMetadata> | null>('getNovel', c, page, url)]);
      for (const [hook, patch] of patches) {
        const base: NovelMetadata = res?.data ?? { url: page.url, title: '', altTitles: [], genres: [], tags: [], status: 'unknown' };
        const clean = Object.fromEntries(Object.entries(patch ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== ''));
        const merged = { ...base, ...clean } as NovelMetadata;
        if (merged.coverUrl) merged.coverUrl = page.resolve(merged.coverUrl);
        if (!merged.title) throw error ?? new SourceError('SCRIPT_ERROR', `${hook}() returned no title`);
        res = { data: merged, diagnostics: res?.diagnostics };
        if (res.diagnostics) res.diagnostics.sources.script = hook;
      }
      if (!res) throw error;
      res.data.url = this.normalizeUrl(url);
      return res;
    } finally {
      page.dispose();
    }
  }

  async chapters(ctx: SourceContext, novelUrl: string): Promise<SourceResult<ChapterRef[]>> {
    const c = this.wrap(ctx);
    const cl = this.definition.chapterList;
    let target: { url: string; init: FetchInit } = { url: novelUrl, init: {} };
    if (this.sandbox?.has('chapterListUrl')) {
      const u = this.sandbox.call<string>('chapterListUrl', null, novelUrl);
      if (typeof u === 'string' && u) target = { url: new URL(u, novelUrl).toString(), init: {} };
    } else if (cl?.request) {
      target = this.request(cl.request, ctx, { novelUrl });
    }
    const page = await c.page(target.url, { ...target.init, fresh: true });
    try {
      const deferred: string[] = [];
      for (const hook of ['getChapterList', 'parseChapterList'] as const) {
        if (!this.sandbox?.has(hook)) continue;
        const raw = hook === 'getChapterList' ? await this.sandbox.callAsync<any[] | null>(hook, c, page, novelUrl) : this.sandbox.call<any[] | null>(hook, page, page.url, novelUrl);
        // null/undefined: the hook has nothing special for this page and leaves it to the rules
        if (raw === null || raw === undefined) {
          deferred.push(hook);
          continue;
        }
        const ordered = this.canonical(orderChapters(normalizeChapters(raw, page.url), cl?.order ?? 'auto'));
        if (!ordered.length) throw noChapters(page.url, hook);
        return { data: ordered, diagnostics: { url: page.url, operation: 'chapterList', steps: [{ strategy: `parser ${hook}`, ok: true, detail: `${ordered.length} chapters` }], warnings: [], sources: { chapters: `parser ${hook}` } } };
      }
      const res = await c.engine.chapterListAll(page, (u) => c.page(u, { ...target.init, fresh: true }), cl);
      for (const hook of deferred) res.diagnostics.steps.unshift({ strategy: `parser ${hook}`, ok: false, detail: 'returned nothing for this page; used the rules' });
      if (!res.data.length) throw new ExtractionError('NO_CHAPTERS', 'No chapters were found for this novel.', res.diagnostics);
      res.data = this.canonical(res.data);
      return res;
    } finally {
      page.dispose();
    }
  }

  async chapter(ctx: SourceContext, chapterUrl: string, knownTitle?: string): Promise<SourceResult<{ url: string; title?: string; html: string; text: string; wordCount: number; paragraphs: number; prevUrl?: string; nextUrl?: string; pages: number }>> {
    const c = this.wrap(ctx);
    const page = await c.page(chapterUrl);
    try {
      const strategies: ContentStrategy[] = [];
      if (this.sandbox?.has('getChapter')) {
        const html = await this.sandbox.callAsync<string | null>('getChapter', c, page, chapterUrl);
        if (typeof html === 'string' && html.trim()) strategies.push({ name: 'getChapter', position: 'first', run: () => html });
      }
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
      return await c.engine.chapter(page, (u) => c.page(u), { rules: this.definition.chapter, strategies, knownTitle });
    } finally {
      page.dispose();
    }
  }

  dispose(): void {
    this.sandbox?.dispose();
  }
}
