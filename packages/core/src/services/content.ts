/**
 * Chapter content store and reading engine data access.
 *
 * Content is stored deflate-compressed. 'download' rows are kept until the user deletes them;
 * 'cache' rows (chapters opened while online) are evicted least-recently-read first once the
 * configured limit is exceeded. Stored content is served without any network access, which is
 * what makes offline reading work.
 */
import { Database, now } from '../db/database';
import type { BlobStore } from '../storage/blobs';
import { deflateRaw, inflateRaw, fromUtf8, sha1Hex, utf8 } from '../util/bytes';
import { NovelService, type ChapterDTO } from './novels';
import { SourceManager, type CallOptions } from './sources';
import { SettingsService } from './settings';

export interface StoredContent {
  html: string;
  title: string | null;
  wordCount: number;
  paragraphs: number;
  pages: number;
  nextUrl: string | null;
  prevUrl: string | null;
  kind: 'download' | 'cache';
  fetchedAt: string;
}

export interface ReaderChapter {
  chapter: ChapterDTO;
  novel: { id: number; title: string; sourceId: string; sourceName: string | null; coverUrl: string | null };
  content: StoredContent;
  offline: boolean;
  prev: ChapterDTO | null;
  next: ChapterDTO | null;
  bookmarks: Array<{ id: number; paragraph: number; excerpt: string | null; note: string | null; createdAt: string }>;
  anchor: { paragraph: number; offset: number } | null;
}

export class ContentService {
  constructor(
    private readonly db: Database,
    private readonly novels: NovelService,
    private readonly sources: SourceManager,
    private readonly settings: SettingsService,
    private readonly blobs: BlobStore
  ) {}

  async stored(chapterId: number): Promise<StoredContent | undefined> {
    const r = this.db.get<any>('SELECT * FROM chapter_content WHERE chapter_id = ?', chapterId);
    if (!r) return undefined;
    const data = await this.blobs.get('content', String(chapterId));
    if (!data) {
      // the text went missing (storage cleared outside Folio): forget the row so it is refetched
      this.db.run('DELETE FROM chapter_content WHERE chapter_id = ?', chapterId);
      return undefined;
    }
    return {
      html: fromUtf8(inflateRaw(data)),
      title: r.title,
      wordCount: r.word_count,
      paragraphs: r.paragraphs,
      pages: r.pages,
      nextUrl: r.next_url,
      prevUrl: r.prev_url,
      kind: r.kind,
      fetchedAt: r.fetched_at,
    };
  }

  has(chapterId: number): 'download' | 'cache' | null {
    return this.db.get<{ kind: 'download' | 'cache' }>('SELECT kind FROM chapter_content WHERE chapter_id = ?', chapterId)?.kind ?? null;
  }

  /** Fetch from the source and store. Existing content of kind 'download' is never downgraded. */
  async fetchAndStore(chapterId: number, kind: 'download' | 'cache', opts: CallOptions = {}): Promise<StoredContent> {
    const ch = this.novels.chapter(chapterId);
    if (!ch) throw Object.assign(new Error(`Chapter ${chapterId} not found`), { status: 404 });
    const novel = this.novels.require(ch.novelId);
    const r = await this.sources.chapter(novel.sourceId, ch.url, ch.title, opts);
    const c = r.data;
    const html = utf8(c.html);
    const hash = sha1Hex(html);
    const ts = now();
    const compressed = deflateRaw(html);
    await this.blobs.put('content', String(chapterId), compressed);
    this.db.run(
      `INSERT INTO chapter_content (chapter_id, kind, html, title, word_count, paragraphs, pages, next_url, prev_url, content_hash, byte_size, fetched_at, accessed_at)
       VALUES (?, ?, x'', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET kind = CASE WHEN chapter_content.kind = 'download' THEN 'download' ELSE excluded.kind END, title = excluded.title, word_count = excluded.word_count, paragraphs = excluded.paragraphs, pages = excluded.pages,
         next_url = excluded.next_url, prev_url = excluded.prev_url, content_hash = excluded.content_hash, byte_size = excluded.byte_size,
         fetched_at = excluded.fetched_at, accessed_at = excluded.accessed_at`,
      chapterId, kind, c.title ?? null, c.wordCount, c.paragraphs, c.pages, c.nextUrl ?? null, c.prevUrl ?? null, hash, compressed.length, ts, ts
    );
    if (kind === 'cache') await this.evict();
    return (await this.stored(chapterId))!;
  }

  /** Promote cached content to a download without refetching. Returns false when nothing is stored. */
  promote(chapterId: number): boolean {
    return this.db.run("UPDATE chapter_content SET kind = 'download' WHERE chapter_id = ?", chapterId).changes > 0;
  }

  private async evict(): Promise<void> {
    const max = this.settings.get().cache.maxCachedChapters;
    const old = this.db.all<{ chapter_id: number }>(
      "SELECT chapter_id FROM chapter_content WHERE kind = 'cache' AND chapter_id NOT IN (SELECT chapter_id FROM chapter_content WHERE kind = 'cache' ORDER BY accessed_at DESC LIMIT ?)",
      max
    );
    for (const r of old) {
      this.db.run('DELETE FROM chapter_content WHERE chapter_id = ?', r.chapter_id);
      await this.blobs.delete('content', String(r.chapter_id));
    }
  }

  /** Remove stored text whose chapter row no longer exists (e.g. after a novel was deleted). */
  async pruneOrphans(): Promise<number> {
    const live = new Set(this.db.all<{ chapter_id: number }>('SELECT chapter_id FROM chapter_content').map((r) => String(r.chapter_id)));
    let n = 0;
    for (const k of await this.blobs.keys('content')) {
      if (!live.has(k)) {
        await this.blobs.delete('content', k);
        n++;
      }
    }
    return n;
  }

  /** Everything the reader needs to display one chapter. Uses stored content when available. */
  async read(chapterId: number, opts: CallOptions & { refresh?: boolean } = {}): Promise<ReaderChapter> {
    const ch = this.novels.chapter(chapterId);
    if (!ch) throw Object.assign(new Error(`Chapter ${chapterId} not found`), { status: 404 });
    const novel = this.novels.require(ch.novelId);
    let content = opts.refresh ? undefined : await this.stored(chapterId);
    let offline = true;
    if (!content) {
      content = await this.fetchAndStore(chapterId, 'cache', opts);
      offline = false;
    } else this.db.run('UPDATE chapter_content SET accessed_at = ? WHERE chapter_id = ?', now(), chapterId);
    const { prev, next } = this.novels.neighbours(chapterId);
    const anchorRow = this.db.get<{ anchor: string | null }>('SELECT anchor FROM chapters WHERE id = ?', chapterId);
    let anchor: ReaderChapter['anchor'] = null;
    try {
      anchor = anchorRow?.anchor ? JSON.parse(anchorRow.anchor) : null;
    } catch {
      anchor = null;
    }
    return {
      chapter: this.novels.chapter(chapterId)!,
      novel: { id: novel.id, title: novel.title, sourceId: novel.sourceId, sourceName: novel.sourceName, coverUrl: novel.coverUrl },
      content,
      offline,
      prev,
      next,
      bookmarks: this.db.all<any>('SELECT id, paragraph, excerpt, note, created_at AS createdAt FROM bookmarks WHERE chapter_id = ? ORDER BY paragraph', chapterId),
      anchor,
    };
  }

  async delete(chapterIds: number[], kind?: 'download' | 'cache'): Promise<number> {
    const removed: number[] = [];
    this.db.transaction(() => {
      for (const id of chapterIds) {
        const changes = kind ? this.db.run('DELETE FROM chapter_content WHERE chapter_id = ? AND kind = ?', id, kind).changes : this.db.run('DELETE FROM chapter_content WHERE chapter_id = ?', id).changes;
        if (changes) removed.push(id);
        this.db.run("DELETE FROM downloads WHERE chapter_id = ? AND status IN ('done', 'failed', 'cancelled')", id);
      }
    });
    for (const id of removed) await this.blobs.delete('content', String(id));
    return removed.length;
  }

  deleteForNovel(novelId: number, kind?: 'download' | 'cache'): Promise<number> {
    const ids = this.db.all<{ id: number }>('SELECT id FROM chapters WHERE novel_id = ?', novelId).map((r) => r.id);
    return this.delete(ids, kind);
  }

  async clearCache(): Promise<number> {
    const ids = this.db.all<{ chapter_id: number }>("SELECT chapter_id FROM chapter_content WHERE kind = 'cache'").map((r) => r.chapter_id);
    return this.delete(ids, 'cache');
  }

  async storage(): Promise<{ downloads: { chapters: number; bytes: number }; cache: { chapters: number; bytes: number }; httpCacheBytes: number; imageBytes: number; byNovel: Array<{ novelId: number; title: string; chapters: number; bytes: number }> }> {
    const agg = (kind: string) => this.db.get<{ c: number; b: number | null }>('SELECT COUNT(*) AS c, SUM(byte_size) AS b FROM chapter_content WHERE kind = ?', kind)!;
    const d = agg('download');
    const c = agg('cache');
    return {
      downloads: { chapters: d.c, bytes: d.b ?? 0 },
      cache: { chapters: c.c, bytes: c.b ?? 0 },
      httpCacheBytes: await this.blobs.size('http'),
      imageBytes: await this.blobs.size('image'),
      byNovel: this.db.all<any>(
        `SELECT n.id AS novelId, n.title, COUNT(*) AS chapters, SUM(cc.byte_size) AS bytes FROM chapter_content cc
         JOIN chapters c ON c.id = cc.chapter_id JOIN novels n ON n.id = c.novel_id WHERE cc.kind = 'download' GROUP BY n.id ORDER BY bytes DESC`
      ),
    };
  }
}
