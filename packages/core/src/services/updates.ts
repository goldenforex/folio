/**
 * Update checker. Compares each library novel's chapter list with the stored one, records new
 * chapters in the updates feed, optionally queues them for download and emits notifications.
 *
 * Runs on a schedule (Settings > Updates interval), honours per-novel and per-source switches
 * and per-source intervals, processes one novel per source at a time, and fetches chapter
 * lists with conditional requests so unchanged pages cost a 304.
 */
import { Database, now } from '../db/database';
import { EventBus } from '../events';
import { NovelService } from './novels';
import { DownloadService } from './downloads';
import { SettingsService } from './settings';
import { SourceManager } from './sources';

export interface UpdateEntry {
  id: number;
  novelId: number;
  novelTitle: string;
  coverUrl: string | null;
  chapterId: number;
  chapterTitle: string;
  chapterNumber: number | null;
  foundAt: string;
  seen: boolean;
  read: boolean;
  stored: string | null;
}

export interface UpdateRunResult {
  checked: number;
  newChapters: number;
  skipped: number;
  errors: Array<{ novelId: number; title: string; message: string }>;
  startedAt: string;
  finishedAt: string;
}

export class UpdateService {
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<UpdateRunResult> | null = null;

  constructor(
    private readonly db: Database,
    private readonly novels: NovelService,
    private readonly sources: SourceManager,
    private readonly downloads: DownloadService,
    private readonly settings: SettingsService,
    private readonly events: EventBus
  ) {}

  get running(): boolean {
    return this.current !== null;
  }

  /** Start the scheduler; it checks every minute whether a run is due. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const s = this.settings.get().updates;
    if (!s.intervalHours || this.current) return;
    const last = s.lastRunAt ? Date.parse(s.lastRunAt) : 0;
    if (Date.now() - last >= s.intervalHours * 3600_000) await this.run({ manual: false }).catch(() => undefined);
  }

  /** Run a scheduled check if one is due (used when the iOS app returns to the foreground). */
  async runIfDue(): Promise<UpdateRunResult | null> {
    await this.tick();
    return null;
  }

  nextRunAt(): string | null {
    const s = this.settings.get().updates;
    if (!s.intervalHours) return null;
    const last = s.lastRunAt ? Date.parse(s.lastRunAt) : Date.now();
    return new Date(last + s.intervalHours * 3600_000).toISOString();
  }

  /** Check for new chapters. `novelIds` limits the run (manual refresh of some novels). */
  run(opts: { manual: boolean; novelIds?: number[] } = { manual: true }): Promise<UpdateRunResult> {
    if (this.current) return this.current;
    this.current = this.doRun(opts).finally(() => {
      this.current = null;
    });
    return this.current;
  }

  private async doRun(opts: { manual: boolean; novelIds?: number[] }): Promise<UpdateRunResult> {
    const startedAt = now();
    const cfg = this.settings.get().updates;
    const sources = new Map(this.sources.list().map((s) => [s.id, s]));
    let rows = this.db.all<any>('SELECT id, title, source_id, chapters_fetched_at, update_enabled FROM novels WHERE in_library = 1 ORDER BY last_read_at DESC NULLS LAST');
    if (opts.novelIds) rows = rows.filter((r) => opts.novelIds!.includes(r.id));
    let skipped = 0;
    const eligible = rows.filter((r) => {
      const s = sources.get(r.source_id);
      if (!s || !s.enabled || s.broken) return (skipped++, false);
      if (!opts.novelIds && (!r.update_enabled || !s.updateEnabled)) return (skipped++, false);
      if (!opts.manual && s.updateIntervalHours && r.chapters_fetched_at && Date.now() - Date.parse(r.chapters_fetched_at) < s.updateIntervalHours * 3600_000) return (skipped++, false);
      return true;
    });
    // group by source: novels of one source are checked sequentially, sources in parallel
    const bySource = new Map<string, any[]>();
    for (const r of eligible) bySource.set(r.source_id, [...(bySource.get(r.source_id) ?? []), r]);
    const total = eligible.length;
    let done = 0;
    let newChapters = 0;
    const errors: UpdateRunResult['errors'] = [];
    this.events.emit({ type: 'update-progress', running: true, done, total });
    const queues = [...bySource.values()];
    const worker = async () => {
      while (queues.length) {
        const list = queues.shift()!;
        for (const r of list) {
          this.events.emit({ type: 'update-progress', running: true, done, total, current: r.title });
          const res = await this.novels.refresh(r.id, { details: false, chapters: true }).catch((e) => ({ added: [] as number[], errors: [{ operation: 'chapters', code: 'INTERNAL', message: (e as Error).message }] }));
          if (res.errors.length) errors.push({ novelId: r.id, title: r.title, message: res.errors.map((e) => e.message).join('; ') });
          // The very first fetch of a novel's chapters is not "new chapters".
          if (res.added.length && r.chapters_fetched_at) {
            const ts = now();
            this.db.transaction(() => {
              for (const cid of res.added) this.db.run('INSERT OR IGNORE INTO updates (novel_id, chapter_id, found_at) VALUES (?, ?, ?)', r.id, cid, ts);
              this.db.run('UPDATE novels SET last_update_at = ? WHERE id = ?', ts, r.id);
            });
            newChapters += res.added.length;
            this.events.emit({ type: 'updates-found', novelId: r.id, title: r.title, count: res.added.length });
            if (cfg.autoDownload) this.downloads.enqueue(res.added);
          }
          done++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(cfg.concurrency, Math.max(1, queues.length)) }, worker));
    if (!opts.novelIds) this.settings.update({ updates: { lastRunAt: now() } });
    this.events.emit({ type: 'update-progress', running: false, done, total });
    return { checked: total, newChapters, skipped, errors, startedAt, finishedAt: now() };
  }

  feed(limit = 200, offset = 0): UpdateEntry[] {
    return this.db
      .all<any>(
        `SELECT u.id, u.novel_id, n.title AS novel_title, n.cover_url, u.chapter_id, c.title AS chapter_title, c.number, u.found_at, u.seen, c.read, cc.kind AS stored
         FROM updates u JOIN novels n ON n.id = u.novel_id JOIN chapters c ON c.id = u.chapter_id LEFT JOIN chapter_content cc ON cc.chapter_id = c.id
         WHERE n.in_library = 1 ORDER BY u.found_at DESC, c.position DESC LIMIT ? OFFSET ?`,
        limit, offset
      )
      .map((r) => ({ id: r.id, novelId: r.novel_id, novelTitle: r.novel_title, coverUrl: r.cover_url, chapterId: r.chapter_id, chapterTitle: r.chapter_title, chapterNumber: r.number, foundAt: r.found_at, seen: !!r.seen, read: !!r.read, stored: r.stored }));
  }

  unseenCount(): number {
    return this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM updates u JOIN novels n ON n.id = u.novel_id WHERE u.seen = 0 AND n.in_library = 1')!.c;
  }

  markSeen(ids?: number[]): void {
    if (!ids) this.db.run('UPDATE updates SET seen = 1');
    else this.db.transaction(() => ids.forEach((id) => this.db.run('UPDATE updates SET seen = 1 WHERE id = ?', id)));
  }

  clear(): void {
    this.db.run('DELETE FROM updates');
  }
}
