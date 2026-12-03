/**
 * The user's sessions with sites, one per source: a cookie jar, the user agent of the browser
 * the session came from, optionally the user's own credentials for automatic re-sign-in, and
 * the source's browser mode.
 *
 * Kept in its own table so backups never include cookies or passwords.
 */
import { Database, now } from '../db/database';
import { CookieJar, importCookies, type Cookie } from '../net/cookies';
import type { BrowserMode } from '../net/browser';

export interface SessionInfo {
  cookies: number;
  domains: string[];
  /** Earliest expiry of a stored cookie. */
  expiresAt: string | null;
  userAgent: string | null;
  /** How the session was created: "login", "browser" or "pasted". */
  method: string | null;
  username: string | null;
  /** Credentials are stored, so Folio signs in again by itself when the session expires. */
  remembered: boolean;
  /** null = the source's default. */
  browserMode: BrowserMode | null;
  updatedAt: string | null;
}

interface Row {
  source_id: string;
  cookies: string;
  user_agent: string | null;
  method: string | null;
  username: string | null;
  password: string | null;
  browser_mode: string | null;
  updated_at: string;
}

export class SessionService {
  private jars = new Map<string, CookieJar>();

  constructor(private readonly db: Database) {}

  private row(id: string): Row | undefined {
    return this.db.get<Row>('SELECT * FROM source_sessions WHERE source_id = ?', id);
  }

  private ensure(id: string): void {
    this.db.run('INSERT INTO source_sessions (source_id, updated_at) VALUES (?, ?) ON CONFLICT(source_id) DO NOTHING', id, now());
  }

  jar(id: string): CookieJar {
    let j = this.jars.get(id);
    if (!j) {
      let cookies: Cookie[] = [];
      try {
        cookies = JSON.parse(this.row(id)?.cookies ?? '[]');
      } catch {
        cookies = [];
      }
      j = new CookieJar(cookies);
      this.jars.set(id, j);
    }
    return j;
  }

  /** Persist the jar after the site changed it (logins, refreshed session cookies). */
  persist(id: string): void {
    const j = this.jars.get(id);
    if (!j) return;
    this.ensure(id);
    this.db.run('UPDATE source_sessions SET cookies = ? WHERE source_id = ?', JSON.stringify(j.all()), id);
  }

  /** Changes whenever the user signs in, out or replaces cookies; partitions the HTTP cache. */
  epoch(id: string): string {
    const r = this.row(id);
    return r ? `${id}@${r.updated_at}` : id;
  }

  userAgent(id: string): string | null {
    return this.row(id)?.user_agent ?? null;
  }

  info(id: string): SessionInfo {
    const r = this.row(id);
    const j = this.jar(id);
    const exp = j.earliestExpiry();
    return {
      cookies: j.size,
      domains: j.domains(),
      expiresAt: exp ? new Date(exp).toISOString() : null,
      userAgent: r?.user_agent ?? null,
      method: j.size ? r?.method ?? null : null,
      username: r?.username ?? null,
      remembered: !!r?.password,
      browserMode: (r?.browser_mode as BrowserMode | null) ?? null,
      updatedAt: r?.updated_at ?? null,
    };
  }

  /** Replace or merge cookies (from a browser window or pasted by the user). */
  setCookies(id: string, cookies: Cookie[], method: string, userAgent?: string | null, merge = false): void {
    const j = this.jar(id);
    if (!merge) j.clear();
    for (const c of cookies) j.set(c);
    this.ensure(id);
    this.db.run(
      'UPDATE source_sessions SET cookies = ?, method = ?, user_agent = COALESCE(?, user_agent), updated_at = ? WHERE source_id = ?',
      JSON.stringify(j.all()), method, userAgent ?? null, now(), id
    );
  }

  /** Cookies the user pasted: a Cookie header, cookies.txt or a JSON export. */
  importText(id: string, text: string, defaultDomain: string, userAgent?: string | null): number {
    const cookies = importCookies(text, defaultDomain);
    if (!cookies.length) throw Object.assign(new Error('No cookies found. Paste a "name=value; name2=value2" line, a cookies.txt file or a JSON cookie export.'), { status: 400 });
    this.setCookies(id, cookies, 'pasted', userAgent?.trim() || null);
    return cookies.length;
  }

  /** Mark a successful sign-in; store the credentials only when the user asked to. */
  signedIn(id: string, username: string, password: string | null): void {
    this.ensure(id);
    this.db.run('UPDATE source_sessions SET method = ?, username = ?, password = ?, cookies = ?, updated_at = ? WHERE source_id = ?', 'login', username, password, JSON.stringify(this.jar(id).all()), now(), id);
  }

  credentials(id: string): { username: string; password: string } | null {
    const r = this.row(id);
    return r?.username && r.password ? { username: r.username, password: r.password } : null;
  }

  setBrowserMode(id: string, mode: BrowserMode | null): void {
    this.ensure(id);
    this.db.run('UPDATE source_sessions SET browser_mode = ? WHERE source_id = ?', mode, id);
  }

  browserMode(id: string): BrowserMode | null {
    return (this.row(id)?.browser_mode as BrowserMode | null) ?? null;
  }

  /** Sign out: forget cookies, user agent and stored credentials (the browser mode is kept). */
  signOut(id: string): void {
    this.jar(id).clear();
    this.ensure(id);
    this.db.run("UPDATE source_sessions SET cookies = '[]', user_agent = NULL, method = NULL, username = NULL, password = NULL, updated_at = ? WHERE source_id = ?", now(), id);
  }

  remove(id: string): void {
    this.jars.delete(id);
    this.db.run('DELETE FROM source_sessions WHERE source_id = ?', id);
  }
}
