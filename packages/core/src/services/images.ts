/** Cover and illustration cache: images are fetched once through the safe fetcher and kept locally. */
import { Database, now } from '../db/database';
import { Fetcher } from '../net/fetcher';
import type { BlobStore } from '../storage/blobs';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export class ImageService {
  private inflight = new Map<string, Promise<{ contentType: string; body: Uint8Array }>>();

  constructor(private readonly db: Database, private readonly fetcher: Fetcher, private readonly blobs: BlobStore) {}

  async cached(url: string): Promise<{ contentType: string; body: Uint8Array } | undefined> {
    const r = this.db.get<{ content_type: string }>('SELECT content_type FROM images WHERE url = ?', url);
    if (!r) return undefined;
    const body = await this.blobs.get('image', url);
    return body ? { contentType: r.content_type, body } : undefined;
  }

  async get(url: string, referer?: string): Promise<{ contentType: string; body: Uint8Array }> {
    const hit = await this.cached(url);
    if (hit) return hit;
    const pending = this.inflight.get(url);
    if (pending) return pending;
    const p = (async () => {
      try {
        const r = await this.fetcher.fetchBinary(url, { referer, intervalMs: 100 });
        if (r.body.length > MAX_IMAGE_BYTES) throw new Error('Image too large');
        // SVG can carry scripts; it is served with a restrictive CSP by the server.
        await this.blobs.put('image', url, r.body);
        this.db.run("INSERT OR REPLACE INTO images (url, content_type, body, fetched_at) VALUES (?, ?, x'', ?)", url, r.contentType, now());
        return { contentType: r.contentType, body: r.body };
      } finally {
        this.inflight.delete(url);
      }
    })();
    this.inflight.set(url, p);
    return p;
  }

  async clear(): Promise<number> {
    await this.blobs.clear('image');
    return this.db.run('DELETE FROM images').changes;
  }
}
