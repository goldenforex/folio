import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { createState, etagOf, handle, type SiteState } from './site';

export { NOVELS } from './content';
export type { SiteState } from './site';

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
      const origin = `http://${host}:${addr.port}`;
      let r;
      try {
        r = handle(req.method ?? 'GET', req.url ?? '/', Buffer.concat(chunks).toString('utf8'), origin, state);
      } catch (e) {
        r = { status: 500, type: 'text/plain', body: String((e as Error).stack) };
      }
      const etag = etagOf(r.body);
      const headers: Record<string, string> = { 'Content-Type': r.type, ETag: etag, 'Last-Modified': new Date(Date.UTC(2024, 0, 1)).toUTCString(), ...(r.headers ?? {}) };
      if (r.status === 200 && req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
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
