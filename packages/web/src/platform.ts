/**
 * How the UI talks to the Folio server: fetch for the API, Server-Sent Events for live
 * updates, /api/image for cached covers. Kept behind one interface so another shell (for
 * example a desktop wrapper) can provide its own transport.
 */
export interface PlatformFile {
  body: Uint8Array;
  contentType: string;
  filename?: string;
}

export interface PlatformResponse {
  status: number;
  json?: any;
  file?: PlatformFile;
}

export interface Platform {
  kind: 'web' | 'native';
  request(method: string, path: string, body?: unknown): Promise<PlatformResponse>;
  subscribe(fn: (event: any) => void): () => void;
  /** A URL usable in <img src>, either immediately (web) or once cached locally (ios). */
  imageSrc(url: string, referer?: string | null): string | Promise<string>;
  /** Offer a generated file (export, backup) to the user. */
  saveFile(path: string): Promise<void>;
  /** Ask for permission to show notifications . */
  requestNotifications?(): Promise<boolean>;
  /** Match the native status bar to a dark (true) or light background. */
  setStatusBarDark?(dark: boolean): void;
}

function qs(o: Record<string, string | null | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v) p.set(k, v);
  return p.toString();
}

const web: Platform = {
  kind: 'web',
  async request(method, path, body) {
    const init: RequestInit = { method, headers: {} };
    if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
      (init.headers as Record<string, string>)['Content-Type'] = 'application/octet-stream';
      init.body = body as BodyInit;
    } else if (body !== undefined) {
      (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`/api${path}`, init);
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  },
  subscribe(fn) {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout>;
    let closed = false;
    const connect = () => {
      es = new EventSource('/api/events');
      es.onmessage = (m) => fn(JSON.parse(m.data));
      es.onerror = () => {
        es?.close();
        if (!closed) retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      closed = true;
      es?.close();
      clearTimeout(retry);
    };
  },
  imageSrc: (url, referer) => `/api/image?${qs({ url, referer })}`,
  async requestNotifications() {
    if (!('Notification' in window)) return false;
    return (await Notification.requestPermission()) === 'granted';
  },
  async saveFile(path) {
    // Fetch first so errors (e.g. "no chapters downloaded") can be shown instead of a raw error page.
    const res = await fetch(`/api${path}`);
    if (!res.ok) {
      const json = await res.json().catch(() => null);
      throw Object.assign(new Error(json?.error?.message ?? `Download failed (${res.status})`), { code: json?.error?.code, status: res.status });
    }
    const name = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get('content-disposition') ?? '')?.[1];
    const fallback = /filename="([^"]+)"/i.exec(res.headers.get('content-disposition') ?? '')?.[1];
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name ? decodeURIComponent(name) : fallback ?? 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  },
};

let current: Platform = web;

export function setPlatform(p: Platform): void {
  current = p;
}

export function platform(): Platform {
  return current;
}
