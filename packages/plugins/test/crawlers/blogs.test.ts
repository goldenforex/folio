import { describe, expect, it } from 'vitest';
import { CrawlerRegistry } from '../../src/index';
import { crawlerSource, expectProse, fakeCtx, fixture, page } from './helpers';

const registry = new CrawlerRegistry();
const json = (v: unknown, headers: Record<string, string> = {}) => ({ text: JSON.stringify(v), headers: { 'content-type': 'application/json', ...headers } });

describe('WordPress category crawler', () => {
  const CAT = 'https://site.example/category/off-guard/';
  const API = 'https://site.example/wp-json/wp/v2';

  it('recognises a WordPress category archive', () => {
    expect(registry.select(CAT, page('wpcategory/category.html', CAT)).crawler?.id).toBe('wpcategory');
  });

  it('reads the category and its posts through the REST API, oldest first, without the landing post', async () => {
    const src = await crawlerSource('wpcategory', { params: { postsPerPage: 2 } });
    const { ctx } = fakeCtx({
      [CAT]: fixture('wpcategory/category.html'),
      [`${API}/categories?slug=off-guard&_fields=id,name,slug,count,description`]: json([{ id: 12, name: 'Off Guard', slug: 'off-guard', count: 4, description: '<p>A &amp; B</p>' }]),
      [`${API}/posts?categories=12&per_page=2&page=1&orderby=date&order=asc&_fields=link,title`]: json([{ link: 'https://site.example/off-guard-info/', title: { rendered: 'Off Guard' } }, { link: 'https://site.example/og-1/', title: { rendered: 'Off Guard &#8211; Chapter 1' } }], { 'x-wp-totalpages': '2' }),
      [`${API}/posts?categories=12&per_page=2&page=2&orderby=date&order=asc&_fields=link,title`]: json([{ link: 'https://site.example/og-2/?amp=1', title: { rendered: 'Off Guard 2' } }], { 'x-wp-totalpages': '2' }),
    });
    const n = await src.novel(ctx, CAT);
    expect(n.data).toMatchObject({ title: 'Off Guard', description: 'A & B', tags: ['Action', 'Romance'] });
    const ch = await src.chapters(ctx, CAT);
    expect(ch.data.map((c) => [c.title, c.url])).toEqual([['Chapter 1', 'https://site.example/og-1/'], ['Off Guard 2', 'https://site.example/og-2/']]);
    src.dispose();
  });

  it('extracts a chapter post without Jetpack boxes, meta lines or navigation lines', async () => {
    const src = await crawlerSource('wpcategory');
    const url = 'https://site.example/og-1/';
    const { ctx } = fakeCtx({ [url]: fixture('wpcategory/post.html') });
    const { data } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(data.text).toContain('without reading the last page');
    expect(data.text).not.toMatch(/Like this|Related|Posted on|Posted in|Table of Contents|Next Chapter/);
    expect(data.title).toBe('Off Guard – Chapter 1');
    expect(data.nextUrl).toBe('https://site.example/og-2/');
    src.dispose();
  });
});

describe('Blogger crawler', () => {
  const LABEL = 'https://site.example/search/label/My%20Novel';

  it('recognises a Blogger label page', () => {
    expect(registry.select(LABEL, page('blogger/label.html', LABEL)).crawler?.id).toBe('blogger');
  });

  it('reads the label feed in batches, oldest first, without the info post', async () => {
    const src = await crawlerSource('blogger', { params: { pageSize: 2 } });
    const e = (t: string, href: string) => ({ title: { $t: t }, link: [{ rel: 'alternate', href }] });
    const feed = (entries: unknown[]) => json({ feed: { entry: entries, 'openSearch$totalResults': { $t: '4' } } });
    const base = 'https://site.example/feeds/posts/summary/-/My%20Novel?alt=json&max-results=2';
    const { ctx } = fakeCtx({
      [LABEL]: fixture('blogger/label.html'),
      [`${base}&start-index=1`]: feed([e('My Novel - Chapter 3', 'https://site.example/2024/03/my-novel-chapter-3.html'), e('My Novel - Chapter 2', 'https://site.example/2024/03/my-novel-chapter-2.html?m=1')]),
      [`${base}&start-index=3`]: feed([e('My Novel - Chapter 1', 'https://site.example/2024/02/my-novel-chapter-1.html'), e('My Novel', 'https://site.example/2024/01/my-novel.html')]),
    });
    expect((await src.novel(ctx, LABEL)).data.title).toBe('My Novel');
    const ch = await src.chapters(ctx, LABEL);
    expect(ch.data.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3']);
    // the mobile "?m=1" variant is normalised away
    expect(ch.data[1].url).toBe('https://site.example/2024/03/my-novel-chapter-2.html');
    src.dispose();
  });

  it('extracts .post-body without share buttons and uses the newer/older links', async () => {
    const src = await crawlerSource('blogger');
    const url = 'https://site.example/2024/03/my-novel-chapter-2.html';
    const { ctx } = fakeCtx({ [url]: fixture('blogger/post.html') });
    const { data } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(data.text).toContain('swallowed the last of the light');
    expect(data.text).not.toMatch(/Email This|BlogThis|Labels:/);
    expect(data.nextUrl).toBe('https://site.example/2024/03/my-novel-chapter-3.html');
    expect(data.prevUrl).toBe('https://site.example/2024/02/my-novel-chapter-1.html');
    src.dispose();
  });
});

describe('WordPress table-of-contents crawler', () => {
  const TOC = 'https://serial.example/table-of-contents/';

  it('recognises a serial table of contents, and prefers the specific crawlers on their own pages', () => {
    const sel = registry.select(TOC, page('wptoc/toc.html', TOC));
    expect(sel.crawler?.id).toBe('wptoc');
    // generic WordPress markers alone must not pull a Madara page to the generic crawler
    expect(registry.select('https://site.example/novel/lantern/', page('madara/novel.html', 'https://site.example/novel/lantern/')).crawler?.id).toBe('madara');
  });

  it('takes the novel title from the site when the heading is just "Table of Contents"', async () => {
    const src = await crawlerSource('wptoc', { baseUrl: 'https://serial.example' });
    const { ctx } = fakeCtx({ [TOC]: fixture('wptoc/toc.html') });
    const { data } = await src.novel(ctx, TOC);
    expect(data.title).toBe('Lanternlight');
    expect(data.description).toMatch(/keeps its lights on/);
    src.dispose();
  });

  it('lists every chapter link in page order: duplicates merged, scheme-less links repaired, non-chapters skipped', async () => {
    const src = await crawlerSource('wptoc', { baseUrl: 'https://serial.example' });
    const { ctx } = fakeCtx({ [TOC]: fixture('wptoc/toc.html') });
    const { data } = await src.chapters(ctx, TOC);
    expect(data).toHaveLength(31);
    expect(data[0]).toMatchObject({ title: '1.01', url: 'https://serial.example/2012/01/11/chapter-1-01/' });
    expect(data[9].title).toBe('1.x (Interlude)');
    expect(data[30]).toMatchObject({ title: 'Epilogue', url: 'https://serial.example/2015/01/01/epilogue/' });
    const urls = data.map((c) => c.url).join(' ');
    expect(urls).not.toMatch(/share=|wp-content|#comments|elsewhere\.example|table-of-contents/);
    expect(new Set(data.map((c) => c.url)).size).toBe(31);
    src.dispose();
  });

  it('extracts a chapter post without the Last/Next Chapter lines, Jetpack boxes or comments, and navigates by them', async () => {
    const src = await crawlerSource('wptoc', { baseUrl: 'https://serial.example' });
    const url = 'https://serial.example/2012/01/12/chapter-1-02/';
    const { ctx } = fakeCtx({ [url]: fixture('wptoc/chapter.html') });
    const { data } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(data.text).toContain('thirty-second lantern');
    expect(data.text).not.toMatch(/Last Chapter|Next Chapter|Share this|Like this|Related|Great chapter|Posted on/);
    expect(data.title).toBe('Kindling 1.2');
    expect(data.nextUrl).toBe('https://serial.example/2012/02/12/chapter-1-03/');
    expect(data.prevUrl).toBe('https://serial.example/2012/01/11/chapter-1-01/');
    src.dispose();
  });
});
