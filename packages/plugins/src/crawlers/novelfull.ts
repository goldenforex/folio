/**
 * NovelFull / ReadNovelFull layout.
 *
 * Novel pages keep metadata in `.info` rows ("Author:", "Genre:", "Status:") and the novel id
 * in `#rating[data-novel-id]`. The full chapter list comes from `/ajax/chapter-archive?novelId=`
 * (newer builds: `/ajax-chapter-option?novelId=`, answering a `<select>` of options); without an
 * id the paginated `ul.list-chapter` on the novel page is used. Chapter text is `#chr-content`
 * (older builds `#chapter-content`), with `#prev_chap` / `#next_chap` buttons and inline ad divs.
 *
 * Ported from lightnovel-crawler's novelfull template (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS, SCRIPT_HELPERS } from './common';
import type { WebsiteCrawler } from './types';

export const novelfull: WebsiteCrawler = {
  id: 'novelfull',
  name: 'NovelFull-style',
  description: 'NovelFull / ReadNovelFull layouts ("#list-page", "ul.list-chapter", "/ajax/chapter-archive").',
  domains: [],
  fingerprint: {
    selectors: [
      ['#rating[data-novel-id]', 0.4],
      ['ul.list-chapter', 0.3],
      ['#list-chapter', 0.2],
      ['.desc-text', 0.15],
      ['#chr-content', 0.45],
      ['#next_chap, #prev_chap', 0.2],
      ['.col-truyen-main, #truyen', 0.2],
    ],
    html: [['ajaxChapterOptionUrl|chapter-archive', 0.3]],
    threshold: 0.6,
  },
  params: { chapterListOnNovelPage: false },
  definition: {
    urls: { trailingSlash: 'keep' },
    search: {
      url: '{baseUrl}/search?keyword={query}&page={page}',
      list: ['#list-page .row', '.list-novel .row'],
      link: "h3[class*='title'] > a@href",
      title: ["h3[class*='title'] > a@title", "h3[class*='title'] > a"],
      cover: 'img@src',
      latestChapter: ['span.chapter', '.text-info a'],
    },
    novel: {
      title: ['h3.title', 'h1.title'],
      cover: ['.book img@src'],
      author: ".info a[href*='/a/'], .info a[href*='/au/'], .info a[href*='author']",
      description: ['.desc-text'],
      // rows are <li> on some builds and <div> on others: match any element whose <h3> names the field
      genres: { select: "xpath://*[contains(@class,'info')]//*[h3[contains(.,'Genre')]]//a", all: true },
      tags: { select: "xpath://*[contains(@class,'info')]//*[h3[contains(.,'Tag')]]//a", all: true },
      altTitles: { select: "xpath://*[contains(@class,'info')]//*[h3[contains(.,'Alternative')]]", split: ',' },
      status: "xpath://*[contains(@class,'info')]//*[h3[contains(.,'Status')]]//a",
    },
    chapterList: {
      list: 'ul.list-chapter > li > a[href]',
      url: 'css:self@href',
      title: ['css:self@title', 'css:self'],
      order: 'asc',
      pagination: { next: ['ul.pagination li.next a@href', 'li.next a@href'] },
    },
    chapter: {
      title: ['a.chr-title', '.chr-title', 'h2 .chapter-title', '.chapter-title'],
      content: ['#chr-content', '#chapter-content'],
      remove: [...COMMON_REMOVE, 'div[id^="pf-"]', '.ads', '.ad-insert', '.ads-holder', 'div[align="center"] > script', '.chr-nav-top', '.chr-nav-bottom'],
      filters: [...NAV_LINE_FILTERS, '^\\s*If you find any errors \\(.*\\), please let us know'],
      next: ['#next_chap@href', 'a.next_chap@href'],
      prev: ['#prev_chap@href', 'a.prev_chap@href'],
    },
    script: SCRIPT_HELPERS + `
async function getChapterList(novelUrl, doc) {
  if (params.chapterListOnNovelPage) return null;
  var rating = selectOne('#rating[data-novel-id]', doc);
  if (!rating) return null; // no novel id: read the paginated list on the page (rules + pagination)
  var id = rating.attrs['data-novel-id'];
  var path = /ajaxChapterOptionUrl\\s*=/.test(pageHtml(doc)) ? '/ajax-chapter-option?novelId=' : '/ajax/chapter-archive?novelId=';
  var list = await fetchDoc(baseUrl + path + encodeURIComponent(id));
  return __anchors(select('ul.list-chapter > li > a[href], select > option[value]', list));
}
`,
  },
};
