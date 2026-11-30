import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isAllowedByRobots, isPrivateAddress, parseRobots, validateUrl } from '../src/index';
import { setup, type Env } from './helpers';

const policy = { allowedPrivateHosts: [] as string[] };

describe('SSRF protection', () => {
  it('classifies private and public addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::10.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('rejects unsafe URLs', () => {
    const bad = ['file:///etc/passwd', 'ftp://example.com/', 'http://user:pw@example.com/', 'http://localhost:8080/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://2130706433/', 'http://intranet/', 'http://router.local/', 'not a url'];
    for (const u of bad) expect(() => validateUrl(u, policy), u).toThrow();
    expect(validateUrl('https://example.com/novel/1', policy).hostname).toBe('example.com');
  });

  it('allows explicitly allowlisted private hosts only on the listed port', () => {
    const p = { allowedPrivateHosts: ['127.0.0.1:4100'] };
    expect(validateUrl('http://127.0.0.1:4100/x', p).port).toBe('4100');
    expect(() => validateUrl('http://127.0.0.1:22/', p)).toThrow();
  });
});

describe('robots.txt', () => {
  const rules = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok$\nCrawl-delay: 2\n\nUser-agent: folio\nDisallow: /nofolio', 'folio');
  it('uses the most specific group and longest match', () => {
    expect(isAllowedByRobots(rules, '/nofolio/page')).toBe(false);
    expect(isAllowedByRobots(rules, '/private/x')).toBe(true); // folio group replaces *
    const star = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok$\nCrawl-delay: 2', 'folio');
    expect(isAllowedByRobots(star, '/private/x')).toBe(false);
    expect(isAllowedByRobots(star, '/private/ok')).toBe(true);
    expect(star.crawlDelay).toBe(2);
  });
});

describe('Fetcher against the test site', () => {
  let env: Env;
  beforeAll(async () => {
    env = await setup({ install: false });
  });
  afterAll(() => env.close());

  it('blocks private hosts that are not allowlisted', async () => {
    await expect(env.folio.fetcher.fetchText('http://127.0.0.1:1/')).rejects.toMatchObject({ code: 'BLOCKED_PRIVATE' });
    await expect(env.folio.fetcher.fetchText('http://localhost:9/')).rejects.toMatchObject({ code: 'BLOCKED_PRIVATE' });
  });

  it('respects robots.txt and can be told not to', async () => {
    await expect(env.folio.fetcher.fetchText(`${env.site.origin}/private/secret`)).rejects.toMatchObject({ code: 'ROBOTS_DISALLOWED' });
    env.folio.settings.update({ network: { respectRobots: false } });
    const r = await env.folio.fetcher.fetchText(`${env.site.origin}/private/secret`);
    expect(r.text).toContain('Robots are asked not to read this page');
    env.folio.settings.update({ network: { respectRobots: true } });
  });

  it('caches responses and revalidates with conditional requests', async () => {
    const url = `${env.site.origin}/classic/novel/the-lantern-keeper/`;
    const a = await env.folio.fetcher.fetchText(url);
    expect(a.fromCache).toBe(false);
    const b = await env.folio.fetcher.fetchText(url);
    expect(b.fromCache).toBe(true);
    const hits = env.site.state.hits['/classic/novel/the-lantern-keeper/'];
    const c = await env.folio.fetcher.fetchText(url, { fresh: true });
    expect(c.fromCache).toBe(true); // 304 Not Modified -> cached body
    expect(env.site.state.hits['/classic/novel/the-lantern-keeper/']).toBe(hits + 1);
    expect(c.text).toBe(a.text);
  });

  it('reports HTTP errors with codes', async () => {
    await expect(env.folio.fetcher.fetchText(`${env.site.origin}/classic/novel/nope/`)).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 404 });
    await expect(env.folio.fetcher.fetchText(`${env.site.origin}/classic/static/covers/the-lantern-keeper.svg`)).rejects.toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    const img = await env.folio.fetcher.fetchBinary(`${env.site.origin}/classic/static/covers/the-lantern-keeper.svg`);
    expect(img.contentType).toBe('image/svg+xml');
  });

  it('spaces requests to the same host', async () => {
    env.folio.fetcher.limiter.setDefault(0);
    const t = Date.now();
    await Promise.all([1, 2, 3].map(() => env.folio.fetcher.limiter.acquire('h.example', 100)));
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
  });
});
