/**
 * The Folio API as a framework-free router. The HTTP server (packages/server) mounts it under
 * /api; tests and other shells can call it in-process with exactly the same routes,
 * validation and error mapping.
 */
import type { Folio } from '../app';
import { SourceCallError } from '../services/sources';
import { FetchError } from '../net/errors';
import { utf8 } from '../util/bytes';
import { TEMPLATES } from '@folio/plugins';
import { CONVERTED_FORMATS } from '../services/export';

export interface ApiRequest {
  method: string;
  /** Path without the /api prefix, e.g. "/novels/3". */
  path: string;
  query?: Record<string, string | undefined>;
  /** Parsed JSON, or raw bytes for uploads (backup restore). */
  body?: unknown;
}

export interface ApiFile {
  body: Uint8Array;
  contentType: string;
  filename?: string;
  headers?: Record<string, string>;
}

export type ApiResponse = { status: number; json: unknown } | { status: number; file: ApiFile };

type Ctx = { params: Record<string, string>; query: Record<string, string | undefined>; body: any };
type Handler = (c: Ctx) => unknown | Promise<unknown>;

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

const bad = (m: string) => new HttpError(400, m);
const int = (v: unknown, name: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw bad(`${name} must be a non-negative integer`);
  return n;
};
const ids = (v: unknown, name = 'ids'): number[] => {
  if (!Array.isArray(v)) throw bad(`${name} must be an array`);
  return v.map((x) => int(x, name));
};
const str = (v: unknown, name: string, max = 4000): string => {
  if (typeof v !== 'string' || !v.trim()) throw bad(`${name} is required`);
  if (v.length > max) throw bad(`${name} is too long`);
  return v;
};
const page = (v: unknown) => Math.max(1, Number(v ?? 1) || 1);

/** Marks a handler result as a file download. */
export function file(f: ApiFile): { __file: ApiFile } {
  return { __file: f };
}

export function createApiRouter(folio: Folio) {
  const { sources, novels, library, content, reading, downloads, updates, discovery, images, exporter, backup, settings } = folio;
  const routes: Array<{ method: string; re: RegExp; keys: string[]; handler: Handler }> = [];
  const add = (method: string, pattern: string, handler: Handler) => {
    const keys: string[] = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_m, k) => (keys.push(k), '([^/]+)')) + '/?$');
    routes.push({ method, re, keys, handler });
  };
  const annotate = (sourceId: string, r: { items: any[]; hasNext: boolean }) => {
    const s = sources.info(sourceId)!;
    return { items: r.items.map((i) => discovery.annotate(s, i)), hasNext: r.hasNext };
  };

  /* health, settings, home */
  add('GET', '/health', () => ({ ok: true, version: '0.2.0', db: folio.db.version }));
  add('GET', '/settings', () => settings.get());
  add('PATCH', '/settings', (c) => settings.update(c.body ?? {}));
  add('GET', '/home', () => ({
    continueReading: reading.recentNovels(12).map((h) => ({ ...h, target: reading.continueTarget(h.novelId) })),
    updates: updates.feed(12),
    unseenUpdates: updates.unseenCount(),
    stats: library.stats(),
    downloads: downloads.counts(),
    sources: sources.list().filter((s) => s.kind === 'declarative').map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, lastError: s.lastError, broken: s.broken })),
  }));

  /* website crawlers */
  add('GET', '/crawlers', () => ({ crawlers: sources.crawlerList(), settings: settings.get().crawlers }));
  // which crawler would read a URL, and why (nothing is installed)
  add('POST', '/crawlers/detect', (c) => sources.previewCrawler(str(c.body?.url, 'url', 2000)));
  add('PUT', '/crawlers/domains', (c) => {
    const domains = c.body?.domains;
    if (!domains || typeof domains !== 'object' || Array.isArray(domains)) throw bad('domains must be an object of host -> crawler id');
    const known = new Set(sources.crawlers.list().map((k) => k.id));
    const unknown = Object.values(domains).filter((id) => !known.has(String(id)));
    if (unknown.length) throw bad(`Unknown crawler(s): ${[...new Set(unknown)].join(', ')}`);
    return settings.update({ crawlers: { domains } }).crawlers;
  });

  /* AI assistance (optional): status, key (write-only), connection test */
  add('GET', '/ai', () => folio.ai.status());
  add('PUT', '/ai/key', (c) => {
    const key = c.body?.key;
    if (key !== null && key !== undefined && typeof key !== 'string') throw bad('key must be a string or null');
    if (typeof key === 'string' && key.length > 500) throw bad('key is too long');
    folio.ai.setKey(key ?? null);
    return folio.ai.status();
  });
  add('POST', '/ai/test', () => folio.ai.test());

  /* crawler builder: builds run in the background and report progress as "crawler-build" events */
  add('GET', '/builder/builds', (c) => folio.builder.list(Number(c.query.limit ?? 50)));
  add('POST', '/builder/builds', (c) => {
    try {
      return { id: folio.builder.start(str(c.body?.url, 'url', 2000), { useAi: c.body?.useAi !== false }) };
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  add('GET', '/builder/builds/:id', (c) => {
    const b = folio.builder.get(int(c.params.id, 'id'));
    if (!b) throw new HttpError(404, 'No such build');
    return b;
  });
  add('POST', '/builder/builds/:id/approve', async (c) => {
    try {
      return await folio.builder.approve(int(c.params.id, 'id'), { acceptUnvalidated: c.body?.acceptUnvalidated === true });
    } catch (e) {
      if (e instanceof SourceCallError) throw e;
      throw new HttpError(409, (e as Error).message);
    }
  });
  add('POST', '/builder/builds/:id/discard', (c) => (folio.builder.discard(int(c.params.id, 'id')), { ok: true }));

  /* crawler health, versions, repair, improvements */
  const conflict = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof SourceCallError || e instanceof HttpError) throw e;
      throw new HttpError(409, (e as Error).message);
    }
  };
  add('GET', '/crawlers/health', () => folio.maintenance.healthAll());
  add('GET', '/crawlers/:id/health', (c) => folio.maintenance.health(c.params.id));
  add('GET', '/crawlers/:id/versions', (c) => folio.versions.list(c.params.id));
  add('POST', '/crawlers/:id/rollback', (c) => conflict(() => folio.versions.rollback(c.params.id, int(c.body?.versionId, 'versionId'))));
  add('POST', '/crawlers/:id/repair', (c) => conflict(() => folio.maintenance.repair(c.params.id, { novelUrl: c.body?.novelUrl || undefined, useAi: c.body?.useAi !== false })));
  add('POST', '/crawlers/:id/improve', (c) => conflict(() => folio.maintenance.improve(c.params.id, { novelUrl: c.body?.novelUrl || undefined })));
  add('GET', '/crawlers/:id/export', async (c) => {
    const pkg = await conflict(() => folio.crawlerRepo.export(c.params.id));
    return file({ body: utf8(JSON.stringify(pkg, null, 2)), contentType: 'application/json', filename: `${pkg.id}.folio-crawler.json` });
  });
  add('GET', '/proposals', (c) => folio.maintenance.proposals(c.query.sourceId || undefined));
  add('POST', '/proposals/:id/apply', (c) => conflict(() => folio.maintenance.applyProposal(int(c.params.id, 'id'))));
  add('POST', '/proposals/:id/reject', (c) => (folio.maintenance.rejectProposal(int(c.params.id, 'id')), { ok: true }));

  /* sharing: import is reviewed first and installed only on approval */
  add('POST', '/crawler-imports', (c) => conflict(() => folio.crawlerRepo.review(typeof c.body?.package === 'string' ? c.body.package : JSON.stringify(c.body?.package ?? null))));
  add('GET', '/crawler-imports/:id', (c) => {
    const r = folio.crawlerRepo.getReview(int(c.params.id, 'id'));
    if (!r) throw new HttpError(404, 'No such import');
    return r;
  });
  add('POST', '/crawler-imports/:id/approve', (c) => conflict(() => folio.crawlerRepo.approve(int(c.params.id, 'id'))));
  add('POST', '/crawler-imports/:id/reject', (c) => (folio.crawlerRepo.reject(int(c.params.id, 'id')), { ok: true }));

  add('GET', '/audit', (c) => folio.audit.list({ limit: Number(c.query.limit ?? 200), target: c.query.target || undefined }));

  /* sources */
  add('GET', '/sources', () => sources.list());
  add('GET', '/sources/templates', () =>
    Object.entries(TEMPLATES).filter(([key, t]) => key === t.id).map(([, t]) => ({ id: t.id, name: t.name, description: t.description, params: t.params }))
  );
  add('POST', '/sources/check', (c) => sources.check(str(c.body?.text, 'text', 512 * 1024)));
  add('POST', '/sources/update-all', () => sources.updateAll());
  add('POST', '/sources', (c) => sources.install(str(c.body?.text, 'text', 512 * 1024), c.body?.origin === 'discovery' ? 'discovery' : 'custom', { allowDowngrade: !!c.body?.allowDowngrade }));
  add('GET', '/sources/:id', (c) => {
    const info = sources.info(c.params.id);
    if (!info) throw new HttpError(404, `Source ${c.params.id} is not installed`);
    return { ...info, definition: sources.definitionText(c.params.id) };
  });
  add('DELETE', '/sources/:id', (c) => (sources.uninstall(c.params.id), { ok: true }));
  add('PATCH', '/sources/:id', (c) => {
    const b = c.body ?? {};
    if (b.enabled !== undefined) sources.setEnabled(c.params.id, !!b.enabled);
    return sources.configure(c.params.id, {
      settings: b.settings,
      updateEnabled: b.updateEnabled,
      updateIntervalHours: b.updateIntervalHours === undefined ? undefined : b.updateIntervalHours === null ? null : Number(b.updateIntervalHours),
    });
  });
  /* sign-in & access: the user's own session with the site */
  add('GET', '/sources/:id/session', (c) => sources.session(c.params.id));
  add('POST', '/sources/:id/session/login', (c) =>
    sources.login(c.params.id, str(c.body?.username, 'username', 300), str(c.body?.password, 'password', 300), c.body?.remember === true)
  );
  add('PUT', '/sources/:id/session/cookies', (c) => sources.importCookies(c.params.id, str(c.body?.text, 'text', 256 * 1024), c.body?.userAgent ? str(c.body.userAgent, 'userAgent', 500) : null));
  add('POST', '/sources/:id/session/window', async (c) => (await sources.openWindow(c.params.id, c.body?.url ? str(c.body.url, 'url', 2000) : undefined), sources.session(c.params.id)));
  add('POST', '/sources/:id/session/window/finish', async (c) => (await sources.finishWindow(c.params.id), sources.session(c.params.id)));
  add('DELETE', '/sources/:id/session/window', async (c) => (await sources.cancelWindow(c.params.id), { ok: true }));
  add('PATCH', '/sources/:id/session', (c) => {
    const mode = c.body?.browserMode;
    if (mode !== undefined) sources.setBrowserMode(c.params.id, mode === 'default' || mode === null ? null : mode);
    return sources.session(c.params.id);
  });
  add('DELETE', '/sources/:id/session', (c) => (sources.signOut(c.params.id), { ok: true }));
  add('POST', '/sources/:id/test', (c) => sources.test(c.params.id, c.body?.query || undefined));
  add('GET', '/sources/:id/logs', (c) => sources.logs(c.params.id, Math.min(300, Number(c.query.limit ?? 100))));
  add('DELETE', '/sources/:id/logs', (c) => (sources.clearLogs(c.params.id), { ok: true }));
  add('GET', '/sources/:id/search', async (c) => annotate(c.params.id, await sources.search(c.params.id, str(c.query.q, 'q', 200), page(c.query.page))));
  add('GET', '/sources/:id/listing/:kind', async (c) => {
    if (c.params.kind !== 'popular' && c.params.kind !== 'latest') throw bad('kind must be popular or latest');
    return annotate(c.params.id, await sources.listing(c.params.id, c.params.kind, page(c.query.page)));
  });
  add('GET', '/sources/:id/genre/:genre', async (c) => annotate(c.params.id, await sources.genre(c.params.id, c.params.genre, page(c.query.page))));

  add('GET', '/repositories', () => sources.repositories());
  add('POST', '/repositories', (c) => sources.addRepository(str(c.body?.url, 'url')));
  add('DELETE', '/repositories', (c) => (sources.removeRepository(str(c.query.url, 'url')), { ok: true }));
  add('GET', '/repositories/available', () => sources.available());
  add('POST', '/repositories/install', (c) => sources.installFromRepository(str(c.body?.repository, 'repository'), str(c.body?.id, 'id')));

  /* search & discovery */
  add('GET', '/search', (c) => discovery.searchAll(str(c.query.q, 'q', 200), c.query.sources ? c.query.sources.split(',') : undefined));
  add('POST', '/discover/analyze', (c) => discovery.analyze(str(c.body?.url, 'url')));
  add('POST', '/discover/preview', (c) => {
    const b = c.body ?? {};
    if (!['novel', 'chapterList', 'chapter', 'listing'].includes(b.kind)) throw bad('kind must be novel, chapterList, chapter or listing');
    return discovery.preview({ url: str(b.url, 'url'), kind: b.kind, rules: b.rules ?? {}, method: b.method, body: b.body });
  });
  add('POST', '/discover/preview-search', (c) => discovery.previewSearch(c.body?.template, str(c.body?.baseUrl, 'baseUrl'), str(c.body?.query, 'query'), c.body?.rules ?? {}));
  add('POST', '/discover/build', (c) => discovery.buildDefinition(c.body));
  add('POST', '/discover/save', (c) => {
    const { definition, errors } = discovery.buildDefinition(c.body);
    if (!definition) throw bad(`Invalid source: ${errors.join('; ')}`);
    return discovery.save(definition);
  });

  /* novels */
  add('POST', '/novels/open', (c) => {
    const b = c.body ?? {};
    if (b.sourceId) return novels.open(str(b.sourceId, 'sourceId'), str(b.url, 'url'), { title: b.title, coverUrl: b.coverUrl, author: b.author, description: b.description });
    return novels.openUrl(str(b.url, 'url'));
  });
  add('GET', '/novels/:id', (c) => {
    const id = int(c.params.id, 'id');
    return { novel: novels.require(id), chapters: novels.chapters(id), continue: reading.continueTarget(id), related: novels.related(id), bookmarks: reading.bookmarks({ novelId: id }) };
  });
  add('POST', '/novels/:id/refresh', (c) => novels.refresh(int(c.params.id, 'id'), { details: c.body?.details !== false, chapters: c.body?.chapters !== false }, { fresh: true }));
  add('PATCH', '/novels/:id', (c) => {
    const id = int(c.params.id, 'id');
    const b = c.body ?? {};
    if (b.readingStatus) library.setStatus(id, b.readingStatus);
    if (b.categories) library.setCategories(id, ids(b.categories, 'categories'));
    if (b.updateEnabled !== undefined) library.setUpdateEnabled(id, !!b.updateEnabled);
    return novels.require(id);
  });
  add('GET', '/export/formats', () => exporter.formats());
  add('GET', '/novels/:id/export', async (c) => {
    const format = c.query.format ?? 'epub';
    const formats = await exporter.formats();
    if (!formats.some((f) => f.id === format) && !(format in CONVERTED_FORMATS)) throw bad(`format must be one of ${formats.map((f) => f.id).join(', ')}`);
    const r = await exporter.export(int(c.params.id, 'id'), format as any, { fetchMissing: c.query.fetchMissing === '1', chapterIds: c.query.chapters ? c.query.chapters.split(',').map(Number) : undefined });
    return file({ body: r.body, contentType: r.contentType, filename: r.filename, headers: { 'X-Folio-Included': String(r.included), 'X-Folio-Missing': String(r.missing) } });
  });
  add('DELETE', '/novels/:id/content', async (c) => ({ deleted: await content.deleteForNovel(int(c.params.id, 'id'), c.query.kind as any) }));

  /* library */
  add('GET', '/library', (c) => {
    const q = c.query;
    return library.list({
      category: q.category === 'none' ? 'none' : q.category ? Number(q.category) : undefined,
      status: (q.status || undefined) as any,
      q: q.q || undefined,
      sort: (q.sort || undefined) as any,
      unreadOnly: q.unread === '1',
      downloadedOnly: q.downloaded === '1',
    });
  });
  add('GET', '/library/stats', () => library.stats());
  add('POST', '/library/:id', (c) => {
    const id = int(c.params.id, 'id');
    library.add(id, c.body?.categories ? ids(c.body.categories, 'categories') : undefined);
    return novels.require(id);
  });
  add('DELETE', '/library/:id', (c) => (library.remove(int(c.params.id, 'id')), { ok: true }));
  add('GET', '/categories', () => library.categories());
  add('POST', '/categories', (c) => library.createCategory(str(c.body?.name, 'name', 60)));
  add('PUT', '/categories/order', (c) => (library.reorderCategories(ids(c.body?.ids)), { ok: true }));
  add('PATCH', '/categories/:id', (c) => (library.renameCategory(int(c.params.id, 'id'), str(c.body?.name, 'name', 60)), { ok: true }));
  add('DELETE', '/categories/:id', (c) => (library.deleteCategory(int(c.params.id, 'id')), { ok: true }));

  /* reading */
  add('GET', '/chapters/:id/read', (c) => content.read(int(c.params.id, 'id'), { refresh: c.query.refresh === '1' }));
  add('POST', '/chapters/:id/progress', (c) => {
    const b = c.body ?? {};
    return reading.saveProgress(int(c.params.id, 'id'), { progress: Number(b.progress ?? 0), paragraph: b.paragraph, offset: b.offset, completed: !!b.completed });
  });
  add('POST', '/chapters/read', (c) => (reading.markRead(ids(c.body?.ids), c.body?.read !== false), { ok: true }));
  add('POST', '/chapters/:id/read-previous', (c) => ({ marked: reading.markPreviousRead(int(c.params.id, 'id')) }));
  add('DELETE', '/chapters/content', async (c) => ({ deleted: await content.delete(ids(c.body?.ids)) }));

  add('GET', '/bookmarks', (c) => reading.bookmarks({ novelId: c.query.novelId ? Number(c.query.novelId) : undefined }));
  add('POST', '/bookmarks', (c) => reading.addBookmark(int(c.body?.chapterId, 'chapterId'), int(c.body?.paragraph ?? 0, 'paragraph'), c.body?.excerpt, c.body?.note));
  add('PATCH', '/bookmarks/:id', (c) => (reading.updateBookmark(int(c.params.id, 'id'), String(c.body?.note ?? '')), { ok: true }));
  add('DELETE', '/bookmarks/:id', (c) => (reading.removeBookmark(int(c.params.id, 'id')), { ok: true }));
  add('GET', '/history', (c) => reading.history(Math.min(500, Number(c.query.limit ?? 100)), Number(c.query.offset ?? 0)));
  add('DELETE', '/history', (c) => ({ deleted: reading.removeHistory({ all: c.query.all === '1', novelId: c.query.novelId ? Number(c.query.novelId) : undefined, chapterId: c.query.chapterId ? Number(c.query.chapterId) : undefined }) }));

  /* downloads & storage */
  add('GET', '/downloads', () => ({ items: downloads.list(), counts: downloads.counts() }));
  add('POST', '/downloads/cancel', (c) => ({ cancelled: downloads.cancel({ all: !!c.body?.all, novelId: c.body?.novelId, chapterIds: c.body?.chapterIds }) }));
  add('POST', '/downloads/retry', () => ({ retried: downloads.retryFailed() }));
  add('DELETE', '/downloads/finished', () => ({ cleared: downloads.clearFinished() }));
  add('POST', '/downloads', (c) => {
    const b = c.body ?? {};
    if (b.novelId !== undefined) return downloads.enqueueNovel(int(b.novelId, 'novelId'), b.filter === 'unread' ? 'unread' : 'all');
    return downloads.enqueue(ids(b.chapterIds, 'chapterIds'));
  });
  add('GET', '/storage', () => content.storage());
  add('DELETE', '/cache', async () => ({ chapters: await content.clearCache(), http: await folio.fetcher.clearCache(), images: await images.clear() }));

  /* updates */
  add('GET', '/updates', (c) => ({ items: updates.feed(Math.min(500, Number(c.query.limit ?? 200))), unseen: updates.unseenCount(), running: updates.running, nextRunAt: updates.nextRunAt(), lastRunAt: settings.get().updates.lastRunAt }));
  add('POST', '/updates/run', (c) => {
    const run = updates.run({ manual: true, novelIds: c.body?.novelIds ? ids(c.body.novelIds, 'novelIds') : undefined });
    if (c.body?.wait) return run;
    run.catch(() => undefined);
    return { started: true };
  });
  add('POST', '/updates/seen', (c) => (updates.markSeen(c.body?.ids ? ids(c.body.ids) : undefined), { ok: true }));
  add('DELETE', '/updates', () => (updates.clear(), { ok: true }));

  /* backup, images */
  add('GET', '/backup', () =>
    file({ body: backup.serialize(backup.create({ includeAllNovels: true })), contentType: 'application/gzip', filename: `folio-backup-${new Date().toISOString().slice(0, 10)}.json.gz` })
  );
  add('POST', '/backup/restore', (c) => {
    const data = c.body instanceof Uint8Array ? c.body : utf8(JSON.stringify(c.body ?? {}));
    return backup.restore(backup.parse(data), { settings: c.query.settings === '1' });
  });
  add('GET', '/image', async (c) => {
    const img = await images.get(str(c.query.url, 'url'), c.query.referer || undefined);
    return file({
      body: img.body,
      contentType: img.contentType,
      headers: { 'Cache-Control': 'private, max-age=604800', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'X-Content-Type-Options': 'nosniff' },
    });
  });

  return async function handle(req: ApiRequest): Promise<ApiResponse> {
    const method = req.method.toUpperCase();
    const path = req.path.split('?')[0];
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(path);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      try {
        const out: any = await r.handler({ params, query: req.query ?? {}, body: req.body });
        if (out && typeof out === 'object' && '__file' in out) return { status: 200, file: out.__file };
        return { status: 200, json: out ?? null };
      } catch (e) {
        return errorResponse(e);
      }
    }
    return { status: 404, json: { error: { code: 'NOT_FOUND', message: `Unknown API route ${method} ${path}` } } };
  };
}

export function errorResponse(err: any): ApiResponse {
  if (err instanceof SourceCallError) return { status: 422, json: { error: err.toJSON() } };
  if (err instanceof FetchError) return { status: 502, json: { error: err.toJSON() } };
  const status = err?.status ?? err?.statusCode ?? 500;
  const code = err?.code && typeof err.code === 'string' && !/^ERR_/.test(err.code) ? err.code : status === 404 ? 'NOT_FOUND' : status >= 500 ? 'INTERNAL' : 'BAD_REQUEST';
  return { status, json: { error: { code, message: err?.message ?? String(err) } } };
}

export type ApiHandler = ReturnType<typeof createApiRouter>;
