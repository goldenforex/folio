/**
 * NovelMTL layout.
 *
 * Search is a POST form on `/search.html` whose hidden fields must be sent back. Novel pages
 * show `.novel-info` metadata and the first page of `ul.chapter-list`; further pages are
 * `?page=N` links in `#chapters .pagination`, the last link giving the page count. Chapters are
 * `.chapter-content` with `.chapternav` previous/next links.
 *
 * Ported from lightnovel-crawler's novelmtl template (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS, SCRIPT_HELPERS } from './common';
import type { WebsiteCrawler } from './types';

export const novelmtl: WebsiteCrawler = {
  id: 'novelmtl',
  name: 'NovelMTL-style',
  description: 'NovelMTL-like layouts (POST search form, paginated "ul.chapter-list").',
  domains: [],
  fingerprint: {
    selectors: [
      ['.novel-info .novel-title', 0.35],
      ['#chapters .pagination', 0.3],
      ['ul.chapter-list', 0.15],
      ['.search-container form[method="post"]', 0.2],
      ['.chapter-content', 0.15],
      ['.chapternav', 0.15],
    ],
    html: [['/e/search/index\\.php', 0.3]],
    threshold: 0.6,
  },
  params: {},
  definition: {
    rateLimit: { requests: 1, perSeconds: 1.4 },
    novel: {
      title: '.novel-info .novel-title',
      cover: ['#novel figure.cover img@data-src', '#novel figure.cover img@src'],
      author: '.novel-info .author span[itemprop="author"]',
      genres: { select: '.categories a', all: true },
      description: '.summary .content',
      status: ["xpath://*[contains(@class,'header-stats')]//span[contains(.,'Status')]/strong", '.header-stats .ongoing', '.header-stats .completed'],
    },
    chapterList: { order: 'asc' },
    chapter: {
      content: '.chapter-content',
      title: ['.chapter-title', '.titles h2'],
      remove: [...COMMON_REMOVE, '.adsbox', '.ad-container'],
      filters: NAV_LINE_FILTERS,
      next: ['.chapternav a.nextchap@href', 'a.nextchap@href'],
      prev: ['.chapternav a.prevchap@href', 'a.prevchap@href'],
    },
    script: SCRIPT_HELPERS + `
async function search(query, page) {
  var doc = await fetchDoc(baseUrl + '/search.html');
  var f = selectOne('.search-container form[method="post"]', doc);
  if (!f) throw new Error('No search form on ' + baseUrl + '/search.html');
  var data = {};
  select('input', f).forEach(function (i) { if (i.attrs.name) data[i.attrs.name] = i.attrs.value || ''; });
  data.keyboard = query;
  var res = await fetchDoc(resolve(f.attrs.action, baseUrl + '/search.html'), { form: data });
  var items = select('ul.novel-list .novel-item a', res).map(function (a) {
    var t = selectOne('.novel-title', a);
    var img = selectOne('img', a);
    var stats = select('.novel-stats', a).map(function (s) { return s.text; }).join(' | ');
    return { url: a.attrs.href, title: t ? t.text : a.attrs.title, cover: img && (img.attrs['data-src'] || img.attrs.src), latestChapter: stats };
  });
  return { items: items, hasNext: false };
}
async function getChapterList(novelUrl, doc) {
  var out = __anchors(select('ul.chapter-list li a', doc));
  var pages = select('#chapters .pagination a[href]', doc);
  if (!pages.length) return out;
  var last = resolve(pages[pages.length - 1].attrs.href, novelUrl);
  var m = /[?&]page=(\\d+)/.exec(last);
  var count = m ? parseInt(m[1], 10) : 1;
  for (var p = 1; p <= count; p++) {
    var url = /[?&]page=\\d+/.test(last) ? last.replace(/([?&]page=)\\d+/, '$1' + p) : last;
    var d = await fetchDoc(url);
    out = out.concat(__anchors(select('ul.chapter-list li a', d)));
  }
  return out;
}
`,
  },
};
