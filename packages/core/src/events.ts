import { EventEmitter } from 'node:events';

export type FolioEvent =
  | { type: 'download'; chapterId: number; novelId: number; status: string; error?: string; queued: number }
  | { type: 'downloads-idle' }
  | { type: 'update-progress'; running: boolean; done: number; total: number; current?: string }
  | { type: 'updates-found'; novelId: number; title: string; count: number }
  | { type: 'library-changed'; novelId?: number }
  | { type: 'source-changed'; sourceId: string }
  | { type: 'chapter-progress'; chapterId: number; novelId: number };

/** In-process event bus; the server relays it to the UI over Server-Sent Events. */
export class EventBus {
  private emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(100);
  }
  emit(e: FolioEvent): void {
    this.emitter.emit('event', e);
  }
  subscribe(fn: (e: FolioEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }
}
