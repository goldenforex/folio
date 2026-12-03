import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createFolio, type Folio } from '@folio/core/node';
import { buildServer } from '../src/app';
import { AuthService, hashPassword, verifyPassword } from '../src/auth';

let folio: Folio;
let app: FastifyInstance;
const LOCAL = { host: '127.0.0.1:4300' };
const PHONE = { host: '192.168.1.20:4300' };
const phone = { remoteAddress: '192.168.1.50' };
const json = { 'content-type': 'application/json' };

beforeAll(async () => {
  folio = createFolio({ dbPath: ':memory:', background: false });
  app = await buildServer(folio, { webDir: null, port: 4300 });
});
afterAll(async () => {
  await app.close();
  await folio.close();
});

const cookieOf = (res: { headers: Record<string, any> }) => String(res.headers['set-cookie'] ?? '').split(';')[0];

describe('password hashing', () => {
  it('verifies scrypt hashes and rejects wrong passwords', () => {
    const h = hashPassword('correct horse');
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(verifyPassword('correct horse', h)).toBe(true);
    expect(verifyPassword('wrong horse', h)).toBe(false);
  });
});

describe('without a password', () => {
  it('works on this computer only', async () => {
    expect((await app.inject({ url: '/api/library', headers: LOCAL })).statusCode).toBe(200);
    const status = (await app.inject({ url: '/api/auth/status', headers: LOCAL })).json();
    expect(status).toMatchObject({ configured: false, authenticated: true, setupAllowed: true });
    expect((await app.inject({ url: '/api/library', headers: PHONE, ...phone })).statusCode).toBe(421);
    // a request through a reverse proxy is not "this computer"
    expect((await app.inject({ url: '/api/library', headers: { ...LOCAL, 'x-forwarded-for': '203.0.113.9' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { ...LOCAL, ...json, 'x-forwarded-for': '203.0.113.9' }, payload: { password: 'hunter2hunter2' } })).statusCode).toBe(403);
  });
});

describe('with a password', () => {
  let cookie = '';

  it('sets the first password locally and signs in', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { ...LOCAL, ...json }, payload: { password: 'short' } })).statusCode).toBe(400);
    const res = await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { ...LOCAL, ...json }, payload: { password: 'lantern-keeper-42' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toMatch(/folio_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000/);
    cookie = cookieOf(res);
    expect((await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { ...LOCAL, ...json }, payload: { password: 'another-one-99' } })).statusCode).toBe(409);
  });

  it('requires signing in on every device, including this computer', async () => {
    expect((await app.inject({ url: '/api/library', headers: LOCAL })).json().error.code).toBe('AUTH_REQUIRED');
    expect((await app.inject({ url: '/api/library', headers: PHONE, ...phone })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/library', headers: { ...PHONE, cookie }, ...phone })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/health', headers: PHONE, ...phone })).statusCode).toBe(200);
    const st = (await app.inject({ url: '/api/auth/status', headers: { ...PHONE, cookie }, ...phone })).json();
    expect(st).toMatchObject({ configured: true, authenticated: true, setupAllowed: false });
  });

  it('logs in from a phone, throttles guessing, and logs out', async () => {
    const wrong = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...PHONE, ...json }, payload: { password: 'nope-nope-nope' }, ...phone });
    expect(wrong.json().error.code).toBe('WRONG_PASSWORD');
    const ok = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...PHONE, ...json }, payload: { password: 'lantern-keeper-42' }, ...phone });
    expect(ok.statusCode).toBe(200);
    const phoneCookie = cookieOf(ok);
    expect((await app.inject({ url: '/api/home', headers: { ...PHONE, cookie: phoneCookie }, ...phone })).statusCode).toBe(200);
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...PHONE, ...json }, payload: { password: 'guess' + i }, remoteAddress: '10.9.9.9' });
    const blocked = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...PHONE, ...json }, payload: { password: 'lantern-keeper-42' }, remoteAddress: '10.9.9.9' });
    expect(blocked.json().error.code).toBe('TOO_MANY_ATTEMPTS');
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...PHONE, cookie: phoneCookie, ...json }, payload: {}, ...phone });
    expect((await app.inject({ url: '/api/home', headers: { ...PHONE, cookie: phoneCookie }, ...phone })).statusCode).toBe(401);
  });

  it('blocks cross-site writes even with a valid session', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/categories', headers: { ...PHONE, ...json, cookie, origin: 'https://evil.example' }, payload: { name: 'x' }, ...phone });
    expect(r.statusCode).toBe(403);
    const same = await app.inject({ method: 'POST', url: '/api/categories', headers: { ...PHONE, ...json, cookie, origin: 'http://192.168.1.20:4300' }, payload: { name: 'Phone shelf' }, ...phone });
    expect(same.statusCode).toBe(200);
  });

  it('changes the password and signs out other devices', async () => {
    const other = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...LOCAL, ...json }, payload: { password: 'lantern-keeper-42' } }));
    const bad = await app.inject({ method: 'POST', url: '/api/auth/password', headers: { ...LOCAL, ...json, cookie }, payload: { current: 'wrong', password: 'new-password-123' } });
    expect(bad.statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/api/auth/password', headers: { ...LOCAL, ...json, cookie }, payload: { current: 'lantern-keeper-42', password: 'new-password-123' } });
    expect(ok.json()).toMatchObject({ ok: true });
    expect((await app.inject({ url: '/api/library', headers: { ...LOCAL, cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/library', headers: { ...LOCAL, cookie: other } })).statusCode).toBe(401);
    expect(new AuthService(folio.db).checkPassword('new-password-123')).toBe(true);
  });

  it('applies FOLIO_PASSWORD only when it differs from the stored one', () => {
    const a = new AuthService(folio.db);
    expect(a.ensurePassword('new-password-123')).toBe(false);
    expect(a.ensurePassword('docker-password-1')).toBe(true);
    expect(a.checkPassword('docker-password-1')).toBe(true);
  });
});
