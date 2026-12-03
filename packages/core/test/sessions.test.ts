import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CookieJar, importCookies, parseSetCookie } from '../src/node';
import { setup, sourceText, type Env } from './helpers';

describe('cookie jar', () => {
  it('scopes cookies by domain, path, secure flag and expiry', () => {
    const jar = new CookieJar();
    jar.store('https://www.example.com/novels/a', ['sid=1; Path=/; HttpOnly', 'pref=dark; Domain=example.com; Path=/novels', 'tmp=x; Max-Age=0', 'sec=y; Secure']);
    expect(jar.header('https://www.example.com/novels/b').split('; ').sort()).toEqual(['pref=dark', 'sec=y', 'sid=1']);
    expect(jar.header('https://www.example.com/novels/b').split('; ').pop()).toBe('sid=1'); // longer paths first
    expect(jar.header('https://cdn.example.com/novels/b')).toBe('pref=dark'); // only the Domain cookie reaches subdomains
    expect(jar.header('http://www.example.com/other')).toBe('sid=1'); // secure cookie not sent over http
    expect(jar.header('https://example.org/')).toBe('');
    // a site cannot set cookies for another site or a bare TLD
    expect(parseSetCookie('a=1; Domain=evil.com', 'https://example.com/')).toBeNull();
    expect(parseSetCookie('a=1; Domain=com', 'https://example.com/')).toBeNull();
    // deleting with an expired cookie
    jar.store('https://www.example.com/', ['sid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
    expect(jar.header('https://www.example.com/')).not.toContain('sid=');
  });

  it('imports cookie headers, cookies.txt and JSON exports', () => {
    expect(importCookies('Cookie: a=1; b=two', 'example.com').map((c) => [c.name, c.value, c.domain])).toEqual([['a', '1', 'example.com'], ['b', 'two', 'example.com']]);
    const txt = '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t2000000000\tcf_clearance\tabc\n#HttpOnly_www.example.com\tFALSE\t/\tFALSE\t0\tsid\tq=1';
    const n = importCookies(txt, 'x');
    expect(n).toHaveLength(2);
    expect(n[0]).toMatchObject({ name: 'cf_clearance', domain: 'example.com', includeSubdomains: true, secure: true, expires: 2000000000000 });
    expect(n[1]).toMatchObject({ name: 'sid', value: 'q=1', httpOnly: true, includeSubdomains: false, expires: null });
    const j = importCookies(JSON.stringify([{ name: 'a', value: 'b', domain: '.example.com', path: '/', expirationDate: 2000000000.5, hostOnly: false }]), 'x');
    expect(j[0]).toMatchObject({ domain: 'example.com', includeSubdomains: true, expires: 2000000000500 });
  });
});

describe('signing in to a source', () => {
  let env: Env;
  const id = 'folio.testsite.members';
  const novel = () => `${env.site.origin}/members/novel/the-lantern-keeper/`;

  beforeAll(async () => {
    env = await setup();
    await env.folio.sources.install(sourceText('testsite-members.json', env.site.origin).replace(/(requests"?:\s*)\d+/, '$1200'), 'bundled');
  });
  afterAll(() => env.close());

  it('asks the user to sign in when a page needs it', async () => {
    await expect(env.folio.sources.novel(id, novel())).rejects.toMatchObject({ code: 'ACCESS_DENIED', message: expect.stringContaining('Sign-in & access') });
    const s = await env.folio.sources.session(id);
    expect(s).toMatchObject({ login: 'form', cookies: 0, remembered: false });
  });

  it('rejects a wrong password and signs in with the right one', async () => {
    await expect(env.folio.sources.login(id, 'reader', 'wrong-horse', false)).rejects.toMatchObject({ code: 'LOGIN_FAILED' });
    const info = await env.folio.sources.login(id, 'reader', 'correct-horse', false);
    expect(info).toMatchObject({ method: 'login', username: 'reader', remembered: false });
    expect(info.domains).toEqual(['127.0.0.1']);
    const r = await env.folio.sources.novel(id, novel());
    expect(r.data.title).toBe('The Lantern Keeper');
  });

  it('signs in again by itself when the session expires, if the user chose to remember the password', async () => {
    await fetch(`${env.site.origin}/admin/expire-sessions`, { method: 'POST' });
    await expect(env.folio.sources.novel(id, novel(), { fresh: true })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await env.folio.sources.login(id, 'reader', 'correct-horse', true);
    await fetch(`${env.site.origin}/admin/expire-sessions`, { method: 'POST' });
    const r = await env.folio.sources.chapters(id, novel(), { fresh: true });
    expect(r.data.length).toBeGreaterThan(10);
    expect((await env.folio.sources.session(id)).remembered).toBe(true);
  });

  it('signs out, forgetting cookies and the stored password', async () => {
    env.folio.sources.signOut(id);
    expect(await env.folio.sources.session(id)).toMatchObject({ cookies: 0, remembered: false, username: null });
    await expect(env.folio.sources.novel(id, novel(), { fresh: true })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('keeps sessions and stored passwords out of backups', async () => {
    await env.folio.sources.login(id, 'reader', 'correct-horse', true);
    const backup = JSON.stringify(env.folio.backup.create());
    expect(backup).not.toContain('wordpress_logged_in_5f3a'); // the session cookie
    expect(backup).not.toMatch(/"(password|cookies|remembered)"/);
    env.folio.sources.signOut(id);
  });
});

describe('"verify you are human" checks', () => {
  let env: Env;
  const id = 'folio.testsite.guarded';
  const novel = () => `${env.site.origin}/guarded/novel/the-lantern-keeper/`;
  /** What a person does: press the button on the check page, then copy the cookie from the browser. */
  const passCheck = async () => {
    const res = await fetch(`${env.site.origin}/guarded/__pass`, { redirect: 'manual' });
    return String(res.headers.get('set-cookie')).split(';')[0];
  };

  beforeAll(async () => {
    env = await setup();
    await env.folio.sources.install(sourceText('testsite-guarded.json', env.site.origin).replace(/(requests"?:\s*)\d+/, '$1200'), 'bundled');
  });
  afterAll(() => env.close());

  it('reports the check instead of trying to get past it', async () => {
    const e = await env.folio.sources.novel(id, novel()).catch((x) => x);
    expect(e.code).toBe('CHALLENGE');
    expect(e.message).toMatch(/does not solve these automatically/);
  });

  it('reuses the session after the user passed the check and pasted the cookie', async () => {
    const info = env.folio.sources.importCookies(id, await passCheck(), 'Mozilla/5.0 (Test) Chrome/130');
    expect(info).toMatchObject({ method: 'pasted', cookies: 1, userAgent: 'Mozilla/5.0 (Test) Chrome/130' });
    const r = await env.folio.sources.novel(id, novel(), { fresh: true });
    expect(r.data.title).toBe('The Lantern Keeper');
  });

  it('loads pages through a real browser in browser mode', async () => {
    const avail = await env.folio.sources.browserAvailability();
    if (!avail.headless) return; // no Chrome/Edge/Chromium on this machine
    env.folio.sources.signOut(id);
    env.folio.sources.setBrowserMode(id, 'headless');
    expect((await env.folio.sources.session(id)).effectiveBrowserMode).toBe('headless');
    await expect(env.folio.sources.novel(id, novel(), { fresh: true })).rejects.toMatchObject({ code: 'CHALLENGE' });
    env.folio.sources.importCookies(id, await passCheck());
    const r = await env.folio.sources.chapters(id, novel(), { fresh: true });
    expect(r.data.length).toBeGreaterThan(10);
    const ch = await env.folio.sources.chapter(id, r.data[1].url, undefined, { fresh: true });
    expect(ch.data.paragraphs).toBeGreaterThan(3);
  }, 60_000);

  it('the browser cannot be redirected to a private address', async () => {
    const avail = await env.folio.sources.browserAvailability();
    if (!avail.headless) return;
    // allowed: 127.0.0.1:<port>. "localhost" is the same machine but not allowed.
    const port = new URL(env.site.origin).port;
    const before = env.site.state.hits['/classic/novels/'] ?? 0;
    const e = await env.folio.sources.novel(id, `${env.site.origin}/guarded/../redirect?to=${encodeURIComponent(`http://localhost:${port}/classic/novels/`)}`, { fresh: true }).catch((x) => x);
    expect(e.code).toBe('BLOCKED_PRIVATE');
    expect(env.site.state.hits['/classic/novels/'] ?? 0).toBe(before); // the browser never reached it
  }, 60_000);

  it('the browser obeys the private-network rules', async () => {
    const avail = await env.folio.sources.browserAvailability();
    if (!avail.headless) return;
    env.folio.settings.update({ network: { allowedPrivateHosts: [] } });
    const e = await env.folio.sources.novel(id, novel(), { fresh: true }).catch((x) => x);
    expect(e.code).toBe('BLOCKED_PRIVATE');
  }, 60_000);
});
