import { describe, expect, it } from 'vitest';
import { engine } from '@folio/engine';
import { createSource, validateDefinition, TEMPLATES, type FetchInit, type SourceContext } from '../src/index';

type Route = string | { text: string; headers?: Record<string, string> };

/** A SourceContext whose network is a fixed table of URL -> response ("POST url" for posts). */
function fakeCtx(routes: Record<string, Route>, settings: Record<string, unknown> = {}) {
  const calls: Array<{ url: string; init: FetchInit }> = [];
  const fetch = async (url: string, init: FetchInit = {}) => {
    calls.push({ url, init });
    const key = init.method === 'POST' ? `POST ${url}` : url;
    const r = routes[key] ?? (init.method === 'POST' ? undefined : routes[url]);
    if (r === undefined) throw Object.assign(new Error(`HTTP 404 for ${key}`), { code: 'HTTP_ERROR' });
    const text = typeof r === 'string' ? r : r.text;
    const headers = typeof r === 'string' ? { 'content-type': 'text/html' } : { 'content-type': 'text/html', ...(r.headers ?? {}) };
    return { url, status: 200, headers, text, fromCache: false };
  };
  const ctx: SourceContext = {
    fetch,
    page: async (u, i) => {
      const r = await fetch(u, i);
      return engine.parse(r.text, r.url);
    },
    engine,
    settings,
    log: () => undefined,
  };
  return { ctx, calls };
}

const def = (extra: Record<string, unknown>) => ({ id: 'test.site', name: 'Test', baseUrl: 'https://site.example', lang: 'en', version: '1.0.0', ...extra });
const prose = '<p>' + 'It was a quiet night in the harbour town, and the lanterns burned low. '.repeat(6) + '</p>';

describe('template definitions', () => {
  it('validates a minimal definition that extends a template, and rejects unknown templates', () => {
    expect(validateDefinition(def({ extends: 'madara' })).errors).toEqual([]);
    expect(validateDefinition(def({ extends: 'nope' })).errors[0]).toMatch(/unknown template "nope"/);
    expect(Object.keys(TEMPLATES)).toEqual(expect.arrayContaining(['madara', 'novelfull', 'novelmtl', 'novelpub', 'freewebnovel', 'mangastream', 'wpcategory', 'blogger']));
  });

  it('lets a definition override template rules, extend remove lists and replace script hooks', async () => {
    const { definition } = validateDefinition(def({ extends: 'madara', chapter: { content: '.my-body', remove: ['.my-ad'] } }));
    expect(definition!.chapter!.content).toBe('.my-body');
    // the definition's own entries are added after the crawler's (which include the shared ad/share selectors)
    const remove = definition!.chapter!.remove!;
    expect(remove).toEqual(expect.arrayContaining(['h3', 'a[href="javascript:void(0)"]', '.adsbygoogle', '.sharedaddy']));
    expect(remove[remove.length - 1]).toBe('.my-ad');
    const src = await createSource(def({ extends: 'mangastream', script: 'function getChapterList(u, d) { return [{ url: "/c/1", title: "Mine" }]; }' }) as any);
    const { ctx } = fakeCtx({ 'https://site.example/n/x': '<html><body><div class="eplister"><ul><li><a href="/c/9">9</a></li></ul></div></body></html>' });
    const r = await src.chapters(ctx, 'https://site.example/n/x');
    expect(r.data.map((c) => c.title)).toEqual(['Mine']);
    expect(src.manifest.extraction).toContain('template:mangastream');
    src.dispose();
  });

  it('fills {setting.KEY} in headers for every request and drops headers left empty', async () => {
    const d = def({ headers: { Cookie: '{setting.cookie}', 'X-Static': 'yes' }, settings: [{ key: 'cookie', label: 'Session cookie', type: 'string' }] });
    const src = await createSource(d as any);
    const page = '<html><head><title>N</title></head><body><h1>Novel</h1></body></html>';
    const withCookie = fakeCtx({ 'https://site.example/n': page }, { cookie: 'session=abc' });
    await src.novel(withCookie.ctx, 'https://site.example/n');
    expect(withCookie.calls[0].init.headers).toMatchObject({ Cookie: 'session=abc', 'X-Static': 'yes' });
    const without = fakeCtx({ 'https://site.example/n': page }, { cookie: '' });
    await src.novel(without.ctx, 'https://site.example/n');
    expect(without.calls[0].init.headers).not.toHaveProperty('Cookie');
    src.dispose();
  });
});

describe('madara', () => {
  const novelPage = `<html><body>
    <div class="post-title"><h1><span class="manga-title-badges hot">HOT</span> The Lantern Keeper</h1></div>
    <div class="summary_image"><a href="#"><img data-src="/cover.jpg" src="data:image/gif;base64,R0lGOD"></a></div>
    <div class="author-content"><a href="/manga-author/mei/">Mei Lin</a></div>
    <div class="genres-content"><a href="/g/f" rel="tag">Fantasy</a>, <a href="/g/m" rel="tag">Mystery</a></div>
    <div class="description-summary"><div class="summary__content"><p>Fog and lanterns.</p></div></div>
    <div id="manga-chapters-holder" data-id="4521"></div></body></html>`;
  const list = `<ul class="main"><li class="wp-manga-chapter"><a href="https://site.example/novel/lantern/chapter-3/">Chapter 3</a></li>
    <li class="wp-manga-chapter"><a href="https://site.example/novel/lantern/chapter-2/">Chapter 2</a></li>
    <li class="wp-manga-chapter"><a href="https://site.example/novel/lantern/chapter-1/">Chapter 1</a></li></ul>`;

  it('reads metadata (badges stripped) and falls back from /ajax/chapters/ to admin-ajax', async () => {
    const src = await createSource(def({ extends: 'madara' }) as any);
    const { ctx, calls } = fakeCtx({
      'https://site.example/novel/lantern/': novelPage,
      'POST https://site.example/wp-admin/admin-ajax.php': list,
    });
    const n = await src.novel(ctx, 'https://site.example/novel/lantern/');
    expect(n.data).toMatchObject({ title: 'The Lantern Keeper', author: 'Mei Lin', coverUrl: 'https://site.example/cover.jpg', genres: ['Fantasy', 'Mystery'] });
    const ch = await src.chapters(ctx, 'https://site.example/novel/lantern/');
    expect(ch.data.map((c) => c.number)).toEqual([1, 2, 3]);
    const post = calls.find((c) => c.url.endsWith('admin-ajax.php'))!;
    expect(post.init.body).toBe('action=manga_get_chapters&manga=4521');
    expect(calls.some((c) => c.url === 'https://site.example/novel/lantern/ajax/chapters/' && c.init.method === 'POST')).toBe(true);
    src.dispose();
  });

  it('uses /ajax/chapters/ when it answers, searches and lists popular novels', async () => {
    const src = await createSource(def({ extends: 'madara', params: { listPath: 'manga' } }) as any);
    expect(src.manifest.capabilities).toMatchObject({ search: true, popular: true, latest: true });
    const { ctx } = fakeCtx({
      'https://site.example/novel/lantern/': novelPage,
      'POST https://site.example/novel/lantern/ajax/chapters/': list,
      'https://site.example/?s=lantern&post_type=wp-manga&op=&author=&artist=&release=&adult=':
        '<div class="c-tabs-item__content"><div class="tab-thumb"><img src="/c.jpg"></div><div class="post-title"><h3><a href="/novel/lantern/">The Lantern Keeper</a></h3></div><div class="latest-chap"><span class="chapter"><a href="#">Chapter 3</a></span></div></div>',
      'https://site.example/manga/page/1/?m_orderby=views':
        '<div class="page-item-detail"><img data-src="/a.jpg"><div class="post-title"><a href="/novel/a/">Alpha</a></div></div><div class="page-item-detail"><div class="post-title"><a href="/novel/b/">Beta</a></div></div><div class="nav-previous"><a href="/manga/page/2/">Older</a></div>',
    });
    expect((await src.chapters(ctx, 'https://site.example/novel/lantern/')).data).toHaveLength(3);
    const s = await src.search(ctx, 'lantern', 1);
    expect(s.items[0]).toMatchObject({ title: 'The Lantern Keeper', url: 'https://site.example/novel/lantern/', latestChapter: 'Chapter 3' });
    const p = await src.listing!(ctx, 'popular', 1);
    expect(p.items.map((i) => i.title)).toEqual(['Alpha', 'Beta']);
    expect(p.items[0].coverUrl).toBe('https://site.example/a.jpg');
    expect(p.hasNext).toBe(true);
    src.dispose();
  });
});

describe('novelfull', () => {
  it('finds the novel id and the right ajax chapter route', async () => {
    const src = await createSource(def({ extends: 'novelfull' }) as any);
    const page = `<html><body><h3 class="title">Ashes</h3><div class="book"><img src="/a.jpg"></div>
      <div class="info"><ul><li><h3>Author:</h3><a href="/a/callow">J. R. Callow</a></li><li><h3>Genre:</h3><a href="/g/1">Fantasy</a>, <a href="/g/2">Drama</a></li><li><h3>Status:</h3><a href="/s/c">Completed</a></li></ul></div>
      <div class="desc-text"><p>A city burned.</p></div><div id="rating" data-novel-id="77"></div>
      <script>var ajaxChapterOptionUrl = "/ajax-chapter-option";</script></body></html>`;
    const { ctx } = fakeCtx({
      'https://site.example/ashes.html': page,
      'https://site.example/ajax-chapter-option?novelId=77': '<select><option value="/ashes/c1.html">Chapter 1: Embers</option><option value="/ashes/c2.html">Chapter 2: Guild</option></select>',
    });
    const n = await src.novel(ctx, 'https://site.example/ashes.html');
    expect(n.data).toMatchObject({ title: 'Ashes', author: 'J. R. Callow', genres: ['Fantasy', 'Drama'], status: 'completed' });
    const ch = await src.chapters(ctx, 'https://site.example/ashes.html');
    expect(ch.data.map((c) => [c.number, c.url])).toEqual([[1, 'https://site.example/ashes/c1.html'], [2, 'https://site.example/ashes/c2.html']]);
    src.dispose();
  });
});

describe('wpcategory', () => {
  it('walks the REST feed by X-WP-TotalPages, skips the landing post and strips the novel name', async () => {
    const src = await createSource(def({ extends: 'wpcategory', params: { postsPerPage: 2 } }) as any);
    const api = 'https://site.example/wp-json/wp/v2';
    const { ctx } = fakeCtx({
      'https://site.example/category/off-guard/': '<html><head><meta name="keywords" content="Action, Romance"></head><body><a class="btn" href="https://site.example/off-guard-info/">Read</a></body></html>',
      [`${api}/categories?slug=off-guard&_fields=id,name,slug,count,description`]: { text: JSON.stringify([{ id: 12, name: 'Off Guard', slug: 'off-guard', count: 4, description: '<p>A &amp; B</p>' }]), headers: { 'content-type': 'application/json' } },
      [`${api}/posts?categories=12&per_page=2&page=1&orderby=date&order=asc&_fields=link,title`]: { text: JSON.stringify([{ link: 'https://site.example/off-guard-info/', title: { rendered: 'Off Guard' } }, { link: 'https://site.example/og-1/', title: { rendered: 'Off Guard &#8211; Chapter 1' } }]), headers: { 'x-wp-totalpages': '2' } },
      [`${api}/posts?categories=12&per_page=2&page=2&orderby=date&order=asc&_fields=link,title`]: { text: JSON.stringify([{ link: 'https://site.example/og-2/', title: { rendered: 'Off Guard 2' } }]), headers: { 'x-wp-totalpages': '2' } },
      [`${api}/categories?search=guard&per_page=20&_fields=id,name,slug,count,parent,link`]: { text: JSON.stringify([{ id: 12, name: 'Off Guard', count: 4, parent: 0, link: 'https://site.example/category/off-guard/' }, { id: 13, name: 'Empty', count: 0, parent: 0, link: 'x' }]) },
    });
    const n = await src.novel(ctx, 'https://site.example/category/off-guard/');
    expect(n.data).toMatchObject({ title: 'Off Guard', description: 'A & B', tags: ['Action', 'Romance'] });
    const ch = await src.chapters(ctx, 'https://site.example/category/off-guard/');
    expect(ch.data.map((c) => c.title)).toEqual(['Chapter 1', 'Off Guard 2']);
    expect((await src.search(ctx, 'guard', 1)).items).toEqual([expect.objectContaining({ title: 'Off Guard', latestChapter: '4 chapters' })]);
    src.dispose();
  });
});

describe('blogger', () => {
  it('reads label feeds in batches, oldest first, without the info post', async () => {
    const src = await createSource(def({ extends: 'blogger', params: { pageSize: 2 } }) as any);
    const feed = (entries: unknown[], total: number) => ({ text: JSON.stringify({ feed: { entry: entries, 'openSearch$totalResults': { $t: String(total) } } }), headers: { 'content-type': 'application/json' } });
    const e = (t: string, href: string) => ({ title: { $t: t }, link: [{ rel: 'alternate', href }] });
    const base = 'https://site.example/feeds/posts/summary/-/My%20Novel?alt=json&max-results=2';
    const { ctx } = fakeCtx({
      'https://site.example/search/label/My%20Novel': '<html><body></body></html>',
      [`${base}&start-index=1`]: feed([e('My Novel - Chapter 3', 'https://site.example/3'), e('My Novel - Chapter 2', 'https://site.example/2')], 4),
      [`${base}&start-index=3`]: feed([e('My Novel - Chapter 1', 'https://site.example/1'), e('My Novel', 'https://site.example/info')], 4),
    });
    expect((await src.novel(ctx, 'https://site.example/search/label/My%20Novel')).data.title).toBe('My Novel');
    const ch = await src.chapters(ctx, 'https://site.example/search/label/My%20Novel');
    expect(ch.data.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3']);
    src.dispose();
  });
});

describe('novelpub, novelmtl, mangastream, freewebnovel', () => {
  it('novelpub: follows /chapters/page-N', async () => {
    const src = await createSource(def({ extends: 'novelpub' }) as any);
    const li = (n: number) => `<li><a href="/novel/x/chapter-${n}" title="Chapter ${n}">Chapter ${n}</a></li>`;
    const { ctx } = fakeCtx({
      'https://site.example/novel/x': '<html><body><article id="novel"><h1 class="novel-title">X</h1></article></body></html>',
      'https://site.example/novel/x/chapters': `<ul class="chapter-list">${li(1)}${li(2)}</ul><ul class="pagination-container"><li><a href="/novel/x/chapters/page-2">2</a></li><li><a href="/novel/x/chapters/page-3">3</a></li></ul>`,
      'https://site.example/novel/x/chapters/page-2': `<ul class="chapter-list">${li(3)}</ul>`,
      'https://site.example/novel/x/chapters/page-3': `<ul class="chapter-list">${li(4)}</ul>`,
    });
    expect((await src.chapters(ctx, 'https://site.example/novel/x')).data.map((c) => c.number)).toEqual([1, 2, 3, 4]);
    src.dispose();
  });

  it('novelmtl: submits the search form with its hidden fields and walks chapter pages', async () => {
    const src = await createSource(def({ extends: 'novelmtl' }) as any);
    const { ctx, calls } = fakeCtx({
      'https://site.example/search.html': '<div class="search-container"><form method="post" action="/e/search/index.php"><input name="show" value="title"><input name="tempid" value="1"><input name="keyboard" value=""></form></div>',
      'POST https://site.example/e/search/index.php': '<ul class="novel-list"><li class="novel-item"><a href="/n/lantern.html" title="Lantern"><h4 class="novel-title">Lantern</h4><span class="novel-stats">10 chapters</span></a></li></ul>',
      'https://site.example/n/lantern.html': '<ul class="chapter-list"><li><a href="/n/lantern/1.html">Chapter 1</a></li></ul><div id="chapters"><div class="pagination"><a href="/n/lantern.html?page=2">2</a></div></div>',
      'https://site.example/n/lantern.html?page=1': '<ul class="chapter-list"><li><a href="/n/lantern/1.html">Chapter 1</a></li></ul>',
      'https://site.example/n/lantern.html?page=2': '<ul class="chapter-list"><li><a href="/n/lantern/2.html">Chapter 2</a></li></ul>',
    });
    const s = await src.search(ctx, 'lantern', 1);
    expect(s.items[0]).toMatchObject({ title: 'Lantern', latestChapter: '10 chapters' });
    expect(calls.find((c) => c.init.method === 'POST')!.init.body).toBe('show=title&tempid=1&keyboard=lantern');
    expect((await src.chapters(ctx, 'https://site.example/n/lantern.html')).data.map((c) => c.number)).toEqual([1, 2]);
    src.dispose();
  });

  it('mangastream: reverses newest-first episode lists', async () => {
    const src = await createSource(def({ extends: 'mangastream' }) as any);
    const { ctx } = fakeCtx({
      'https://site.example/series/x/': '<div class="eplister"><ul><li data-num="2"><a href="/x-2/"><div class="epl-num">Chapter 2</div></a></li><li data-num="1" class="tseplsfrst"><a href="/x-1/"><div class="epl-num">Chapter 1</div></a></li></ul></div>',
    });
    expect((await src.chapters(ctx, 'https://site.example/series/x/')).data.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);
    src.dispose();
  });

  it('freewebnovel: removes the promo paragraph hidden by a style rule', async () => {
    const src = await createSource(def({ extends: 'freewebnovel' }) as any);
    const { ctx } = fakeCtx({
      'https://site.example/n/c1.html': `<html><head><style>.m-read .txt p:nth-last-child(2), .promo { display: none }</style></head><body><h1>Chapter 1</h1><div class="m-read"><div class="txt">${prose}<p class="promo">Read this on another site!</p><p>Updates by Freewebnovel. com</p></div></div></body></html>`,
    });
    const c = await src.chapter(ctx, 'https://site.example/n/c1.html');
    expect(c.data.text).toContain('quiet night');
    expect(c.data.text).not.toMatch(/another site|Freewebnovel/);
    src.dispose();
  });
});

describe('async script hooks', () => {
  it('can only reach the network inside async hooks, and stay within the CPU limit', async () => {
    const src = await createSource(def({
      search: { url: '{baseUrl}/?s={query}' },
      script: 'function parseSearch() { fetchText("https://site.example/x"); return []; }\nasync function getChapterList() { while (true) {} }',
    }) as any);
    const { ctx } = fakeCtx({ 'https://site.example/?s=a': '<html></html>', 'https://site.example/n': '<html></html>' });
    await expect(src.search(ctx, 'a', 1)).resolves.toBeDefined(); // the un-awaited promise is simply rejected inside the sandbox
    await expect(src.chapters(ctx, 'https://site.example/n')).rejects.toMatchObject({ code: 'SCRIPT_TIMEOUT' });
    src.dispose();
  });

  it('turns network errors into catchable script errors', async () => {
    const src = await createSource(def({
      script: 'async function getChapterList(u, doc) { try { await fetchText(baseUrl + "/missing"); } catch (e) { return [{ url: "/c/1", title: "Recovered: " + e.message.slice(0, 20) }]; } }',
    }) as any);
    const { ctx } = fakeCtx({ 'https://site.example/n': '<html></html>' });
    const r = await src.chapters(ctx, 'https://site.example/n');
    expect(r.data[0].title).toBe('Recovered: HTTP_ERROR: HTTP 404');
    src.dispose();
  });
});
