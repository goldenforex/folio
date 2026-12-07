/**
 * The only component that talks to the network (through a platform Transport).
 *
 * Enforces: URL validation and SSRF policy, robots.txt, per-host rate limits (plus
 * Retry-After backoff), timeouts, response size caps, content-type checks, charset decoding
 * and an HTTP cache with conditional requests (ETag / Last-Modified).
 *
 * Sessions: a request can carry the source's cookie jar (the user's own login or a
 * "verify you are human" check the user passed themselves in a browser window) and can be
 * routed through a real browser. Folio never solves CAPTCHAs or challenges automatically: a
 * challenge page is reported as CHALLENGE so the user can pass it themselves.
 */
import type { FetchInit, FetchResult } from '@folio/plugins';
import { Database, now } from '../db/database';
import type { BlobStore } from '../storage/blobs';
import { gzip, gunzip, sha1Hex } from '../util/bytes';
import { FetchError } from './errors';
import { RateLimiter, sleep } from './ratelimit';
import { isAllowedByRobots, parseRobots, type RobotsRules } from './robots';
import { validateUrl, UrlPolicyError, type UrlPolicy } from './ssrf';
import type { Transport, TransportRequest, TransportResponse } from './transport';
import type { CookieJar } from './cookies';

export { FetchError, type FetchErrorCode } from './errors';

export interface NetworkSettings extends UrlPolicy {
  respectRobots: boolean;
  timeoutMs: number;
  defaultIntervalMs: number;
  cacheTtlMinutes: number;
  maxBytes: number;
  userAgent: string;
  /** Retries of an idempotent request after a network error, timeout or HTTP 500/502/503/504. Default 2. */
  retries?: number;
  /** Requests in flight to one host at a time. Default 2. */
  maxConcurrentPerHost?: number;
}

/** Limits how many requests run against one host at the same time. */
class HostSlots {
  private hosts = new Map<string, { active: number; waiting: Array<() => void> }>();

  async run<T>(host: string, max: number, fn: () => Promise<T>): Promise<T> {
    let h = this.hosts.get(host);
    if (!h) this.hosts.set(host, (h = { active: 0, waiting: [] }));
    while (h.active >= Math.max(1, max)) await new Promise<void>((resolve) => h!.waiting.push(resolve));
    h.active++;
    try {
      return await fn();
    } finally {
      h.active--;
      h.waiting.shift()?.();
      if (!h.active && !h.waiting.length) this.hosts.delete(host);
    }
  }
}

const RETRY_STATUS = new Set([500, 502, 503, 504]);

/** Loads pages through a real browser (see @folio/core/node's BrowserDriver). */
export interface BrowserFetch {
  fetch(req: TransportRequest & { jar: CookieJar }): Promise<TransportResponse>;
}

/** The user's session with a site, attached to a source's requests. */
export interface RequestSession {
  /** Partitions the HTTP cache so signed-in pages are not mixed with anonymous ones. */
  key: string;
  jar: CookieJar;
  /** User-Agent of the browser the session was created in (cookies such as cf_clearance are tied to it). */
  userAgent?: string | null;
  /** Called after the site changed the jar, to persist it. */
  onChange?: () => void;
  /** When set, requests go through this real browser instead of the HTTP client. */
  browser?: BrowserFetch | null;
}

export interface RequestOptions extends FetchInit {
  signal?: AbortSignal;
  session?: RequestSession | null;
  /** Minimum spacing between requests to this host (from the source's rateLimit). */
  intervalMs?: number;
  referer?: string;
}

export interface BinaryResult {
  url: string;
  status: number;
  contentType: string;
  body: Uint8Array;
}

const TEXT_TYPES = /^(text\/|application\/(json|ld\+json|xhtml\+xml|xml|rss\+xml|atom\+xml|javascript))/i;

function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

export function decode(buf: Uint8Array, contentType: string | undefined): string {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType ?? '')?.[1];
  if (!charset) charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(latin1(buf.subarray(0, 4096)))?.[1];
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) charset = 'utf-8';
  try {
    return new TextDecoder((charset ?? 'utf-8').toLowerCase(), { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

/** Response headers worth keeping with a cached page (pagination counters, links). */
function pickHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (/^(x-wp-total(pages)?|link|x-total(-count)?|x-pagination-.*)$/i.test(k)) out[k.toLowerCase()] = v;
  return out;
}

export class Fetcher {
  readonly limiter: RateLimiter;
  private robots = new Map<string, { rules: RobotsRules | null; at: number }>();
  private robotsPending = new Map<string, Promise<{ rules: RobotsRules | null; at: number }>>();
  private slots = new HostSlots();
  /** First retry delay; doubles on each further retry (plus jitter), capped at 15 s. */
  retryBaseMs = 1000;

  constructor(
    private readonly db: Database,
    private readonly blobs: BlobStore,
    private readonly transport: Transport,
    private readonly settings: () => NetworkSettings
  ) {
    this.limiter = new RateLimiter(settings().defaultIntervalMs);
  }

  /** The current URL policy (private-host allowlist), for the browser's request checks. */
  policy(): UrlPolicy {
    return { allowedPrivateHosts: this.settings().allowedPrivateHosts };
  }

  private cacheKey(url: string, init: RequestOptions): string {
    const s = init.session;
    const part = s && (s.jar.size || s.browser) ? ` session:${s.key}` : '';
    return sha1Hex(`${init.method ?? 'GET'} ${url} ${init.body ?? ''}${part}`);
  }

  private async checkRobots(u: URL, signal?: AbortSignal): Promise<void> {
    if (!this.settings().respectRobots) return;
    const origin = u.origin;
    let entry = this.robots.get(origin);
    if (!entry || Date.now() - entry.at > 6 * 3600 * 1000) {
      // requests that start together share one robots.txt fetch, counted against the host's limit
      let pending = this.robotsPending.get(origin);
      if (!pending) {
        pending = (async () => {
          let rules: RobotsRules | null = null;
          try {
            const res = await this.slots.run(u.host, this.settings().maxConcurrentPerHost ?? 2, () => this.raw(new URL('/robots.txt', origin), { method: 'GET', signal }));
            if (res.status >= 200 && res.status < 300) rules = parseRobots(decode(res.body, res.headers['content-type']).slice(0, 500_000), 'folio');
            else if (res.status === 401 || res.status === 403) rules = { allow: [], disallow: [] }; // RFC 9309: unrestricted
          } catch {
            rules = null; // unreachable robots.txt: no rules
          }
          const fresh = { rules, at: Date.now() };
          this.robots.set(origin, fresh);
          if (rules?.crawlDelay) this.limiter.setInterval(u.host, rules.crawlDelay * 1000);
          return fresh;
        })().finally(() => this.robotsPending.delete(origin));
        this.robotsPending.set(origin, pending);
      }
      entry = await pending;
    }
    if (entry.rules && !isAllowedByRobots(entry.rules, u.pathname + u.search)) {
      throw new FetchError('ROBOTS_DISALLOWED', `${u.host}'s robots.txt asks automated clients not to fetch ${u.pathname}. You can turn robots.txt checks off in Settings > Network for sites you have permission to use.`, u.toString());
    }
  }

  private raw(u: URL, init: RequestOptions): Promise<TransportResponse> {
    const s = this.settings();
    const session = init.session;
    const headers: Record<string, string> = {
      'User-Agent': session?.userAgent || s.userAgent,
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en;q=0.9,*;q=0.5',
      ...(init.referer ? { Referer: init.referer } : {}),
      ...(init.headers ?? {}),
    };
    if (session) {
      const jarCookies = session.jar.header(u.toString());
      const own = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
      if (jarCookies) {
        if (own) headers[own] = `${headers[own]}; ${jarCookies}`;
        else headers.Cookie = jarCookies;
      }
    }
    const req: TransportRequest = { url: u.toString(), method: init.method ?? 'GET', headers, body: init.body, timeoutMs: s.timeoutMs, maxBytes: s.maxBytes, signal: init.signal };
    if (session?.browser) return session.browser.fetch({ ...req, jar: session.jar });
    return this.transport.request(req);
  }

  /** Validate, rate-limit, follow redirects (re-validating each hop). */
  private async exchange(url: string, init: RequestOptions, extraHeaders: Record<string, string> = {}): Promise<TransportResponse> {
    const policy = this.settings();
    let u = this.validate(url, policy);
    let method = init.method ?? 'GET';
    let body = init.body;
    for (let hop = 0; hop <= 5; hop++) {
      await this.checkRobots(u, init.signal);
      const res = await this.send(u, { ...init, method, body, headers: { ...(init.headers ?? {}), ...extraHeaders } });
      if (init.session && !init.session.browser && init.session.jar.store(u.toString(), res.setCookies)) init.session.onChange?.();
      if (init.session?.browser) {
        // the browser followed redirects itself and checked every request against the URL policy
        init.session.onChange?.();
        return { ...res, url: this.validate(res.url || u.toString(), policy).toString() };
      }
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        u = this.validate(new URL(res.headers.location, u).toString(), policy);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        const retry = Number(res.headers['retry-after']);
        this.limiter.backoff(u.host, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 300) * 1000 : 30000);
      }
      return { ...res, url: res.url || u.toString() };
    }
    throw new FetchError('TOO_MANY_REDIRECTS', 'Too many redirects.', url);
  }

  /**
   * One request: rate-limited, at most `maxConcurrentPerHost` in flight per host, and retried
   * with exponential backoff when it failed temporarily. Only idempotent (GET) requests are
   * retried, and a "verify you are human" page is never retried.
   */
  private async send(u: URL, init: RequestOptions): Promise<TransportResponse> {
    const s = this.settings();
    const method = init.method ?? 'GET';
    const retries = method === 'GET' ? Math.max(0, s.retries ?? 2) : 0;
    for (let attempt = 0; ; attempt++) {
      await this.limiter.acquire(u.host, init.intervalMs ?? s.defaultIntervalMs, init.signal);
      let res: TransportResponse;
      try {
        res = await this.slots.run(u.host, s.maxConcurrentPerHost ?? 2, () => this.raw(u, init));
      } catch (e) {
        if (attempt < retries && e instanceof FetchError && (e.code === 'NETWORK' || e.code === 'TIMEOUT') && !init.signal?.aborted) {
          await sleep(this.retryDelay(attempt), init.signal);
          continue;
        }
        throw e;
      }
      if (attempt < retries && RETRY_STATUS.has(res.status) && !this.challenge(res, u.host)) {
        const after = Number(res.headers['retry-after']);
        await sleep(Number.isFinite(after) && after > 0 && after <= 30 ? after * 1000 : this.retryDelay(attempt), init.signal);
        continue;
      }
      return res;
    }
  }

  private retryDelay(attempt: number): number {
    return Math.min(15_000, this.retryBaseMs * 2 ** attempt) + Math.floor(Math.random() * Math.min(250, this.retryBaseMs));
  }

  private validate(url: string, policy: UrlPolicy): URL {
    try {
      return validateUrl(url, policy);
    } catch (e) {
      if (e instanceof UrlPolicyError) throw new FetchError(e.code, e.message, url);
      throw e;
    }
  }

  /** A "verify you are human" page (Cloudflare, DDoS-Guard, CAPTCHA) instead of the content. */
  private challenge(res: TransportResponse, host: string): FetchError | null {
    const mitigated = (res.headers['cf-mitigated'] ?? '').toLowerCase() === 'challenge';
    if (!mitigated && ![403, 429, 503, 200].includes(res.status)) return null;
    const head = mitigated ? '' : decode(res.body.subarray(0, 30000), res.headers['content-type']);
    const title = /<title[^>]*>([^<]*)/i.exec(head)?.[1]?.toLowerCase() ?? '';
    const byTitle = /just a moment|attention required|checking your browser|verify you are human|ddos-guard|are you a robot/.test(title);
    const byMarkup = /cf-chl-|challenge-platform|cf_chl_opt|g-recaptcha|h-captcha|hcaptcha\.com|challenges\.cloudflare\.com\/turnstile|ddos-guard/.test(head);
    // an ordinary page (200) is only a challenge when both the title and the markup say so
    const looks = mitigated || (res.status === 200 ? byTitle && byMarkup : byTitle || byMarkup);
    if (!looks) return null;
    return new FetchError(
      'CHALLENGE',
      `${host} is showing a "verify you are human" check instead of the page. Folio does not solve these automatically: open the source's "Sign-in & access" section, pass the check yourself in the browser window (or paste your browser's cookies), and Folio will reuse that session.`,
      res.url,
      res.status
    );
  }

  private statusError(status: number, url: string, host: string): FetchError {
    if (status === 401 || status === 403) {
      return new FetchError('ACCESS_DENIED', `${host} refused access (HTTP ${status}). The page may need you to sign in: use the source's "Sign-in & access" section. Folio only uses access your own account has.`, url, status);
    }
    if (status === 429) return new FetchError('RATE_LIMITED', `${host} asked Folio to slow down (HTTP 429). Requests to it are paused for a while; if this keeps happening, give the source a slower rate limit.`, url, status);
    if (status === 404) return new FetchError('HTTP_ERROR', `Page not found on ${host} (HTTP 404). If this happens for every novel, the site has probably changed its URLs and the source needs updating.`, url, status);
    if (status >= 500) return new FetchError('HTTP_ERROR', `${host} had a server error (HTTP ${status}). This is usually temporary; try again later.`, url, status);
    return new FetchError('HTTP_ERROR', `${host} answered HTTP ${status}.`, url, status);
  }

  private async cachedBody(key: string): Promise<Uint8Array | undefined> {
    const b = await this.blobs.get('http', key);
    return b ? gunzip(b) : undefined;
  }

  /** Fetch a text document (HTML/JSON). Uses and refreshes the HTTP cache for GET requests. */
  async fetchText(url: string, init: RequestOptions = {}): Promise<FetchResult> {
    const method = init.method ?? 'GET';
    const key = this.cacheKey(url, init);
    const cacheable = method === 'GET' && !init.noStore;
    let cached = cacheable ? this.db.get<any>('SELECT * FROM http_cache WHERE key = ?', key) : undefined;
    let cachedBody = cached ? await this.cachedBody(key) : undefined;
    if (cached && !cachedBody) cached = undefined; // body evicted: treat as a miss
    const ttl = this.settings().cacheTtlMinutes * 60000;
    const cachedHeaders = (): Record<string, string> => {
      try {
        return { ...(cached?.headers ? JSON.parse(cached.headers) : {}), 'content-type': cached?.content_type ?? '' };
      } catch {
        return { 'content-type': cached?.content_type ?? '' };
      }
    };
    if (cached && cachedBody && !init.fresh && Date.now() - Date.parse(cached.fetched_at) < ttl) {
      return { url: cached.final_url, status: cached.status, headers: cachedHeaders(), text: decode(cachedBody, cached.content_type), fromCache: true };
    }
    const conditional: Record<string, string> = {};
    if (cached?.etag) conditional['If-None-Match'] = cached.etag;
    if (cached?.last_modified) conditional['If-Modified-Since'] = cached.last_modified;
    const res = await this.exchange(url, init, conditional);
    const host = new URL(res.url).host;
    const challenge = this.challenge(res, host);
    if (challenge) throw challenge;
    if (res.status === 304 && cached && cachedBody) {
      this.db.run('UPDATE http_cache SET fetched_at = ? WHERE key = ?', now(), key);
      return { url: cached.final_url, status: 200, headers: cachedHeaders(), text: decode(cachedBody, cached.content_type), fromCache: true };
    }
    if (res.status < 200 || res.status >= 300) throw this.statusError(res.status, res.url, host);
    const ct = res.headers['content-type'] ?? 'text/html';
    if (!TEXT_TYPES.test(ct)) throw new FetchError('UNSUPPORTED_TYPE', `Expected a web page but ${host} sent "${ct}".`, res.url, res.status);
    if (cacheable) {
      await this.blobs.put('http', key, gzip(res.body));
      this.db.run(
        `INSERT INTO http_cache (key, url, status, etag, last_modified, content_type, body, final_url, fetched_at, headers) VALUES (?, ?, ?, ?, ?, ?, x'', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = excluded.status, etag = excluded.etag, last_modified = excluded.last_modified, content_type = excluded.content_type, final_url = excluded.final_url, fetched_at = excluded.fetched_at, headers = excluded.headers`,
        key, url, res.status, res.headers.etag ?? null, res.headers['last-modified'] ?? null, ct, res.url, now(), JSON.stringify(pickHeaders(res.headers))
      );
    }
    cachedBody = undefined;
    return { url: res.url, status: res.status, headers: res.headers, text: decode(res.body, ct), fromCache: false };
  }

  /** Fetch an image (covers, illustrations). */
  async fetchBinary(url: string, init: RequestOptions = {}): Promise<BinaryResult> {
    const res = await this.exchange(url, { ...init, headers: { Accept: 'image/avif,image/webp,image/*,*/*;q=0.5', ...(init.headers ?? {}) } });
    const host = new URL(res.url).host;
    const challenge = (res.headers['content-type'] ?? '').startsWith('text/html') ? this.challenge(res, host) : null;
    if (challenge) throw challenge;
    if (res.status < 200 || res.status >= 300) throw this.statusError(res.status, res.url, host);
    const ct = (res.headers['content-type'] ?? '').split(';')[0].trim();
    if (!/^image\//i.test(ct)) throw new FetchError('UNSUPPORTED_TYPE', `Expected an image but ${host} sent "${ct || 'unknown'}".`, res.url, res.status);
    return { url: res.url, status: res.status, contentType: ct, body: res.body };
  }

  async clearCache(): Promise<number> {
    await this.blobs.clear('http');
    return this.db.run('DELETE FROM http_cache').changes;
  }

  async pruneCache(maxAgeDays = 7): Promise<number> {
    const old = this.db.all<{ key: string }>('SELECT key FROM http_cache WHERE fetched_at < ?', new Date(Date.now() - maxAgeDays * 86400000).toISOString());
    for (const r of old) await this.blobs.delete('http', r.key);
    return this.db.run('DELETE FROM http_cache WHERE fetched_at < ?', new Date(Date.now() - maxAgeDays * 86400000).toISOString()).changes;
  }

  async close(): Promise<void> {
    await this.transport.close?.();
  }
}
