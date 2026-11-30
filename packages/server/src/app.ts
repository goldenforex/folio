/**
 * HTTP server: mounts the shared API router (@folio/core/api) under /api, streams events over
 * SSE and serves the web UI.
 *
 * The server is local-first: it binds to 127.0.0.1 by default and rejects requests whose Host
 * header is not local (DNS-rebinding protection) and cross-site state-changing requests (CSRF
 * protection), so web pages you visit cannot drive your library.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import type { Folio, FolioEvent } from '@folio/core';
import { createApiRouter } from '@folio/core/api';

export interface ServerOptions {
  webDir?: string | null;
  /** Extra Host header values accepted besides localhost/127.0.0.1 (e.g. a LAN name). */
  allowedHosts?: string[];
  logger?: boolean;
}

const BODY_TYPES = ['application/json', 'application/octet-stream', 'application/gzip', 'application/x-gzip'];

export async function buildServer(folio: Folio, opts: ServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 64 * 1024 * 1024 });
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(opts.allowedHosts ?? [])]);
  const handle = createApiRouter(folio);

  app.addContentTypeParser(['application/octet-stream', 'application/gzip', 'application/x-gzip'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.addHook('onRequest', async (req, reply) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    if (!localHosts.has(host)) return reply.code(421).send({ error: { code: 'BAD_HOST', message: `Host "${host}" is not allowed. Add it with FOLIO_ALLOWED_HOSTS.` } });
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.url.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try {
          const h = new URL(origin).hostname.toLowerCase();
          ok = localHosts.has(h) || localHosts.has(`[${h}]`);
        } catch {
          ok = false;
        }
        if (!ok) return reply.code(403).send({ error: { code: 'CROSS_ORIGIN', message: 'Cross-origin requests are not allowed.' } });
      }
      const ct = (req.headers['content-type'] ?? '').split(';')[0].trim();
      if (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0' && !BODY_TYPES.includes(ct)) {
        return reply.code(415).send({ error: { code: 'BAD_CONTENT_TYPE', message: 'Use application/json.' } });
      }
    }
  });

  app.get('/api/events', (req: FastifyRequest, reply: FastifyReply) => {
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const off = folio.events.subscribe((e: FolioEvent) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25000);
    req.raw.on('close', () => {
      off();
      clearInterval(ping);
    });
  });

  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/api/*',
    handler: async (req, reply) => {
      const url = new URL(req.url, 'http://local');
      const query: Record<string, string> = {};
      url.searchParams.forEach((v, k) => (query[k] = v));
      const body = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : req.body;
      const res = await handle({ method: req.method, path: url.pathname.slice('/api'.length), query, body });
      if ('file' in res) {
        for (const [k, v] of Object.entries(res.file.headers ?? {})) reply.header(k, v);
        reply.header('Content-Type', res.file.contentType);
        if (res.file.filename) reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(res.file.filename)}`);
        return reply.code(res.status).send(Buffer.from(res.file.body.buffer, res.file.body.byteOffset, res.file.body.byteLength));
      }
      if (res.status >= 500) app.log.error(res.json);
      return reply.code(res.status).send(res.json);
    },
  });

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
      if (!req.url.startsWith('/api/')) reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; script-src 'self' 'wasm-unsafe-eval'");
    }
    return payload;
  });

  return app;
}
