import { describe, expect, it } from 'vitest';
import { CrawlerRegistry } from '../../src/index';
import { crawlerSource, expectProse, fakeCtx, fixture, page } from './helpers';

const NOVEL = 'https://site.example/novel/lantern/';
const registry = new CrawlerRegistry();

describe('Madara crawler', () => {
  it('recognises Madara novel and chapter pages', () => {
    for (const [file, url] of [['madara/novel.html', NOVEL], ['madara/chapter.html', `${NOVEL}chapter-2/`]]) {
      const sel = registry.select(url, page(file, url));
      expect(sel.reason, file).toBe('fingerprint');
      expect(sel.crawler?.id, file).toBe('madara');
      expect(sel.score).toBeGreaterThanOrEqual(0.6);
    }
  });

  it('reads the metadata: title without badges, author, cover, genres, tags, status, description', async () => {
    const src = await crawlerSource('madara');
    const { ctx } = fakeCtx({ [NOVEL]: fixture('madara/novel.html') });
    const { data, diagnostics } = await src.novel(ctx, NOVEL);
    expect(data).toMatchObject({
      title: 'The Lantern Keeper',
      author: 'Mei Lin',
      coverUrl: 'https://site.example/wp-content/uploads/lantern-193x278.jpg',
      genres: ['Fantasy', 'Mystery'],
      tags: ['Lanterns'],
      status: 'ongoing',
    });
    expect(data.description).toMatch(/^In a harbour town where the fog never lifts/);
    expect(data.description).toContain('three nights');
    expect(diagnostics?.fallbacks ?? []).toEqual([]);
    src.dispose();
  });

  it('loads the chapter list by AJAX, oldest first, without duplicates and with canonical URLs', async () => {
    const src = await crawlerSource('madara');
    const { ctx, calls } = fakeCtx({ [NOVEL]: fixture('madara/novel.html'), [`POST ${NOVEL}ajax/chapters/`]: fixture('madara/ajax-chapters.html') });
    const { data } = await src.chapters(ctx, NOVEL);
    expect(data.map((c) => [c.number, c.title])).toEqual([
      [1, 'Chapter 1 - The Keeper'],
      [2, 'Chapter 2 - Fog'],
      [3, 'Chapter 3 - Salt'],
      [4, 'Chapter 4 - The Bell'],
    ]);
    // "?style=paged" / "?style=list" variants and the missing trailing slash collapse to one URL each
    expect(data.map((c) => c.url)).toEqual([1, 2, 3, 4].map((n) => `${NOVEL}chapter-${n}/`));
    expect(data[0].publishedAt).toMatch(/^2024-02-12/);
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
    src.dispose();
  });

  it('falls back to admin-ajax.php, then to the list on the page', async () => {
    const src = await crawlerSource('madara');
    const list = fixture('madara/ajax-chapters.html');
    const viaAdmin = fakeCtx({ [NOVEL]: fixture('madara/novel.html'), 'POST https://site.example/wp-admin/admin-ajax.php': list });
    expect((await src.chapters(viaAdmin.ctx, NOVEL)).data).toHaveLength(4);
    expect(viaAdmin.calls.find((c) => c.url.endsWith('admin-ajax.php'))!.init.body).toBe('action=manga_get_chapters&manga=4521');
    const inline = fakeCtx({ [NOVEL]: fixture('madara/novel.html').replace('</body>', `${list}</body>`) });
    expect((await src.chapters(inline.ctx, NOVEL)).data.map((c) => c.number)).toEqual([1, 2, 3, 4]);
    src.dispose();
  });

  it('extracts the chapter text in order, keeps formatting and images, removes ads, share boxes and navigation lines', async () => {
    const src = await crawlerSource('madara');
    const url = `${NOVEL}chapter-2/`;
    const { ctx } = fakeCtx({ [url]: fixture('madara/chapter.html') });
    const { data, diagnostics } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(data.title).toBe('Chapter 2 - Fog');
    expect(data.html).toMatch(/<em>Not tonight,<\/em>/);
    expect(data.html).toMatch(/<strong>Rule one:<\/strong>/);
    expect(data.html).toMatch(/<h4>The Harbour<\/h4>/);
    expect(data.html).toContain('harbour-map.png');
    expect(data.text).toContain('Gull Street');
    expect(data.text).not.toMatch(/ADVERTISEMENT|Share this|Twitter|Table of Contents|Next Chapter|YOU MAY ALSO LIKE|Another Novel|All rights reserved/);
    expect(data.prevUrl).toBe(`${NOVEL}chapter-1/`);
    expect(data.nextUrl).toBe(`${NOVEL}chapter-3/`);
    expect(diagnostics!.sources.content).toMatch(/^rule/);
    expect(diagnostics!.fallbacks ?? []).toEqual([]);
    src.dispose();
  });

  it('still reads a redesigned chapter page through the universal engine, and reports the structure change', async () => {
    const src = await crawlerSource('madara');
    const url = `${NOVEL}chapter-2/`;
    const { ctx } = fakeCtx({ [url]: fixture('madara/chapter-redesigned.html') });
    const { data, diagnostics } = await src.chapter(ctx, url);
    expectProse(data.text);
    expect(diagnostics!.fallbacks).toEqual([expect.objectContaining({ field: 'content', rule: expect.stringMatching(/^rule\[\d\] div\.reading-content/) })]);
    expect(diagnostics!.fallbacks![0].used).not.toMatch(/^rule/);
    src.dispose();
  });

  it('reports a locked chapter and an empty chapter with codes and diagnostics, never an empty result', async () => {
    const src = await crawlerSource('madara');
    const locked = `${NOVEL}chapter-9/`;
    const empty = `${NOVEL}chapter-5/`;
    const { ctx } = fakeCtx({ [locked]: fixture('madara/chapter-locked.html'), [empty]: fixture('madara/chapter-empty.html') });
    await expect(src.chapter(ctx, locked)).rejects.toMatchObject({ code: 'CHAPTER_LOCKED', diagnostics: { steps: expect.arrayContaining([expect.objectContaining({ ok: false })]) } });
    const e = await src.chapter(ctx, empty).catch((x) => x);
    expect(['EMPTY_CONTENT', 'CONTENT_TOO_SHORT']).toContain(e.code);
    expect(e.diagnostics.steps.length).toBeGreaterThan(1);
    src.dispose();
  });
});
