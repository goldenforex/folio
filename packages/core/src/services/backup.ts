/**
 * Library backup and restore. A backup is gzip-compressed JSON containing installed source
 * definitions, settings, categories, library novels with their chapter lists, read state,
 * exact reading positions, bookmarks and history. Restoring merges into the current data:
 * nothing is deleted, read state is combined and the furthest progress wins.
 */
import { gzipSync, gunzipSync } from 'node:zlib';
import { normalizeTitle } from '@folio/engine';
import { Database, json, now } from '../db/database';
import { SettingsService } from './settings';
import { SourceManager } from './sources';

export const BACKUP_FORMAT = 'folio-backup/1';

export interface Backup {
  format: typeof BACKUP_FORMAT;
  createdAt: string;
  app: string;
  settings: Record<string, unknown>;
  sources: Array<{ id: string; definition: string | null; enabled: boolean; settings: Record<string, unknown>; origin: string; kind: string }>;
  categories: Array<{ name: string; sort: number }>;
  novels: Array<{
    sourceId: string;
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
    readingStatus: string;
    updateEnabled: boolean;
    addedAt: string | null;
    lastReadAt: string | null;
    categories: string[];
    chapters: Array<{ url: string; title: string; number: number | null; position: number; publishedAt: string | null; read: boolean; readAt: string | null; progress: number; anchor: string | null }>;
    bookmarks: Array<{ chapterUrl: string; paragraph: number; excerpt: string | null; note: string | null; createdAt: string }>;
    history: Array<{ chapterUrl: string; readAt: string; progress: number }>;
  }>;
}

export class BackupService {
  constructor(private readonly db: Database, private readonly settings: SettingsService, private readonly sources: SourceManager) {}

  create(opts: { includeAllNovels?: boolean } = {}): Backup {
    const novels = this.db.all<any>(`SELECT * FROM novels WHERE in_library = 1 ${opts.includeAllNovels ? 'OR id IN (SELECT novel_id FROM history)' : ''}`);
    return {
      format: BACKUP_FORMAT,
      createdAt: now(),
      app: 'Folio 0.1',
      settings: this.settings.get() as unknown as Record<string, unknown>,
      sources: this.db.all<any>('SELECT * FROM sources').map((s) => ({ id: s.id, definition: s.definition, enabled: !!s.enabled, settings: json(s.settings, {}), origin: s.origin, kind: s.kind })),
      categories: this.db.all<any>('SELECT name, sort FROM categories ORDER BY sort'),
      novels: novels.map((n) => ({
        sourceId: n.source_id,
        url: n.url,
        title: n.title,
        author: n.author,
        coverUrl: n.cover_url,
        description: n.description,
        altTitles: json(n.alt_titles, []),
        genres: json(n.genres, []),
        tags: json(n.tags, []),
        status: n.status,
        inLibrary: !!n.in_library,
        readingStatus: n.reading_status,
        updateEnabled: !!n.update_enabled,
        addedAt: n.added_at,
        lastReadAt: n.last_read_at,
        categories: this.db.all<any>('SELECT c.name FROM novel_categories nc JOIN categories c ON c.id = nc.category_id WHERE nc.novel_id = ?', n.id).map((r) => r.name),
        chapters: this.db
          .all<any>('SELECT url, title, number, position, published_at, read, read_at, progress, anchor FROM chapters WHERE novel_id = ? ORDER BY position', n.id)
          .map((c) => ({ url: c.url, title: c.title, number: c.number, position: c.position, publishedAt: c.published_at, read: !!c.read, readAt: c.read_at, progress: c.progress, anchor: c.anchor })),
        bookmarks: this.db.all<any>('SELECT c.url AS chapterUrl, b.paragraph, b.excerpt, b.note, b.created_at AS createdAt FROM bookmarks b JOIN chapters c ON c.id = b.chapter_id WHERE c.novel_id = ?', n.id),
        history: this.db.all<any>('SELECT c.url AS chapterUrl, h.read_at AS readAt, h.progress FROM history h JOIN chapters c ON c.id = h.chapter_id WHERE h.novel_id = ?', n.id),
      })),
    };
  }

  serialize(b: Backup): Buffer {
    return gzipSync(Buffer.from(JSON.stringify(b), 'utf8'));
  }

  parse(data: Buffer): Backup {
    let text: string;
    try {
      text = data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data).toString('utf8') : data.toString('utf8');
    } catch {
      throw Object.assign(new Error('The file is not a valid Folio backup (could not decompress).'), { status: 400 });
    }
    let b: Backup;
    try {
      b = JSON.parse(text);
    } catch {
      throw Object.assign(new Error('The file is not a valid Folio backup (invalid JSON).'), { status: 400 });
    }
    if (b?.format !== BACKUP_FORMAT || !Array.isArray(b.novels)) throw Object.assign(new Error(`Unsupported backup format "${(b as any)?.format}".`), { status: 400 });
    return b;
  }

  async restore(b: Backup, opts: { settings?: boolean } = {}): Promise<{ sources: number; novels: number; chapters: number; bookmarks: number; errors: string[] }> {
    const errors: string[] = [];
    let sourcesRestored = 0;
    for (const s of b.sources ?? []) {
      if (s.kind !== 'declarative' || !s.definition) continue;
      if (this.db.get('SELECT 1 FROM sources WHERE id = ?', s.id)) continue;
      try {
        await this.sources.install(s.definition, s.origin || 'backup');
        this.sources.setEnabled(s.id, s.enabled);
        if (Object.keys(s.settings ?? {}).length) this.sources.configure(s.id, { settings: s.settings });
        sourcesRestored++;
      } catch (e) {
        errors.push(`Source ${s.id}: ${(e as Error).message}`);
      }
    }
    if (opts.settings && b.settings) this.settings.update(b.settings as any);
    let chapters = 0;
    let bookmarks = 0;
    this.db.transaction(() => {
      for (const c of b.categories ?? []) this.db.run('INSERT OR IGNORE INTO categories (name, sort) VALUES (?, ?)', c.name, c.sort ?? 0);
      for (const n of b.novels) {
        const ts = now();
        let row = this.db.get<{ id: number }>('SELECT id FROM novels WHERE source_id = ? AND url = ?', n.sourceId, n.url);
        if (!row) {
          const id = this.db.run(
            `INSERT INTO novels (source_id, url, title, title_key, author, cover_url, description, alt_titles, genres, tags, status, in_library, reading_status, update_enabled, added_at, last_read_at, created_at, details_fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            n.sourceId, n.url, n.title, normalizeTitle(n.title), n.author, n.coverUrl, n.description, JSON.stringify(n.altTitles ?? []), JSON.stringify(n.genres ?? []), JSON.stringify(n.tags ?? []),
            n.status ?? 'unknown', n.inLibrary ? 1 : 0, n.readingStatus ?? 'planned', n.updateEnabled === false ? 0 : 1, n.addedAt, n.lastReadAt, ts, ts
          ).lastInsertRowid;
          row = { id };
        } else if (n.inLibrary) {
          this.db.run("UPDATE novels SET in_library = 1, reading_status = ?, added_at = COALESCE(added_at, ?), last_read_at = NULLIF(MAX(COALESCE(last_read_at, ''), COALESCE(?, '')), '') WHERE id = ?", n.readingStatus ?? 'planned', n.addedAt, n.lastReadAt, row.id);
        }
        for (const name of n.categories ?? []) {
          this.db.run('INSERT OR IGNORE INTO novel_categories (novel_id, category_id) SELECT ?, id FROM categories WHERE name = ?', row.id, name);
        }
        const urlToId = new Map<string, number>();
        for (const c of n.chapters ?? []) {
          const existing = this.db.get<{ id: number; read: number; progress: number }>('SELECT id, read, progress FROM chapters WHERE novel_id = ? AND url = ?', row.id, c.url);
          if (existing) {
            this.db.run(
              'UPDATE chapters SET read = MAX(read, ?), read_at = COALESCE(read_at, ?), progress = MAX(progress, ?), anchor = CASE WHEN ? > progress THEN ? ELSE anchor END WHERE id = ?',
              c.read ? 1 : 0, c.readAt, c.progress ?? 0, c.progress ?? 0, c.anchor, existing.id
            );
            urlToId.set(c.url, existing.id);
          } else {
            const id = this.db.run(
              'INSERT INTO chapters (novel_id, url, title, number, position, published_at, discovered_at, read, read_at, progress, anchor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              row.id, c.url, c.title, c.number, c.position, c.publishedAt, ts, c.read ? 1 : 0, c.readAt, c.progress ?? 0, c.anchor
            ).lastInsertRowid;
            urlToId.set(c.url, id);
          }
          chapters++;
        }
        if ((n.chapters ?? []).length) this.db.run('UPDATE novels SET chapters_fetched_at = COALESCE(chapters_fetched_at, ?) WHERE id = ?', ts, row.id);
        for (const bm of n.bookmarks ?? []) {
          const cid = urlToId.get(bm.chapterUrl);
          if (!cid) continue;
          const dup = this.db.get('SELECT 1 FROM bookmarks WHERE chapter_id = ? AND paragraph = ? AND created_at = ?', cid, bm.paragraph, bm.createdAt);
          if (dup) continue;
          this.db.run('INSERT INTO bookmarks (chapter_id, paragraph, excerpt, note, created_at) VALUES (?, ?, ?, ?, ?)', cid, bm.paragraph, bm.excerpt, bm.note, bm.createdAt);
          bookmarks++;
        }
        for (const h of n.history ?? []) {
          const cid = urlToId.get(h.chapterUrl);
          if (!cid) continue;
          this.db.run('INSERT INTO history (chapter_id, novel_id, read_at, progress) VALUES (?, ?, ?, ?) ON CONFLICT(chapter_id) DO UPDATE SET read_at = MAX(read_at, excluded.read_at), progress = MAX(progress, excluded.progress)', cid, row.id, h.readAt, h.progress);
        }
      }
    });
    return { sources: sourcesRestored, novels: b.novels.length, chapters, bookmarks, errors };
  }
}
