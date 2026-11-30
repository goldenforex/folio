/**
 * Download manager: a persistent queue (survives restarts) processed by a worker pool.
 * At most one chapter per source is fetched at a time; per-host rate limits still apply on top.
 * Duplicate downloads are impossible: the queue is unique per chapter and chapters whose
 * content is already stored are promoted instead of refetched.
 */
import { Database, now } from '../db/database';
import { EventBus } from '../events';
import { ContentService } from './content';
import { SettingsService } from './settings';
import { sleep } from '../net/ratelimit';

export interface DownloadItem {
  id: number;
  chapterId: number;
  novelId: number;
  novelTitle: string;
  chapterTitle: string;
  sourceId: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export class DownloadService {
  private running = new Map<number, AbortController>();
  private activeSources = new Set<string>();
  private pumping = false;
  private stopped = false;
  private wake: (() => void) | null = null;

  constructor(
    private readonly db: Database,
    private readonly content: ContentService,
    private readonly settings: SettingsService,
    private readonly events: EventBus
  ) {
    // Anything left "running" by a previous process goes back to the queue.
    this.db.run("UPDATE downloads SET status = 'queued' WHERE status = 'running'");
  }

  /** Queue chapters. Returns how many were queued, already stored or already queued. */
  enqueue(chapterIds: number[]): { queued: number; alreadyDownloaded: number; alreadyQueued: number } {
    let queued = 0;
    let alreadyDownloaded = 0;
    let alreadyQueued = 0;
    const ts = now();
    this.db.transaction(() => {
      for (const id of chapterIds) {
        const ch = this.db.get<{ novel_id: number }>('SELECT novel_id FROM chapters WHERE id = ?', id);
        if (!ch) continue;
        const stored = this.content.has(id);
        if (stored === 'download') {
          alreadyDownloaded++;
          continue;
        }
        if (stored === 'cache') {
          // already fetched while reading: keep it permanently, no request needed
          this.content.promote(id);
          this.db.run("INSERT INTO downloads (chapter_id, novel_id, status, created_at, updated_at) VALUES (?, ?, 'done', ?, ?) ON CONFLICT(chapter_id) DO UPDATE SET status = 'done', error = NULL, updated_at = excluded.updated_at", id, ch.novel_id, ts, ts);
          alreadyDownloaded++;
          continue;
        }
        const existing = this.db.get<{ status: string }>('SELECT status FROM downloads WHERE chapter_id = ?', id);
        if (existing && (existing.status === 'queued' || existing.status === 'running')) {
          alreadyQueued++;
          continue;
        }
        this.db.run(
          "INSERT INTO downloads (chapter_id, novel_id, status, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?) ON CONFLICT(chapter_id) DO UPDATE SET status = 'queued', error = NULL, attempts = 0, updated_at = excluded.updated_at",
          id, ch.novel_id, ts, ts
        );
        queued++;
      }
    });
    this.pump();
    return { queued, alreadyDownloaded, alreadyQueued };
  }

  enqueueNovel(novelId: number, filter: 'all' | 'unread' = 'all'): ReturnType<DownloadService['enqueue']> {
    const ids = this.db.all<{ id: number }>(`SELECT id FROM chapters WHERE novel_id = ? AND removed = 0 ${filter === 'unread' ? 'AND read = 0' : ''} ORDER BY position`, novelId).map((r) => r.id);
    return this.enqueue(ids);
  }

  cancel(opts: { chapterIds?: number[]; novelId?: number; all?: boolean }): number {
    let ids: number[];
    if (opts.all) ids = this.db.all<{ chapter_id: number }>("SELECT chapter_id FROM downloads WHERE status IN ('queued', 'running')").map((r) => r.chapter_id);
    else if (opts.novelId) ids = this.db.all<{ chapter_id: number }>("SELECT chapter_id FROM downloads WHERE novel_id = ? AND status IN ('queued', 'running')", opts.novelId).map((r) => r.chapter_id);
    else ids = opts.chapterIds ?? [];
    let n = 0;
    for (const id of ids) {
      n += this.db.run("UPDATE downloads SET status = 'cancelled', updated_at = ? WHERE chapter_id = ? AND status IN ('queued', 'running')", now(), id).changes;
      this.running.get(id)?.abort();
    }
    return n;
  }

  retryFailed(): number {
    const n = this.db.run("UPDATE downloads SET status = 'queued', attempts = 0, error = NULL, updated_at = ? WHERE status = 'failed'", now()).changes;
    this.pump();
    return n;
  }

  clearFinished(): number {
    return this.db.run("DELETE FROM downloads WHERE status IN ('done', 'cancelled', 'failed')").changes;
  }

  list(status?: string): DownloadItem[] {
    return this.db.all<DownloadItem>(
      `SELECT d.id, d.chapter_id AS chapterId, d.novel_id AS novelId, n.title AS novelTitle, c.title AS chapterTitle, n.source_id AS sourceId,
        d.status, d.error, d.attempts, d.created_at AS createdAt, d.updated_at AS updatedAt
       FROM downloads d JOIN chapters c ON c.id = d.chapter_id JOIN novels n ON n.id = d.novel_id
       ${status ? 'WHERE d.status = ?' : ''} ORDER BY CASE d.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'failed' THEN 2 ELSE 3 END, d.id LIMIT 1000`,
      ...(status ? [status] : [])
    );
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const r of this.db.all<{ status: string; c: number }>('SELECT status, COUNT(*) AS c FROM downloads GROUP BY status')) out[r.status] = r.c;
    return out;
  }

  /** Resolves once the queue is empty and nothing is running (used by tests and exports). */
  async idle(timeoutMs = 120000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const c = this.counts();
      if (!c.queued && !c.running && !this.running.size) return;
      await sleep(50);
    }
    throw new Error('Downloads did not finish in time');
  }

  start(): void {
    this.stopped = false;
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    for (const c of this.running.values()) c.abort();
    this.wake?.();
  }

  private next(): { id: number; chapter_id: number; source_id: string; attempts: number } | undefined {
    const busy = [...this.activeSources];
    return this.db.get<any>(
      `SELECT d.id, d.chapter_id, n.source_id, d.attempts FROM downloads d JOIN novels n ON n.id = d.novel_id
       WHERE d.status = 'queued' ${busy.length ? `AND n.source_id NOT IN (${busy.map(() => '?').join(',')})` : ''} ORDER BY d.id LIMIT 1`,
      ...busy
    );
  }

  private pump(): void {
    if (this.stopped) return;
    if (this.wake) this.wake();
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        while (!this.stopped) {
          const limit = this.settings.get().downloads.concurrency;
          const job = this.running.size < limit ? this.next() : undefined;
          if (!job) {
            if (!this.running.size) break;
            await new Promise<void>((r) => {
              this.wake = r;
              setTimeout(r, 250);
            });
            this.wake = null;
            continue;
          }
          void this.process(job);
        }
      } finally {
        this.pumping = false;
        if (!this.stopped && !this.running.size && this.next()) this.pump();
        else if (!this.running.size) this.events.emit({ type: 'downloads-idle' });
      }
    })();
  }

  private async process(job: { id: number; chapter_id: number; source_id: string; attempts: number }): Promise<void> {
    const ctrl = new AbortController();
    this.running.set(job.chapter_id, ctrl);
    this.activeSources.add(job.source_id);
    const novelId = this.db.get<{ novel_id: number }>('SELECT novel_id FROM downloads WHERE id = ?', job.id)?.novel_id ?? 0;
    this.db.run("UPDATE downloads SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?", now(), job.id);
    this.emit(job.chapter_id, novelId, 'running');
    try {
      await this.content.fetchAndStore(job.chapter_id, 'download', { signal: ctrl.signal });
      this.db.run("UPDATE downloads SET status = 'done', error = NULL, updated_at = ? WHERE id = ? AND status = 'running'", now(), job.id);
      this.emit(job.chapter_id, novelId, 'done');
    } catch (e) {
      const cancelled = ctrl.signal.aborted || this.db.get<{ status: string }>('SELECT status FROM downloads WHERE id = ?', job.id)?.status === 'cancelled';
      if (cancelled) {
        this.db.run("UPDATE downloads SET status = 'cancelled', updated_at = ? WHERE id = ?", now(), job.id);
        this.emit(job.chapter_id, novelId, 'cancelled');
      } else {
        const err = e as { code?: string; message: string };
        const retries = this.settings.get().downloads.retries;
        // content problems (locked chapter, extraction failure) will not fix themselves on retry
        const permanent = ['CHAPTER_LOCKED', 'EMPTY_CONTENT', 'CONTENT_TOO_SHORT', 'BLOCKED', 'JS_REQUIRED', 'ACCESS_DENIED', 'ROBOTS_DISALLOWED', 'NOT_INSTALLED', 'DISABLED', 'BLOCKED_PRIVATE', 'INVALID_URL'].includes(err.code ?? '');
        const again = !permanent && job.attempts + 1 <= retries;
        const msg = `${err.code ? err.code + ': ' : ''}${err.message}`.slice(0, 1000);
        this.db.run('UPDATE downloads SET status = ?, error = ?, updated_at = ? WHERE id = ?', again ? 'queued' : 'failed', msg, now(), job.id);
        this.emit(job.chapter_id, novelId, again ? 'queued' : 'failed', msg);
        if (again) await sleep(Math.min(30000, 1000 * 2 ** job.attempts)).catch(() => undefined);
      }
    } finally {
      this.running.delete(job.chapter_id);
      this.activeSources.delete(job.source_id);
      this.pump();
    }
  }

  private emit(chapterId: number, novelId: number, status: string, error?: string): void {
    this.events.emit({ type: 'download', chapterId, novelId, status, error, queued: this.counts().queued });
  }
}
