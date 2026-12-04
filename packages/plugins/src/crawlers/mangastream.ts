/**
 * MangaStream-family WordPress themes ("LightNovel" / Themesia themes used by many novel sites).
 *
 * Series pages hold metadata in `.spe` rows and the episode list in `.eplister`, usually newest
 * first: the first chapter carries `data-num="1"` or the `tseplsfrst` class, which tells the
 * order. Chapter text is `#readernovel` / `#readerarea` (older builds `.entry-content`) with
 * `.naveps` previous/next links.
 *
 * Ported from lightnovel-crawler's mangastream template (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS, WP_LOGIN } from './common';
import type { WebsiteCrawler } from './types';

export const mangastream: WebsiteCrawler = {
  id: 'mangastream',
  name: 'MangaStream / LightNovel WordPress themes',
  description: 'WordPress "MangaStream"-family themes used by many novel sites (".eplister" chapter lists).',
  domains: [],
  fingerprint: {
    selectors: [
      ['.eplister', 0.5],
      ['#readerarea, #readernovel', 0.4],
      ['.bixbox', 0.15],
      ['.naveps', 0.2],
      ['.spe', 0.1],
      ['.epheader, .epcontent', 0.15],
    ],
    html: [['themesia|wp-content/themes/(lightnovel|mangastream|mangareader)', 0.3]],
    threshold: 0.6,
  },
  params: {},
  definition: {
    login: WP_LOGIN,
    urls: { trailingSlash: 'add' },
    search: {
      url: '{baseUrl}/?s={query}',
      list: ['.listupd > article', '.listupd .bsx'],
      link: ['a.tip@href', 'a@href'],
      title: ['h2', 'span.ntitle', '.tt', 'a.tip', 'a@title'],
      cover: 'img@src',
      latestChapter: 'span.nchapter',
    },
    novel: {
      title: 'h1.entry-title',
      // the page's own cover first: og:image is often a cropped social-media banner
      cover: ['.thumbook img@src', '.sertothumb img@src', '.thumb img@src', 'meta:og:image'],
      author: [".spe a[href*='/writer/']", "xpath://*[contains(@class,'spe')]//span[contains(.,'Author')]/a"],
      genres: { select: ".genxed a, .sertogenre a, .mgen a", all: true },
      tags: { select: ".bottom.tags a[href*='/tag/']", all: true },
      description: ['.entry-content[itemprop="description"]', '.synp .entry-content', '.entry-content'],
      status: ["xpath://*[contains(@class,'spe')]//span[contains(.,'Status')]", '.sertostat span'],
    },
    chapterList: { order: 'asc' },
    chapter: {
      content: ['#readernovel', '#readerarea', '.epcontent.entry-content', '.entry-content'],
      remove: [...COMMON_REMOVE, 'h3', '.kln', '.ads', '.chapterbody .bixbox'],
      filters: NAV_LINE_FILTERS,
      title: ['.epheader .entry-title', '.epl-title', 'h1.entry-title'],
      next: ['.naveps a[rel="next"]@href', 'a.ch-next-btn@href'],
      prev: ['.naveps a[rel="prev"]@href', 'a.ch-prev-btn@href'],
    },
    script: `
function getChapterList(novelUrl, doc) {
  var first = selectOne('.eplister li', doc);
  var cls = first ? (first.attrs['class'] || '') : '';
  var num = first ? (first.attrs['data-num'] || '0') : '0';
  var items = select('.eplister li a', doc).map(function (a) {
    var t = selectOne('.epl-title', a) || selectOne('.epl-num', a);
    return { url: a.attrs.href, title: (t ? t.text : a.text).trim() };
  });
  // the list starts with chapter 1 when its first entry is numbered 1 or marked as the first
  // chapter; otherwise it is newest first
  var ascending = num === '1' || cls.indexOf('tseplsfrst') >= 0;
  return ascending ? items : items.reverse();
}
`,
  },
};
