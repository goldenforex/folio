/**
 * The only component that talks to the network.
 *
 * Enforces: URL validation, SSRF protection with connection pinning, robots.txt, per-host rate
 * limits (plus Retry-After backoff), timeouts, response size caps, content-type checks,
 * charset decoding and an HTTP cache with conditional requests (ETag / Last-Modified).
 *
 * It does not, and must not, solve CAPTCHAs, evade anti-bot systems or bypass logins.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { Agent, ProxyAgent, request, type Dispatcher } from 'undici';
import type { FetchInit, FetchResult } from '@folio/plugins';
import { Database, now } from '../db/database';
import { RateLimiter } from './ratelimit';
import { isAllowedByRobots, parseRobots, type RobotsRules } from './robots';
import { isPrivateAddress, validateUrl, UrlPolicyError, type UrlPolicy } from './ssrf';

export type FetchErrorCode =
  | 'INVALID_URL'
  | 'BLOCKED_PRIVATE'
  | 'ROBOTS_DISALLOWED'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'HTTP_ERROR'
  | 'ACCESS_DENIED'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'UNSUPPORTED_TYPE'
  | 'TOO_MANY_REDIRECTS'
  | 'ABORTED';

export class FetchError extends Error {
  constructor(readonly code: FetchErrorCode, message: string, readonly url: string, readonly status?: number) {
    super(message);
    this.name = 'FetchError';
  }
  toJSON() {
    return { name: this.name, code: this.code, message: this.message, url: this.url, status: this.status };
  }
}

export interface NetworkSettings extends UrlPolicy {
  respectRobots: boolean;
  timeoutMs: number;
  defaultIntervalMs: number;
  cacheTtlMinutes: number;
  maxBytes: number;
  userAgent: string;
}

export interface RequestOptions extends FetchInit {
  signal?: AbortSignal;
  /** Minimum spacing between requests to this host (from the source's rateLimit). */
  intervalMs?: number;
  referer?: string;
}

export interface BinaryResult {
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
}

const TEXT_TYPES = /^(text\/|application\/(json|ld\+json|xhtml\+xml|xml|rss\+xml|atom\+xml|javascript))/i;

function decode(buf: Buffer, contentType: string | undefined): string {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType ?? '')?.[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) charset = 'utf-8';
  try {
    return new TextDecoder((charset ?? 'utf-8').toLowerCase(), { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export class Fetcher {
  readonly limiter: RateLimiter;
  private robots = new Map<string, { rules: RobotsRules | null; at: number }>();
  private direct: Dispatcher;
  private proxy: Dispatcher | null;
  private noProxy: string[];

  constructor(private readonly db: Database, private readonly settings: () => NetworkSettings) {
    this.limiter = new RateLimiter(settings().defaultIntervalMs);
    this.direct = new Agent({
      connect: { timeout: 15000, lookup: this.safeLookup },
      headersTimeout: 30000,
      bodyTimeout: 30000,
      connections: 8,
    });
    // Honour an outbound proxy when the environment requires one (corporate networks).
    const proxy = process.env.FOLIO_HTTPS_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy;
    this.proxy = proxy ? new ProxyAgent({ uri: proxy, connect: { timeout: 15000 } }) : null;
    this.noProxy = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  private isAllowlistedHost(host: string): boolean {
    return this.settings().allowedPrivateHosts.some((e) => e.trim().toLowerCase().split(':')[0] === host.toLowerCase());
  }

  /** Allowlisted local hosts and NO_PROXY hosts are reached directly, everything else via the proxy (if any). */
  private dispatcherFor(u: URL): Dispatcher {
    if (!this.proxy) return this.direct;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (this.isAllowlistedHost(host)) return this.direct;
    if (this.noProxy.some((n) => n === '*' || host === n.replace(/^\./, '') || host.endsWith(n.startsWith('.') ? n : '.' + n))) return this.direct;
    return this.proxy;
  }

  /** DNS lookup that refuses private addresses unless the host is explicitly allowlisted. */
  private safeLookup = (hostname: string, options: any, cb: (...args: any[]) => void): void => {
    dnsLookup(hostname, { all: true, family: options?.family ?? 0 }, (err, addresses: LookupAddress[]) => {
      if (err) return cb(err);
      const allow = this.isAllowlistedHost(hostname);
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad && !allow) return cb(Object.assign(new Error(`${hostname} resolves to a private address (${bad.address}); request blocked.`), { code: 'EBLOCKEDPRIVATE' }));
      if (options?.all) return cb(null, addresses);
      cb(null, addresses[0].address, addresses[0].family);
    });
  };

  /** With an HTTP proxy the connection is made by the proxy, so check resolution up front. */
  private async preResolve(u: URL): Promise<void> {
    if (this.dispatcherFor(u) === this.direct) return; // the direct agent checks at connect time
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (this.isAllowlistedHost(host)) return;
    const addrs = await new Promise<LookupAddress[] | null>((resolve) => dnsLookup(host, { all: true }, (err, a) => resolve(err ? null : a)));
    // If local DNS cannot resolve the name the proxy will, and proxies only reach public hosts.
    const bad = addrs?.find((a) => isPrivateAddress(a.address));
    if (bad) throw new FetchError('BLOCKED_PRIVATE', `${host} resolves to a private address (${bad.address}); request blocked.`, u.toString());
  }

  private cacheKey(url: string, init: RequestOptions): string {
    return createHash('sha1').update(`${init.method ?? 'GET'} ${url} ${init.body ?? ''}`).digest('hex');
  }

  private async checkRobots(u: URL, signal?: AbortSignal): Promise<void> {
    const s = this.settings();
    if (!s.respectRobots) return;
    const origin = u.origin;
    let entry = this.robots.get(origin);
    if (!entry || Date.now() - entry.at > 6 * 3600 * 1000) {
      let rules: RobotsRules | null = null;
      try {
        const res = await this.raw(new URL('/robots.txt', origin), { method: 'GET', signal }, 0);
        if (res.status >= 200 && res.status < 300) rules = parseRobots(decode(res.body, res.headers['content-type']).slice(0, 500_000), 'folio');
        else if (res.status === 401 || res.status === 403) rules = { allow: [], disallow: [] }; // RFC 9309: treat as unrestricted
      } catch {
        rules = null; // unreachable robots.txt: no rules
      }
      entry = { rules, at: Date.now() };
      this.robots.set(origin, entry);
      if (rules?.crawlDelay) this.limiter.setInterval(u.host, rules.crawlDelay * 1000);
    }
    if (entry.rules && !isAllowedByRobots(entry.rules, u.pathname + u.search)) {
      throw new FetchError('ROBOTS_DISALLOWED', `${u.host}'s robots.txt asks automated clients not to fetch ${u.pathname}. You can turn robots.txt checks off in Settings > Network for sites you have permission to use.`, u.toString());
    }
  }

  /** One HTTP exchange (no redirects, no cache). */
  private async raw(u: URL, init: RequestOptions, depth: number): Promise<{ status: number; headers: Record<string, string>; body: Buffer; url: string }> {
    const s = this.settings();
    if (depth > 5) throw new FetchError('TOO_MANY_REDIRECTS', 'Too many redirects.', u.toString());
    const signals = [AbortSignal.timeout(s.timeoutMs)];
    if (init.signal) signals.push(init.signal);
    const signal = AbortSignal.any(signals);
    const headers: Record<string, string> = {
      'User-Agent': s.userAgent,
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en;q=0.9,*;q=0.5',
      ...(init.referer ? { Referer: init.referer } : {}),
      ...(init.headers ?? {}),
    };
    await this.preResolve(u);
    let res: Dispatcher.ResponseData;
    try {
      res = await request(u, { method: init.method ?? 'GET', headers, body: init.body, dispatcher: this.dispatcherFor(u), signal });
    } catch (e: any) {
      if (init.signal?.aborted) throw new FetchError('ABORTED', 'Request cancelled.', u.toString());
      if (e?.name === 'TimeoutError' || e?.code === 'UND_ERR_HEADERS_TIMEOUT' || e?.code === 'UND_ERR_CONNECT_TIMEOUT' || signal.aborted) {
        throw new FetchError('TIMEOUT', `The request to ${u.host} timed out after ${Math.round(s.timeoutMs / 1000)} s.`, u.toString());
      }
      const cause = e?.cause ?? e;
      if (cause?.code === 'EBLOCKEDPRIVATE') throw new FetchError('BLOCKED_PRIVATE', cause.message, u.toString());
      throw new FetchError('NETWORK', `Could not reach ${u.host}: ${cause?.code ?? cause?.message ?? e}`, u.toString());
    }
    const hdrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) hdrs[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > s.maxBytes) {
          res.body.destroy();
          throw new FetchError('TOO_LARGE', `The response from ${u.host} is larger than ${Math.round(s.maxBytes / 1048576)} MB.`, u.toString());
        }
        chunks.push(chunk as Buffer);
      }
    } catch (e) {
      if (e instanceof FetchError) throw e;
      throw new FetchError(signal.aborted ? 'TIMEOUT' : 'NETWORK', `Reading the response from ${u.host} failed.`, u.toString());
    }
    return { status: res.statusCode, headers: hdrs, body: Buffer.concat(chunks), url: u.toString() };
  }

  /** Validate, rate-limit, follow redirects (re-validating each hop). */
  private async exchange(url: string, init: RequestOptions, extraHeaders: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string>; body: Buffer; url: string }> {
    const policy = this.settings();
    let u = this.validate(url, policy);
    let method = init.method ?? 'GET';
    let body = init.body;
    for (let hop = 0; hop <= 5; hop++) {
      await this.checkRobots(u, init.signal);
      await this.limiter.acquire(u.host, init.intervalMs ?? this.settings().defaultIntervalMs, init.signal);
      const res = await this.raw(u, { ...init, method, body, headers: { ...(init.headers ?? {}), ...extraHeaders } }, hop);
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        const next = new URL(res.headers.location, u);
        u = this.validate(next.toString(), policy);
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
      return res;
    }
    throw new FetchError('TOO_MANY_REDIRECTS', 'Too many redirects.', url);
  }

  private validate(url: string, policy: UrlPolicy): URL {
    try {
      return validateUrl(url, policy);
    } catch (e) {
      if (e instanceof UrlPolicyError) throw new FetchError(e.code, e.message, url);
      throw e;
    }
  }

  private statusError(status: number, url: string, host: string): FetchError {
    if (status === 401 || status === 403) {
      return new FetchError('ACCESS_DENIED', `${host} refused access (HTTP ${status}). The page may require a login or block automated readers; Folio does not bypass access controls.`, url, status);
    }
    if (status === 429) return new FetchError('RATE_LIMITED', `${host} asked Folio to slow down (HTTP 429). Requests to it are paused for a while.`, url, status);
    if (status === 404) return new FetchError('HTTP_ERROR', `Page not found on ${host} (HTTP 404).`, url, status);
    return new FetchError('HTTP_ERROR', `${host} answered HTTP ${status}.`, url, status);
  }

  /** Fetch a text document (HTML/JSON). Uses and refreshes the HTTP cache for GET requests. */
  async fetchText(url: string, init: RequestOptions = {}): Promise<FetchResult> {
    const method = init.method ?? 'GET';
    const key = this.cacheKey(url, init);
    const cacheable = method === 'GET';
    const cached = cacheable ? this.db.get<any>('SELECT * FROM http_cache WHERE key = ?', key) : undefined;
    const ttl = this.settings().cacheTtlMinutes * 60000;
    if (cached && !init.fresh && Date.now() - Date.parse(cached.fetched_at) < ttl) {
      return { url: cached.final_url, status: cached.status, headers: { 'content-type': cached.content_type ?? '' }, text: decode(gunzipSync(cached.body), cached.content_type), fromCache: true };
    }
    const conditional: Record<string, string> = {};
    if (cached?.etag) conditional['If-None-Match'] = cached.etag;
    if (cached?.last_modified) conditional['If-Modified-Since'] = cached.last_modified;
    const res = await this.exchange(url, init, conditional);
    const host = new URL(res.url).host;
    if (res.status === 304 && cached) {
      this.db.run('UPDATE http_cache SET fetched_at = ? WHERE key = ?', now(), key);
      return { url: cached.final_url, status: 200, headers: { 'content-type': cached.content_type ?? '' }, text: decode(gunzipSync(cached.body), cached.content_type), fromCache: true };
    }
    if (res.status < 200 || res.status >= 300) throw this.statusError(res.status, res.url, host);
    const ct = res.headers['content-type'] ?? 'text/html';
    if (!TEXT_TYPES.test(ct)) throw new FetchError('UNSUPPORTED_TYPE', `Expected a web page but ${host} sent "${ct}".`, res.url, res.status);
    if (cacheable) {
      this.db.run(
        `INSERT INTO http_cache (key, url, status, etag, last_modified, content_type, body, final_url, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = excluded.status, etag = excluded.etag, last_modified = excluded.last_modified, content_type = excluded.content_type, body = excluded.body, final_url = excluded.final_url, fetched_at = excluded.fetched_at`,
        key, url, res.status, res.headers.etag ?? null, res.headers['last-modified'] ?? null, ct, gzipSync(res.body), res.url, now()
      );
    }
    return { url: res.url, status: res.status, headers: res.headers, text: decode(res.body, ct), fromCache: false };
  }

  /** Fetch an image (covers, illustrations). */
  async fetchBinary(url: string, init: RequestOptions = {}): Promise<BinaryResult> {
    const res = await this.exchange(url, { ...init, headers: { Accept: 'image/avif,image/webp,image/*,*/*;q=0.5', ...(init.headers ?? {}) } });
    const host = new URL(res.url).host;
    if (res.status < 200 || res.status >= 300) throw this.statusError(res.status, res.url, host);
    const ct = (res.headers['content-type'] ?? '').split(';')[0].trim();
    if (!/^image\//i.test(ct)) throw new FetchError('UNSUPPORTED_TYPE', `Expected an image but ${host} sent "${ct || 'unknown'}".`, res.url, res.status);
    return { url: res.url, status: res.status, contentType: ct, body: res.body };
  }

  clearCache(): number {
    return this.db.run('DELETE FROM http_cache').changes;
  }

  pruneCache(maxAgeDays = 7): number {
    return this.db.run('DELETE FROM http_cache WHERE fetched_at < ?', new Date(Date.now() - maxAgeDays * 86400000).toISOString()).changes;
  }

  async close(): Promise<void> {
    await this.direct.close();
    await this.proxy?.close();
  }
}
