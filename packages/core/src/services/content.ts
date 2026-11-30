/**
 * Chapter content store and reading engine data access.
 *
 * Content is stored deflate-compressed. 'download' rows are kept until the user deletes them;
 * 'cache' rows (chapters opened while online) are evicted least-recently-read first once the
 * configured limit is exceeded. Stored content is served without any network access, which is
 * what makes offline reading work.
 */
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { Database, now } from '../db/database';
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
    private readonly settings: SettingsService
  ) {}

  stored(chapterId: number): StoredContent | undefined {
    const r = this.db.get<any>('SELECT * FROM chapter_content WHERE chapter_id = ?', chapterId);
    if (!r) return undefined;
    return {
      html: inflateRawSync(r.html).toString('utf8'),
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
    const html = Buffer.from(c.html, 'utf8');
    const hash = createHash('sha1').update(html).digest('hex');
    const ts = now();
    const compressed = deflateRawSync(html, { level: 6 });
    this.db.run(
      `INSERT INTO chapter_content (chapter_id, kind, html, title, word_count, paragraphs, pages, next_url, prev_url, content_hash, byte_size, fetched_at, accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET kind = CASE WHEN chapter_content.kind = 'download' THEN 'download' ELSE excluded.kind END,
         html = excluded.html, title = excluded.title, word_count = excluded.word_count, paragraphs = excluded.paragraphs, pages = excluded.pages,
         next_url = excluded.next_url, prev_url = excluded.prev_url, content_hash = excluded.content_hash, byte_size = excluded.byte_size,
         fetched_at = excluded.fetched_at, accessed_at = excluded.accessed_at`,
      chapterId, kind, compressed, c.title ?? null, c.wordCount, c.paragraphs, c.pages, c.nextUrl ?? null, c.prevUrl ?? null, hash, compressed.length, ts, ts
    );
    if (kind === 'cache') this.evict();
    return this.stored(chapterId)!;
  }

  /** Promote cached content to a download without refetching. Returns false when nothing is stored. */
  promote(chapterId: number): boolean {
    return this.db.run("UPDATE chapter_content SET kind = 'download' WHERE chapter_id = ?", chapterId).changes > 0;
  }

  private evict(): void {
    const max = this.settings.get().cache.maxCachedChapters;
    this.db.run(
      "DELETE FROM chapter_content WHERE kind = 'cache' AND chapter_id NOT IN (SELECT chapter_id FROM chapter_content WHERE kind = 'cache' ORDER BY accessed_at DESC LIMIT ?)",
      max
    );
  }

  /** Everything the reader needs to display one chapter. Uses stored content when available. */
  async read(chapterId: number, opts: CallOptions & { refresh?: boolean } = {}): Promise<ReaderChapter> {
    const ch = this.novels.chapter(chapterId);
    if (!ch) throw Object.assign(new Error(`Chapter ${chapterId} not found`), { status: 404 });
    const novel = this.novels.require(ch.novelId);
    let content = opts.refresh ? undefined : this.stored(chapterId);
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

  delete(chapterIds: number[], kind?: 'download' | 'cache'): number {
    let n = 0;
    this.db.transaction(() => {
      for (const id of chapterIds) {
        n += kind ? this.db.run('DELETE FROM chapter_content WHERE chapter_id = ? AND kind = ?', id, kind).changes : this.db.run('DELETE FROM chapter_content WHERE chapter_id = ?', id).changes;
        this.db.run("DELETE FROM downloads WHERE chapter_id = ? AND status IN ('done', 'failed', 'cancelled')", id);
      }
    });
    return n;
  }

  deleteForNovel(novelId: number, kind?: 'download' | 'cache'): number {
    const ids = this.db.all<{ id: number }>('SELECT id FROM chapters WHERE novel_id = ?', novelId).map((r) => r.id);
    return this.delete(ids, kind);
  }

  clearCache(): number {
    return this.db.run("DELETE FROM chapter_content WHERE kind = 'cache'").changes;
  }

  storage(): { downloads: { chapters: number; bytes: number }; cache: { chapters: number; bytes: number }; httpCacheBytes: number; imageBytes: number; byNovel: Array<{ novelId: number; title: string; chapters: number; bytes: number }> } {
    const agg = (kind: string) => this.db.get<{ c: number; b: number | null }>('SELECT COUNT(*) AS c, SUM(byte_size) AS b FROM chapter_content WHERE kind = ?', kind)!;
    const d = agg('download');
    const c = agg('cache');
    return {
      downloads: { chapters: d.c, bytes: d.b ?? 0 },
      cache: { chapters: c.c, bytes: c.b ?? 0 },
      httpCacheBytes: this.db.get<{ b: number | null }>('SELECT SUM(length(body)) AS b FROM http_cache')!.b ?? 0,
      imageBytes: this.db.get<{ b: number | null }>('SELECT SUM(length(body)) AS b FROM images')!.b ?? 0,
      byNovel: this.db.all<any>(
        `SELECT n.id AS novelId, n.title, COUNT(*) AS chapters, SUM(cc.byte_size) AS bytes FROM chapter_content cc
         JOIN chapters c ON c.id = cc.chapter_id JOIN novels n ON n.id = c.novel_id WHERE cc.kind = 'download' GROUP BY n.id ORDER BY bytes DESC`
      ),
    };
  }
}
