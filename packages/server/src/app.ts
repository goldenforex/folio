/**
 * HTTP API over @folio/core plus static hosting of the web UI.
 *
 * The server is local-first: it binds to 127.0.0.1 by default and rejects requests whose Host
 * header is not local (DNS-rebinding protection) and cross-site state-changing requests (CSRF
 * protection), so web pages you visit cannot drive your library.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { SourceCallError, FetchError, type Folio, type FolioEvent } from '@folio/core';

export interface ServerOptions {
  webDir?: string | null;
  /** Extra Host header values accepted besides localhost/127.0.0.1 (e.g. a LAN name). */
  allowedHosts?: string[];
  logger?: boolean;
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

const int = (v: unknown, name: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw httpError(400, `${name} must be a non-negative integer`);
  return n;
};

const ids = (v: unknown, name = 'ids'): number[] => {
  if (!Array.isArray(v)) throw httpError(400, `${name} must be an array`);
  return v.map((x) => int(x, name));
};

const str = (v: unknown, name: string, max = 4000): string => {
  if (typeof v !== 'string' || !v.trim()) throw httpError(400, `${name} is required`);
  if (v.length > max) throw httpError(400, `${name} is too long`);
  return v;
};

export async function buildServer(folio: Folio, opts: ServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 64 * 1024 * 1024 });
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(opts.allowedHosts ?? [])]);

  app.addContentTypeParser(['application/octet-stream', 'application/gzip', 'application/x-gzip'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.addHook('onRequest', async (req, reply) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    if (!localHosts.has(host)) return reply.code(421).send({ error: { code: 'BAD_HOST', message: `Host "${host}" is not allowed. Add it with FOLIO_ALLOWED_HOSTS.` } });
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.url.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try {
          ok = localHosts.has(new URL(origin).hostname.toLowerCase()) || localHosts.has(`[${new URL(origin).hostname}]`);
        } catch {
          ok = false;
        }
        if (!ok) return reply.code(403).send({ error: { code: 'CROSS_ORIGIN', message: 'Cross-origin requests are not allowed.' } });
      }
      const ct = (req.headers['content-type'] ?? '').split(';')[0].trim();
      if (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0' && !['application/json', 'application/octet-stream', 'application/gzip', 'application/x-gzip'].includes(ct)) {
        return reply.code(415).send({ error: { code: 'BAD_CONTENT_TYPE', message: 'Use application/json.' } });
      }
    }
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof SourceCallError) return reply.code(422).send({ error: err.toJSON() });
    if (err instanceof FetchError) return reply.code(502).send({ error: err.toJSON() });
    const status = err.status ?? err.statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: { code: err.code ?? (status === 404 ? 'NOT_FOUND' : status >= 500 ? 'INTERNAL' : 'BAD_REQUEST'), message: err.message } });
  });

  const { sources, novels, library, content, reading, downloads, updates, discovery, images, exporter, backup, settings } = folio;

  /* ---------------------------------------------------------------- health, events, settings */

  app.get('/api/health', async () => ({ ok: true, version: '0.1.0', db: folio.db.version }));

  app.get('/api/events', (req: FastifyRequest, reply: FastifyReply) => {
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const send = (e: FolioEvent) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    const off = folio.events.subscribe(send);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25000);
    req.raw.on('close', () => {
      off();
      clearInterval(ping);
    });
  });

  app.get('/api/settings', async () => settings.get());
  app.patch('/api/settings', async (req) => settings.update((req.body ?? {}) as any));

  /* ---------------------------------------------------------------------------- home */

  app.get('/api/home', async () => ({
    continueReading: reading.recentNovels(12).map((h) => ({ ...h, target: reading.continueTarget(h.novelId) })),
    updates: updates.feed(12),
    unseenUpdates: updates.unseenCount(),
    stats: library.stats(),
    downloads: downloads.counts(),
    sources: sources.list().filter((s) => s.kind === 'declarative').map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, lastError: s.lastError, broken: s.broken })),
  }));

  /* ------------------------------------------------------------------------- sources */

  app.get('/api/sources', async () => sources.list());
  app.get('/api/sources/:id', async (req) => {
    const { id } = req.params as { id: string };
    const info = sources.info(id);
    if (!info) throw httpError(404, `Source ${id} is not installed`);
    return { ...info, definition: sources.definitionText(id) };
  });
  app.post('/api/sources/check', async (req) => sources.check(str((req.body as any)?.text, 'text', 512 * 1024)));
  app.post('/api/sources', async (req) => {
    const b = req.body as any;
    return sources.install(str(b?.text, 'text', 512 * 1024), b?.origin === 'discovery' ? 'discovery' : 'custom', { allowDowngrade: !!b?.allowDowngrade });
  });
  app.delete('/api/sources/:id', async (req) => {
    sources.uninstall((req.params as any).id);
    return { ok: true };
  });
  app.patch('/api/sources/:id', async (req) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as any;
    if (b.enabled !== undefined) sources.setEnabled(id, !!b.enabled);
    return sources.configure(id, {
      settings: b.settings,
      updateEnabled: b.updateEnabled,
      updateIntervalHours: b.updateIntervalHours === undefined ? undefined : b.updateIntervalHours === null ? null : Number(b.updateIntervalHours),
    });
  });
  app.post('/api/sources/:id/test', async (req) => sources.test((req.params as any).id, (req.body as any)?.query || undefined));
  app.get('/api/sources/:id/logs', async (req) => sources.logs((req.params as any).id, Math.min(300, Number((req.query as any).limit ?? 100))));
  app.delete('/api/sources/:id/logs', async (req) => {
    sources.clearLogs((req.params as any).id);
    return { ok: true };
  });
  app.post('/api/sources/update-all', async () => sources.updateAll());

  app.get('/api/repositories', async () => sources.repositories());
  app.post('/api/repositories', async (req) => sources.addRepository(str((req.body as any)?.url, 'url')));
  app.delete('/api/repositories', async (req) => {
    sources.removeRepository(str((req.query as any).url, 'url'));
    return { ok: true };
  });
  app.get('/api/repositories/available', async () => sources.available());
  app.post('/api/repositories/install', async (req) => {
    const b = req.body as any;
    return sources.installFromRepository(str(b?.repository, 'repository'), str(b?.id, 'id'));
  });

  /* ------------------------------------------------------------- browse & search */

  app.get('/api/search', async (req) => {
    const q = req.query as any;
    const list = typeof q.sources === 'string' && q.sources ? q.sources.split(',') : undefined;
    return discovery.searchAll(str(q.q, 'q', 200), list);
  });
  const annotate = (sourceId: string, r: { items: any[]; hasNext: boolean }) => {
    const s = sources.info(sourceId)!;
    return { items: r.items.map((i) => discovery.annotate(s, i)), hasNext: r.hasNext };
  };
  app.get('/api/sources/:id/search', async (req) => {
    const { id } = req.params as any;
    const q = req.query as any;
    return annotate(id, await sources.search(id, str(q.q, 'q', 200), Math.max(1, Number(q.page ?? 1))));
  });
  app.get('/api/sources/:id/listing/:kind', async (req) => {
    const { id, kind } = req.params as any;
    if (kind !== 'popular' && kind !== 'latest') throw httpError(400, 'kind must be popular or latest');
    return annotate(id, await sources.listing(id, kind, Math.max(1, Number((req.query as any).page ?? 1))));
  });
  app.get('/api/sources/:id/genre/:genre', async (req) => {
    const { id, genre } = req.params as any;
    return annotate(id, await sources.genre(id, genre, Math.max(1, Number((req.query as any).page ?? 1))));
  });

  /* ---------------------------------------------------------------------- discovery */

  app.post('/api/discover/analyze', async (req) => discovery.analyze(str((req.body as any)?.url, 'url')));
  app.post('/api/discover/preview', async (req) => {
    const b = req.body as any;
    if (!['novel', 'chapterList', 'chapter', 'listing'].includes(b?.kind)) throw httpError(400, 'kind must be novel, chapterList, chapter or listing');
    return discovery.preview({ url: str(b.url, 'url'), kind: b.kind, rules: b.rules ?? {}, method: b.method, body: b.body });
  });
  app.post('/api/discover/preview-search', async (req) => {
    const b = req.body as any;
    return discovery.previewSearch(b.template, str(b.baseUrl, 'baseUrl'), str(b.query, 'query'), b.rules ?? {});
  });
  app.post('/api/discover/build', async (req) => discovery.buildDefinition(req.body as any));
  app.post('/api/discover/save', async (req) => {
    const b = req.body as any;
    const { definition, errors } = discovery.buildDefinition(b);
    if (!definition) throw httpError(400, `Invalid source: ${errors.join('; ')}`);
    return discovery.save(definition);
  });

  /* ------------------------------------------------------------------------- novels */

  app.post('/api/novels/open', async (req) => {
    const b = req.body as any;
    if (b?.sourceId) return novels.open(str(b.sourceId, 'sourceId'), str(b.url, 'url'), { title: b.title, coverUrl: b.coverUrl, author: b.author, description: b.description });
    return novels.openUrl(str(b?.url, 'url'));
  });
  app.get('/api/novels/:id', async (req) => {
    const id = int((req.params as any).id, 'id');
    const novel = novels.require(id);
    return { novel, chapters: novels.chapters(id), continue: reading.continueTarget(id), related: novels.related(id), bookmarks: reading.bookmarks({ novelId: id }) };
  });
  app.post('/api/novels/:id/refresh', async (req) => {
    const b = (req.body ?? {}) as any;
    return novels.refresh(int((req.params as any).id, 'id'), { details: b.details !== false, chapters: b.chapters !== false }, { fresh: true });
  });
  app.patch('/api/novels/:id', async (req) => {
    const id = int((req.params as any).id, 'id');
    const b = (req.body ?? {}) as any;
    if (b.readingStatus) library.setStatus(id, b.readingStatus);
    if (b.categories) library.setCategories(id, ids(b.categories, 'categories'));
    if (b.updateEnabled !== undefined) library.setUpdateEnabled(id, !!b.updateEnabled);
    return novels.require(id);
  });
  app.get('/api/novels/:id/export', async (req, reply) => {
    const id = int((req.params as any).id, 'id');
    const q = req.query as any;
    const format = q.format ?? 'epub';
    if (!['epub', 'txt', 'html', 'json'].includes(format)) throw httpError(400, 'format must be epub, txt, html or json');
    const r = await exporter.export(id, format, { fetchMissing: q.fetchMissing === '1', chapterIds: q.chapters ? String(q.chapters).split(',').map(Number) : undefined });
    reply
      .header('Content-Type', r.contentType)
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(r.filename)}`)
      .header('X-Folio-Included', String(r.included))
      .header('X-Folio-Missing', String(r.missing));
    return reply.send(r.body);
  });
  app.delete('/api/novels/:id/content', async (req) => ({ deleted: content.deleteForNovel(int((req.params as any).id, 'id'), (req.query as any).kind) }));

  /* ------------------------------------------------------------------------ library */

  app.get('/api/library', async (req) => {
    const q = req.query as any;
    return library.list({
      category: q.category === 'none' ? 'none' : q.category ? Number(q.category) : undefined,
      status: q.status || undefined,
      q: q.q || undefined,
      sort: q.sort || undefined,
      unreadOnly: q.unread === '1',
      downloadedOnly: q.downloaded === '1',
    });
  });
  app.get('/api/library/stats', async () => library.stats());
  app.post('/api/library/:id', async (req) => {
    const id = int((req.params as any).id, 'id');
    const b = (req.body ?? {}) as any;
    library.add(id, b.categories ? ids(b.categories, 'categories') : undefined);
    return novels.require(id);
  });
  app.delete('/api/library/:id', async (req) => {
    library.remove(int((req.params as any).id, 'id'));
    return { ok: true };
  });
  app.get('/api/categories', async () => library.categories());
  app.post('/api/categories', async (req) => library.createCategory(str((req.body as any)?.name, 'name', 60)));
  app.patch('/api/categories/:id', async (req) => {
    library.renameCategory(int((req.params as any).id, 'id'), str((req.body as any)?.name, 'name', 60));
    return { ok: true };
  });
  app.delete('/api/categories/:id', async (req) => {
    library.deleteCategory(int((req.params as any).id, 'id'));
    return { ok: true };
  });
  app.put('/api/categories/order', async (req) => {
    library.reorderCategories(ids((req.body as any)?.ids));
    return { ok: true };
  });

  /* ------------------------------------------------------------------------ reading */

  app.get('/api/chapters/:id/read', async (req) => content.read(int((req.params as any).id, 'id'), { refresh: (req.query as any).refresh === '1' }));
  app.post('/api/chapters/:id/progress', async (req) => {
    const b = (req.body ?? {}) as any;
    return reading.saveProgress(int((req.params as any).id, 'id'), { progress: Number(b.progress ?? 0), paragraph: b.paragraph, offset: b.offset, completed: !!b.completed });
  });
  app.post('/api/chapters/read', async (req) => {
    const b = req.body as any;
    reading.markRead(ids(b?.ids), b?.read !== false);
    return { ok: true };
  });
  app.post('/api/chapters/:id/read-previous', async (req) => ({ marked: reading.markPreviousRead(int((req.params as any).id, 'id')) }));
  app.delete('/api/chapters/content', async (req) => ({ deleted: content.delete(ids((req.body as any)?.ids)) }));

  app.get('/api/bookmarks', async (req) => reading.bookmarks({ novelId: (req.query as any).novelId ? Number((req.query as any).novelId) : undefined }));
  app.post('/api/bookmarks', async (req) => {
    const b = req.body as any;
    return reading.addBookmark(int(b?.chapterId, 'chapterId'), int(b?.paragraph ?? 0, 'paragraph'), b?.excerpt, b?.note);
  });
  app.patch('/api/bookmarks/:id', async (req) => {
    reading.updateBookmark(int((req.params as any).id, 'id'), String((req.body as any)?.note ?? ''));
    return { ok: true };
  });
  app.delete('/api/bookmarks/:id', async (req) => {
    reading.removeBookmark(int((req.params as any).id, 'id'));
    return { ok: true };
  });
  app.get('/api/history', async (req) => {
    const q = req.query as any;
    return reading.history(Math.min(500, Number(q.limit ?? 100)), Number(q.offset ?? 0));
  });
  app.delete('/api/history', async (req) => {
    const q = req.query as any;
    return { deleted: reading.removeHistory({ all: q.all === '1', novelId: q.novelId ? Number(q.novelId) : undefined, chapterId: q.chapterId ? Number(q.chapterId) : undefined }) };
  });

  /* ---------------------------------------------------------------------- downloads */

  app.get('/api/downloads', async () => ({ items: downloads.list(), counts: downloads.counts() }));
  app.post('/api/downloads', async (req) => {
    const b = req.body as any;
    if (b?.novelId !== undefined) return downloads.enqueueNovel(int(b.novelId, 'novelId'), b.filter === 'unread' ? 'unread' : 'all');
    return downloads.enqueue(ids(b?.chapterIds, 'chapterIds'));
  });
  app.post('/api/downloads/cancel', async (req) => {
    const b = (req.body ?? {}) as any;
    return { cancelled: downloads.cancel({ all: !!b.all, novelId: b.novelId, chapterIds: b.chapterIds }) };
  });
  app.post('/api/downloads/retry', async () => ({ retried: downloads.retryFailed() }));
  app.delete('/api/downloads/finished', async () => ({ cleared: downloads.clearFinished() }));
  app.get('/api/storage', async () => content.storage());
  app.delete('/api/cache', async () => ({ chapters: content.clearCache(), http: folio.fetcher.clearCache(), images: images.clear() }));

  /* ------------------------------------------------------------------------ updates */

  app.get('/api/updates', async (req) => ({ items: updates.feed(Math.min(500, Number((req.query as any).limit ?? 200))), unseen: updates.unseenCount(), running: updates.running, nextRunAt: updates.nextRunAt(), lastRunAt: settings.get().updates.lastRunAt }));
  app.post('/api/updates/run', async (req) => {
    const b = (req.body ?? {}) as any;
    const run = updates.run({ manual: true, novelIds: b.novelIds ? ids(b.novelIds, 'novelIds') : undefined });
    if (b.wait) return run;
    run.catch(() => undefined);
    return { started: true };
  });
  app.post('/api/updates/seen', async (req) => {
    const b = (req.body ?? {}) as any;
    updates.markSeen(b.ids ? ids(b.ids) : undefined);
    return { ok: true };
  });
  app.delete('/api/updates', async () => {
    updates.clear();
    return { ok: true };
  });

  /* ----------------------------------------------------------------- backup, images */

  app.get('/api/backup', async (_req, reply) => {
    const data = backup.serialize(backup.create({ includeAllNovels: true }));
    const name = `folio-backup-${new Date().toISOString().slice(0, 10)}.json.gz`;
    reply.header('Content-Type', 'application/gzip').header('Content-Disposition', `attachment; filename="${name}"`);
    return reply.send(data);
  });
  app.post('/api/backup/restore', async (req) => {
    const body = req.body as Buffer | object;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return backup.restore(backup.parse(buf), { settings: (req.query as any).settings === '1' });
  });

  app.get('/api/image', async (req, reply) => {
    const q = req.query as any;
    const url = str(q.url, 'url');
    const img = await images.get(url, typeof q.referer === 'string' ? q.referer : undefined);
    reply
      .header('Content-Type', img.contentType)
      .header('Cache-Control', 'private, max-age=604800')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('X-Content-Type-Options', 'nosniff');
    return reply.send(img.body);
  });

  /* ------------------------------------------------------------------------ web UI */

  if (opts.webDir && existsSync(opts.webDir)) {
    await app.register(fastifyStatic, { root: opts.webDir, prefix: '/', index: ['index.html'], maxAge: '1h' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Unknown API route' } });
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
    });
  } else {
    app.get('/', async (_req, reply) => reply.type('text/html').send('<h1>Folio API</h1><p>The web UI is not built. Run <code>npm run build:web</code>, or use <code>npm run dev</code>.</p>'));
  }

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.url.startsWith('/api/image')) {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      if (!req.url.startsWith('/api/')) reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    }
    return payload;
  });

  return app;
}
