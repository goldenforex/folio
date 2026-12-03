/**
 * A small RFC 6265 cookie jar, one per source.
 *
 * Holds the cookies of the user's own sessions with a site: set by the site during a login,
 * captured from a browser window where the user signed in or passed a "verify you are human"
 * check, or pasted from the user's browser. Cookies are only sent to the hosts that set them.
 */

export interface Cookie {
  name: string;
  value: string;
  /** Lower-case domain without a leading dot. */
  domain: string;
  /** true: also sent to subdomains (Domain attribute present). */
  includeSubdomains: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Expiry in ms since the epoch; null for a session cookie. */
  expires: number | null;
}

const MAX_COOKIES = 300;

function defaultPath(u: URL): string {
  const p = u.pathname;
  if (!p.startsWith('/') || p.lastIndexOf('/') === 0) return '/';
  return p.slice(0, p.lastIndexOf('/'));
}

function domainMatches(host: string, c: Cookie): boolean {
  return host === c.domain || (c.includeSubdomains && host.endsWith('.' + c.domain));
}

function pathMatches(path: string, cookiePath: string): boolean {
  if (path === cookiePath) return true;
  if (!path.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || path[cookiePath.length] === '/';
}

/** Parse one Set-Cookie header received from `url`. Returns null when it must be ignored. */
export function parseSetCookie(header: string, url: string, nowMs = Date.now()): Cookie | null {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const [pair, ...attrs] = header.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
  if (!name || /[\s;,]/.test(name)) return null;
  const c: Cookie = { name, value, domain: host, includeSubdomains: false, path: defaultPath(u), secure: false, httpOnly: false, expires: null };
  let maxAge: number | null = null;
  for (const a of attrs) {
    const i = a.indexOf('=');
    const k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
    const v = i < 0 ? '' : a.slice(i + 1).trim();
    if (k === 'domain' && v) {
      const d = v.replace(/^\./, '').toLowerCase();
      // a site may only set cookies for itself or a parent domain (never a bare TLD)
      if (host !== d && !host.endsWith('.' + d)) return null;
      if (!d.includes('.') && d !== 'localhost') return null;
      c.domain = d;
      c.includeSubdomains = true;
    } else if (k === 'path' && v.startsWith('/')) c.path = v;
    else if (k === 'secure') c.secure = true;
    else if (k === 'httponly') c.httpOnly = true;
    else if (k === 'max-age' && /^-?\d+$/.test(v)) maxAge = Number(v);
    else if (k === 'expires') {
      const t = Date.parse(v);
      if (Number.isFinite(t)) c.expires = t;
    }
  }
  if (maxAge !== null) c.expires = nowMs + maxAge * 1000;
  if (c.secure && u.protocol !== 'https:' && host !== 'localhost' && host !== '127.0.0.1') return null;
  return c;
}

export class CookieJar {
  private cookies: Cookie[];

  constructor(cookies: Cookie[] = []) {
    this.cookies = cookies.filter((c) => c && c.name && c.domain);
  }

  get size(): number {
    this.purge();
    return this.cookies.length;
  }

  all(): Cookie[] {
    this.purge();
    return this.cookies.map((c) => ({ ...c }));
  }

  private purge(nowMs = Date.now()): void {
    this.cookies = this.cookies.filter((c) => c.expires === null || c.expires > nowMs);
  }

  /** Add or replace a cookie (an expired one deletes it). Returns true if the jar changed. */
  set(c: Cookie): boolean {
    const i = this.cookies.findIndex((x) => x.name === c.name && x.domain === c.domain && x.path === c.path);
    const expired = c.expires !== null && c.expires <= Date.now();
    if (i >= 0) {
      const old = this.cookies[i];
      if (expired) this.cookies.splice(i, 1);
      else this.cookies[i] = c;
      return expired || old.value !== c.value || old.expires !== c.expires;
    }
    if (expired) return false;
    this.cookies.push(c);
    if (this.cookies.length > MAX_COOKIES) this.cookies.splice(0, this.cookies.length - MAX_COOKIES);
    return true;
  }

  /** Store the Set-Cookie headers of a response. Returns true if anything changed. */
  store(url: string, setCookies: string[] | undefined): boolean {
    let changed = false;
    for (const h of setCookies ?? []) {
      const c = parseSetCookie(h, url);
      if (c && this.set(c)) changed = true;
    }
    return changed;
  }

  /** The Cookie header value for a request to `url`, or '' when nothing applies. */
  header(url: string): string {
    this.purge();
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const secure = u.protocol === 'https:';
    return this.cookies
      .filter((c) => domainMatches(host, c) && pathMatches(u.pathname || '/', c.path) && (!c.secure || secure || host === 'localhost' || host === '127.0.0.1'))
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }

  /** Domains with cookies, for display. */
  domains(): string[] {
    this.purge();
    return [...new Set(this.cookies.map((c) => c.domain))].sort();
  }

  /** Earliest expiry of a non-session cookie (ms), for "expires in" hints. */
  earliestExpiry(): number | null {
    this.purge();
    const t = this.cookies.map((c) => c.expires).filter((x): x is number => x !== null);
    return t.length ? Math.min(...t) : null;
  }

  clear(): void {
    this.cookies = [];
  }
}

/**
 * Read cookies the user exported from their browser. Accepts:
 * - a Cookie header / "name=value; name2=value2" (needs `defaultDomain`)
 * - Netscape cookies.txt (from "Get cookies.txt" style extensions, curl, yt-dlp)
 * - JSON arrays from cookie-editor extensions or Playwright/Puppeteer
 */
export function importCookies(text: string, defaultDomain: string): Cookie[] {
  const t = text.trim();
  if (!t) return [];
  const base = defaultDomain.toLowerCase().replace(/^\./, '');
  if (t.startsWith('[') || t.startsWith('{')) {
    let data: any;
    try {
      data = JSON.parse(t);
    } catch {
      throw new Error('The cookies look like JSON but could not be read.');
    }
    const list: any[] = Array.isArray(data) ? data : Array.isArray(data?.cookies) ? data.cookies : [];
    return list
      .filter((c) => c && typeof c.name === 'string' && c.value !== undefined)
      .map((c) => {
        const raw = String(c.domain ?? base).toLowerCase();
        const exp = c.expirationDate ?? c.expires ?? c.expiry;
        return {
          name: c.name,
          value: String(c.value),
          domain: raw.replace(/^\./, ''),
          includeSubdomains: raw.startsWith('.') || c.hostOnly === false,
          path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          expires: typeof exp === 'number' && exp > 0 ? (exp > 1e11 ? exp : exp * 1000) : null,
        };
      });
  }
  const lines = t.split(/\r?\n/);
  const netscape = lines.filter((l) => (l.split('\t').length >= 7 && !l.startsWith('#')) || l.startsWith('#HttpOnly_'));
  if (netscape.length) {
    return netscape.map((l) => {
      const httpOnly = l.startsWith('#HttpOnly_');
      const [domain, sub, path, secure, expires, name, ...value] = (httpOnly ? l.slice(10) : l).split('\t');
      const exp = Number(expires);
      return {
        name,
        value: value.join('\t'),
        domain: domain.toLowerCase().replace(/^\./, ''),
        includeSubdomains: sub.toUpperCase() === 'TRUE' || domain.startsWith('.'),
        path: path || '/',
        secure: secure.toUpperCase() === 'TRUE',
        httpOnly,
        expires: exp > 0 ? exp * 1000 : null,
      };
    }).filter((c) => c.name);
  }
  // "name=value; name2=value2" (optionally starting with "Cookie:")
  return t
    .replace(/^cookie:\s*/i, '')
    .split(/;\s*|\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.includes('='))
    .map((p) => {
      const i = p.indexOf('=');
      return { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim(), domain: base, includeSubdomains: true, path: '/', secure: false, httpOnly: false, expires: null };
    })
    .filter((c) => c.name && !/\s/.test(c.name));
}
