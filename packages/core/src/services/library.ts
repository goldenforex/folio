/** Personal library: membership, categories, reading status, sorting, filtering and search. */
import { Database, now } from '../db/database';
import { EventBus } from '../events';
import { NOVEL_SELECT, rowToNovel, type NovelDTO, type ReadingStatus } from './novels';

export type LibrarySort = 'title' | 'lastRead' | 'lastUpdated' | 'added' | 'unread' | 'progress';

export interface LibraryQuery {
  category?: number | 'none';
  status?: ReadingStatus;
  q?: string;
  sort?: LibrarySort;
  unreadOnly?: boolean;
  downloadedOnly?: boolean;
}

export interface Category {
  id: number;
  name: string;
  sort: number;
  count: number;
}

const STATUSES: ReadingStatus[] = ['reading', 'completed', 'paused', 'planned', 'dropped'];

export class LibraryService {
  constructor(private readonly db: Database, private readonly events: EventBus) {}

  list(q: LibraryQuery = {}): NovelDTO[] {
    const where = ['n.in_library = 1'];
    const params: (string | number)[] = [];
    if (q.category === 'none') where.push('NOT EXISTS (SELECT 1 FROM novel_categories nc WHERE nc.novel_id = n.id)');
    else if (typeof q.category === 'number') {
      where.push('EXISTS (SELECT 1 FROM novel_categories nc WHERE nc.novel_id = n.id AND nc.category_id = ?)');
      params.push(q.category);
    }
    if (q.status) {
      where.push('n.reading_status = ?');
      params.push(q.status);
    }
    if (q.q?.trim()) {
      const like = `%${q.q.trim().replace(/[%_]/g, (c) => '\\' + c)}%`;
      where.push("(n.title LIKE ? ESCAPE '\\' OR n.author LIKE ? ESCAPE '\\' OR n.alt_titles LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    let rows = this.db.all(`${NOVEL_SELECT} WHERE ${where.join(' AND ')}`, ...params).map(rowToNovel);
    if (q.unreadOnly) rows = rows.filter((n) => n.counts.unread > 0);
    if (q.downloadedOnly) rows = rows.filter((n) => n.counts.downloaded > 0);
    const by = q.sort ?? 'lastRead';
    const t = (s: string | null) => (s ? Date.parse(s) : 0);
    rows.sort((a, b) => {
      switch (by) {
        case 'title':
          return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
        case 'lastUpdated':
          return t(b.lastUpdateAt ?? b.chaptersFetchedAt) - t(a.lastUpdateAt ?? a.chaptersFetchedAt);
        case 'added':
          return t(b.addedAt) - t(a.addedAt);
        case 'unread':
          return b.counts.unread - a.counts.unread;
        case 'progress':
          return b.progress - a.progress;
        default:
          return t(b.lastReadAt ?? b.addedAt) - t(a.lastReadAt ?? a.addedAt);
      }
    });
    return rows;
  }

  add(novelId: number, categories?: number[]): void {
    this.db.transaction(() => {
      const read = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM chapters WHERE novel_id = ? AND (read = 1 OR progress > 0)', novelId)!.c;
      this.db.run("UPDATE novels SET in_library = 1, added_at = COALESCE(added_at, ?), reading_status = CASE WHEN ? > 0 AND reading_status = 'planned' THEN 'reading' ELSE reading_status END WHERE id = ?", now(), read, novelId);
      if (categories) this.setCategories(novelId, categories);
    });
    this.events.emit({ type: 'library-changed', novelId });
  }

  remove(novelId: number): void {
    this.db.run('UPDATE novels SET in_library = 0 WHERE id = ?', novelId);
    this.db.run('DELETE FROM novel_categories WHERE novel_id = ?', novelId);
    this.db.run('DELETE FROM updates WHERE novel_id = ?', novelId);
    this.events.emit({ type: 'library-changed', novelId });
  }

  setStatus(novelId: number, status: ReadingStatus): void {
    if (!STATUSES.includes(status)) throw Object.assign(new Error(`Invalid status ${status}`), { status: 400 });
    this.db.run('UPDATE novels SET reading_status = ? WHERE id = ?', status, novelId);
    this.events.emit({ type: 'library-changed', novelId });
  }

  setUpdateEnabled(novelId: number, enabled: boolean): void {
    this.db.run('UPDATE novels SET update_enabled = ? WHERE id = ?', enabled ? 1 : 0, novelId);
  }

  setCategories(novelId: number, ids: number[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM novel_categories WHERE novel_id = ?', novelId);
      for (const id of new Set(ids)) this.db.run('INSERT OR IGNORE INTO novel_categories (novel_id, category_id) SELECT ?, id FROM categories WHERE id = ?', novelId, id);
    });
    this.events.emit({ type: 'library-changed', novelId });
  }

  categories(): Category[] {
    return this.db.all<Category>(
      'SELECT c.id, c.name, c.sort, (SELECT COUNT(*) FROM novel_categories nc JOIN novels n ON n.id = nc.novel_id WHERE nc.category_id = c.id AND n.in_library = 1) AS count FROM categories c ORDER BY c.sort, c.name'
    );
  }

  createCategory(name: string): Category {
    const clean = name.trim().slice(0, 60);
    if (!clean) throw Object.assign(new Error('Category name is required'), { status: 400 });
    const existing = this.db.get<{ id: number }>('SELECT id FROM categories WHERE name = ?', clean);
    if (existing) throw Object.assign(new Error(`A category named "${clean}" already exists`), { status: 409 });
    const sort = (this.db.get<{ m: number | null }>('SELECT MAX(sort) AS m FROM categories')!.m ?? -1) + 1;
    const id = this.db.run('INSERT INTO categories (name, sort) VALUES (?, ?)', clean, sort).lastInsertRowid;
    return { id, name: clean, sort, count: 0 };
  }

  renameCategory(id: number, name: string): void {
    const clean = name.trim().slice(0, 60);
    if (!clean) throw Object.assign(new Error('Category name is required'), { status: 400 });
    this.db.run('UPDATE categories SET name = ? WHERE id = ?', clean, id);
  }

  deleteCategory(id: number): void {
    this.db.run('DELETE FROM categories WHERE id = ?', id);
  }

  reorderCategories(ids: number[]): void {
    this.db.transaction(() => ids.forEach((id, i) => this.db.run('UPDATE categories SET sort = ? WHERE id = ?', i, id)));
  }

  stats(): { novels: number; chapters: number; read: number; downloaded: number; byStatus: Record<string, number> } {
    const novels = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM novels WHERE in_library = 1')!.c;
    const ch = this.db.get<{ t: number; r: number }>('SELECT COUNT(*) AS t, SUM(c.read) AS r FROM chapters c JOIN novels n ON n.id = c.novel_id WHERE n.in_library = 1 AND c.removed = 0')!;
    const downloaded = this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM chapter_content WHERE kind = 'download'")!.c;
    const byStatus: Record<string, number> = {};
    for (const r of this.db.all<{ s: string; c: number }>('SELECT reading_status AS s, COUNT(*) AS c FROM novels WHERE in_library = 1 GROUP BY reading_status')) byStatus[r.s] = r.c;
    return { novels, chapters: ch.t, read: ch.r ?? 0, downloaded, byStatus };
  }
}
