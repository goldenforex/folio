import { describe, expect, it } from 'vitest';
import { CrawlerRegistry } from '../../src/index';
import { crawlerSource, expectProse, fakeCtx, fixture, page } from './helpers';

const registry = new CrawlerRegistry();

describe('FreeWebNovel crawler', () => {
  const NOVEL = 'https://site.example/iron-orchard.html';
  const CH = (n: number) => `https://site.example/iron-orchard/chapter-${n}.html`;

  it('recognises FreeWebNovel pages', () => {
    expect(registry.select(NOVEL, page('freewebnovel/novel.html', NOVEL)).crawler?.id).toBe('freewebnovel');
    expect(registry.select(CH(2), page('freewebnovel/chapter.html', CH(2))).crawler?.id).toBe('freewebnovel');
  });

  it('reads metadata and the #idData chapter list', async () => {
    const src = await crawlerSource('freewebnovel');
    const { ctx } = fakeCtx({ [NOVEL]: fixture('freewebnovel/novel.html') });
    const { data } = await src.novel(ctx, NOVEL);
    expect(data).toMatchObject({ title: 'Iron Orchard', author: 'Noor Hale', coverUrl: 'https://site.example/files/article/image/iron-orchard.jpg', genres: ['Horror', 'Mystery'], status: 'completed' });
    expect(data.description).toMatch(/trees are hungry/);
    const list = await src.chapters(ctx, NOVEL);
    expect(list.data.map((c) => [c.number, c.title])).toEqual([[1, 'Chapter 1 - Seedlings'], [2, 'Chapter 2 - Rust'], [3, 'Chapter 3 - Harvest']]);
    src.dispose();
  });

  it('removes the promo line hidden by a style rule and the site watermarks, keeps the story and navigation', async () => {
    const src = await crawlerSource('freewebnovel');
    const { ctx } = fakeCtx({ [CH(2)]: fixture('freewebnovel/chapter.html') });
    const { data } = await src.chapter(ctx, CH(2));
    expectProse(data.text);
    expect(data.text).toContain('rusted through');
    expect(data.text).not.toMatch(/partner site|Freewebnovel|freewebnovel/i);
    expect(data.title).toBe('Chapter 2 - Rust');
    expect([data.prevUrl, data.nextUrl]).toEqual([CH(1), CH(3)]);
    src.dispose();
  });
});

describe('MangaStream crawler', () => {
  const SERIES = 'https://site.example/series/glass-tide/';
  const CH = (n: number) => `https://site.example/glass-tide-chapter-${n}/`;

  it('recognises MangaStream-family series and chapter pages', () => {
    expect(registry.select(SERIES, page('mangastream/series.html', SERIES)).crawler?.id).toBe('mangastream');
    expect(registry.select(CH(2), page('mangastream/chapter.html', CH(2))).crawler?.id).toBe('mangastream');
  });

  it('reads the metadata from the .spe rows', async () => {
    const src = await crawlerSource('mangastream');
    const { ctx } = fakeCtx({ [SERIES]: fixture('mangastream/series.html') });
    const { data } = await src.novel(ctx, SERIES);
    expect(data).toMatchObject({ title: 'Glass Tide', author: 'Ami Sato', coverUrl: 'https://site.example/wp-content/uploads/glass-tide.jpg', genres: ['Drama', 'Romance'], status: 'ongoing' });
    expect(data.description).toMatch(/falls in love with the tide/);
    src.dispose();
  });

  it('orders newest-first episode lists oldest first, and keeps ascending lists as they are', async () => {
    const src = await crawlerSource('mangastream');
    const desc = fixture('mangastream/series.html');
    const { data } = await src.chapters(fakeCtx({ [SERIES]: desc }).ctx, SERIES);
    expect(data.map((c) => c.url)).toEqual([CH(1), CH(2), CH(3)]);
    expect(data.map((c) => c.title)).toEqual(['Chapter 1 The Light', 'Chapter 2 Salt Glass', 'Low Water']);
    // the same list served oldest first (first entry numbered 1)
    const items = [...desc.matchAll(/<li data-num="\d"[^>]*>.*?<\/li>/gs)].map((m) => m[0]);
    const asc = desc.replace(/<ul>\s*<li data-num="3".*<\/ul>/s, `<ul>${items.reverse().join('')}</ul>`);
    expect((await src.chapters(fakeCtx({ [SERIES]: asc }).ctx, SERIES)).data.map((c) => c.url)).toEqual([CH(1), CH(2), CH(3)]);
    src.dispose();
  });

  it('extracts #readernovel without donation boxes, with rel=prev/next navigation', async () => {
    const src = await crawlerSource('mangastream');
    const { ctx } = fakeCtx({ [CH(2)]: fixture('mangastream/chapter.html') });
    const { data } = await src.chapter(ctx, CH(2));
    expectProse(data.text);
    expect(data.text).toContain('went out silver');
    expect(data.text).not.toMatch(/donation|All chapters/);
    expect(data.title).toBe('Glass Tide Chapter 2 Salt Glass');
    expect([data.prevUrl, data.nextUrl]).toEqual([CH(1), CH(3)]);
    src.dispose();
  });
});
