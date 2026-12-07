/**
 * Plugin manager: installs, updates, removes, enables and tests source plugins, and is the
 * single gateway through which the rest of the core calls them.
 *
 * Isolation guarantees:
 *  - a plugin that fails to load is marked broken; every other source keeps working
 *  - every call runs with a timeout and its errors are caught, classified and logged
 *  - plugins only reach the network through a context bound to their own hosts
 */
import {
  engine,
  isExtractionError,
  type ChapterContent,
  type ChapterRef,
  type Diagnostics,
  type NovelMetadata,
  type NovelSummary,
} from '@folio/engine';
import {
  CrawlerRegistry,
  DeclarativeSource,
  SourceError,
  compareVersions,
  normalizeHost,
  normalizeSourceUrl,
  manifestFromDefinition,
  parseDefinition,
  validateDefinition,
  validateRepositoryIndex,
  type FetchInit,
  type PagedResult,
  type RepositoryEntry,
  type SourceContext,
  type SourceDefinition,
  type SourceManifest,
  type SourcePlugin,
  type SourceResult,
} from '@folio/plugins';
import { Database, json, now } from '../db/database';
import { EventBus } from '../events';
import { Fetcher, FetchError, type RequestSession } from '../net/fetcher';
import type { BrowserAvailability, BrowserDriver, BrowserMode, InteractiveWindow } from '../net/browser';
import { SessionService, type SessionInfo } from './sessions';
import { AutoSource, AUTO_SOURCE_ID } from './auto-source';
import type { PageSnapshot, SnapshotMode } from '../builder/snapshot';
import { sha256Hex } from '../util/bytes';

/** Read-only access to the repository that ships with the app (files on disk, or bundled assets). */
export interface BundledRepository {
  /** Contents of index.json, or null when there is none. */
  index(): string | null;
  /** Contents of a definition file named in the index. */
  file(name: string): string;
}

export class SourceCallError extends Error {
  constructor(
    readonly sourceId: string,
    readonly operation: string,
    readonly code: string,
    message: string,
    readonly diagnostics?: Diagnostics,
    readonly url?: string
  ) {
    super(message);
    this.name = 'SourceCallError';
  }
  toJSON() {
    return { name: this.name, sourceId: this.sourceId, operation: this.operation, code: this.code, message: this.message, diagnostics: this.diagnostics, url: this.url };
  }
}

export interface InstalledSource {
  id: string;
  name: string;
  kind: 'declarative' | 'builtin';
  version: string;
  lang: string;
  baseUrl: string | null;
  origin: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  updateEnabled: boolean;
  updateIntervalHours: number | null;
  installedAt: string;
  updatedAt: string;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  manifest: SourceManifest | null;
  /** Load error when the plugin cannot be instantiated. */
  broken: string | null;
  format: string | null;
}

export interface TestStep {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
  diagnostics?: Diagnostics;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Bypass the HTTP cache TTL (conditional request) for this call. */
  fresh?: boolean;
  /** Internal: already retried after signing in again. */
  noRelogin?: boolean;
}

/** Which crawler reads a URL, and why. Returned when a novel is opened, and logged. */
export interface CrawlerChoice {
  /** The source that will read the URL. */
  sourceId: string;
  /**
   * installed:   an installed source claims the URL's host
   * domain:      the host is mapped to a crawler (Settings, or the crawler's own domain list)
   * fingerprint: a page from the URL matches a crawler's layout
   * universal:   no crawler applies; the universal extraction engine reads it
   */
  via: 'installed' | 'domain' | 'fingerprint' | 'universal';
  crawler: { id: string; name: string } | null;
  /** 1 for installed/domain, the layout score for fingerprint matches. */
  score: number;
  evidence: string[];
  /** Every crawler whose layout markers matched, best first. */
  candidates: Array<{ id: string; score: number }>;
  /** A source was created for this site by this selection. */
  created: boolean;
  /** The URL in canonical form for the chosen source. */
  url: string;
  /** Why the dedicated crawler was not used after all (set by the caller on fallback). */
  fallback?: { from: string; code: string; message: string };
}

export interface CrawlerSettings {
  autoDetect: boolean;
  domains: Record<string, string>;
}

/** Id of the source created for a site recognised by its layout. */
export function detectedSourceId(url: string): string {
  const host = normalizeHost(new URL(url).host).replace(/[^a-z0-9.-]/g, '-');
  return `detected.${host}`.slice(0, 64).replace(/[.-]+$/, '');
}

/**
 * A short description of a successful call for the log (chapter count, words), and whether a
 * chapter list looks out of reading order (more than a tenth of the numbered steps go backwards).
 */
export function summarizeResult(operation: string, result: unknown): { text: string; suspectOrder?: string } {
  const data = (result as any)?.data;
  if (operation === 'chapters' && Array.isArray(data)) {
    const nums = data.map((c: any) => c?.number).filter((n: unknown): n is number => typeof n === 'number');
    let back = 0;
    for (let i = 1; i < nums.length; i++) if (nums[i] < nums[i - 1]) back++;
    const suspect = nums.length >= 5 && back / (nums.length - 1) > 0.1 ? `chapter numbers go backwards ${back} times in ${nums.length}` : undefined;
    return { text: `chapters=${data.length}`, suspectOrder: suspect };
  }
  if (operation === 'chapter' && data && typeof data.wordCount === 'number') return { text: `words=${data.wordCount} paragraphs=${data.paragraphs} pages=${data.pages ?? 1}` };
  if (operation === 'novel' && data?.title) return { text: `title=${String(data.title).slice(0, 80)}` };
  return { text: '' };
}

function registrableHost(h: string): string {
  const parts = h.replace(/^www\./, '').split('.');
  return parts.length > 2 ? parts.slice(-2).join('.') : parts.join('.');
}

export class SourceManager {
  private instances = new Map<string, SourcePlugin>();
  private loadErrors = new Map<string, string>();
  private loading = new Map<string, Promise<SourcePlugin>>();
  private builtins = new Map<string, SourcePlugin>();
  private windows = new Map<string, InteractiveWindow>();
  private browserCheck: { at: number; value: Promise<BrowserAvailability> } | null = null;
  readonly sessions: SessionService;
  /** Website-specific crawlers and how one is chosen for a URL. */
  readonly crawlers = new CrawlerRegistry();

  constructor(
    private readonly db: Database,
    private readonly fetcher: Fetcher,
    private readonly events: EventBus,
    private readonly bundled: BundledRepository | null,
    private readonly browser: BrowserDriver | null = null,
    private readonly crawlerSettings: () => CrawlerSettings = () => ({ autoDetect: true, domains: {} })
  ) {
    this.sessions = new SessionService(db);
    this.registerBuiltin(new AutoSource());
  }

  /* ------------------------------------------------------------------------------------- */
  /* Crawler selection                                                                     */
  /* ------------------------------------------------------------------------------------- */

  /**
   * Choose the crawler for a pasted URL: an installed source that claims it, else a crawler the
   * host is mapped to, else a crawler whose layout fingerprint matches the page, else the
   * universal engine. A crawler chosen by mapping or fingerprint is installed as an ordinary
   * source ("detected.<host>", origin "detected") so updates, downloads and sign-in work for it.
   * Every selection is written to the source's extraction log.
   */
  async selectCrawler(rawUrl: string): Promise<CrawlerChoice> {
    const url = normalizeSourceUrl(rawUrl, undefined);
    const installed = await this.findForUrl(url);
    if (installed) {
      const plugin = await this.get(installed);
      const def = (plugin as DeclarativeSource).definition;
      const crawler = def?.extends ? this.crawlers.get(def.extends) : undefined;
      const choice: CrawlerChoice = {
        sourceId: installed,
        via: 'installed',
        crawler: crawler ? { id: crawler.id, name: crawler.name } : null,
        score: 1,
        evidence: [`${plugin.manifest.name} claims ${new URL(url).host}`],
        candidates: [],
        created: false,
        url: plugin.normalizeUrl?.(url) ?? url,
      };
      this.logChoice(choice);
      return choice;
    }

    const cfg = this.crawlerSettings();
    this.crawlers.setDomainMap(cfg.domains);
    let selection = this.crawlers.select(url);
    let lang = 'en';
    const notes: string[] = [];
    if (!selection.crawler && cfg.autoDetect) {
      try {
        const res = await this.fetcher.fetchText(url);
        const page = engine.parse(res.text, res.url);
        try {
          selection = this.crawlers.select(url, page);
          const htmlLang = (page.document.documentElement.getAttribute('lang') ?? '').trim();
          const m = /^([a-z]{2,3})(-[A-Za-z0-9]{2,8})?/.exec(htmlLang.toLowerCase());
          if (m) lang = m[1];
        } finally {
          page.dispose();
        }
      } catch (e) {
        // the page could not be read; the universal source will report the reason when it tries
        notes.push(`The page could not be inspected to recognise its layout: ${(e as Error).message}`);
      }
    } else if (!selection.crawler) notes.push('Layout recognition is turned off in Settings.');

    if (selection.crawler) {
      const c = selection.crawler;
      const { id, created } = await this.ensureDetectedSource(c.id, url, lang, selection.evidence);
      const plugin = await this.get(id);
      const choice: CrawlerChoice = {
        sourceId: id,
        via: selection.reason === 'domain' ? 'domain' : 'fingerprint',
        crawler: { id: c.id, name: c.name },
        score: selection.score,
        evidence: selection.evidence,
        candidates: selection.candidates,
        created,
        url: plugin.normalizeUrl?.(url) ?? url,
      };
      this.logChoice(choice);
      return choice;
    }
    const choice: CrawlerChoice = { sourceId: AUTO_SOURCE_ID, via: 'universal', crawler: null, score: selection.score, evidence: [...selection.evidence, ...notes], candidates: selection.candidates, created: false, url };
    this.logChoice(choice);
    return choice;
  }

  /**
   * Run operations with a definition that is not installed (a build candidate, a proposed repair)
   * under the same rules as installed sources: fetches only to its own hosts, through the safe
   * fetcher (SSRF policy, robots.txt, rate limits, size caps), scripts in the sandbox, with a
   * time limit. With a snapshot, pages are recorded and/or replayed (see PageSnapshot).
   */
  async trial<T>(
    def: SourceDefinition,
    fn: (plugin: DeclarativeSource, ctx: SourceContext) => Promise<T>,
    opts: { snapshot?: PageSnapshot; mode?: SnapshotMode; timeoutMs?: number; counter?: { requests: number }; fresh?: boolean } = {}
  ): Promise<T> {
    const src = await DeclarativeSource.create(def, { scriptTimeoutMs: 5000 });
    const info = { id: def.id, name: def.name, settings: {} } as InstalledSource;
    const ctrl = new AbortController();
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
    const base = this.context(src, info, { signal: ctrl.signal, fresh: opts.fresh }, 'off', opts.counter);
    const ctx = opts.snapshot ? opts.snapshot.wrap(base, opts.mode ?? 'record') : base;
    try {
      return await Promise.race([
        fn(src, ctx),
        new Promise<never>((_, reject) => ctrl.signal.addEventListener('abort', () => reject(new SourceCallError(def.id, 'trial', 'TIMEOUT', `The test did not finish within ${timeoutMs / 1000} s.`)), { once: true })),
      ]);
    } finally {
      clearTimeout(timer);
      src.dispose();
    }
  }

  /** Which crawler would read a URL, and why, without installing or logging anything. */
  async previewCrawler(rawUrl: string): Promise<{ via: CrawlerChoice['via']; sourceId: string | null; crawler: { id: string; name: string } | null; score: number; evidence: string[]; candidates: Array<{ id: string; score: number }> }> {
    const url = normalizeSourceUrl(rawUrl, undefined);
    const installed = await this.findForUrl(url);
    if (installed) return { via: 'installed', sourceId: installed, crawler: null, score: 1, evidence: [`${this.info(installed)?.name} claims this site`], candidates: [] };
    const cfg = this.crawlerSettings();
    this.crawlers.setDomainMap(cfg.domains);
    let selection = this.crawlers.select(url);
    if (!selection.crawler) {
      const res = await this.fetcher.fetchText(url);
      const page = engine.parse(res.text, res.url);
      try {
        selection = this.crawlers.select(url, page);
      } finally {
        page.dispose();
      }
    }
    const c = selection.crawler;
    const via: CrawlerChoice['via'] = !c ? 'universal' : selection.reason === 'domain' ? 'domain' : 'fingerprint';
    return { via, sourceId: c ? null : AUTO_SOURCE_ID, crawler: c ? { id: c.id, name: c.name } : null, score: selection.score, evidence: selection.evidence, candidates: selection.candidates };
  }

  /** Install (once) a source for a site that extends the given crawler. */
  private async ensureDetectedSource(crawlerId: string, url: string, lang: string, evidence: string[]): Promise<{ id: string; created: boolean }> {
    const id = detectedSourceId(url);
    if (this.info(id)) return { id, created: false };
    const u = new URL(url);
    const crawler = this.crawlers.get(crawlerId)!;
    const host = normalizeHost(u.host);
    const def = {
      schema: 'folio-source/1',
      id,
      name: `${host} (${crawler.name})`.slice(0, 80),
      baseUrl: `${u.protocol}//${u.host}`,
      lang,
      version: '1.0.0',
      extends: crawler.id,
      description: `Created automatically: ${host} uses the ${crawler.name} layout (${evidence.slice(0, 4).join('; ')}). Edit the definition to adjust it.`.slice(0, 500),
    };
    await this.install(JSON.stringify(def, null, 2), 'detected');
    return { id, created: true };
  }

  /**
   * Remove a source this selection created, when the dedicated crawler could not read the site
   * at all and the universal engine is used instead. Sources with novels are kept.
   */
  discardDetected(id: string): boolean {
    const row = this.db.get<any>('SELECT origin FROM sources WHERE id = ?', id);
    if (row?.origin !== 'detected') return false;
    if (this.db.get('SELECT 1 FROM novels WHERE source_id = ? LIMIT 1', id)) return false;
    this.uninstall(id);
    return true;
  }

  /** The canonical form of a URL for a source (its `urls` rules), or the URL itself. */
  async normalizeUrl(id: string, url: string): Promise<string> {
    try {
      const p = await this.get(id);
      return p.normalizeUrl?.(url) ?? url;
    } catch {
      return url;
    }
  }

  /** Record a selection (or a fallback) in the chosen source's extraction log. */
  logChoice(choice: CrawlerChoice): void {
    const what = choice.crawler ? `${choice.crawler.name} crawler` : 'universal extraction engine';
    const why =
      choice.via === 'installed' ? 'an installed source claims this site'
        : choice.via === 'domain' ? 'the site is mapped to this crawler'
          : choice.via === 'fingerprint' ? `the page matches its layout (score ${choice.score})`
            : 'no crawler matched';
    const fb = choice.fallback ? ` Fell back from ${choice.fallback.from}: ${choice.fallback.code} ${choice.fallback.message}` : '';
    this.log(choice.sourceId, 'select', choice.url, true, choice.fallback ? 'FALLBACK' : `SELECT_${choice.via.toUpperCase()}`, `Using the ${what}: ${why}.${choice.evidence.length ? ` Evidence: ${choice.evidence.slice(0, 6).join('; ')}.` : ''}${fb}`);
  }

  /** The built-in crawlers and the current host mappings, for the API. */
  crawlerList(): Array<{ id: string; name: string; description: string; domains: string[]; markers: string[]; threshold: number }> {
    const map = this.crawlerSettings().domains;
    return this.crawlers.list().map((c) => {
      const fp = c.fingerprint;
      return {
        id: c.id,
        name: c.name,
        description: c.description,
        domains: [...c.domains, ...Object.entries(map).filter(([, id]) => id === c.id).map(([h]) => h)],
        markers: [...(fp.selectors ?? []).map(([s]) => s), ...(fp.html ?? []).map(([r]) => `/${r}/`), ...(fp.url ?? []).map(([r]) => `URL /${r}/`), ...(fp.counts ?? []).map(([s, n]) => `${n}+ × ${s}`)],
        threshold: fp.threshold ?? 0.6,
      };
    });
  }

  /* ------------------------------------------------------------------------------------- */
  /* Sign-in, sessions and browser mode                                                     */
  /* ------------------------------------------------------------------------------------- */

  /** Whether a real browser is available (cached for a minute). */
  browserAvailability(): Promise<BrowserAvailability> {
    if (!this.browser) return Promise.resolve({ headless: false, visible: false, detail: 'Browser features are not available in this version of Folio.' });
    if (!this.browserCheck || Date.now() - this.browserCheck.at > 60_000) this.browserCheck = { at: Date.now(), value: this.browser.availability() };
    return this.browserCheck.value;
  }

  /** The browser mode in effect: the user's choice, else the definition's default (when a browser exists). */
  private async effectiveBrowserMode(id: string, plugin: SourcePlugin): Promise<BrowserMode> {
    if (plugin.manifest.kind !== 'declarative') return 'off';
    const chosen = this.sessions.browserMode(id);
    if (chosen) return chosen;
    if (!plugin.manifest.browser) return 'off';
    return (await this.browserAvailability()).headless ? 'headless' : 'off';
  }

  async session(id: string): Promise<SessionInfo & { login: 'form' | 'script' | null; browserDefault: boolean; effectiveBrowserMode: BrowserMode; windowOpen: boolean; browser: BrowserAvailability }> {
    const plugin = await this.get(id);
    return {
      ...this.sessions.info(id),
      login: plugin.manifest.login ?? null,
      browserDefault: !!plugin.manifest.browser,
      effectiveBrowserMode: await this.effectiveBrowserMode(id, plugin),
      windowOpen: !!this.windows.get(id)?.isOpen,
      browser: await this.browserAvailability(),
    };
  }

  /** Sign in with the user's own account. `remember` stores the credentials for automatic re-sign-in. */
  async login(id: string, username: string, password: string, remember: boolean): Promise<SessionInfo> {
    if (!username || !password) throw new SourceCallError(id, 'login', 'LOGIN_FAILED', 'Enter your username and password.');
    await this.call(id, 'login', null, async (p, ctx) => {
      if (!p.login) throw new SourceError('UNSUPPORTED', `${p.manifest.name} has no sign-in form. Use the browser window or paste your cookies instead.`);
      await p.login(ctx, username, password);
    }, { fresh: true, noRelogin: true });
    this.sessions.signedIn(id, username, remember ? password : null);
    this.events.emit({ type: 'source-changed', sourceId: id });
    return this.sessions.info(id);
  }

  importCookies(id: string, text: string, userAgent?: string | null): SessionInfo {
    const info = this.info(id);
    if (!info) throw new SourceCallError(id, 'session', 'NOT_FOUND', `Source ${id} is not installed.`);
    const host = info.baseUrl ? new URL(info.baseUrl).hostname : 'localhost';
    this.sessions.importText(id, text, host, userAgent);
    this.events.emit({ type: 'source-changed', sourceId: id });
    return this.sessions.info(id);
  }

  signOut(id: string): void {
    this.sessions.signOut(id);
    this.events.emit({ type: 'source-changed', sourceId: id });
  }

  setBrowserMode(id: string, mode: BrowserMode | null): void {
    if (mode !== null && !['off', 'headless', 'visible'].includes(mode)) throw new SourceCallError(id, 'session', 'INVALID', 'Browser mode must be off, headless or visible.');
    this.sessions.setBrowserMode(id, mode);
    this.events.emit({ type: 'source-changed', sourceId: id });
  }

  /**
   * Open a browser window on the computer running Folio, at the site's sign-in page (or `url`),
   * for the user to sign in or pass a "verify you are human" check themselves. The session is
   * saved continuously and when the window closes.
   */
  async openWindow(id: string, url?: string): Promise<void> {
    if (!this.browser) throw new SourceCallError(id, 'session', 'BROWSER_UNAVAILABLE', 'Browser features are not available.');
    const plugin = await this.get(id);
    const m = plugin.manifest;
    if (m.kind !== 'declarative') throw new SourceCallError(id, 'session', 'UNSUPPORTED', 'Sign-in is available for installed sources only.');
    this.windows.get(id)?.cancel();
    const def = (plugin as DeclarativeSource).definition;
    const target = url || (def?.login?.url ? def.login.url.replace(/\{baseUrl\}/g, m.baseUrl.replace(/\/$/, '')) : m.baseUrl.replace(/\/?$/, '/'));
    const jar = this.sessions.jar(id);
    let userAgent: string | null = null;
    let win: InteractiveWindow;
    try {
      win = await this.browser.openWindow(id, target, jar, () => this.fetcher.policy(), (cookies, ua) => {
        for (const c of cookies) jar.set(c);
        this.sessions.persist(id);
        if (ua) userAgent = ua;
      });
    } catch (e) {
      const c = this.classify(e);
      throw new SourceCallError(id, 'session', c.code, c.message);
    }
    this.windows.set(id, win);
    this.events.emit({ type: 'source-changed', sourceId: id });
    win.closed.then(() => {
      if (this.windows.get(id) === win) this.windows.delete(id);
      this.sessions.setCookies(id, jar.all(), 'browser', userAgent, true);
      this.events.emit({ type: 'source-changed', sourceId: id });
    });
  }

  /** The user is done in the window: save the session and close it. */
  async finishWindow(id: string): Promise<SessionInfo> {
    const win = this.windows.get(id);
    if (win) {
      const { cookies, userAgent } = await win.finish();
      this.sessions.setCookies(id, cookies, 'browser', userAgent, true);
      this.windows.delete(id);
    }
    return this.sessions.info(id);
  }

  async cancelWindow(id: string): Promise<void> {
    await this.windows.get(id)?.cancel();
    this.windows.delete(id);
  }

  async closeBrowser(): Promise<void> {
    for (const w of this.windows.values()) await w.cancel().catch(() => undefined);
    this.windows.clear();
    await this.browser?.close();
  }

  /** Register a trusted first-party plugin written in TypeScript. */
  registerBuiltin(plugin: SourcePlugin): void {
    this.builtins.set(plugin.manifest.id, plugin);
    const m = plugin.manifest;
    this.db.run(
      `INSERT INTO sources (id, name, kind, version, lang, base_url, origin, enabled, installed_at, updated_at)
       VALUES (?, ?, 'builtin', ?, ?, ?, 'builtin', 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, version = excluded.version, kind = 'builtin'`,
      m.id, m.name, m.version, m.lang, m.baseUrl, now(), now()
    );
  }

  /* ------------------------------------------------------------------------------------- */
  /* Installation                                                                          */
  /* ------------------------------------------------------------------------------------- */

  /** Validate a definition (JSON or YAML text) and compile it, without installing. */
  async check(text: string): Promise<{ definition?: SourceDefinition; manifest?: SourceManifest; errors: string[] }> {
    let parsed: unknown;
    try {
      parsed = parseDefinition(text);
    } catch (e) {
      return { errors: [(e as Error).message] };
    }
    const { definition, errors } = validateDefinition(parsed);
    if (!definition) return { errors };
    try {
      const src = await DeclarativeSource.create(definition);
      const manifest = src.manifest;
      src.dispose();
      return { definition, manifest, errors: [] };
    } catch (e) {
      return { errors: [`script: ${(e as Error).message}`] };
    }
  }

  /** Install or update a declarative source. Updates keep the user's settings and enabled state. */
  async install(text: string, origin = 'custom', opts: { allowDowngrade?: boolean } = {}): Promise<InstalledSource> {
    const { definition, errors } = await this.check(text);
    if (!definition) throw new SourceCallError('-', 'install', 'INVALID_DEFINITION', `Invalid source definition:\n- ${errors.join('\n- ')}`);
    if (this.builtins.has(definition.id)) throw new SourceCallError(definition.id, 'install', 'INVALID_DEFINITION', `"${definition.id}" is reserved by a built-in source.`);
    const existing = this.db.get<any>('SELECT * FROM sources WHERE id = ?', definition.id);
    if (existing && !opts.allowDowngrade && compareVersions(definition.version, existing.version) < 0) {
      throw new SourceCallError(definition.id, 'install', 'DOWNGRADE', `Installed version ${existing.version} is newer than ${definition.version}.`);
    }
    const format = text.trim().startsWith('{') ? 'json' : 'yaml';
    const ts = now();
    this.db.run(
      `INSERT INTO sources (id, name, kind, version, lang, base_url, definition, format, origin, enabled, installed_at, updated_at)
       VALUES (?, ?, 'declarative', ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, version = excluded.version, lang = excluded.lang, base_url = excluded.base_url,
         definition = excluded.definition, format = excluded.format, origin = excluded.origin, updated_at = excluded.updated_at, last_error = NULL, last_error_at = NULL`,
      definition.id, definition.name, definition.version, definition.lang, definition.baseUrl, text, format, origin, ts, ts
    );
    this.unload(definition.id);
    this.events.emit({ type: 'source-changed', sourceId: definition.id });
    await this.get(definition.id).catch(() => undefined);
    return this.info(definition.id)!;
  }

  uninstall(id: string): void {
    if (this.builtins.has(id)) throw new SourceCallError(id, 'uninstall', 'BUILTIN', 'Built-in sources cannot be removed. Disable it instead.');
    const r = this.db.run('DELETE FROM sources WHERE id = ?', id);
    if (!r.changes) throw new SourceCallError(id, 'uninstall', 'NOT_FOUND', `Source ${id} is not installed.`);
    this.unload(id);
    this.sessions.remove(id);
    // Library novels from this source are kept (and stay readable offline).
    this.events.emit({ type: 'source-changed', sourceId: id });
  }

  setEnabled(id: string, enabled: boolean): void {
    this.db.run('UPDATE sources SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id);
    this.events.emit({ type: 'source-changed', sourceId: id });
  }

  configure(id: string, patch: { settings?: Record<string, unknown>; updateEnabled?: boolean; updateIntervalHours?: number | null }): InstalledSource {
    const info = this.info(id);
    if (!info) throw new SourceCallError(id, 'configure', 'NOT_FOUND', `Source ${id} is not installed.`);
    if (patch.settings) {
      const defs = info.manifest?.settings ?? [];
      const clean: Record<string, unknown> = {};
      for (const d of defs) {
        if (!(d.key in patch.settings)) continue;
        const v = patch.settings[d.key];
        if (d.type === 'boolean') clean[d.key] = !!v;
        else if (d.type === 'number') clean[d.key] = Number.isFinite(Number(v)) ? Number(v) : d.default;
        else if (d.type === 'select') clean[d.key] = d.options?.some((o) => o.value === v) ? v : d.default;
        else clean[d.key] = String(v ?? '').slice(0, 500);
      }
      this.db.run('UPDATE sources SET settings = ? WHERE id = ?', JSON.stringify({ ...info.settings, ...clean }), id);
    }
    if (patch.updateEnabled !== undefined) this.db.run('UPDATE sources SET update_enabled = ? WHERE id = ?', patch.updateEnabled ? 1 : 0, id);
    if (patch.updateIntervalHours !== undefined) this.db.run('UPDATE sources SET update_interval_hours = ? WHERE id = ?', patch.updateIntervalHours, id);
    this.events.emit({ type: 'source-changed', sourceId: id });
    return this.info(id)!;
  }

  private unload(id: string): void {
    this.instances.get(id)?.dispose?.();
    this.instances.delete(id);
    this.loadErrors.delete(id);
  }

  /* ------------------------------------------------------------------------------------- */
  /* Lookup                                                                                */
  /* ------------------------------------------------------------------------------------- */

  private rowToInfo(r: any): InstalledSource {
    const plugin = this.instances.get(r.id) ?? this.builtins.get(r.id);
    let manifest: SourceManifest | null = plugin?.manifest ?? null;
    if (!manifest && r.definition) {
      try {
        const { definition } = validateDefinition(parseDefinition(r.definition));
        if (definition) manifest = manifestFromDefinition(definition);
      } catch {
        manifest = null;
      }
    }
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      version: r.version,
      lang: r.lang,
      baseUrl: r.base_url,
      origin: r.origin,
      enabled: !!r.enabled,
      settings: json(r.settings, {}),
      updateEnabled: !!r.update_enabled,
      updateIntervalHours: r.update_interval_hours,
      installedAt: r.installed_at,
      updatedAt: r.updated_at,
      lastOkAt: r.last_ok_at,
      lastError: r.last_error,
      lastErrorAt: r.last_error_at,
      manifest,
      broken: this.loadErrors.get(r.id) ?? null,
      format: r.format,
    };
  }

  list(): InstalledSource[] {
    return this.db.all('SELECT * FROM sources ORDER BY kind DESC, name COLLATE NOCASE').map((r) => this.rowToInfo(r));
  }

  info(id: string): InstalledSource | undefined {
    const r = this.db.get('SELECT * FROM sources WHERE id = ?', id);
    return r ? this.rowToInfo(r) : undefined;
  }

  definitionText(id: string): string | null {
    return this.db.get<any>('SELECT definition FROM sources WHERE id = ?', id)?.definition ?? null;
  }

  /** Instantiate (or return the cached instance of) a plugin. */
  async get(id: string): Promise<SourcePlugin> {
    const b = this.builtins.get(id);
    if (b) return b;
    const inst = this.instances.get(id);
    if (inst) return inst;
    const pending = this.loading.get(id);
    if (pending) return pending;
    const row = this.db.get<any>('SELECT * FROM sources WHERE id = ?', id);
    if (!row) throw new SourceCallError(id, 'load', 'NOT_INSTALLED', `The source "${id}" is not installed. Install it from Extensions to fetch new content; downloaded chapters remain readable.`);
    const p = (async () => {
      try {
        const { definition, errors } = validateDefinition(parseDefinition(row.definition));
        if (!definition) throw new Error(errors.join('; '));
        const src = await DeclarativeSource.create(definition, { log: (m) => this.log(id, 'script', null, true, 'LOG', m) });
        this.instances.set(id, src);
        this.loadErrors.delete(id);
        return src as SourcePlugin;
      } catch (e) {
        const msg = `Failed to load: ${(e as Error).message}`;
        this.loadErrors.set(id, msg);
        this.db.run('UPDATE sources SET last_error = ?, last_error_at = ? WHERE id = ?', msg, now(), id);
        throw new SourceCallError(id, 'load', 'BROKEN', msg);
      } finally {
        this.loading.delete(id);
      }
    })();
    this.loading.set(id, p);
    return p;
  }

  /** Find the installed, enabled source that claims a URL. */
  async findForUrl(url: string): Promise<string | null> {
    for (const s of this.list()) {
      if (!s.enabled || s.id === AUTO_SOURCE_ID) continue;
      try {
        const p = await this.get(s.id);
        if (p.matches(url)) return s.id;
      } catch {
        /* broken sources are skipped */
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------------------------- */
  /* Calling plugins                                                                       */
  /* ------------------------------------------------------------------------------------- */

  private context(plugin: SourcePlugin, info: InstalledSource, opts: CallOptions, browserMode: BrowserMode = 'off', counter?: { requests: number }): SourceContext {
    const m = plugin.manifest;
    const intervalMs = m.rateLimit ? Math.ceil((m.rateLimit.perSeconds * 1000) / m.rateLimit.requests) : undefined;
    const settings: Record<string, unknown> = {};
    for (const d of m.settings) settings[d.key] = d.default;
    Object.assign(settings, info.settings);
    const allowedHosts = new Set<string>();
    if (m.baseUrl) allowedHosts.add(registrableHost(new URL(m.baseUrl).hostname));
    for (const h of m.hosts ?? []) allowedHosts.add(registrableHost(h.split(':')[0]));
    const restrict = plugin.manifest.kind === 'declarative';
    const referer = m.baseUrl || undefined;
    // the user's session with this site; the generic reader (AutoSource) has none
    const session: RequestSession | null = restrict
      ? {
          key: this.sessions.epoch(info.id),
          jar: this.sessions.jar(info.id),
          userAgent: browserMode === 'off' ? this.sessions.userAgent(info.id) : null,
          onChange: () => this.sessions.persist(info.id),
          browser: browserMode !== 'off' && this.browser ? this.browser.fetcher(info.id, { mode: browserMode, policy: () => this.fetcher.policy() }) : null,
        }
      : null;
    const fetch = async (url: string, init: FetchInit = {}) => {
      if (restrict) {
        let host = '';
        try {
          host = registrableHost(new URL(url).hostname);
        } catch {
          throw new FetchError('INVALID_URL', `Not a valid URL: ${url}`, url);
        }
        if (!allowedHosts.has(host)) {
          throw new FetchError('INVALID_URL', `${m.name} tried to fetch ${new URL(url).host}, which is not one of its hosts. Add it to the source's "hosts" list if that is intended.`, url);
        }
      }
      if (counter) counter.requests++;
      return this.fetcher.fetchText(url, { ...init, fresh: init.fresh ?? opts.fresh, signal: opts.signal, intervalMs, referer, session });
    };
    return {
      fetch,
      page: async (url, init) => {
        const r = await fetch(url, init);
        return engine.parse(r.text, r.url);
      },
      engine,
      settings,
      signal: opts.signal,
      cookies: () => (session ? session.jar.all().map((c) => ({ name: c.name, domain: c.domain })) : []),
      log: (level, message) => {
        if (level === 'warn' || level === 'error') this.log(info.id, 'plugin', null, level !== 'error', level.toUpperCase(), message);
      },
    };
  }

  private log(sourceId: string, operation: string, url: string | null, ok: boolean, code: string | null, message: string | null, diagnostics?: Diagnostics, ms?: number, requests?: number): void {
    try {
      this.db.run(
        'INSERT INTO extraction_logs (source_id, operation, url, ok, code, message, diagnostics, duration_ms, requests, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        sourceId, operation, url, ok ? 1 : 0, code, message?.slice(0, 2000) ?? null, diagnostics ? JSON.stringify(diagnostics) : null, ms ?? null, requests ?? null, now()
      );
      // keep the log bounded per source
      this.db.run('DELETE FROM extraction_logs WHERE source_id = ? AND id NOT IN (SELECT id FROM extraction_logs WHERE source_id = ? ORDER BY id DESC LIMIT 300)', sourceId, sourceId);
    } catch {
      /* logging must never break a call */
    }
  }

  private classify(e: unknown): { code: string; message: string; diagnostics?: Diagnostics; url?: string } {
    if (e instanceof SourceCallError) return { code: e.code, message: e.message, diagnostics: e.diagnostics };
    if (isExtractionError(e)) return { code: e.code, message: e.message, diagnostics: e.diagnostics, url: e.diagnostics?.url };
    if (e instanceof FetchError) return { code: e.code, message: e.message, url: e.url };
    if (e instanceof SourceError) return { code: e.code, message: e.message };
    return { code: 'INTERNAL', message: `Unexpected error in source: ${(e as Error)?.message ?? String(e)}` };
  }

  /** Run a plugin operation with isolation, timeout, logging and health tracking. */
  async call<T>(sourceId: string, operation: string, url: string | null, fn: (p: SourcePlugin, ctx: SourceContext) => Promise<T>, opts: CallOptions = {}): Promise<T> {
    const info = this.info(sourceId);
    if (!info) throw new SourceCallError(sourceId, operation, 'NOT_INSTALLED', `The source "${sourceId}" is not installed. Install it from Extensions to fetch new content; downloaded chapters remain readable.`);
    if (!info.enabled) throw new SourceCallError(sourceId, operation, 'DISABLED', `${info.name} is disabled. Enable it in Extensions.`);
    const started = Date.now();
    const counter = { requests: 0 };
    const plugin = await this.get(sourceId);
    const browserMode = await this.effectiveBrowserMode(sourceId, plugin);
    const ctrl = new AbortController();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal;
    try {
      const result = await Promise.race([
        fn(plugin, this.context(plugin, info, { ...opts, signal }, browserMode, counter)),
        new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(opts.signal?.aborted ? new FetchError('ABORTED', 'Cancelled.', url ?? '') : new SourceCallError(sourceId, operation, 'TIMEOUT', `${info.name} did not finish ${operation} within ${timeoutMs / 1000} s.`)), { once: true })
        ),
      ]);
      const diagnostics = (result as any)?.diagnostics as Diagnostics | undefined;
      this.db.run('UPDATE sources SET last_ok_at = ? WHERE id = ?', now(), sourceId);
      const ms = Date.now() - started;
      const summary = summarizeResult(operation, result);
      if (diagnostics?.fallbacks?.length) {
        // the result is fine, but the source's own selectors missed: the site probably changed
        const parts = diagnostics.fallbacks.map((f) => `${f.field} (rule ${f.rule} → ${f.used})`).join(', ');
        this.log(sourceId, operation, url, true, 'STRUCTURE_CHANGED', `The source's rules no longer match for ${parts}; the universal engine filled in. The site may have changed its layout.`, diagnostics, ms, counter.requests);
      } else if (diagnostics?.paginationFailed) {
        this.log(sourceId, operation, url, true, 'PAGINATION_FAILED', diagnostics.warnings.join(' '), diagnostics, ms, counter.requests);
      } else if (summary.suspectOrder) {
        this.log(sourceId, operation, url, true, 'ORDER_SUSPECT', `The chapter list is not in reading order: ${summary.suspectOrder}.`, diagnostics, ms, counter.requests);
      } else if (diagnostics?.warnings?.length) {
        this.log(sourceId, operation, url, true, 'WARN', `${summary.text} ${diagnostics.warnings.join(' ')}`.trim(), diagnostics, ms, counter.requests);
      } else {
        this.log(sourceId, operation, url, true, 'OK', summary.text || null, undefined, ms, counter.requests);
      }
      return result;
    } catch (e) {
      const c = this.classify(e);
      // the session expired: sign in again with the stored credentials, then retry once
      const creds = !opts.noRelogin && c.code === 'ACCESS_DENIED' && plugin.login ? this.sessions.credentials(sourceId) : null;
      if (creds) {
        clearTimeout(timer);
        let ok = false;
        try {
          await this.login(sourceId, creds.username, creds.password, true);
          ok = true;
        } catch {
          /* report the original error below */
        }
        if (ok) return this.call(sourceId, operation, url, fn, { ...opts, noRelogin: true });
      }
      if (c.code !== 'ABORTED') {
        this.log(sourceId, operation, c.url ?? url, false, c.code, c.message, c.diagnostics, Date.now() - started, counter.requests);
        this.db.run('UPDATE sources SET last_error = ?, last_error_at = ? WHERE id = ?', `${operation}: ${c.message}`.slice(0, 500), now(), sourceId);
      }
      throw new SourceCallError(sourceId, operation, c.code, c.message, c.diagnostics, c.url ?? url ?? undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  search(id: string, query: string, page = 1, opts?: CallOptions): Promise<PagedResult<NovelSummary>> {
    return this.call(id, 'search', null, (p, ctx) => p.search(ctx, query, page), opts);
  }

  listing(id: string, kind: 'popular' | 'latest', page = 1, opts?: CallOptions): Promise<PagedResult<NovelSummary>> {
    return this.call(id, kind, null, (p, ctx) => {
      if (!p.listing || !p.manifest.capabilities[kind]) throw new SourceError('UNSUPPORTED', `${p.manifest.name} has no ${kind} listing.`);
      return p.listing(ctx, kind, page);
    }, opts);
  }

  genre(id: string, genre: string, page = 1, opts?: CallOptions): Promise<PagedResult<NovelSummary>> {
    return this.call(id, 'genre', null, (p, ctx) => {
      if (!p.genre) throw new SourceError('UNSUPPORTED', `${p.manifest.name} has no genre browsing.`);
      return p.genre(ctx, genre, page);
    }, opts);
  }

  novel(id: string, url: string, opts?: CallOptions): Promise<SourceResult<NovelMetadata>> {
    return this.call(id, 'novel', url, (p, ctx) => p.novel(ctx, url), opts);
  }

  chapters(id: string, url: string, opts?: CallOptions): Promise<SourceResult<ChapterRef[]>> {
    return this.call(id, 'chapters', url, (p, ctx) => p.chapters(ctx, url), opts);
  }

  chapter(id: string, url: string, knownTitle?: string, opts?: CallOptions): Promise<SourceResult<ChapterContent>> {
    return this.call(id, 'chapter', url, (p, ctx) => p.chapter(ctx, url, knownTitle), opts);
  }

  logs(id: string, limit = 100): Array<{ id: number; operation: string; url: string | null; ok: boolean; code: string | null; message: string | null; diagnostics: Diagnostics | null; durationMs: number | null; requests: number | null; createdAt: string }> {
    return this.db
      .all<any>('SELECT * FROM extraction_logs WHERE source_id = ? ORDER BY id DESC LIMIT ?', id, limit)
      .map((r) => ({ id: r.id, operation: r.operation, url: r.url, ok: !!r.ok, code: r.code, message: r.message, diagnostics: json(r.diagnostics, null), durationMs: r.duration_ms, requests: r.requests ?? null, createdAt: r.created_at }));
  }

  clearLogs(id: string): void {
    this.db.run('DELETE FROM extraction_logs WHERE source_id = ?', id);
  }

  /**
   * End-to-end self test: listing or search -> novel details -> chapter list -> first chapter.
   * Every step reports success, timing and diagnostics; later steps are skipped when an
   * earlier one fails.
   */
  async test(id: string, query?: string): Promise<{ ok: boolean; steps: TestStep[] }> {
    const steps: TestStep[] = [];
    const step = async <T>(name: string, fn: () => Promise<T>, describe: (r: T) => string): Promise<T | undefined> => {
      const t = Date.now();
      try {
        const r = await fn();
        steps.push({ name, ok: true, ms: Date.now() - t, detail: describe(r), diagnostics: (r as any)?.diagnostics });
        return r;
      } catch (e) {
        const c = this.classify(e);
        steps.push({ name, ok: false, ms: Date.now() - t, detail: `${c.code}: ${c.message}`, diagnostics: c.diagnostics });
        return undefined;
      }
    };
    const plugin = await step('Load plugin', () => this.get(id), (p) => `${p.manifest.name} v${p.manifest.version}`);
    if (!plugin) return { ok: false, steps };
    const caps = plugin.manifest.capabilities;
    let results: PagedResult<NovelSummary> | undefined;
    if (caps.popular) results = await step('Popular listing', () => this.listing(id, 'popular', 1, { fresh: true }), (r) => `${r.items.length} novels${r.hasNext ? ', more pages' : ''}`);
    else if (caps.latest) results = await step('Latest listing', () => this.listing(id, 'latest', 1, { fresh: true }), (r) => `${r.items.length} novels`);
    if (caps.search) {
      const q = query ?? (results?.items[0]?.title.split(/\s+/).find((w) => w.length > 3) ?? 'the');
      const s = await step(`Search "${q}"`, () => this.search(id, q, 1, { fresh: true }), (r) => `${r.items.length} results`);
      if (!results?.items.length) results = s;
    }
    const first = results?.items[0];
    if (!first) {
      if (results) steps.push({ name: 'Pick a novel', ok: false, ms: 0, detail: 'The listing/search returned no novels to test with.' });
      return { ok: false, steps };
    }
    const novel = await step(`Novel details: ${first.title}`, () => this.novel(id, first.url, { fresh: true }), (r) => `${r.data.title} by ${r.data.author ?? 'unknown'}, ${r.data.genres.length} genres, status ${r.data.status}`);
    const chapters = await step('Chapter list', () => this.chapters(id, first.url, { fresh: true }), (r) => `${r.data.length} chapters, first: ${r.data[0]?.title ?? '-'}`);
    const ch = chapters?.data[0];
    if (ch) await step(`Chapter: ${ch.title}`, () => this.chapter(id, ch.url, ch.title, { fresh: true }), (r) => `${r.data.paragraphs} paragraphs, ${r.data.wordCount} words${r.data.pages > 1 ? `, ${r.data.pages} pages` : ''}`);
    void novel;
    return { ok: steps.every((s) => s.ok), steps };
  }

  /* ------------------------------------------------------------------------------------- */
  /* Repositories                                                                          */
  /* ------------------------------------------------------------------------------------- */

  repositories(): Array<{ url: string; name: string | null }> {
    const list: Array<{ url: string; name: string | null }> = [];
    if (this.bundled?.index()) list.push({ url: 'bundled', name: 'Folio bundled sources' });
    return list.concat(this.db.all<any>('SELECT url, name FROM repositories ORDER BY added_at').map((r) => ({ url: r.url, name: r.name })));
  }

  async addRepository(url: string): Promise<{ url: string; name: string }> {
    const index = await this.loadIndex(url);
    this.db.run('INSERT INTO repositories (url, name, added_at) VALUES (?, ?, ?) ON CONFLICT(url) DO UPDATE SET name = excluded.name', url, index.name, now());
    return { url, name: index.name };
  }

  removeRepository(url: string): void {
    this.db.run('DELETE FROM repositories WHERE url = ?', url);
  }

  private async loadIndex(repo: string): Promise<{ name: string; sources: RepositoryEntry[] }> {
    let text: string;
    if (repo === 'bundled') {
      const index = this.bundled?.index();
      if (!index) throw new SourceCallError('-', 'repository', 'NOT_FOUND', 'No bundled sources.');
      text = index;
    } else {
      text = (await this.fetcher.fetchText(repo, { fresh: true })).text;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SourceCallError('-', 'repository', 'INVALID_INDEX', 'The repository index is not valid JSON.');
    }
    const { index, errors } = validateRepositoryIndex(parsed);
    if (!index) throw new SourceCallError('-', 'repository', 'INVALID_INDEX', `Invalid repository index: ${errors.join('; ')}`);
    return index;
  }

  /** Browse every repository; marks which entries are installed or have updates. */
  async available(): Promise<Array<RepositoryEntry & { repository: string; installedVersion: string | null; updateAvailable: boolean }>> {
    const out: Array<RepositoryEntry & { repository: string; installedVersion: string | null; updateAvailable: boolean }> = [];
    for (const repo of this.repositories()) {
      let index;
      try {
        index = await this.loadIndex(repo.url);
      } catch {
        continue; // an unreachable repository does not hide the others
      }
      for (const e of index.sources) {
        const installed = this.db.get<any>('SELECT version, origin FROM sources WHERE id = ?', e.id);
        // sources the user saved themselves (pasted or edited) are never replaced by "update all"
        out.push({ ...e, repository: repo.url, installedVersion: installed?.version ?? null, updateAvailable: !!installed && installed.origin !== 'custom' && compareVersions(e.version, installed.version) > 0 });
      }
    }
    return out;
  }

  async installFromRepository(repo: string, id: string): Promise<InstalledSource> {
    const index = await this.loadIndex(repo);
    const entry = index.sources.find((s) => s.id === id);
    if (!entry) throw new SourceCallError(id, 'install', 'NOT_FOUND', `Source ${id} is not in that repository.`);
    let text: string;
    if (repo === 'bundled') {
      if (/(^|[\\/])\.\.([\\/]|$)|^[\\/]/.test(entry.file)) throw new SourceCallError(id, 'install', 'INVALID_INDEX', 'Invalid file path in index.');
      text = this.bundled!.file(entry.file);
    } else {
      text = (await this.fetcher.fetchText(new URL(entry.file, repo).toString(), { fresh: true })).text;
    }
    // integrity: an index that publishes a hash gets exactly that file, or nothing
    if (entry.sha256) {
      const actual = await sha256Hex(text);
      if (actual.toLowerCase() !== entry.sha256.toLowerCase()) {
        throw new SourceCallError(id, 'install', 'INTEGRITY', `The downloaded definition of ${id} does not match the SHA-256 published in the repository index; it was not installed.`);
      }
    }
    return this.install(text, repo === 'bundled' ? 'bundled' : `repository:${repo}`);
  }

  /** Install every newer version available in the repositories. */
  async updateAll(): Promise<Array<{ id: string; from: string; to: string; ok: boolean; error?: string }>> {
    const results: Array<{ id: string; from: string; to: string; ok: boolean; error?: string }> = [];
    for (const e of await this.available()) {
      if (!e.updateAvailable) continue;
      try {
        await this.installFromRepository(e.repository, e.id);
        results.push({ id: e.id, from: e.installedVersion!, to: e.version, ok: true });
      } catch (err) {
        results.push({ id: e.id, from: e.installedVersion!, to: e.version, ok: false, error: (err as Error).message });
      }
    }
    return results;
  }
}
