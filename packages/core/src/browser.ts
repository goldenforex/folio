/**
 * BrowserDriver for Node, using playwright-core to control a browser that is already installed
 * (Microsoft Edge or Google Chrome, or Chromium on Linux). Nothing is downloaded.
 *
 * Each source gets its own browser profile under <dataDir>/browser/<source id>, so a sign-in
 * persists like it would in a normal browser. The browser runs as itself: its real user agent,
 * no automation-hiding patches. All of its connections go through Folio's guard proxy, which
 * applies the private-network rule to every one (redirects included); a route check also
 * rejects URLs that break the URL policy before they are requested.
 */
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cookie, CookieJar } from './net/cookies';
import type { BrowserAvailability, BrowserDriver, BrowserMode, InteractiveWindow } from './net/browser';
import { FetchError } from './net/errors';
import type { BrowserFetch } from './net/fetcher';
import { isPrivateAddress, validateUrl, type UrlPolicy } from './net/ssrf';
import type { TransportRequest, TransportResponse } from './net/transport';
import { startGuardProxy, type GuardProxy } from './guard-proxy';

type PW = typeof import('playwright-core');
type Ctx = import('playwright-core').BrowserContext;

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/microsoft-edge',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
];

const IDLE_MS = 3 * 60_000;
const utf8 = new TextEncoder();

function toPlaywright(c: Cookie) {
  return {
    name: c.name,
    value: c.value,
    domain: c.includeSubdomains ? `.${c.domain}` : c.domain,
    path: c.path,
    expires: c.expires ? Math.floor(c.expires / 1000) : -1,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: 'Lax' as const,
  };
}

function fromPlaywright(c: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean }): Cookie {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain.replace(/^\./, '').toLowerCase(),
    includeSubdomains: c.domain.startsWith('.'),
    path: c.path || '/',
    secure: c.secure,
    httpOnly: c.httpOnly,
    expires: c.expires > 0 ? Math.round(c.expires * 1000) : null,
  };
}

interface Entry {
  ctx: Ctx;
  mode: Exclude<BrowserMode, 'off'>;
  lastUsed: number;
  busy: number;
  interactive: boolean;
}

export class PlaywrightBrowserDriver implements BrowserDriver {
  private pw: Promise<PW | null> | null = null;
  private exe: string | null | undefined;
  private contexts = new Map<string, Entry>();
  private opening = new Map<string, Promise<Entry>>();
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private proxy: Promise<GuardProxy> | null = null;
  private policy: (() => UrlPolicy) | null = null;

  constructor(private readonly opts: { profilesDir: string; executable?: string }) {}

  private load(): Promise<PW | null> {
    this.pw ??= import('playwright-core').then((m) => (m as any).default ?? m).catch(() => null);
    return this.pw;
  }

  private executable(): string | null {
    if (this.exe !== undefined) return this.exe;
    const env = this.opts.executable ?? process.env.FOLIO_BROWSER;
    if (env) return (this.exe = existsSync(env) ? env : null);
    for (const c of CANDIDATES) if (existsSync(c)) return (this.exe = c);
    // Playwright's own Chromium, if someone installed it
    for (const root of [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers'].filter(Boolean) as string[]) {
      try {
        for (const d of readdirSync(root).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
          for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win/chrome.exe', 'chrome-win64/chrome.exe']) {
            const p = join(root, d, sub);
            if (existsSync(p)) return (this.exe = p);
          }
        }
      } catch {
        /* not there */
      }
    }
    return (this.exe = null);
  }

  private canShowWindow(): boolean {
    if (process.env.FOLIO_IN_DOCKER) return false;
    if (process.platform === 'win32' || process.platform === 'darwin') return true;
    return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  }

  async availability(): Promise<BrowserAvailability> {
    const pw = await this.load();
    if (!pw) return { headless: false, visible: false, detail: 'The browser component (playwright-core) is not installed. Run npm install in the Folio folder.' };
    const exe = this.executable();
    if (!exe) return { headless: false, visible: false, detail: 'No Chrome, Edge or Chromium was found on this computer. Install one, or set FOLIO_BROWSER to its path.' };
    const name = /msedge|Edge/i.test(exe) ? 'Microsoft Edge' : /chromium/i.test(exe) ? 'Chromium' : 'Google Chrome';
    const visible = this.canShowWindow();
    return { headless: true, visible, detail: visible ? name : `${name} (no screen available here, so only background loading works)` };
  }

  private async guard(ctx: Ctx, policy: () => UrlPolicy, blockHeavy: boolean): Promise<void> {
    const allowedPrivate = () => policy().allowedPrivateHosts ?? [];
    await ctx.route('**/*', async (route) => {
      const req = route.request();
      const url = req.url();
      if (url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
      let u: URL;
      try {
        u = validateUrl(url, policy());
      } catch {
        return route.abort('blockedbyclient');
      }
      if (blockHeavy && ['media', 'font'].includes(req.resourceType())) return route.abort('blockedbyclient');
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (!allowedPrivate().some((e) => e.split(':')[0].toLowerCase() === host.toLowerCase())) {
        try {
          const addrs = await lookup(host, { all: true });
          if (addrs.some((a) => isPrivateAddress(a.address))) return route.abort('blockedbyclient');
        } catch {
          return route.abort('namenotresolved');
        }
      }
      return route.continue();
    });
    ctx.on('page', (p) => p.on('download', (d) => d.cancel().catch(() => undefined)));
  }

  private async open(sourceId: string, mode: Exclude<BrowserMode, 'off'>, policy: () => UrlPolicy, interactive = false): Promise<Entry> {
    const existing = this.contexts.get(sourceId);
    if (existing && existing.mode === mode && !existing.interactive && !interactive) return existing;
    if (existing) {
      if (existing.interactive && !interactive) throw new FetchError('BROWSER_UNAVAILABLE', 'The sign-in window for this source is still open. Finish there first.', '');
      await this.closeEntry(sourceId);
    }
    const pending = this.opening.get(sourceId);
    if (pending && !interactive) return pending;
    const p = (async () => {
      const pw = await this.load();
      const exe = this.executable();
      if (!pw || !exe) throw new FetchError('BROWSER_UNAVAILABLE', (await this.availability()).detail, '');
      if (mode === 'visible' && !this.canShowWindow()) throw new FetchError('BROWSER_UNAVAILABLE', 'A browser window cannot be shown on the computer running Folio (no screen). Paste your browser cookies instead.', '');
      this.policy = policy;
      this.proxy ??= startGuardProxy(() => this.policy?.().allowedPrivateHosts ?? []);
      const proxy = await this.proxy;
      const dir = join(this.opts.profilesDir, sourceId.replace(/[^a-z0-9._-]/gi, '_'));
      mkdirSync(dir, { recursive: true });
      const ctx = await pw.chromium.launchPersistentContext(dir, {
        executablePath: exe,
        headless: mode === 'headless',
        // every connection goes through the guard proxy, loopback included ("<-loopback>")
        args: [`--proxy-server=http://127.0.0.1:${proxy.port}`, '--proxy-bypass-list=<-loopback>', ...(mode === 'visible' && !interactive ? ['--start-minimized'] : [])],
        viewport: interactive ? null : { width: 1280, height: 900 },
        acceptDownloads: false,
      });
      await this.guard(ctx, policy, !interactive);
      const entry: Entry = { ctx, mode, lastUsed: Date.now(), busy: 0, interactive };
      this.contexts.set(sourceId, entry);
      ctx.on('close', () => {
        if (this.contexts.get(sourceId) === entry) this.contexts.delete(sourceId);
      });
      this.sweeper ??= setInterval(() => this.sweep(), 30_000);
      this.sweeper.unref?.();
      return entry;
    })();
    this.opening.set(sourceId, p);
    try {
      return await p;
    } finally {
      this.opening.delete(sourceId);
    }
  }

  private async sweep(): Promise<void> {
    for (const [id, e] of this.contexts) if (!e.interactive && e.busy === 0 && Date.now() - e.lastUsed > IDLE_MS) await this.closeEntry(id);
  }

  private async closeEntry(id: string): Promise<void> {
    const e = this.contexts.get(id);
    this.contexts.delete(id);
    await e?.ctx.close().catch(() => undefined);
  }

  private async syncIn(ctx: Ctx, jar: CookieJar): Promise<void> {
    const cookies = jar.all().map(toPlaywright);
    if (cookies.length) await ctx.addCookies(cookies).catch(() => undefined);
  }

  private async syncOut(ctx: Ctx, jar: CookieJar): Promise<void> {
    for (const c of await ctx.cookies().catch(() => [])) jar.set(fromPlaywright(c));
  }

  fetcher(sourceId: string, opts: { mode: Exclude<BrowserMode, 'off'>; policy: () => UrlPolicy }): BrowserFetch {
    return {
      fetch: async (req: TransportRequest & { jar: CookieJar }): Promise<TransportResponse> => {
        const entry = await this.open(sourceId, opts.mode, opts.policy);
        entry.busy++;
        entry.lastUsed = Date.now();
        const page = await entry.ctx.newPage();
        try {
          await this.syncIn(entry.ctx, req.jar);
          const abort = () => page.close().catch(() => undefined);
          req.signal?.addEventListener('abort', abort, { once: true });
          const referer = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'referer')?.[1];
          let result: TransportResponse;
          if (req.method === 'GET') {
            const res = await page.goto(req.url, { waitUntil: 'domcontentloaded', timeout: req.timeoutMs, referer });
            if (!res) throw new FetchError('NETWORK', `The browser could not open ${new URL(req.url).host}.`, req.url);
            const headers = await res.allHeaders().catch(() => res.headers());
            if (headers['x-folio-blocked']) throw new FetchError('BLOCKED_PRIVATE', `${new URL(req.url).host} sent the browser to a local or private address (${new URL(page.url()).host}), which Folio blocks.`, page.url());
            const type = headers['content-type'] ?? '';
            let body: Uint8Array;
            if (/html/i.test(type) || !type) {
              // let scripts render the page, but do not wait forever for trackers
              await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
              body = utf8.encode(await page.content());
              headers['content-type'] = 'text/html; charset=utf-8';
            } else body = new Uint8Array(await res.body());
            if (body.length > req.maxBytes) throw new FetchError('TOO_LARGE', `The page from ${new URL(req.url).host} is larger than ${Math.round(req.maxBytes / 1048576)} MB.`, req.url);
            result = { url: page.url(), status: res.status(), headers, body };
          } else {
            // POST from a page of the same site, so the browser sends its own cookies and headers
            const origin = new URL(req.url).origin;
            await page.goto(referer && referer.startsWith(origin) ? referer : origin + '/', { waitUntil: 'domcontentloaded', timeout: req.timeoutMs });
            const extra: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) if (!/^(user-agent|cookie|referer|accept-language)$/i.test(k)) extra[k] = v;
            const r = await page.evaluate(
              async ({ url, body, headers }) => {
                const res = await fetch(url, { method: 'POST', body, headers, credentials: 'include' });
                const h: Record<string, string> = {};
                res.headers.forEach((v, k) => (h[k] = v));
                return { url: res.url, status: res.status, headers: h, text: await res.text() };
              },
              { url: req.url, body: req.body ?? '', headers: extra }
            );
            result = { url: r.url, status: r.status, headers: r.headers, body: utf8.encode(r.text) };
          }
          await this.syncOut(entry.ctx, req.jar);
          return result;
        } catch (e: any) {
          if (e instanceof FetchError) throw e;
          if (req.signal?.aborted) throw new FetchError('ABORTED', 'Request cancelled.', req.url);
          if (/Timeout/i.test(e?.name ?? '') || /timeout/i.test(e?.message ?? '')) throw new FetchError('TIMEOUT', `The browser took longer than ${Math.round(req.timeoutMs / 1000)} s to load ${new URL(req.url).host}.`, req.url);
          if (/ERR_BLOCKED_BY_CLIENT/.test(e?.message ?? '')) throw new FetchError('BLOCKED_PRIVATE', `The browser was stopped from loading ${req.url} (blocked by Folio's network rules).`, req.url);
          throw new FetchError('NETWORK', `The browser could not load ${new URL(req.url).host}: ${String(e?.message ?? e).split('\n')[0]}`, req.url);
        } finally {
          entry.busy--;
          entry.lastUsed = Date.now();
          await page.close().catch(() => undefined);
        }
      },
    };
  }

  async openWindow(sourceId: string, url: string, jar: CookieJar, policy: () => UrlPolicy, onCookies: (cookies: Cookie[], userAgent: string | null) => void): Promise<InteractiveWindow> {
    const entry = await this.open(sourceId, 'visible', policy, true);
    const { ctx } = entry;
    await this.syncIn(ctx, jar);
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    let userAgent: string | null = null;
    let open = true;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((r) => (resolveClosed = r));
    const collect = async () => {
      if (!open) return;
      try {
        const live = ctx.pages()[0];
        if (live && !userAgent) userAgent = await live.evaluate(() => navigator.userAgent).catch(() => null);
        onCookies((await ctx.cookies()).map(fromPlaywright), userAgent);
      } catch {
        /* window closing */
      }
    };
    // keep the session up to date while the user works, so closing the window loses nothing
    const timer = setInterval(collect, 1500);
    const end = () => {
      if (!open) return;
      open = false;
      clearInterval(timer);
      if (this.contexts.get(sourceId) === entry) this.contexts.delete(sourceId);
      resolveClosed();
    };
    ctx.on('close', end);
    page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => undefined);
    return {
      closed,
      get isOpen() {
        return open;
      },
      finish: async () => {
        await collect();
        const cookies = (await ctx.cookies().catch(() => [])).map(fromPlaywright);
        end();
        await ctx.close().catch(() => undefined);
        return { cookies, userAgent };
      },
      cancel: async () => {
        end();
        await ctx.close().catch(() => undefined);
      },
    };
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const id of [...this.contexts.keys()]) await this.closeEntry(id);
    const proxy = this.proxy;
    this.proxy = null;
    if (proxy) await (await proxy).close();
  }
}
