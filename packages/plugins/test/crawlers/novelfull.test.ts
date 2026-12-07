import { describe, expect, it } from 'vitest';
import { CrawlerRegistry } from '../../src/index';
import { crawlerSource, expectProse, fakeCtx, fixture, page } from './helpers';

const NOVEL = 'https://site.example/ashes-of-the-guild.html';
const CH = (slug: string) => `https://site.example/ashes-of-the-guild/${slug}.html`;
const registry = new CrawlerRegistry();

describe('NovelFull crawler', () => {
  it('recognises NovelFull novel and chapter pages', () => {
    expect(registry.select(NOVEL, page('novelfull/novel.html', NOVEL)).crawler?.id).toBe('novelfull');
    expect(registry.select(CH('chapter-2-the-ledger'), page('novelfull/chapter.html', CH('chapter-2-the-ledger'))).crawler?.id).toBe('novelfull');
  });

  it('reads the metadata from the info rows', async () => {
    const src = await crawlerSource('novelfull');
    const { ctx } = fakeCtx({ [NOVEL]: fixture('novelfull/novel.html') });
    const { data, diagnostics } = await src.novel(ctx, NOVEL);
    expect(data).toMatchObject({
      title: 'Ashes of the Guild',
      author: 'J. R. Callow',
      coverUrl: 'https://site.example/uploads/thumbs/ashes-of-the-guild.jpg',
      genres: ['Fantasy', 'Drama'],
      status: 'completed',
      altTitles: ['Guild Ashes', '公会之灰'],
    });
    expect(data.description).toMatch(/^A city burned/);
    expect(diagnostics?.fallbacks ?? []).toEqual([]);
    src.dispose();
  });

  it('reads the full list from /ajax/chapter-archive by novel id, de-duplicated, with volumes', async () => {
    const src = await crawlerSource('novelfull');
    const { ctx } = fakeCtx({ [NOVEL]: fixture('novelfull/novel.html'), 'https://site.example/ajax/chapter-archive?novelId=77': fixture('novelfull/chapter-archive.html') });
    const { data } = await src.chapters(ctx, NOVEL);
    expect(data.map((c) => c.title)).toEqual(['Chapter 1: Embers', 'Chapter 2: The Ledger', 'Chapter 3: Guildhall', 'Volume 2 Chapter 1: Smoke']);
    expect(data[3]).toMatchObject({ number: 1, volume: 2 });
    expect(data[0].url).toBe(CH('chapter-1-embers'));
    src.dispose();
  });

  it('without a novel id, follows the chapter-list pagination on the novel page', async () => {
    const src = await crawlerSource('novelfull');
    const { ctx, calls } = fakeCtx({ [NOVEL]: fixture('novelfull/list-page-1.html'), [`${NOVEL}?page=2`]: fixture('novelfull/list-page-2.html') });
    const { data } = await src.chapters(ctx, NOVEL);
    expect(data.map((c) => c.number)).toEqual([1, 2, 3]);
    expect(calls.map((c) => c.url)).toEqual([NOVEL, `${NOVEL}?page=2`]);
    src.dispose();
  });

  it('extracts #chr-content without the inline ads and the report notice, with prev/next chapter links', async () => {
    const src = await crawlerSource('novelfull');
    const url = CH('chapter-2-the-ledger');
    const { ctx } = fakeCtx({ [url]: fixture('novelfull/chapter.html') });
    const { data, diagnostics } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(data.title).toBe('Chapter 2: The Ledger');
    expect(data.text).toContain('torn out');
    expect(data.text).not.toMatch(/Sponsored|ADVERTISEMENT|pubfuturetag|If you find any errors|Novel Site/);
    expect(data.prevUrl).toBe(CH('chapter-1-embers'));
    expect(data.nextUrl).toBe(CH('chapter-3-guildhall'));
    expect(diagnostics!.sources.content).toMatch(/^rule\[0\] #chr-content/);
    src.dispose();
  });

  it('falls back to the universal engine when #chr-content disappears, and says so', async () => {
    const src = await crawlerSource('novelfull');
    const url = CH('chapter-2-the-ledger');
    const { ctx } = fakeCtx({ [url]: fixture('novelfull/chapter-redesigned.html') });
    const { data, diagnostics } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(data.nextUrl).toBe(CH('chapter-3-guildhall'));
    expect(diagnostics!.fallbacks?.[0]).toMatchObject({ field: 'content' });
    src.dispose();
  });
});
