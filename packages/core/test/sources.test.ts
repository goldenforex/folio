import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, sourceText, type Env } from './helpers';

let env: Env;
beforeAll(async () => {
  env = await setup();
});
afterAll(() => env.close());

describe('plugin management', () => {
  it('lists installed sources with manifests and the built-in automatic source', () => {
    const list = env.folio.sources.list();
    const ids = list.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['folio.auto', 'folio.testsite.classic', 'folio.testsite.modern', 'folio.testsite.archive']));
    const modern = list.find((s) => s.id === 'folio.testsite.modern')!;
    expect(modern.manifest?.capabilities).toEqual({ search: true, popular: true, latest: true, genres: false });
    expect(modern.manifest?.extraction).toEqual(expect.arrayContaining(['xpath', 'json-ld', 'embedded-json']));
    expect(list.find((s) => s.id === 'folio.testsite.archive')!.manifest?.extraction).toContain('script');
  });

  it('rejects invalid definitions with readable errors', async () => {
    await expect(env.folio.sources.install('{ "id": "X", "name": "" }')).rejects.toThrow(/id:.*\n- name:/s);
    await expect(env.folio.sources.install('id: bad.yaml\nname: Bad\nbaseUrl: ftp://x\nlang: en\nversion: 1')).rejects.toThrow(/baseUrl/);
    const { errors } = await env.folio.sources.check(`{"id":"syntax.err","name":"S","baseUrl":"https://example.com","lang":"en","version":"1.0.0","script":"function ("}`);
    expect(errors[0]).toMatch(/script:.*SyntaxError/);
  });

  it('installs, updates (keeping settings), refuses downgrades and uninstalls', async () => {
    const v1 = `{"id":"demo.source","name":"Demo","baseUrl":"https://example.com","lang":"en","version":"1.0.0","settings":[{"key":"mode","label":"Mode","type":"select","default":"a","options":[{"value":"a","label":"A"},{"value":"b","label":"B"}]}]}`;
    await env.folio.sources.install(v1);
    env.folio.sources.configure('demo.source', { settings: { mode: 'b', junk: 1 } });
    env.folio.sources.setEnabled('demo.source', false);
    const v2 = v1.replace('1.0.0', '1.1.0').replace('"Demo"', '"Demo 2"');
    const info = await env.folio.sources.install(v2);
    expect(info).toMatchObject({ name: 'Demo 2', version: '1.1.0', enabled: false, settings: { mode: 'b' } });
    await expect(env.folio.sources.install(v1)).rejects.toMatchObject({ code: 'DOWNGRADE' });
    env.folio.sources.uninstall('demo.source');
    expect(env.folio.sources.info('demo.source')).toBeUndefined();
    expect(() => env.folio.sources.uninstall('folio.auto')).toThrow(/Built-in/);
  });

  it('browses the bundled repository and installs from it', async () => {
    const avail = await env.folio.sources.available();
    expect(avail.find((a) => a.id === 'folio.testsite.classic')?.installedVersion).toBe('1.0.0');
    const t = avail.find((a) => a.id === 'template.example')!;
    expect(t.installedVersion).toBeNull();
    const info = await env.folio.sources.installFromRepository('bundled', 'template.example');
    expect(info.origin).toBe('bundled');
    env.folio.sources.uninstall('template.example');
  });

  it('keeps working when a source is broken, and records the error', async () => {
    const broken = `{"id":"broken.source","name":"Broken","baseUrl":"${env.site.origin}/classic","lang":"en","version":"1.0.0","search":{"url":"{baseUrl}/?s={query}"},"script":"function parseSearch(){ throw new Error('boom'); }"}`;
    await env.folio.sources.install(broken);
    await expect(env.folio.sources.search('broken.source', 'lantern')).rejects.toMatchObject({ code: 'SCRIPT_ERROR', message: expect.stringContaining('boom') });
    const logs = env.folio.sources.logs('broken.source');
    expect(logs[0]).toMatchObject({ ok: false, code: 'SCRIPT_ERROR', operation: 'search' });
    expect(env.folio.sources.info('broken.source')!.lastError).toMatch(/boom/);
    // other sources are unaffected
    const ok = await env.folio.sources.search('folio.testsite.classic', 'lantern');
    expect(ok.items[0].title).toBe('The Lantern Keeper');
    env.folio.sources.uninstall('broken.source');
  });

  it('stops runaway scripts with a time limit', async () => {
    const loop = `{"id":"loop.source","name":"Loop","baseUrl":"${env.site.origin}/classic","lang":"en","version":"1.0.0","search":{"url":"{baseUrl}/?s={query}"},"script":"function parseSearch(){ while(true){} }"}`;
    await env.folio.sources.install(loop);
    await expect(env.folio.sources.search('loop.source', 'x')).rejects.toMatchObject({ code: 'SCRIPT_TIMEOUT' });
    env.folio.sources.uninstall('loop.source');
  });

  it('confines declarative sources to their own hosts', async () => {
    const roam = `{"id":"roam.source","name":"Roam","baseUrl":"https://example.com","lang":"en","version":"1.0.0"}`;
    await env.folio.sources.install(roam);
    await expect(env.folio.sources.novel('roam.source', `${env.site.origin}/classic/novel/the-lantern-keeper/`)).rejects.toMatchObject({ code: 'INVALID_URL', message: expect.stringContaining('not one of its hosts') });
    env.folio.sources.uninstall('roam.source');
  });

  it('refuses calls to disabled sources', async () => {
    env.folio.sources.setEnabled('folio.testsite.classic', false);
    await expect(env.folio.sources.search('folio.testsite.classic', 'x')).rejects.toMatchObject({ code: 'DISABLED' });
    env.folio.sources.setEnabled('folio.testsite.classic', true);
  });
});

describe('classic source (CSS rules)', () => {
  const id = 'folio.testsite.classic';
  it('searches, lists popular novels with pagination and browses genres', async () => {
    const s = await env.folio.sources.search(id, 'the');
    expect(s.items.map((i) => i.title)).toEqual(expect.arrayContaining(['The Lantern Keeper', "The Cartographer's Daughter"]));
    const p1 = await env.folio.sources.listing(id, 'popular', 1);
    expect(p1.items).toHaveLength(3);
    expect(p1.hasNext).toBe(true);
    expect(p1.items[0].coverUrl).toMatch(/covers\/.+\.svg$/);
    const p2 = await env.folio.sources.listing(id, 'popular', 2);
    expect(p2.hasNext).toBe(false);
    const g = await env.folio.sources.genre(id, 'fantasy', 1);
    expect(g.items.length).toBeGreaterThan(0);
  });

  it('reads novel details, chapter list and chapter text', async () => {
    const url = `${env.site.origin}/classic/novel/the-lantern-keeper/`;
    const n = await env.folio.sources.novel(id, url);
    expect(n.data).toMatchObject({ title: 'The Lantern Keeper', author: 'Mei Lin', status: 'ongoing', genres: ['Fantasy', 'Mystery'], altTitles: ['Keeper of Lanterns'] });
    const ch = await env.folio.sources.chapters(id, url);
    expect(ch.data).toHaveLength(34);
    expect(ch.data[0].title).toBe('Prologue');
    expect(ch.data[1].number).toBe(1);
    const c = await env.folio.sources.chapter(id, ch.data[2].url, ch.data[2].title);
    expect(c.data.paragraphs).toBeGreaterThan(10);
    expect(c.data.html).not.toMatch(/adsbygoogle|Stolen from|Read the latest/);
    expect(c.data.nextUrl).toBe(ch.data[3].url);
  });

  it('reports the locked chapter instead of returning an empty one', async () => {
    const url = `${env.site.origin}/classic/novel/the-lantern-keeper/chapter-33/`;
    await expect(env.folio.sources.chapter(id, url)).rejects.toMatchObject({ code: 'CHAPTER_LOCKED' });
    const log = env.folio.sources.logs(id)[0];
    expect(log.diagnostics?.steps.length).toBeGreaterThan(0);
  });
});

describe('modern source (JSON API, JSON-LD, embedded JSON, XPath)', () => {
  const id = 'folio.testsite.modern';
  it('searches a JSON API with hasMore pagination', async () => {
    const s = await env.folio.sources.listing(id, 'popular', 1);
    expect(s.items).toHaveLength(3);
    expect(s.hasNext).toBe(true);
    expect(s.items[0]).toMatchObject({ title: 'Ashes of Aurelia', author: 'J. R. Callow' });
  });

  it('follows paginated tables of contents and reads chapters from __NEXT_DATA__', async () => {
    const url = `${env.site.origin}/modern/book/ashes-of-aurelia`;
    const n = await env.folio.sources.novel(id, url);
    expect(n.data).toMatchObject({ title: 'Ashes of Aurelia', status: 'completed', tags: ['Alchemy', 'Rebuilding', 'Female Lead'] });
    expect(n.data.description).toContain('\n\n');
    const ch = await env.folio.sources.chapters(id, url);
    expect(ch.data).toHaveLength(60);
    expect(ch.data[59].publishedAt).toMatch(/^2024-/);
    const c = await env.folio.sources.chapter(id, ch.data[5].url);
    expect(c.data.title).toMatch(/^Chapter 5: /);
    expect(c.data.paragraphs).toBeGreaterThan(10);
    expect(c.data.nextUrl).toBe(ch.data[6].url);
  });
});

describe('archive source (POST search, sandboxed script, multi-page chapters)', () => {
  const id = 'folio.testsite.archive';
  it('searches with a POST form', async () => {
    const s = await env.folio.sources.search(id, 'winter');
    expect(s.items).toEqual([expect.objectContaining({ title: 'Winter Lessons', author: 'Aru Sato' })]);
  });

  it('reads the chapter list through the script and merges two-page chapters', async () => {
    const url = `${env.site.origin}/archive/book/104/`;
    const n = await env.folio.sources.novel(id, url);
    expect(n.data).toMatchObject({ title: 'Winter Lessons', author: 'Aru Sato', status: 'completed', genres: ['Drama', 'Slice of Life'] });
    const ch = await env.folio.sources.chapters(id, url);
    expect(ch.data).toHaveLength(18);
    expect(ch.data[12]).toMatchObject({ number: 12, title: expect.stringMatching(/^第十二章 /) });
    const c = await env.folio.sources.chapter(id, ch.data[3].url);
    expect(c.data.pages).toBe(2);
    expect(c.data.html).not.toContain('show_ad');
    expect(c.data.text).toMatch(/chapter 4 of this story would not be kind\.$/);
  });
});

describe('automatic source and self-tests', () => {
  it('opens a novel from a pasted URL without any rules', async () => {
    const { novel } = await env.folio.novels.openUrl(`${env.site.origin}/classic/novel/a-quiet-kind-of-magic/`);
    expect(novel.sourceId).toBe('folio.testsite.classic'); // claimed by the installed source
    const auto = await env.folio.sources.novel('folio.auto', `${env.site.origin}/classic/novel/clockwork-orchard/`);
    expect(auto.data.title).toBe('The Clockwork Orchard');
    const ch = await env.folio.sources.chapters('folio.auto', `${env.site.origin}/classic/novel/clockwork-orchard/`);
    expect(ch.data).toHaveLength(22);
    expect(ch.data[0].title).toBe('Prologue');
  });

  it('runs an end-to-end source test', async () => {
    const r = await env.folio.sources.test('folio.testsite.modern');
    expect(r.steps.map((s) => s.name)).toEqual(expect.arrayContaining(['Load plugin', 'Popular listing', 'Chapter list']));
    expect(r.ok).toBe(true);
  });
});

describe('source text helper', () => {
  it('rewrites the bundled base URL to the test site', () => {
    expect(sourceText('testsite-classic.json', 'http://x:1')).toContain('"baseUrl": "http://x:1/classic"');
  });
});
