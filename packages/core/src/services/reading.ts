/** Reading progress, exact positions, completion tracking, bookmarks and history. */
import { Database, now } from '../db/database';
import { EventBus } from '../events';

export interface ProgressInput {
  /** 0..1 fraction of the chapter scrolled through. */
  progress: number;
  /** Index of the paragraph at the top of the viewport and the fraction of it scrolled past. */
  paragraph?: number;
  offset?: number;
  /** Mark the chapter as read now (the reader sends this at the end of the chapter). */
  completed?: boolean;
}

export interface HistoryEntry {
  chapterId: number;
  novelId: number;
  novelTitle: string;
  coverUrl: string | null;
  chapterTitle: string;
  readAt: string;
  progress: number;
}

export interface BookmarkDTO {
  id: number;
  chapterId: number;
  novelId: number;
  novelTitle: string;
  chapterTitle: string;
  paragraph: number;
  excerpt: string | null;
  note: string | null;
  createdAt: string;
}

const COMPLETE_AT = 0.98;

export class ReadingService {
  constructor(private readonly db: Database, private readonly events: EventBus) {}

  saveProgress(chapterId: number, input: ProgressInput): { read: boolean; progress: number } {
    const ch = this.db.get<{ novel_id: number; read: number; progress: number }>('SELECT novel_id, read, progress FROM chapters WHERE id = ?', chapterId);
    if (!ch) throw Object.assign(new Error(`Chapter ${chapterId} not found`), { status: 404 });
    const progress = Math.min(1, Math.max(0, Number(input.progress) || 0));
    const completed = input.completed || progress >= COMPLETE_AT;
    const anchor = input.paragraph !== undefined ? JSON.stringify({ paragraph: Math.max(0, Math.floor(input.paragraph)), offset: Math.min(1, Math.max(0, Number(input.offset) || 0)) }) : null;
    const ts = now();
    this.db.transaction(() => {
      this.db.run(
        'UPDATE chapters SET progress = ?, anchor = COALESCE(?, anchor), read = CASE WHEN ? THEN 1 ELSE read END, read_at = CASE WHEN ? AND read = 0 THEN ? ELSE read_at END WHERE id = ?',
        completed ? 1 : progress, anchor, completed ? 1 : 0, completed ? 1 : 0, ts, chapterId
      );
      this.db.run(
        'INSERT INTO history (chapter_id, novel_id, read_at, progress) VALUES (?, ?, ?, ?) ON CONFLICT(chapter_id) DO UPDATE SET read_at = excluded.read_at, progress = excluded.progress',
        chapterId, ch.novel_id, ts, completed ? 1 : progress
      );
      this.db.run("UPDATE novels SET last_read_at = ?, reading_status = CASE WHEN reading_status = 'planned' THEN 'reading' ELSE reading_status END WHERE id = ?", ts, ch.novel_id);
      this.db.run('UPDATE updates SET seen = 1 WHERE chapter_id = ?', chapterId);
      // finishing the last chapter of a completed novel completes it in the library
      if (completed) {
        const left = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM chapters WHERE novel_id = ? AND removed = 0 AND read = 0', ch.novel_id)!.c;
        if (left === 0) this.db.run("UPDATE novels SET reading_status = 'completed' WHERE id = ? AND status = 'completed'", ch.novel_id);
      }
    });
    this.events.emit({ type: 'chapter-progress', chapterId, novelId: ch.novel_id });
    return { read: completed || !!ch.read, progress: completed ? 1 : progress };
  }

  markRead(chapterIds: number[], read: boolean): void {
    const ts = now();
    this.db.transaction(() => {
      for (const id of chapterIds) {
        if (read) {
          this.db.run('UPDATE chapters SET read = 1, progress = 1, read_at = COALESCE(read_at, ?) WHERE id = ?', ts, id);
          this.db.run('UPDATE updates SET seen = 1 WHERE chapter_id = ?', id);
        } else {
          this.db.run('UPDATE chapters SET read = 0, progress = 0, anchor = NULL, read_at = NULL WHERE id = ?', id);
        }
      }
    });
    this.events.emit({ type: 'library-changed' });
  }

  /** Mark every chapter before this one (in reading order) as read. */
  markPreviousRead(chapterId: number): number {
    const c = this.db.get<{ novel_id: number; position: number }>('SELECT novel_id, position FROM chapters WHERE id = ?', chapterId);
    if (!c) return 0;
    const ids = this.db.all<{ id: number }>('SELECT id FROM chapters WHERE novel_id = ? AND position < ? AND read = 0', c.novel_id, c.position).map((r) => r.id);
    this.markRead(ids, true);
    return ids.length;
  }

  /** Where to continue: the most recently read unfinished chapter, else the first unread one. */
  continueTarget(novelId: number): { chapterId: number; title: string; progress: number; started: boolean } | null {
    const last = this.db.get<any>(
      'SELECT c.id, c.title, c.progress, c.read, c.position FROM history h JOIN chapters c ON c.id = h.chapter_id WHERE h.novel_id = ? AND c.removed = 0 ORDER BY h.read_at DESC LIMIT 1',
      novelId
    );
    if (last && !last.read) return { chapterId: last.id, title: last.title, progress: last.progress, started: true };
    const next = last
      ? this.db.get<any>('SELECT id, title, progress FROM chapters WHERE novel_id = ? AND removed = 0 AND read = 0 AND position > ? ORDER BY position LIMIT 1', novelId, last.position)
      : undefined;
    const target = next ?? this.db.get<any>('SELECT id, title, progress FROM chapters WHERE novel_id = ? AND removed = 0 AND read = 0 ORDER BY position LIMIT 1', novelId);
    if (target) return { chapterId: target.id, title: target.title, progress: target.progress, started: !!last };
    return null;
  }

  history(limit = 50, offset = 0): HistoryEntry[] {
    return this.db.all<HistoryEntry>(
      `SELECT h.chapter_id AS chapterId, h.novel_id AS novelId, n.title AS novelTitle, n.cover_url AS coverUrl, c.title AS chapterTitle, h.read_at AS readAt, h.progress
       FROM history h JOIN chapters c ON c.id = h.chapter_id JOIN novels n ON n.id = h.novel_id ORDER BY h.read_at DESC LIMIT ? OFFSET ?`,
      limit, offset
    );
  }

  /** One entry per novel: the latest chapter read (for "continue reading" shelves). */
  recentNovels(limit = 12): HistoryEntry[] {
    return this.db.all<HistoryEntry>(
      `SELECT h.chapter_id AS chapterId, h.novel_id AS novelId, n.title AS novelTitle, n.cover_url AS coverUrl, c.title AS chapterTitle, h.read_at AS readAt, h.progress
       FROM history h JOIN chapters c ON c.id = h.chapter_id JOIN novels n ON n.id = h.novel_id
       WHERE h.read_at = (SELECT MAX(h2.read_at) FROM history h2 WHERE h2.novel_id = h.novel_id)
       ORDER BY h.read_at DESC LIMIT ?`,
      limit
    );
  }

  removeHistory(opts: { chapterId?: number; novelId?: number; all?: boolean }): number {
    if (opts.all) return this.db.run('DELETE FROM history').changes;
    if (opts.novelId) return this.db.run('DELETE FROM history WHERE novel_id = ?', opts.novelId).changes;
    if (opts.chapterId) return this.db.run('DELETE FROM history WHERE chapter_id = ?', opts.chapterId).changes;
    return 0;
  }

  addBookmark(chapterId: number, paragraph: number, excerpt?: string, note?: string): BookmarkDTO {
    const id = this.db.run('INSERT INTO bookmarks (chapter_id, paragraph, excerpt, note, created_at) VALUES (?, ?, ?, ?, ?)', chapterId, Math.max(0, Math.floor(paragraph)), excerpt?.slice(0, 300) ?? null, note?.slice(0, 2000) ?? null, now()).lastInsertRowid;
    return this.bookmarks({ id })[0];
  }

  updateBookmark(id: number, note: string): void {
    this.db.run('UPDATE bookmarks SET note = ? WHERE id = ?', note.slice(0, 2000), id);
  }

  removeBookmark(id: number): void {
    this.db.run('DELETE FROM bookmarks WHERE id = ?', id);
  }

  bookmarks(filter: { novelId?: number; id?: number } = {}): BookmarkDTO[] {
    const where = filter.id ? 'b.id = ?' : filter.novelId ? 'c.novel_id = ?' : '1 = 1';
    const params = filter.id ? [filter.id] : filter.novelId ? [filter.novelId] : [];
    return this.db.all<BookmarkDTO>(
      `SELECT b.id, b.chapter_id AS chapterId, c.novel_id AS novelId, n.title AS novelTitle, c.title AS chapterTitle, b.paragraph, b.excerpt, b.note, b.created_at AS createdAt
       FROM bookmarks b JOIN chapters c ON c.id = b.chapter_id JOIN novels n ON n.id = c.novel_id WHERE ${where} ORDER BY b.created_at DESC`,
      ...params
    );
  }
}
