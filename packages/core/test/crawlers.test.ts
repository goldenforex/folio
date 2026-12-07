import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiRouter } from '../src/api/router';
import { detectedSourceId } from '../src/services/sources';
import { setup, sourceText, type Env } from './helpers';

let env: Env;
beforeEach(async () => {
  env = await setup({ install: false });
});
afterEach(() => env.close());

const classic = () => `${env.site.origin}/classic/novel/the-lantern-keeper/`;
const host = () => new URL(env.site.origin).host;

describe('crawler selection when a novel is opened', () => {
  it('recognises the Madara layout, creates a source for the site and reads the novel with it', async () => {
    const r = await env.folio.novels.openUrl(classic());
    expect(r.crawler).toMatchObject({ via: 'fingerprint', crawler: { id: 'madara' }, created: true, sourceId: detectedSourceId(classic()) });
    expect(r.crawler.score).toBeGreaterThanOrEqual(0.6);
    expect(r.crawler.evidence.join(' ')).toMatch(/wp-manga-chapter/);
    expect(r.novel.title).toBe('The Lantern Keeper');
    expect(r.novel.counts.total).toBeGreaterThan(10);
    // the created source is an ordinary, editable source that extends the crawler
    const info = env.folio.sources.info(r.crawler.sourceId)!;
    expect(info).toMatchObject({ origin: 'detected', baseUrl: env.site.origin });
    expect(env.folio.sources.definitionText(info.id)).toContain('"extends": "madara"');
    // chapters read through it
    const first = env.folio.novels.chapters(r.novel.id)[1];
    const ch = await env.folio.content.read(first.id);
    expect(ch.content.paragraphs).toBeGreaterThan(3);
    // the choice is in the source's extraction log
    expect(env.folio.sources.logs(info.id).some((l) => l.code === 'SELECT_FINGERPRINT' && /Madara/.test(l.message ?? ''))).toBe(true);
    // opening another novel on the same site reuses the source
    const again = await env.folio.novels.openUrl(`${env.site.origin}/classic/novel/salt-and-cinder/`).catch(() => null);
    if (again) expect(again.crawler).toMatchObject({ via: 'installed', created: false });
  });

  it('uses an installed source that claims the site before anything else', async () => {
    await env.folio.sources.install(sourceText('testsite-classic.json', env.site.origin).replace(/(requests"?:\s*)\d+/, '$1200'), 'bundled');
    const r = await env.folio.novels.openUrl(classic());
    expect(r.crawler).toMatchObject({ via: 'installed', sourceId: 'folio.testsite.classic', created: false });
  });

  it('uses the crawler a host is mapped to in Settings, without inspecting the page first', async () => {
    env.folio.settings.update({ crawlers: { domains: { [host()]: 'madara' } } });
    const before = env.site.state.hits['/classic/novel/the-lantern-keeper/'] ?? 0;
    const choice = await env.folio.sources.selectCrawler(classic());
    expect(choice).toMatchObject({ via: 'domain', crawler: { id: 'madara' } });
    expect(env.site.state.hits['/classic/novel/the-lantern-keeper/'] ?? 0).toBe(before);
  });

  it('falls back to the universal engine when a mapped crawler cannot read the site, and removes its source again', async () => {
    // a wrong mapping: NovelPub's chapter list lives on /chapters, which this site does not have
    env.folio.settings.update({ crawlers: { domains: { [host()]: 'novelpub' } } });
    const r = await env.folio.novels.openUrl(classic());
    expect(r.crawler).toMatchObject({ via: 'universal', sourceId: 'folio.auto', fallback: { from: expect.stringMatching(/NovelPub/) } });
    expect(r.novel.counts.total).toBeGreaterThan(10);
    expect(env.folio.sources.info(detectedSourceId(classic()))).toBeUndefined();
    expect(env.folio.sources.logs('folio.auto').some((l) => l.code === 'FALLBACK')).toBe(true);
  });

  it('uses the universal engine for a layout no crawler knows, or when recognition is off', async () => {
    const modern = `${env.site.origin}/modern/`; // a Next.js shell: no crawler knows it
    const preview = await env.folio.sources.previewCrawler(modern);
    expect(preview).toMatchObject({ via: 'universal', crawler: null });
    env.folio.settings.update({ crawlers: { autoDetect: false } });
    const choice = await env.folio.sources.selectCrawler(classic());
    expect(choice).toMatchObject({ via: 'universal', sourceId: 'folio.auto' });
    expect(choice.evidence.join(' ')).toMatch(/turned off/);
  });

  it('exposes the crawlers, previews and domain mappings through the API', async () => {
    const api = createApiRouter(env.folio);
    const list = (await api({ method: 'GET', path: '/crawlers' })) as any;
    expect(list.json.crawlers.map((c: any) => c.id)).toEqual(expect.arrayContaining(['madara', 'novelfull', 'wptoc']));
    const detect = (await api({ method: 'POST', path: '/crawlers/detect', body: { url: classic() } })) as any;
    expect(detect.json).toMatchObject({ via: 'fingerprint', crawler: { id: 'madara' } });
    expect(env.folio.sources.info(detectedSourceId(classic()))).toBeUndefined(); // previews install nothing
    const bad = (await api({ method: 'PUT', path: '/crawlers/domains', body: { domains: { 'a.example': 'nope' } } })) as any;
    expect(bad.status).toBe(400);
    const ok = (await api({ method: 'PUT', path: '/crawlers/domains', body: { domains: { 'a.example': 'madara' } } })) as any;
    expect(ok.json.domains).toEqual({ 'a.example': 'madara' });
    const opened = (await api({ method: 'POST', path: '/novels/open', body: { url: classic() } })) as any;
    expect(opened.json.crawler).toMatchObject({ via: 'fingerprint', crawler: { id: 'madara' } });
  });
});

describe('diagnostics when a site changes', () => {
  it('logs STRUCTURE_CHANGED when a source\'s selector misses and the universal engine fills in', async () => {
    const text = sourceText('testsite-classic.json', env.site.origin).replace(/(requests"?:\s*)\d+/, '$1200');
    const def = JSON.parse(text);
    def.id = 'changed.classic';
    def.chapter = { ...(def.chapter ?? {}), content: '.this-class-no-longer-exists' };
    await env.folio.sources.install(JSON.stringify(def));
    const list = await env.folio.sources.chapters('changed.classic', classic());
    const r = await env.folio.sources.chapter('changed.classic', list.data[1].url);
    expect(r.data.paragraphs).toBeGreaterThan(3);
    expect(r.diagnostics?.fallbacks?.[0]).toMatchObject({ field: 'content', rule: expect.stringContaining('.this-class-no-longer-exists') });
    const log = env.folio.sources.logs('changed.classic').find((l) => l.operation === 'chapter')!;
    expect(log).toMatchObject({ ok: true, code: 'STRUCTURE_CHANGED' });
    expect(log.message).toMatch(/may have changed its layout/);
  });
});

describe('fetcher reliability', () => {
  it('retries temporary server errors with backoff, and gives up after the configured number of retries', async () => {
    env.folio.fetcher.retryBaseMs = 20;
    const ok = await env.folio.fetcher.fetchText(`${env.site.origin}/flaky/a?fail=2`, { fresh: true });
    expect(ok.text).toContain('Served after 2 failures');
    env.folio.settings.update({ network: { retries: 1 } });
    await expect(env.folio.fetcher.fetchText(`${env.site.origin}/flaky/b?fail=3`, { fresh: true })).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 503 });
    expect(env.site.state.hits['flaky:b']).toBe(2); // one try + one retry
  });

  it('does not retry client errors or POST requests', async () => {
    env.folio.fetcher.retryBaseMs = 20;
    await expect(env.folio.fetcher.fetchText(`${env.site.origin}/flaky/c?fail=5&status=404`, { fresh: true })).rejects.toMatchObject({ status: 404 });
    expect(env.site.state.hits['flaky:c']).toBe(1);
    await expect(env.folio.fetcher.fetchText(`${env.site.origin}/flaky/d?fail=5`, { method: 'POST', body: 'x=1' })).rejects.toMatchObject({ status: 503 });
    expect(env.site.state.hits['flaky:d']).toBe(1);
  });

  it('keeps at most maxConcurrentPerHost requests in flight to one host', async () => {
    env.folio.settings.update({ network: { maxConcurrentPerHost: 1, requestsPerSecond: 10 } });
    env.folio.fetcher.limiter.setDefault(0);
    let active = 0;
    let peak = 0;
    const transport = (env.folio.fetcher as any).transport;
    const original = transport.request.bind(transport);
    transport.request = async (req: any) => {
      active++;
      peak = Math.max(peak, active);
      try {
        return await original(req);
      } finally {
        active--;
      }
    };
    await Promise.all([1, 2, 3, 4].map((i) => env.folio.fetcher.fetchText(`${env.site.origin}/flaky/p${i}?fail=0`, { fresh: true, intervalMs: 0 })));
    expect(peak).toBe(1);
    transport.request = original;
  });
});
