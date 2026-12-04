/**
 * NovelPub / LightNovelPub layout.
 *
 * Search posts to `/lnsearchlive` with the `__LNRequestVerifyToken` from the search form and
 * answers JSON holding an HTML fragment. The chapter list is on `<novel>/chapters`, paginated as
 * `/chapters/page-N`. Chapter text is `.chapter-content`, interleaved with ad containers and
 * `<div>` wrappers that are all removed, with `.chapternav` previous/next links.
 *
 * Ported from lightnovel-crawler's novelpub template (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS, SCRIPT_HELPERS } from './common';
import type { WebsiteCrawler } from './types';

export const novelpub: WebsiteCrawler = {
  id: 'novelpub',
  name: 'NovelPub-style',
  description: 'NovelPub / LightNovelPub layouts (token search, "/chapters/page-N" lists).',
  domains: [],
  fingerprint: {
    selectors: [
      ['article#novel', 0.35],
      ['#chapter-article', 0.35],
      ['.novel-header .novel-title', 0.15],
      ['#novelSearchForm', 0.25],
      ['.pagination-container', 0.15],
      ['.chapternav', 0.1],
    ],
    html: [['__LNRequestVerifyToken|lnsearchlive', 0.35]],
    url: [['/chapters/page-\\d+', 0.2]],
    threshold: 0.6,
  },
  params: {},
  definition: {
    rateLimit: { requests: 1, perSeconds: 3 },
    novel: {
      title: 'article#novel .novel-title',
      cover: ['article#novel figure.cover > img@data-src', 'article#novel figure.cover > img@src'],
      author: "article#novel span[itemprop='author']",
      genres: { select: 'article#novel .categories a', all: true },
      tags: { select: 'article#novel .tags a, #info .tags a', all: true },
      description: 'article#novel .summary .content',
      status: ["xpath://*[contains(@class,'header-stats')]//span[contains(.,'Status')]/strong"],
    },
    chapterList: { order: 'asc' },
    chapter: {
      content: '.chapter-content',
      title: ['.chapter-title', 'span.chapter-title'],
      remove: [...COMMON_REMOVE, 'div', '.adsbox', '.ad-container', 'p > strong > strong', '.OUTBRAIN', 'p[class]', '.ad', 'p:nth-child(1) > strong', '.noveltopads', '.chadsticky'],
      filters: NAV_LINE_FILTERS,
      next: ['.chapternav a.nextchap@href', 'a.button.nextchap@href'],
      prev: ['.chapternav a.prevchap@href', 'a.button.prevchap@href'],
    },
    script: SCRIPT_HELPERS + `
async function search(query, page) {
  var form = await fetchDoc(baseUrl + '/search');
  var token = selectOne('#novelSearchForm input[name="__LNRequestVerifyToken"]', form);
  if (!token) throw new Error('No request verification token on the search page');
  var res = await fetchText(baseUrl + '/lnsearchlive', {
    form: { inputContent: query },
    headers: { lnrequestverifytoken: token.attrs.value, referer: baseUrl + '/search' },
  });
  var view = parse(JSON.parse(res.text).resultview || '', baseUrl + '/search');
  var items = select('.novel-list .novel-item a', view).map(function (a) {
    var t = selectOne('.novel-title', a);
    var img = selectOne('img', a);
    return { url: a.attrs.href, title: t ? t.text : a.attrs.title, cover: img && (img.attrs['data-src'] || img.attrs.src), latestChapter: select('.novel-stats', a).map(function (s) { return s.text; }).join(' | ') };
  });
  return { items: items, hasNext: false };
}
async function getChapterList(novelUrl, doc) {
  var listUrl = __trimSlash(novelUrl).replace(/\\/chapters(\\/page-\\d+)?$/, '') + '/chapters';
  var first = await fetchDoc(listUrl);
  var out = __anchors(select('ul.chapter-list li a', first));
  var count = 1;
  select('.pagination-container li a[href]', first).forEach(function (a) {
    var m = /page[-,=](\\d+)/.exec(a.attrs.href);
    if (m) count = Math.max(count, parseInt(m[1], 10));
  });
  for (var p = 2; p <= count; p++) {
    var d = await fetchDoc(listUrl + '/page-' + p);
    out = out.concat(__anchors(select('ul.chapter-list li a', d)));
  }
  return out;
}
`,
  },
};
