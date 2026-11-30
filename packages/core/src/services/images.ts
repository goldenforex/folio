/** Cover and illustration cache: images are fetched once through the safe fetcher and kept locally. */
import { Database, now } from '../db/database';
import { Fetcher } from '../net/fetcher';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export class ImageService {
  private inflight = new Map<string, Promise<{ contentType: string; body: Buffer }>>();

  constructor(private readonly db: Database, private readonly fetcher: Fetcher) {}

  cached(url: string): { contentType: string; body: Buffer } | undefined {
    const r = this.db.get<{ content_type: string; body: Uint8Array }>('SELECT content_type, body FROM images WHERE url = ?', url);
    return r ? { contentType: r.content_type, body: Buffer.from(r.body) } : undefined;
  }

  async get(url: string, referer?: string): Promise<{ contentType: string; body: Buffer }> {
    const hit = this.cached(url);
    if (hit) return hit;
    const pending = this.inflight.get(url);
    if (pending) return pending;
    const p = (async () => {
      try {
        const r = await this.fetcher.fetchBinary(url, { referer, intervalMs: 100 });
        if (r.body.length > MAX_IMAGE_BYTES) throw new Error('Image too large');
        // SVG can carry scripts; it is served with a restrictive CSP by the server.
        this.db.run('INSERT OR REPLACE INTO images (url, content_type, body, fetched_at) VALUES (?, ?, ?, ?)', url, r.contentType, r.body, now());
        return { contentType: r.contentType, body: r.body };
      } finally {
        this.inflight.delete(url);
      }
    })();
    this.inflight.set(url, p);
    return p;
  }

  clear(): number {
    return this.db.run('DELETE FROM images').changes;
  }
}
