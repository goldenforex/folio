import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setup, type Env } from '../../core/test/helpers';
import { buildServer } from '../src/app';

let env: Env;
let app: FastifyInstance;
const H = { host: '127.0.0.1:4300' };
const J = { ...H, 'content-type': 'application/json' };

beforeAll(async () => {
  env = await setup();
  app = await buildServer(env.folio, { webDir: null });
});
afterAll(async () => {
  await app.close();
  await env.close();
});

describe('HTTP API', () => {
  it('serves health and lists sources', async () => {
    expect((await app.inject({ url: '/api/health', headers: H })).json()).toMatchObject({ ok: true });
    const list = (await app.inject({ url: '/api/sources', headers: H })).json();
    expect(list.length).toBeGreaterThanOrEqual(4);
  });

  it('rejects foreign Host headers and cross-site writes', async () => {
    expect((await app.inject({ url: '/api/health', headers: { host: 'evil.example' } })).statusCode).toBe(421);
    const r = await app.inject({ method: 'POST', url: '/api/categories', headers: { ...J, origin: 'https://evil.example' }, payload: { name: 'x' } });
    expect(r.statusCode).toBe(403);
    const r2 = await app.inject({ method: 'POST', url: '/api/categories', headers: { ...H, 'content-type': 'text/plain' }, payload: '{"name":"x"}' });
    expect(r2.statusCode).toBe(415);
  });

  it('searches across sources and groups the same work', async () => {
    const r = (await app.inject({ url: '/api/search?q=lantern', headers: H })).json();
    const lantern = r.groups.find((g: any) => g.title === 'The Lantern Keeper');
    expect(lantern.hits.map((h: any) => h.sourceId).sort()).toEqual(['folio.testsite.classic', 'folio.testsite.modern']);
    expect(r.perSource.every((p: any) => !p.error)).toBe(true);
  });

  it('opens a novel, adds it to the library, reads and saves progress', async () => {
    const open = await app.inject({ method: 'POST', url: '/api/novels/open', headers: J, payload: { sourceId: 'folio.testsite.modern', url: `${env.site.origin}/modern/book/star-ferry-night-shift` } });
    expect(open.statusCode).toBe(200);
    const id = open.json().novel.id;
    expect((await app.inject({ method: 'POST', url: `/api/library/${id}`, headers: J, payload: {} })).json().inLibrary).toBe(true);
    const detail = (await app.inject({ url: `/api/novels/${id}`, headers: H })).json();
    expect(detail.chapters).toHaveLength(15);
    expect(detail.continue.chapterId).toBe(detail.chapters[0].id);
    const read = (await app.inject({ url: `/api/chapters/${detail.chapters[0].id}/read`, headers: H })).json();
    expect(read.content.html).toContain('<p>');
    expect(read.next.id).toBe(detail.chapters[1].id);
    const p = await app.inject({ method: 'POST', url: `/api/chapters/${detail.chapters[0].id}/progress`, headers: J, payload: { progress: 1, paragraph: 12 } });
    expect(p.json()).toEqual({ read: true, progress: 1 });
    const home = (await app.inject({ url: '/api/home', headers: H })).json();
    expect(home.continueReading[0].novelId).toBe(id);
  });

  it('returns structured extraction errors with diagnostics', async () => {
    const open = (await app.inject({ method: 'POST', url: '/api/novels/open', headers: J, payload: { sourceId: 'folio.testsite.classic', url: `${env.site.origin}/classic/novel/the-lantern-keeper/` } })).json();
    const locked = open.novel.id;
    const chapters = (await app.inject({ url: `/api/novels/${locked}`, headers: H })).json().chapters;
    const r = await app.inject({ url: `/api/chapters/${chapters[33].id}/read`, headers: H });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toMatchObject({ code: 'CHAPTER_LOCKED', sourceId: 'folio.testsite.classic' });
    expect(r.json().error.diagnostics.steps.length).toBeGreaterThan(0);
  });

  it('analyses a URL and previews rules for the source creator', async () => {
    const a = (await app.inject({ method: 'POST', url: '/api/discover/analyze', headers: J, payload: { url: `${env.site.origin}/classic/novel/clockwork-orchard/` } })).json();
    expect(a.ok).toBe(true);
    expect(a.analysis.pageType).toBe('novel');
    expect(a.claimedBy).toBe('folio.testsite.classic');
    const p = (await app.inject({ method: 'POST', url: '/api/discover/preview', headers: J, payload: { url: `${env.site.origin}/classic/novel/clockwork-orchard/`, kind: 'chapterList', rules: a.analysis.suggestedRules } })).json();
    expect(p.ok).toBe(true);
    expect(p.data).toHaveLength(22);
    const blocked = (await app.inject({ method: 'POST', url: '/api/discover/analyze', headers: J, payload: { url: 'http://192.168.0.1/' } })).json();
    expect(blocked).toMatchObject({ ok: false, error: { code: 'BLOCKED_PRIVATE' } });
  });

  it('saves a custom source built from discovered rules', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/discover/save',
      headers: J,
      payload: { id: 'custom.moonlit', name: 'My Moonlit', baseUrl: `${env.site.origin}/classic`, rules: { chapter: { content: '.reading-content .text-left' } }, search: { url: '{baseUrl}/?s={query}&post_type=wp-manga' } },
    });
    expect(r.statusCode).toBe(200);
    const s = (await app.inject({ url: '/api/sources/custom.moonlit/search?q=quiet', headers: H })).json();
    expect(s.items[0].title).toBe('A Quiet Kind of Magic');
  });

  it('exports files and backups', async () => {
    const lib = (await app.inject({ url: '/api/library', headers: H })).json();
    const r = await app.inject({ url: `/api/novels/${lib[0].id}/export?format=txt`, headers: H });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/attachment/);
    const b = await app.inject({ url: '/api/backup', headers: H });
    expect(b.headers['content-type']).toBe('application/gzip');
    const restore = await app.inject({ method: 'POST', url: '/api/backup/restore', headers: { ...H, 'content-type': 'application/octet-stream' }, payload: b.rawPayload });
    expect(restore.statusCode).toBe(200);
  });

  it('proxies cover images with a restrictive CSP', async () => {
    const r = await app.inject({ url: `/api/image?url=${encodeURIComponent(`${env.site.origin}/modern/static/covers/ashes-of-aurelia.svg`)}`, headers: H });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-security-policy']).toContain('sandbox');
  });
});
