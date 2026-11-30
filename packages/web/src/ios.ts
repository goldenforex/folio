/** Installs the on-device platform when the UI runs inside the iOS app. */
import { ApiError } from './api';
import { setPlatform } from './platform';

export async function installIosPlatform(): Promise<void> {
  const { createMobilePlatform, requestNotificationPermission } = await import('@folio/mobile');
  const m = await createMobilePlatform();
  setPlatform({
    kind: 'ios',
    async request(method, path, body) {
      const r = await m.request(method, path, body);
      return 'file' in r ? { status: r.status, file: r.file } : { status: r.status, json: r.json };
    },
    subscribe: (fn) => m.subscribe(fn),
    imageSrc: (url, referer) => m.imageSrc(url, referer),
    async saveFile(path) {
      const r = await m.request('GET', path);
      if (!('file' in r)) {
        const e = (r.json as any)?.error ?? {};
        throw new ApiError(r.status, e.code ?? 'ERROR', e.message ?? 'Export failed');
      }
      await m.saveFile(r.file);
    },
    requestNotifications: requestNotificationPermission,
    setStatusBarDark: (dark) => m.setStatusBarDark(dark),
  });
  // handy for debugging in Safari's Web Inspector (and used by the automated browser test)
  (window as any).__folio = m.folio;
  (window as any).__folioFlush = m.flush;
}
