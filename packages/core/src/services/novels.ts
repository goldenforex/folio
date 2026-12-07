/**
 * Novel metadata manager and chapter manager.
 *
 * Novels are identified by (source, URL). Chapter lists are synchronised by URL: new chapters
 * are inserted, renamed/moved ones updated, and chapters the source no longer lists are
 * flagged `removed` rather than deleted, so reading progress and downloads survive.
 */
import { normalizeTitle, type ChapterRef, type NovelMetadata, type NovelSummary } from '@folio/engine';
import { Database, json, now } from '../db/database';
import { EventBus } from '../events';
import { SourceManager, SourceCallError, type CallOptions, type CrawlerChoice } from './sources';
import { AUTO_SOURCE_ID } from './auto-source';

export type ReadingStatus = 'reading' | 'completed' | 'paused' | 'planned' | 'dropped';

export interface NovelDTO {
  id: number;
  sourceId: string;
  sourceName: string | null;
  sourceInstalled: boolean;
  url: string;
  title: string;
  author: string | null;
  coverUrl: string | null;
  description: string | null;
  altTitles: string[];
  genres: string[];
  tags: string[];
  status: string;
  inLibrary: boolean;
  readingStatus: ReadingStatus;
  updateEnabled: boolean;
  categories: number[];
  addedAt: string | null;
  lastReadAt: string | null;
  lastUpdateAt: string | null;
  detailsFetchedAt: string | null;
  chaptersFetchedAt: string | null;
  counts: { total: number; read: number; unread: number; downloaded: number; bookmarks: number };
  progress: number;
}

export interface ChapterDTO {
  id: number;
  novelId: number;
  url: string;
  title: string;
  number: number | null;
  volume: number | null;
  position: number;
  publishedAt: string | null;
  discoveredAt: string;
  read: boolean;
  readAt: string | null;
  progress: number;
  removed: boolean;
  /** 'download' | 'cache' | null */
  stored: string | null;
  downloadStatus: string | null;
}

export const NOVEL_SELECT = `
  SELECT n.*, s.name AS source_name, (s.id IS NOT NULL) AS source_installed,
    (SELECT COUNT(*) FROM chapters c WHERE c.novel_id = n.id AND c.removed = 0) AS total_count,
    (SELECT COUNT(*) FROM chapters c WHERE c.novel_id = n.id AND c.removed = 0 AND c.read = 1) AS read_count,
    (SELECT COUNT(*) FROM chapter_content cc JOIN chapters c ON c.id = cc.chapter_id WHERE c.novel_id = n.id AND cc.kind = 'download') AS downloaded_count,
    (SELECT COUNT(*) FROM bookmarks b JOIN chapters c ON c.id = b.chapter_id WHERE c.novel_id = n.id) AS bookmark_count,
    (SELECT group_concat(category_id) FROM novel_categories nc WHERE nc.novel_id = n.id) AS category_ids
  FROM novels n LEFT JOIN sources s ON s.id = n.source_id`;

export function rowToNovel(r: any): NovelDTO {
  const total = Number(r.total_count ?? 0);
  const read = Number(r.read_count ?? 0);
  return {
    id: r.id,
    sourceId: r.source_id,
    sourceName: r.source_name ?? null,
    sourceInstalled: !!r.source_installed,
    url: r.url,
    title: r.title,
    author: r.author,
    coverUrl: r.cover_url,
    description: r.description,
    altTitles: json(r.alt_titles, []),
    genres: json(r.genres, []),
    tags: json(r.tags, []),
    status: r.status,
    inLibrary: !!r.in_library,
    readingStatus: r.reading_status,
    updateEnabled: !!r.update_enabled,
    categories: r.category_ids ? String(r.category_ids).split(',').map(Number) : [],
    addedAt: r.added_at,
    lastReadAt: r.last_read_at,
    lastUpdateAt: r.last_update_at,
    detailsFetchedAt: r.details_fetched_at,
    chaptersFetchedAt: r.chapters_fetched_at,
    counts: { total, read, unread: total - read, downloaded: Number(r.downloaded_count ?? 0), bookmarks: Number(r.bookmark_count ?? 0) },
    progress: total ? read / total : 0,
  };
}

export function rowToChapter(r: any): ChapterDTO {
  return {
    id: r.id,
    novelId: r.novel_id,
    url: r.url,
    title: r.title,
    number: r.number,
    volume: r.volume,
    position: r.position,
    publishedAt: r.published_at,
    discoveredAt: r.discovered_at,
    read: !!r.read,
    readAt: r.read_at,
    progress: r.progress,
    removed: !!r.removed,
    stored: r.stored_kind ?? null,
    downloadStatus: r.download_status ?? null,
  };
}

export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

export class NovelService {
  constructor(private readonly db: Database, private readonly sources: SourceManager, private readonly events: EventBus) {}

  get(id: number): NovelDTO | undefined {
    const r = this.db.get(`${NOVEL_SELECT} WHERE n.id = ?`, id);
    return r ? rowToNovel(r) : undefined;
  }

  require(id: number): NovelDTO {
    const n = this.get(id);
    if (!n) throw Object.assign(new Error(`Novel ${id} not found`), { status: 404 });
    return n;
  }

  findByUrl(sourceId: string, url: string): NovelDTO | undefined {
    const r = this.db.get(`${NOVEL_SELECT} WHERE n.source_id = ? AND n.url = ?`, sourceId, normalizeUrl(url));
    return r ? rowToNovel(r) : undefined;
  }

  /** Make sure a novel row exists for a search result; returns its id. */
  ensure(sourceId: string, summary: Pick<NovelSummary, 'url' | 'title'> & Partial<NovelSummary>): number {
    const url = normalizeUrl(summary.url);
    const existing = this.db.get<{ id: number; cover_url: string | null; author: string | null }>('SELECT id, cover_url, author FROM novels WHERE source_id = ? AND url = ?', sourceId, url);
    if (existing) {
      if (!existing.cover_url && summary.coverUrl) this.db.run('UPDATE novels SET cover_url = ? WHERE id = ?', summary.coverUrl, existing.id);
      if (!existing.author && summary.author) this.db.run('UPDATE novels SET author = ? WHERE id = ?', summary.author, existing.id);
      return existing.id;
    }
    return this.db.run(
      'INSERT INTO novels (source_id, url, title, title_key, author, cover_url, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      sourceId, url, summary.title, normalizeTitle(summary.title), summary.author ?? null, summary.coverUrl ?? null, summary.description ?? null, now()
    ).lastInsertRowid;
  }

  private saveDetails(id: number, m: NovelMetadata): void {
    this.db.run(
      `UPDATE novels SET title = ?, title_key = ?, author = COALESCE(?, author), cover_url = COALESCE(?, cover_url), description = COALESCE(?, description),
        alt_titles = ?, genres = ?, tags = ?, status = ?, details_fetched_at = ? WHERE id = ?`,
      m.title, normalizeTitle(m.title), m.author ?? null, m.coverUrl ?? null, m.description ?? null,
      JSON.stringify(m.altTitles ?? []), JSON.stringify(m.genres ?? []), JSON.stringify(m.tags ?? []), m.status ?? 'unknown', now(), id
    );
  }

  /** Synchronise a fetched chapter list with the stored one. Returns ids of new chapters. */
  syncChapters(novelId: number, refs: ChapterRef[]): { added: number[]; removed: number; total: number } {
    return this.db.transaction(() => {
      const existing = new Map(this.db.all<any>('SELECT id, url, title, number, position, published_at, removed FROM chapters WHERE novel_id = ?', novelId).map((r) => [r.url, r]));
      const seen = new Set<string>();
      const added: number[] = [];
      const ts = now();
      let position = 0;
      for (const ref of refs) {
        const url = normalizeUrl(ref.url);
        if (seen.has(url)) continue; // duplicate chapter link in the source list
        seen.add(url);
        const row = existing.get(url);
        if (row) {
          if (row.title !== ref.title || row.number !== ref.number || row.position !== position || row.removed || (ref.publishedAt && row.published_at !== ref.publishedAt)) {
            this.db.run('UPDATE chapters SET title = ?, number = ?, volume = ?, position = ?, published_at = COALESCE(?, published_at), removed = 0 WHERE id = ?', ref.title, ref.number, ref.volume ?? null, position, ref.publishedAt ?? null, row.id);
          }
        } else {
          added.push(
            this.db.run('INSERT INTO chapters (novel_id, url, title, number, volume, position, published_at, discovered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', novelId, url, ref.title, ref.number, ref.volume ?? null, position, ref.publishedAt ?? null, ts).lastInsertRowid
          );
        }
        position++;
      }
      let removed = 0;
      for (const [url, row] of existing) {
        if (!seen.has(url) && !row.removed) {
          this.db.run('UPDATE chapters SET removed = 1, position = ? WHERE id = ?', position++, row.id);
          removed++;
        }
      }
      this.db.run('UPDATE novels SET chapters_fetched_at = ? WHERE id = ?', ts, novelId);
      return { added, removed, total: seen.size };
    });
  }

  /** Fetch details and/or chapter list from the source. */
  async refresh(id: number, what: { details?: boolean; chapters?: boolean } = { details: true, chapters: true }, opts: CallOptions = {}): Promise<{ novel: NovelDTO; added: number[]; errors: Array<{ operation: string; code: string; message: string; diagnostics?: unknown }> }> {
    const n = this.require(id);
    const errors: Array<{ operation: string; code: string; message: string; diagnostics?: unknown }> = [];
    let added: number[] = [];
    if (what.details) {
      try {
        const r = await this.sources.novel(n.sourceId, n.url, opts);
        this.saveDetails(id, r.data);
      } catch (e) {
        const c = e as SourceCallError;
        errors.push({ operation: 'details', code: c.code ?? 'INTERNAL', message: c.message, diagnostics: c.diagnostics });
      }
    }
    if (what.chapters) {
      try {
        const r = await this.sources.chapters(n.sourceId, n.url, { ...opts, fresh: true });
        added = this.syncChapters(id, r.data).added;
      } catch (e) {
        const c = e as SourceCallError;
        errors.push({ operation: 'chapters', code: c.code ?? 'INTERNAL', message: c.message, diagnostics: c.diagnostics });
      }
    }
    this.events.emit({ type: 'library-changed', novelId: id });
    return { novel: this.require(id), added, errors };
  }

  /** Open a novel by source + URL, fetching details the first time. */
  async open(sourceId: string, url: string, summary?: Partial<NovelSummary>): Promise<{ novel: NovelDTO; errors: Array<{ operation: string; code: string; message: string }> }> {
    const id = this.ensure(sourceId, { ...summary, url, title: summary?.title || url });
    const n = this.require(id);
    if (!n.detailsFetchedAt || !n.chaptersFetchedAt) {
      const r = await this.refresh(id, { details: !n.detailsFetchedAt, chapters: !n.chaptersFetchedAt });
      if (!r.novel.detailsFetchedAt && r.errors.length && n.title === url) {
        // nothing could be read at all: report rather than keep an empty placeholder
        this.db.run('DELETE FROM novels WHERE id = ? AND in_library = 0', id);
        const e = r.errors[0];
        throw new SourceCallError(sourceId, e.operation, e.code, e.message, e.diagnostics as any, url);
      }
      return { novel: r.novel, errors: r.errors };
    }
    return { novel: n, errors: [] };
  }

  /**
   * Open any pasted URL with the crawler chosen for it (see SourceManager.selectCrawler): an
   * installed source, a mapped or recognised website crawler, or the universal engine. When a
   * crawler that was just recognised cannot read the site at all, its source is removed again
   * and the universal engine is tried, and the fallback is reported.
   */
  async openUrl(url: string): Promise<{ novel: NovelDTO; errors: Array<{ operation: string; code: string; message: string }>; crawler: CrawlerChoice }> {
    const choice = await this.sources.selectCrawler(url);
    let failure: { code: string; message: string } | null = null;
    try {
      const r = await this.open(choice.sourceId, choice.url);
      // a crawler recognised just now that finds no chapters at all did not really fit the site
      const chaptersError = r.errors.find((e) => e.operation === 'chapters');
      if (!choice.created || r.novel.counts.total > 0 || !chaptersError) return { ...r, crawler: choice };
      failure = chaptersError;
      this.db.run('DELETE FROM novels WHERE id = ? AND in_library = 0', r.novel.id);
    } catch (e) {
      if (!choice.created) throw e;
      const c = e as SourceCallError;
      failure = { code: c.code ?? 'INTERNAL', message: c.message };
    }
    this.sources.discardDetected(choice.sourceId);
    const fallback: CrawlerChoice = {
      ...choice,
      sourceId: AUTO_SOURCE_ID,
      via: 'universal',
      crawler: null,
      created: false,
      url,
      fallback: { from: choice.crawler?.name ?? choice.sourceId, code: failure.code, message: failure.message },
    };
    this.sources.logChoice(fallback);
    return { ...(await this.open(AUTO_SOURCE_ID, url)), crawler: fallback };
  }

  chapters(novelId: number, opts: { includeRemoved?: boolean } = {}): ChapterDTO[] {
    return this.db
      .all(
        `SELECT c.*, cc.kind AS stored_kind, d.status AS download_status FROM chapters c
         LEFT JOIN chapter_content cc ON cc.chapter_id = c.id LEFT JOIN downloads d ON d.chapter_id = c.id
         WHERE c.novel_id = ? ${opts.includeRemoved ? '' : 'AND c.removed = 0'} ORDER BY c.position`,
        novelId
      )
      .map(rowToChapter);
  }

  chapter(id: number): ChapterDTO | undefined {
    const r = this.db.get(
      `SELECT c.*, cc.kind AS stored_kind, d.status AS download_status FROM chapters c
       LEFT JOIN chapter_content cc ON cc.chapter_id = c.id LEFT JOIN downloads d ON d.chapter_id = c.id WHERE c.id = ?`,
      id
    );
    return r ? rowToChapter(r) : undefined;
  }

  /** Neighbouring chapters in reading order (by position, ignoring removed ones). */
  neighbours(chapterId: number): { prev: ChapterDTO | null; next: ChapterDTO | null } {
    const c = this.db.get<any>('SELECT novel_id, position FROM chapters WHERE id = ?', chapterId);
    if (!c) return { prev: null, next: null };
    const prev = this.db.get('SELECT * FROM chapters WHERE novel_id = ? AND removed = 0 AND position < ? ORDER BY position DESC LIMIT 1', c.novel_id, c.position);
    const next = this.db.get('SELECT * FROM chapters WHERE novel_id = ? AND removed = 0 AND position > ? ORDER BY position ASC LIMIT 1', c.novel_id, c.position);
    return { prev: prev ? rowToChapter(prev) : null, next: next ? rowToChapter(next) : null };
  }

  /** The same work from other sources (matched by normalised title). */
  related(id: number): NovelDTO[] {
    const n = this.db.get<any>('SELECT title_key, source_id FROM novels WHERE id = ?', id);
    if (!n) return [];
    return this.db.all(`${NOVEL_SELECT} WHERE n.title_key = ? AND n.id != ? ORDER BY n.in_library DESC`, n.title_key, id).map(rowToNovel);
  }

  /** Delete non-library novels nobody has read or downloaded (browsing leftovers). */
  pruneBrowsed(olderThanDays = 30): number {
    return this.db.run(
      `DELETE FROM novels WHERE in_library = 0 AND created_at < ? AND id NOT IN (SELECT novel_id FROM history)
       AND id NOT IN (SELECT c.novel_id FROM chapter_content cc JOIN chapters c ON c.id = cc.chapter_id WHERE cc.kind = 'download')`,
      new Date(Date.now() - olderThanDays * 86400000).toISOString()
    ).changes;
  }
}
