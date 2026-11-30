import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  Page,
  extractNovelMetadata,
  extractChapterList,
  extractChapterListAll,
  extractChapterPage,
  extractChapter,
  extractListing,
  analyzePage,
  evalString,
  evalStrings,
  parseChapterNumber,
  parseDate,
  chineseToNumber,
  isExtractionError,
  ExtractionError,
  validateRule,
} from '../src/index';

const fx = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8');
const page = (name: string, url: string) => new Page(fx(name), url);

function expectExtractionError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(isExtractionError(e)).toBe(true);
    expect((e as ExtractionError).code).toBe(code);
    expect((e as ExtractionError).diagnostics.steps.length).toBeGreaterThan(0);
    return e as ExtractionError;
  }
  throw new Error(`expected ExtractionError ${code}`);
}

describe('selector language', () => {
  const p = page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/');

  it('evaluates CSS with attributes, XPath, meta and fallbacks', () => {
    expect(evalString(p, p.document, '.post-title h1')).toBe('The Lantern Keeper');
    expect(evalString(p, p.document, '.author-content a@href')).toBe('/novel-author/mei-lin/');
    expect(evalString(p, p.document, 'xpath://div[@class="post-title"]/h1/text()')).toBe('The Lantern Keeper');
    expect(evalString(p, p.document, 'xpath:count(//li[@class="wp-manga-chapter"])')).toBe('6');
    expect(evalString(p, p.document, 'meta:og:image')).toBe('https://moonlit.example/wp-content/uploads/lantern-og.jpg');
    expect(evalString(p, p.document, ['.does-not-exist', 'h1'])).toBe('The Lantern Keeper');
    expect(evalStrings(p, p.document, { select: '.genres-content a', all: true })).toEqual(['Fantasy', 'Mystery', 'Slice of Life']);
  });

  it('applies regex, replace and split transforms', () => {
    expect(evalString(p, p.document, { select: 'title', regex: '^(.*?)\\s+–' })).toBe('The Lantern Keeper');
    expect(evalStrings(p, p.document, { select: '.summary-content', split: ';' })).toEqual(['Keeper of Lanterns', '守灯人']);
    expect(evalString(p, p.document, { select: 'h1', replace: [['Lantern', 'Lamp']] })).toBe('The Lamp Keeper');
  });

  it('reads lazy-loaded image sources', () => {
    expect(evalString(p, p.document, '.summary_image img@src')).toBe('/wp-content/uploads/lantern-cover.jpg');
  });

  it('extracts JSON-LD and embedded JSON values', () => {
    const j = page('jsonld-novel.html', 'https://quillhaven.example/book/ashes-of-aurelia');
    expect(evalString(j, j.document, 'jsonld:Book.author.name')).toBe('J. R. Callow');
    expect(evalStrings(j, j.document, { select: 'jsonld:Book.genre', all: true })).toEqual(['Fantasy', 'Drama']);
    const n = page('nextjs-chapter.html', 'https://quillhaven.example/book/ashes-of-aurelia/c/1');
    expect(evalString(n, n.document, 'json:script#__NEXT_DATA__::props.pageProps.chapter.title')).toBe('Chapter 1: Embers');
    expect(evalString(n, n.document, 'json:script#__NEXT_DATA__::**.next')).toBe('/book/ashes-of-aurelia/c/2');
  });

  it('reports invalid rules', () => {
    expect(validateRule({ select: 'h1', regex: '(' }, 'title')).toHaveLength(1);
    expect(validateRule('json:', 'x')[0]).toMatch(/locator/);
    expect(validateRule('regex:/(/', 'x')[0]).toMatch(/Invalid regular expression/);
    expect(validateRule('h1', 'x')).toEqual([]);
  });
});

describe('novel metadata', () => {
  it('auto-detects WordPress/Madara style metadata without rules', () => {
    const p = page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/');
    const { data, diagnostics } = extractNovelMetadata(p);
    expect(data.title).toBe('The Lantern Keeper');
    expect(data.author).toBe('Mei Lin');
    expect(data.coverUrl).toBe('https://moonlit.example/wp-content/uploads/lantern-og.jpg');
    expect(data.description).toContain('harbour town');
    expect(data.description).toContain('dark & forgotten');
    expect(data.description).toContain('\n\n');
    expect(data.genres).toEqual(['Fantasy', 'Mystery', 'Slice of Life']);
    expect(data.tags).toEqual(['Lanterns', 'Small Town']);
    expect(data.status).toBe('ongoing');
    expect(data.altTitles).toEqual(['Keeper of Lanterns', '守灯人']);
    expect(diagnostics.sources.title).toBeDefined();
  });

  it('prefers configured rules over heuristics', () => {
    const p = page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/');
    const { data, diagnostics } = extractNovelMetadata(p, { rules: { cover: '.summary_image img@src', status: '.post-status .summary-content', statusMap: { ongoing: 'hiatus' } } });
    expect(data.coverUrl).toBe('https://moonlit.example/wp-content/uploads/lantern-cover.jpg');
    expect(diagnostics.sources.cover).toBe('rule');
    expect(data.status).toBe('hiatus');
  });

  it('reads JSON-LD Book metadata', () => {
    const p = page('jsonld-novel.html', 'https://quillhaven.example/book/ashes-of-aurelia');
    const { data, diagnostics } = extractNovelMetadata(p);
    expect(data).toMatchObject({
      title: 'Ashes of Aurelia',
      author: 'J. R. Callow',
      coverUrl: 'https://cdn.quillhaven.example/covers/aurelia.webp',
      status: 'completed',
      genres: ['Fantasy', 'Drama'],
      altTitles: ["Aurelia's Ashes", 'AoA'],
    });
    expect(data.tags).toEqual(['alchemy', 'rebuilding', 'female lead']);
    expect(diagnostics.sources.title).toBe('json-ld');
  });

  it('strips "Label:" prefixes from rule values and splits single-value lists', () => {
    const p = new Page('<h1>X</h1><p class="a">作者：Priya N</p><p class="g">类型：Science Fiction / Comedy</p>', 'https://a.example/');
    const { data } = extractNovelMetadata(p, { rules: { author: '.a', genres: '.g' } });
    expect(data.author).toBe('Priya N');
    expect(data.genres).toEqual(['Science Fiction', 'Comedy']);
  });

  it('throws NO_TITLE with diagnostics for pages without a title', () => {
    const p = new Page('<html><body><div></div></body></html>', 'https://x.example/');
    expectExtractionError(() => extractNovelMetadata(p), 'NO_TITLE');
  });
});

describe('chapter list', () => {
  it('auto-detects chapter links, parses numbers/dates and reverses to ascending order', () => {
    const p = page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/');
    const { data } = extractChapterList(p);
    expect(data.map((c) => c.title)).toEqual([
      'Prologue',
      'Chapter 1 - Fog',
      "Chapter 2 - The Keeper's Key",
      'Chapter 3 - A Name in the Ledger',
      'Chapter 4 - Salt and Smoke',
      'Chapter 5 - The Drowned Bell',
    ]);
    expect(data[1]).toMatchObject({ number: 1, url: 'https://moonlit.example/novel/the-lantern-keeper/chapter-1/' });
    expect(data[0].number).toBeNull();
    expect(data[5].publishedAt).toBe('2024-03-05T00:00:00.000Z');
  });

  it('uses list rules when configured', () => {
    const p = page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/');
    const { data, diagnostics } = extractChapterList(p, { rules: { list: 'li.wp-manga-chapter', url: 'a@href', title: 'a', date: '.chapter-release-date', order: 'desc' } });
    expect(data).toHaveLength(6);
    expect(data[0].title).toBe('Prologue');
    expect(diagnostics.sources.chapters).toBe('rule');
  });

  it('follows chapter list pagination', async () => {
    const first = page('jsonld-novel.html', 'https://quillhaven.example/book/ashes-of-aurelia');
    const loaded: string[] = [];
    const res = await extractChapterListAll(first, async (url) => {
      loaded.push(url);
      return page('jsonld-novel-p2.html', url);
    });
    expect(loaded).toEqual(['https://quillhaven.example/book/ashes-of-aurelia?page=2']);
    expect(res.data.map((c) => c.number)).toEqual([1, 2, 3, 4, 5]);
    expect(res.data[3].publishedAt).toBe('2023-11-22T10:00:00.000Z');
  });

  it('removes duplicate chapters', () => {
    const html = `<ul><li><a href="/c/1">Chapter 1</a></li><li><a href="/c/2">Chapter 2</a></li><li><a href="/c/2#top">Chapter 2</a></li><li><a href="/c/3">Chapter 3</a></li></ul>`;
    const { data } = extractChapterList(new Page(html, 'https://d.example/n'));
    expect(data.map((c) => c.number)).toEqual([1, 2, 3]);
  });
});

describe('chapter content', () => {
  it('extracts and cleans a WordPress chapter', () => {
    const p = page('wp-chapter.html', 'https://moonlit.example/novel/the-lantern-keeper/chapter-2/');
    const { data, diagnostics } = extractChapterPage(p, { rules: { filters: ['^Read the latest chapters at'] } });
    expect(data.title).toBe("Chapter 2 - The Keeper's Key");
    // ads, scripts, hidden copies, comments and navigation are gone
    expect(data.html).not.toMatch(/googletag|adsbygoogle|Stolen from|comments|Previous Chapter|Read the latest/);
    // duplicate paragraph collapsed; entities decoded; emphasis preserved; scene break kept
    expect(data.text.match(/oil the lock first/g)).toHaveLength(1);
    expect(data.text).toContain('“You’ll want to oil the lock first,”');
    expect(data.html).toContain('<em>locks do not sulk</em>');
    expect(data.html).toContain('<strong>did</strong>');
    expect(data.html).toContain('<hr>');
    expect(data.text).toContain('one hundred and twelve');
    // title is not repeated as the first paragraph
    expect(data.text.startsWith('The key was colder')).toBe(true);
    expect(data.nextUrl).toBe('https://moonlit.example/novel/the-lantern-keeper/chapter-3/');
    expect(data.prevUrl).toBe('https://moonlit.example/novel/the-lantern-keeper/chapter-1/');
    expect(diagnostics.sources.content).toMatch(/semantic/);
    expect(data.paragraphs).toBe(5);
  });

  it('turns <br>-separated text in malformed HTML into paragraphs', () => {
    const p = page('br-chapter.html', 'https://qingyun.example/book/88/12.html');
    const { data } = extractChapterPage(p);
    expect(data.title).toBe('第十二章 夜雨');
    expect(data.html).not.toContain('show_ad');
    const paras = data.text.split('\n\n');
    expect(paras[0]).toBe('The rain began after midnight, soft at first, then hard enough to drum on the tiles like impatient fingers.');
    expect(paras).toContain('"You are awake," said the girl at the door. It was not a question.');
    expect(data.text).toContain('lamp unlit & watched');
    expect(data.html).toContain('<strong>bold text that never closes</strong>');
    expect(data.nextUrl).toBe('https://qingyun.example/book/88/13.html');
    expect(data.prevUrl).toBe('https://qingyun.example/book/88/11.html');
    expect(parseChapterNumber(data.title!).number).toBe(12);
  });

  it('falls back to embedded JSON when the HTML is a script shell', () => {
    const p = page('nextjs-chapter.html', 'https://quillhaven.example/book/ashes-of-aurelia/c/1');
    const { data, diagnostics } = extractChapterPage(p);
    expect(diagnostics.sources.content).toBe('embedded-json');
    expect(data.text).toContain('The city burned for three days.');
    expect(data.html).toContain('<em>Still warm</em>');
    // failed strategies are recorded before the winning one
    expect(diagnostics.steps.some((s) => !s.ok)).toBe(true);
  });

  it('finds content in unlabelled markup with the density heuristic', () => {
    const p = page('generic-article.html', 'https://winter.example/s/winter/9');
    const { data, diagnostics } = extractChapterPage(p);
    expect(diagnostics.sources.content).toMatch(/heuristic|readability/);
    expect(data.paragraphs).toBe(4);
    expect(data.text).not.toContain('Popular');
    expect(data.text).not.toContain('Contact');
    expect(data.nextUrl).toBe('https://winter.example/s/winter/10');
  });

  it('merges a chapter split across several pages', async () => {
    const urls: Record<string, string> = {
      'https://brasswood.example/2024/05/clockwork-orchard-part-3/2/': 'paged-2.html',
      'https://brasswood.example/2024/05/clockwork-orchard-part-3/3/': 'paged-3.html',
    };
    const first = page('paged-1.html', 'https://brasswood.example/2024/05/clockwork-orchard-part-3/');
    const loaded: string[] = [];
    const { data } = await extractChapter(first, async (u) => {
      loaded.push(u);
      return page(urls[u], u);
    });
    expect(loaded).toEqual(Object.keys(urls));
    expect(data.pages).toBe(3);
    expect(data.text).toContain('eleven thousand trees');
    expect(data.text).toContain('sixty-two');
    expect(data.text).toContain('tick in time with him');
    expect(data.text).not.toContain('Pages:');
    expect(data.nextUrl).toBe('https://brasswood.example/2024/05/clockwork-orchard-part-4/');
  });

  it('never returns an empty chapter: locked, blocked, JS-only and empty pages raise errors', () => {
    const locked = expectExtractionError(() => extractChapterPage(page('locked.html', 'https://p.example/c/88')), 'CHAPTER_LOCKED');
    expect(locked.message).toMatch(/does not bypass/);
    expectExtractionError(() => extractChapterPage(page('challenge.html', 'https://p.example/c/1')), 'BLOCKED');
    expectExtractionError(() => extractChapterPage(page('empty-shell.html', 'https://p.example/c/1')), 'JS_REQUIRED');
    const e = expectExtractionError(() => extractChapterPage(new Page('<html><body><p>Hi.</p></body></html>', 'https://p.example/c/1')), 'CONTENT_TOO_SHORT');
    expect(e.diagnostics.steps.map((s) => s.strategy).join(' ')).toMatch(/semantic|heuristic|readability/);
  });

  it('reports a broken content rule but still recovers through fallbacks', () => {
    const p = page('wp-chapter.html', 'https://moonlit.example/novel/the-lantern-keeper/chapter-2/');
    const { diagnostics, data } = extractChapterPage(p, { rules: { content: ['.no-such-container', '#also-missing'] } });
    expect(diagnostics.steps[0]).toMatchObject({ ok: false, detail: 'selector matched nothing' });
    expect(data.paragraphs).toBeGreaterThan(3);
  });

  it('supports source-specific parser strategies', () => {
    const p = new Page('<html><body><div data-x="1"><p>Short</p></div></body></html>', 'https://p.example/c');
    const { data, diagnostics } = extractChapterPage(p, {
      strategies: [{ name: 'custom', run: () => '<p>' + 'Custom parsed text. '.repeat(10) + '</p>' }],
    });
    expect(diagnostics.sources.content).toBe('parser custom');
    expect(data.text).toContain('Custom parsed text.');
  });
});

describe('listings and analysis', () => {
  it('detects search result cards', () => {
    const p = page('search.html', 'https://nook.example/search?keyword=sword');
    const { data } = extractListing(p);
    expect(data).toHaveLength(3);
    expect(data[1]).toMatchObject({ title: 'The Last Sword Saint', url: 'https://nook.example/n/the-last-sword-saint', coverUrl: 'https://nook.example/covers/saint.jpg', author: 'Rowan Vale', latestChapter: 'Chapter 42' });
  });

  it('analyses a novel page and suggests rules', () => {
    const a = analyzePage(page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/'));
    expect(a.pageType).toBe('novel');
    expect(a.novel?.data.title).toBe('The Lantern Keeper');
    expect(a.chapterGroups[0].chapterLike).toBe(6);
    expect(a.suggestedRules.chapterList?.list).toContain('ul.main');
    // the suggested rule must actually work
    const again = extractChapterList(page('wp-novel.html', 'https://moonlit.example/novel/the-lantern-keeper/'), { rules: a.suggestedRules.chapterList });
    expect(again.data).toHaveLength(6);
  });

  it('analyses chapter pages, search forms and blocked sites', () => {
    const c = analyzePage(page('wp-chapter.html', 'https://moonlit.example/novel/the-lantern-keeper/chapter-2/'));
    expect(c.pageType).toBe('chapter');
    expect(c.suggestedRules.chapter?.content).toBe('.reading-content .text-left');
    const s = analyzePage(page('search.html', 'https://nook.example/search?keyword=sword'));
    expect(s.search).toEqual({ method: 'GET', url: 'https://nook.example/search?type=novel&keyword={query}' });
    expect(s.listing?.count).toBe(3);
    const b = analyzePage(page('challenge.html', 'https://p.example/'));
    expect(b.blocked?.code).toBe('BLOCKED');
  });
});

describe('number and date parsing', () => {
  it('parses chapter numbers in many formats', () => {
    expect(parseChapterNumber('Chapter 12.5: Interlude').number).toBe(12.5);
    expect(parseChapterNumber('Vol. 3 Ch. 7 - Rain')).toEqual({ number: 7, volume: 3 });
    expect(parseChapterNumber('第一百二十三章 风').number).toBe(123);
    expect(parseChapterNumber('42 - The Answer').number).toBe(42);
    expect(parseChapterNumber('Prologue').number).toBeNull();
    expect(parseChapterNumber('Some title', 'https://x.example/novel/foo/chapter-88/').number).toBe(88);
    expect(chineseToNumber('十五')).toBe(15);
    expect(chineseToNumber('两千零五')).toBe(2005);
  });

  it('parses absolute and relative dates', () => {
    const now = new Date('2024-06-10T12:00:00Z');
    expect(parseDate('March 5, 2024')).toBe('2024-03-05T00:00:00.000Z');
    expect(parseDate('5 March 2024')).toBe('2024-03-05T00:00:00.000Z');
    expect(parseDate('2024/03/05')).toBe('2024-03-05T00:00:00.000Z');
    expect(parseDate('2 days ago', now)).toBe('2024-06-08T12:00:00.000Z');
    expect(parseDate('not a date')).toBeNull();
  });
});
