export type FolioEvent =
  | { type: 'download'; chapterId: number; novelId: number; status: string; error?: string; queued: number }
  | { type: 'downloads-idle' }
  | { type: 'update-progress'; running: boolean; done: number; total: number; current?: string }
  | { type: 'updates-found'; novelId: number; title: string; count: number }
  | { type: 'library-changed'; novelId?: number }
  | { type: 'source-changed'; sourceId: string }
  | { type: 'chapter-progress'; chapterId: number; novelId: number }
  | { type: 'crawler-build'; buildId: number; status: string; stage: string; detail?: string }
  | { type: 'crawler-changed'; sourceId: string };

/** In-process event bus; the server relays it to the web app over Server-Sent Events. */
export class EventBus {
  private listeners = new Set<(e: FolioEvent) => void>();
  emit(e: FolioEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e);
      } catch {
        /* a failing listener must not break the emitter */
      }
    }
  }
  subscribe(fn: (e: FolioEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
