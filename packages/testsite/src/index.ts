import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { createState, etagOf, handle, type SiteState } from './site';

export { NOVELS } from './content';
export type { SiteState } from './site';
export { MEMBER_LOGIN } from './site';

export interface RunningTestSite {
  server: Server;
  origin: string;
  state: SiteState;
  close(): Promise<void>;
}

/**
 * Start the test site. Responses carry ETag and Last-Modified headers and honour
 * If-None-Match, so conditional requests and caching can be exercised.
 */
export function startTestSite(port = 4100, host = '127.0.0.1'): Promise<RunningTestSite> {
  const state = createState();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const addr = server.address() as AddressInfo;
      // links use the address the client used, so phones on the LAN get working URLs
      const origin = req.headers.host && /^[\w.\-\[\]:]+$/.test(req.headers.host) ? `http://${req.headers.host}` : `http://${host}:${addr.port}`;
      // CORS lets browser-based clients use the test site directly
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Expose-Headers': '*' };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...cors, 'Access-Control-Max-Age': '600' });
        res.end();
        return;
      }
      let r;
      try {
        r = handle(req.method ?? 'GET', req.url ?? '/', Buffer.concat(chunks).toString('utf8'), origin, state, req.headers.cookie ?? '');
      } catch (e) {
        r = { status: 500, type: 'text/plain', body: String((e as Error).stack) };
      }
      const etag = etagOf(r.body);
      const headers: Record<string, string> = { ...cors, 'Content-Type': r.type, ETag: etag, 'Last-Modified': new Date(Date.UTC(2024, 0, 1)).toUTCString(), ...(r.headers ?? {}) };
      if (r.status === 200 && req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ...cors, ETag: etag });
        res.end();
        return;
      }
      res.writeHead(r.status, headers);
      res.end(req.method === 'HEAD' ? undefined : r.body);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, origin: `http://${host}:${addr.port}`, state, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
