/**
 * Folio for iOS. Creates the complete Folio core inside the app (database, sources, engine,
 * downloads, updates) and exposes it to the web UI as an in-process "platform", replacing the
 * HTTP server used on desktop.
 */
import { App } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Share } from '@capacitor/share';
import { StatusBar, Style } from '@capacitor/status-bar';
import { createFolioCore, type Folio, type FolioEvent } from '@folio/core';
import { createApiRouter, type ApiFile, type ApiResponse } from '@folio/core/api';
import { FileBlobStore, openMobileDatabase, writeShareableFile } from './storage';
import { CapacitorTransport } from './transport';

export interface MobilePlatform {
  folio: Folio;
  request(method: string, path: string, body?: unknown): Promise<ApiResponse>;
  subscribe(fn: (e: FolioEvent) => void): () => void;
  imageSrc(url: string, referer?: string | null): Promise<string>;
  saveFile(file: ApiFile): Promise<void>;
  flush(): Promise<void>;
  /** Light text on dark backgrounds and vice versa. */
  setStatusBarDark(dark: boolean): void;
}

export async function createMobilePlatform(): Promise<MobilePlatform> {
  const { db, flush } = await openMobileDatabase();
  const folio = createFolioCore({
    db,
    blobs: new FileBlobStore(db),
    transport: () => new CapacitorTransport(),
    // no bundled sources on the phone: sources are added from repositories, files or the source creator
    bundled: null,
    background: true,
  });
  const handle = createApiRouter(folio);

  // iOS suspends apps in the background: save immediately, and catch up on updates when reopened
  await App.addListener('appStateChange', ({ isActive }) => {
    if (!isActive) void flush();
    else void folio.updates.runIfDue();
  }).catch(() => undefined);
  void folio.updates.runIfDue();
  // the WebView can also be torn down without an appStateChange (e.g. a reload): save when hidden
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void flush());
  window.addEventListener('pagehide', () => void flush());

  folio.events.subscribe(async (e) => {
    if (e.type !== 'updates-found' || !folio.settings.get().updates.notify) return;
    try {
      const perm = await LocalNotifications.checkPermissions();
      if (perm.display !== 'granted') return;
      await LocalNotifications.schedule({ notifications: [{ id: (Date.now() % 2_000_000_000) | 0, title: 'New chapters', body: `${e.count} new in ${e.title}`, extra: { novelId: e.novelId } }] });
    } catch {
      /* notifications are optional */
    }
  });

  const imageCache = new Map<string, Promise<string>>();

  return {
    folio,
    request: (method, path, body) => {
      const [p, q] = path.split('?');
      const query: Record<string, string> = {};
      new URLSearchParams(q ?? '').forEach((v, k) => (query[k] = v));
      return handle({ method, path: p, query, body });
    },
    subscribe: (fn) => folio.events.subscribe(fn),
    imageSrc(url, referer) {
      let p = imageCache.get(url);
      if (!p) {
        p = folio.images.get(url, referer ?? undefined).then((img) => URL.createObjectURL(new Blob([img.body as BlobPart], { type: img.contentType })));
        p.catch(() => imageCache.delete(url));
        imageCache.set(url, p);
      }
      return p;
    },
    async saveFile(file) {
      const uri = await writeShareableFile(file.filename ?? 'folio-export', file.body);
      await Share.share({ title: file.filename, url: uri, dialogTitle: 'Save or share' }).catch(async () => {
        // Share is unavailable on the web build used for testing: fall back to a download
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([file.body as BlobPart], { type: file.contentType }));
        a.download = file.filename ?? 'folio-export';
        a.click();
      });
    },
    flush,
    setStatusBarDark(dark) {
      StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light }).catch(() => undefined);
    },
  };
}

export async function requestNotificationPermission(): Promise<boolean> {
  try {
    const r = await LocalNotifications.requestPermissions();
    return r.display === 'granted';
  } catch {
    return false;
  }
}
