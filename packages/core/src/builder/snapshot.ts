/**
 * Page snapshots: the pages a crawler fetched during a lab run, kept so candidate rules can be
 * re-tested without fetching the site again, and so a later repair can run regression tests
 * against the pages of the last validated version (stored compressed in the blob store).
 */
import type { FetchInit, FetchResult, SourceContext } from '@folio/plugins';
import { engine } from '@folio/engine';
import { gunzip, gzip, fromUtf8, utf8 } from '../util/bytes';

export type SnapshotMode = 'live' | 'record' | 'replay' | 'replay-or-record';

interface Entry {
  url: string;
  status: number;
  headers: Record<string, string>;
  text: string;
}

const MAX_PAGES = 120;
const MAX_TEXT = 1_500_000;

export class PageSnapshot {
  private pages = new Map<string, Entry>();

  static key(url: string, init: FetchInit = {}): string {
    return `${init.method ?? 'GET'} ${url} ${init.body ?? ''}`;
  }

  get size(): number {
    return this.pages.size;
  }

  urls(): string[] {
    return [...this.pages.values()].map((p) => p.url);
  }

  get(url: string, init?: FetchInit): Entry | undefined {
    return this.pages.get(PageSnapshot.key(url, init));
  }

  put(url: string, init: FetchInit | undefined, r: FetchResult): void {
    if (this.pages.size >= MAX_PAGES || r.text.length > MAX_TEXT) return;
    this.pages.set(PageSnapshot.key(url, init), { url: r.url, status: r.status, headers: r.headers, text: r.text });
  }

  /** The HTML of the first stored page for a URL (any method), for structure comparisons. */
  html(url: string): string | undefined {
    for (const [k, v] of this.pages) if (k.startsWith(`GET ${url} `) || v.url === url) return v.text;
    return undefined;
  }

  toBytes(): Uint8Array {
    return gzip(utf8(JSON.stringify([...this.pages.entries()])));
  }

  static fromBytes(b: Uint8Array): PageSnapshot {
    const s = new PageSnapshot();
    try {
      for (const [k, v] of JSON.parse(fromUtf8(gunzip(b))) as Array<[string, Entry]>) s.pages.set(k, v);
    } catch {
      /* an unreadable snapshot is an empty one */
    }
    return s;
  }

  /**
   * A context whose fetches go through the snapshot: "record" fetches live and stores, "replay"
   * answers only from the snapshot, "replay-or-record" replays when it can and records otherwise.
   */
  wrap(ctx: SourceContext, mode: SnapshotMode): SourceContext {
    if (mode === 'live') return ctx;
    const fetch = async (url: string, init: FetchInit = {}): Promise<FetchResult> => {
      if (mode !== 'record') {
        const hit = this.get(url, init);
        if (hit) return { url: hit.url, status: hit.status, headers: hit.headers, text: hit.text, fromCache: true };
        if (mode === 'replay') throw Object.assign(new Error(`Not in the snapshot: ${url}`), { code: 'HTTP_ERROR', url });
      }
      const r = await ctx.fetch(url, init);
      this.put(url, init, r);
      return r;
    };
    return {
      ...ctx,
      fetch,
      page: async (url, init) => {
        const r = await fetch(url, init);
        return engine.parse(r.text, r.url);
      },
    };
  }
}
