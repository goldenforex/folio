/**
 * Owner login for the web app.
 *
 * One password protects the whole app. It is stored as a scrypt hash; sessions are random
 * 256-bit tokens kept in an HttpOnly cookie, of which only a SHA-256 hash is stored. Failed
 * logins are throttled per client address.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Database } from '@folio/core';

const SESSION_DAYS = 30;
export const COOKIE = 'folio_session';
export const MIN_PASSWORD = 8;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const N = 16384;
  const key = scryptSync(password, salt, 64, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = scryptSync(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export class AuthService {
  private failures = new Map<string, { count: number; until: number }>();

  constructor(private readonly db: Database) {}

  get configured(): boolean {
    return !!this.db.get('SELECT 1 FROM auth WHERE id = 1');
  }

  setPassword(password: string): void {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw Object.assign(new Error(`The password must be at least ${MIN_PASSWORD} characters.`), { status: 400 });
    if (password.length > 200) throw Object.assign(new Error('The password is too long.'), { status: 400 });
    this.db.run(
      'INSERT INTO auth (id, password_hash, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at',
      hashPassword(password),
      new Date().toISOString()
    );
  }

  /** Apply FOLIO_PASSWORD if it differs from the stored one (sessions are kept when unchanged). */
  ensurePassword(password: string): boolean {
    const row = this.db.get<{ password_hash: string }>('SELECT password_hash FROM auth WHERE id = 1');
    if (row && verifyPassword(password, row.password_hash)) return false;
    this.setPassword(password);
    this.revokeAll();
    return true;
  }

  checkPassword(password: string): boolean {
    const row = this.db.get<{ password_hash: string }>('SELECT password_hash FROM auth WHERE id = 1');
    return !!row && typeof password === 'string' && verifyPassword(password, row.password_hash);
  }

  /** Throttle: after 5 failures from one address, wait 30 s, doubling up to 15 minutes. */
  throttled(ip: string): number {
    const f = this.failures.get(ip);
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  }

  recordFailure(ip: string): void {
    const f = this.failures.get(ip) ?? { count: 0, until: 0 };
    f.count++;
    if (f.count >= 5) f.until = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (f.count - 5));
    this.failures.set(ip, f);
    if (this.failures.size > 10000) this.failures.clear();
  }

  recordSuccess(ip: string): void {
    this.failures.delete(ip);
  }

  createSession(userAgent: string | undefined, ip: string): { token: string; maxAge: number } {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const expires = new Date(now.getTime() + SESSION_DAYS * 86400_000);
    this.db.run('INSERT INTO sessions (token_hash, created_at, last_used_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)', hashToken(token), now.toISOString(), now.toISOString(), expires.toISOString(), userAgent?.slice(0, 200) ?? null, ip);
    this.db.run('DELETE FROM sessions WHERE expires_at < ?', now.toISOString());
    return { token, maxAge: SESSION_DAYS * 86400 };
  }

  /** Valid session? Sliding expiry: use within 30 days keeps it alive. */
  validate(token: string | undefined): boolean {
    if (!token) return false;
    const h = hashToken(token);
    const row = this.db.get<{ expires_at: string; last_used_at: string }>('SELECT expires_at, last_used_at FROM sessions WHERE token_hash = ?', h);
    if (!row) return false;
    const now = Date.now();
    if (Date.parse(row.expires_at) < now) {
      this.db.run('DELETE FROM sessions WHERE token_hash = ?', h);
      return false;
    }
    if (now - Date.parse(row.last_used_at) > 10 * 60_000) {
      this.db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?', new Date(now).toISOString(), new Date(now + SESSION_DAYS * 86400_000).toISOString(), h);
    }
    return true;
  }

  revoke(token: string | undefined): void {
    if (token) this.db.run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token));
  }

  revokeAll(exceptToken?: string): number {
    if (exceptToken) return this.db.run('DELETE FROM sessions WHERE token_hash != ?', hashToken(exceptToken)).changes;
    return this.db.run('DELETE FROM sessions').changes;
  }

  sessions(): Array<{ createdAt: string; lastUsedAt: string; userAgent: string | null; ip: string | null }> {
    return this.db.all<any>('SELECT created_at AS createdAt, last_used_at AS lastUsedAt, user_agent AS userAgent, ip FROM sessions WHERE expires_at > ? ORDER BY last_used_at DESC', new Date().toISOString());
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
