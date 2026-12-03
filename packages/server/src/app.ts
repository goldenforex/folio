/**
 * HTTP server: mounts the shared API router (@folio/core/api) under /api, streams events over
 * SSE and serves the web app.
 *
 * Access rules:
 *  - Without a password, only this computer can use Folio (loopback connections with a local
 *    Host header), which also blocks DNS-rebinding attacks.
 *  - With a password set, any device can open the app but must sign in; the session cookie is
 *    HttpOnly and SameSite=Lax.
 *  - State-changing API requests must be same-origin JSON (CSRF protection).
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { AuthService, COOKIE, parseCookies } from './auth';
import type { Folio, FolioEvent } from '@folio/core';
import { createApiRouter } from '@folio/core/api';

export interface ServerOptions {
  webDir?: string | null;
  /** Extra Host header values accepted besides localhost/127.0.0.1 (e.g. a LAN name). */
  allowedHosts?: string[];
  logger?: boolean;
  /** Port the server listens on (shown as phone/LAN addresses in Settings). */
  port?: number;
  /** Bind address, to tell the UI whether other devices can reach this server. */
  host?: string;
}

/** http://<address>:<port> for every non-internal IPv4 interface (to open Folio from a phone). */
export function lanUrls(port: number): string[] {
  // inside a container the interfaces are the container's own; the host's address is unknown
  if (process.env.FOLIO_IN_DOCKER) return [];
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${port}/`);
  }
  return out;
}

const BODY_TYPES = ['application/json', 'application/octet-stream', 'application/gzip', 'application/x-gzip'];

export async function buildServer(folio: Folio, opts: ServerOptions = {}): Promise<FastifyInstance> {
  // forceCloseConnections: open /api/events streams never end on their own, so without it
  // app.close() (Ctrl+C, closing the desktop app) waits for every client to go away.
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 64 * 1024 * 1024, forceCloseConnections: true });
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(opts.allowedHosts ?? [])]);
  const handle = createApiRouter(folio);
  const auth = new AuthService(folio.db);
  const tokenOf = (req: FastifyRequest) => parseCookies(req.headers.cookie)[COOKIE];
  const ipOf = (req: FastifyRequest) => String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || '';
  /** A request from this computer that did not come through a reverse proxy. */
  const isLocal = (req: FastifyRequest) => {
    const a = req.socket.remoteAddress ?? '';
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    return (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'] && !req.headers.forwarded && localHosts.has(host);
  };
  const signedIn = (req: FastifyRequest) => (auth.configured ? auth.validate(tokenOf(req)) : isLocal(req));
  const setCookie = (req: FastifyRequest, reply: FastifyReply, token: string, maxAge: number) => {
    const secure = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
    reply.header('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  };

  app.addContentTypeParser(['application/octet-stream', 'application/gzip', 'application/x-gzip'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.addHook('onRequest', async (req, reply) => {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    const host = hostHeader.replace(/:\d+$/, '');
    // Without a password only local Host names are served (DNS-rebinding protection).
    if (!auth.configured && !localHosts.has(host) && req.url.startsWith('/api/') && !req.url.startsWith('/api/auth/status')) {
      return reply.code(421).send({ error: { code: 'BAD_HOST', message: `Folio has no password yet, so it only answers on this computer. Set a password first (open http://127.0.0.1 on the computer running Folio, or set FOLIO_PASSWORD).` } });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.url.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try {
          ok = new URL(origin).host.toLowerCase() === hostHeader;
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
    if (req.url.startsWith('/api/') && !req.url.startsWith('/api/auth/') && !req.url.startsWith('/api/health') && !signedIn(req)) {
      return auth.configured
        ? reply.code(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Please sign in.' } })
        : reply.code(401).send({ error: { code: 'SETUP_REQUIRED', message: 'Set a password on the computer running Folio before using it from other devices.' } });
    }
  });

  /* ------------------------------------------------------------------------- auth */

  app.get('/api/auth/status', async (req) => {
    const ok = signedIn(req);
    const networkAccess = !!opts.host && !['127.0.0.1', 'localhost', '::1'].includes(opts.host);
    return { configured: auth.configured, authenticated: ok, setupAllowed: !auth.configured && isLocal(req), local: isLocal(req), networkAccess, addresses: ok && opts.port && networkAccess ? lanUrls(opts.port) : [] };
  });
  app.post('/api/auth/setup', async (req, reply) => {
    if (auth.configured) return reply.code(409).send({ error: { code: 'ALREADY_CONFIGURED', message: 'A password is already set.' } });
    if (!isLocal(req)) return reply.code(403).send({ error: { code: 'LOCAL_ONLY', message: 'The first password can only be set on the computer running Folio.' } });
    auth.setPassword(String((req.body as any)?.password ?? ''));
    const s = auth.createSession(req.headers['user-agent'], ipOf(req));
    setCookie(req, reply, s.token, s.maxAge);
    return { ok: true };
  });
  app.post('/api/auth/login', async (req, reply) => {
    const ip = ipOf(req);
    const wait = auth.throttled(ip);
    if (wait) return reply.code(429).send({ error: { code: 'TOO_MANY_ATTEMPTS', message: `Too many wrong passwords. Try again in ${wait} seconds.` } });
    if (!auth.configured) return reply.code(409).send({ error: { code: 'NOT_CONFIGURED', message: 'No password has been set yet.' } });
    if (!auth.checkPassword(String((req.body as any)?.password ?? ''))) {
      auth.recordFailure(ip);
      return reply.code(401).send({ error: { code: 'WRONG_PASSWORD', message: 'Wrong password.' } });
    }
    auth.recordSuccess(ip);
    const s = auth.createSession(req.headers['user-agent'], ip);
    setCookie(req, reply, s.token, s.maxAge);
    return { ok: true };
  });
  app.post('/api/auth/logout', async (req, reply) => {
    auth.revoke(tokenOf(req));
    setCookie(req, reply, '', 0);
    return { ok: true };
  });
  app.post('/api/auth/password', async (req, reply) => {
    const b = (req.body ?? {}) as any;
    if (auth.configured) {
      if (!auth.validate(tokenOf(req))) return reply.code(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Please sign in.' } });
      if (!auth.checkPassword(String(b.current ?? ''))) return reply.code(401).send({ error: { code: 'WRONG_PASSWORD', message: 'The current password is wrong.' } });
    } else if (!isLocal(req)) return reply.code(403).send({ error: { code: 'LOCAL_ONLY', message: 'The first password can only be set on the computer running Folio.' } });
    auth.setPassword(String(b.password ?? ''));
    const keep = tokenOf(req);
    const signedOut = auth.revokeAll(auth.validate(keep) ? keep : undefined);
    if (!auth.validate(keep)) {
      const s = auth.createSession(req.headers['user-agent'], ipOf(req));
      setCookie(req, reply, s.token, s.maxAge);
    }
    return { ok: true, signedOut };
  });
  app.post('/api/auth/logout-all', async (req, reply) => {
    if (!auth.validate(tokenOf(req))) return reply.code(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Please sign in.' } });
    return { signedOut: auth.revokeAll(tokenOf(req)) };
  });
  app.get('/api/auth/sessions', async (req, reply) => {
    if (!signedIn(req)) return reply.code(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Please sign in.' } });
    return auth.sessions();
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
