import { describe, expect, it } from 'vitest';
import { CrawlerRegistry } from '../../src/index';
import { crawlerSource, expectProse, fakeCtx, fixture, page } from './helpers';

const registry = new CrawlerRegistry();

describe('NovelMTL crawler', () => {
  const NOVEL = 'https://site.example/lantern-road.html';
  const CH = (n: number) => `https://site.example/lantern-road/chapter-${n}.html`;

  it('recognises NovelMTL pages and does not confuse them with NovelPub', () => {
    const sel = registry.select(NOVEL, page('novelmtl/novel.html', NOVEL));
    expect(sel.crawler?.id).toBe('novelmtl');
    expect(registry.select(CH(2), page('novelmtl/chapter.html', CH(2))).crawler?.id).toBe('novelmtl');
  });

  it('reads the metadata', async () => {
    const src = await crawlerSource('novelmtl');
    const { ctx } = fakeCtx({ [NOVEL]: fixture('novelmtl/novel.html') });
    const { data } = await src.novel(ctx, NOVEL);
    expect(data).toMatchObject({ title: 'Lantern Road', author: 'Kai Ren', coverUrl: 'https://site.example/uploads/lantern-road.jpg', genres: ['Fantasy', 'Adventure'], status: 'ongoing' });
    expect(data.description).toMatch(/courier walks the old lantern road/);
    src.dispose();
  });

  it('walks every ?page=N of the chapter list and removes the repeated first page', async () => {
    const src = await crawlerSource('novelmtl');
    const { ctx, calls } = fakeCtx({
      [NOVEL]: fixture('novelmtl/novel.html'),
      [`${NOVEL}?page=1`]: fixture('novelmtl/novel.html'),
      [`${NOVEL}?page=2`]: fixture('novelmtl/list-page-2.html'),
    });
    const { data } = await src.chapters(ctx, NOVEL);
    expect(data.map((c) => c.number)).toEqual([1, 2, 3, 4]);
    expect(data.map((c) => c.title)[3]).toBe('Chapter 4 Ash');
    expect(calls.map((c) => c.url)).toContain(`${NOVEL}?page=2`);
    src.dispose();
  });

  it('extracts the chapter without ad boxes, with navigation', async () => {
    const src = await crawlerSource('novelmtl');
    const { ctx } = fakeCtx({ [CH(2)]: fixture('novelmtl/chapter.html') });
    const { data } = await src.chapter(ctx, CH(2));
    expectProse(data.text);
    expect(data.title).toBe('Chapter 2 Toll');
    expect(data.text).toContain('toll gate');
    expect(data.text).not.toContain('Advertisement');
    expect([data.prevUrl, data.nextUrl]).toEqual([CH(1), CH(3)]);
    src.dispose();
  });
});

describe('NovelPub crawler', () => {
  const NOVEL = 'https://site.example/novel/starfall-academy';
  const CH = (n: number) => `${NOVEL}/chapter-${n}`;

  it('recognises NovelPub novel and chapter pages', () => {
    expect(registry.select(NOVEL, page('novelpub/novel.html', NOVEL)).crawler?.id).toBe('novelpub');
    expect(registry.select(CH(2), page('novelpub/chapter.html', CH(2))).crawler?.id).toBe('novelpub');
  });

  it('reads the metadata, including a cover on another host and tags', async () => {
    const src = await crawlerSource('novelpub');
    const { ctx } = fakeCtx({ [NOVEL]: fixture('novelpub/novel.html') });
    const { data } = await src.novel(ctx, NOVEL);
    expect(data).toMatchObject({ title: 'Starfall Academy', author: 'Lio Vance', coverUrl: 'https://cdn.site.example/covers/starfall.jpg', genres: ['Action', 'School Life'], tags: ['Academy'], status: 'completed' });
    src.dispose();
  });

  it('follows /chapters/page-N up to the last page number', async () => {
    const src = await crawlerSource('novelpub');
    const li = (n: number) => `<ul class="chapter-list"><li><a href="/novel/starfall-academy/chapter-${n}" title="Chapter ${n}">Chapter ${n}</a></li></ul>`;
    const { ctx } = fakeCtx({
      [NOVEL]: fixture('novelpub/novel.html'),
      [`${NOVEL}/chapters`]: fixture('novelpub/chapters-1.html'),
      [`${NOVEL}/chapters/page-2`]: li(3),
      [`${NOVEL}/chapters/page-3`]: li(4),
    });
    const { data } = await src.chapters(ctx, NOVEL);
    expect(data.map((c) => c.number)).toEqual([1, 2, 3, 4]);
    // pasting a chapter-list page instead of the novel page gives the same list
    expect((await src.chapters(fakeCtx({ [`${NOVEL}/chapters/page-2`]: li(3), [`${NOVEL}/chapters`]: fixture('novelpub/chapters-1.html'), [`${NOVEL}/chapters/page-3`]: li(4) }).ctx, `${NOVEL}/chapters/page-2`)).data).toHaveLength(4);
    src.dispose();
  });

  it('extracts the chapter without ads or the "read it there" promo, with navigation', async () => {
    const src = await crawlerSource('novelpub');
    const { ctx } = fakeCtx({ [CH(2)]: fixture('novelpub/chapter.html') });
    const { data } = await src.chapter(ctx, CH(2));
    expectProse(data.text);
    expect(data.title).toBe('Chapter 2: Orientation');
    expect(data.text).toContain("headmaster's speech");
    expect(data.text).not.toMatch(/Advertisement|n0velpub|read it there/);
    expect([data.prevUrl, data.nextUrl]).toEqual([CH(1), CH(3)]);
    src.dispose();
  });
});
