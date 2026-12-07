/**
 * Madara / WP-Manga: the WordPress theme behind a large share of novel sites.
 *
 * Novel pages carry metadata in `.post-content_item` rows; the chapter list is loaded by AJAX
 * (`<novel>/ajax/chapters/`, older versions `admin-ajax.php?action=manga_get_chapters`), newest
 * first. Chapters live in `.reading-content`, with `.nav-previous` / `.nav-next` links; the
 * "paged" reading style splits a chapter over `?style=paged` pages, so that parameter is dropped.
 *
 * Ported from lightnovel-crawler's madara template (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS, SCRIPT_HELPERS, WP_LOGIN } from './common';
import type { WebsiteCrawler } from './types';

export const madara: WebsiteCrawler = {
  id: 'madara',
  name: 'Madara / WP-Manga (WordPress)',
  description: 'WordPress sites on the Madara theme (".wp-manga-chapter" chapter lists, "/ajax/chapters/").',
  domains: [],
  fingerprint: {
    selectors: [
      ['li.wp-manga-chapter', 0.5],
      ['#manga-chapters-holder', 0.4],
      ['.summary_image', 0.15],
      ['.post-content_item', 0.15],
      ['.c-blog-post .reading-content, div.reading-content', 0.35],
      ['body.wp-manga-template, body[class*="manga-"]', 0.2],
    ],
    html: [
      ['wp-content/themes/madara', 0.5],
      ['wp-manga(-|_)', 0.2],
    ],
    threshold: 0.6,
  },
  params: { chapterListSelector: 'li.wp-manga-chapter a', listPath: 'novel', bodyFromParagraphs: false },
  definition: {
    login: WP_LOGIN,
    urls: { stripParams: ['style'], trailingSlash: 'add' },
    search: {
      url: '{baseUrl}/?s={query}&post_type=wp-manga&op=&author=&artist=&release=&adult=',
      list: '.c-tabs-item__content',
      link: ['.post-title h3 a@href', '.post-title h4 a@href'],
      title: ['.post-title h3 a', '.post-title h4 a'],
      cover: '.tab-thumb img@src',
      latestChapter: '.latest-chap .chapter a',
    },
    listings: ['popular', 'latest'],
    novel: {
      title: ['.post-title h1', '.post-title h3'],
      cover: ['.summary_image a img@src', '.summary_image img@src'],
      author: ['.author-content a[href*="manga-author"]', '.author-content a', '.author-content'],
      genres: { select: '.genres-content a', all: true },
      tags: { select: '.tags-content a', all: true },
      description: ['.description-summary .summary__content', '.description-summary', '.summary__content', '.manga-excerpt'],
      status: [
        "xpath://div[contains(@class,'post-content_item')][.//h5[contains(translate(.,'STATUS','status'),'status')]]//div[contains(@class,'summary-content')]",
        '.post-status .post-content_item:last-child .summary-content',
      ],
    },
    chapterList: { order: 'asc' },
    chapter: {
      title: ['ol.breadcrumb li.active', '#chapter-heading', '.wp-manga-chapter-title'],
      content: ['div.reading-content .text-left', 'div.reading-content .text-right', 'div.reading-content'],
      remove: [...COMMON_REMOVE, 'h3', 'a[href="javascript:void(0)"]', '.c-ads', '.chapter-warning'],
      filters: NAV_LINE_FILTERS,
      next: ['.nav-next a@href', 'a.next_page@href'],
      prev: ['.nav-previous a@href', 'a.prev_page@href'],
    },
    script: SCRIPT_HELPERS + `
function getNovel(url, doc) {
  remove('.post-title h1 span', doc);
  var h = selectOne('.post-title h1', doc);
  return h ? { title: h.text } : {};
}
async function listing(kind, page) {
  var order = kind === 'popular' ? 'views' : 'latest';
  var doc = await fetchDoc(baseUrl + '/' + params.listPath + '/page/' + page + '/?m_orderby=' + order);
  var items = select('.page-item-detail', doc).map(function (it) {
    var a = selectOne('.post-title a', it);
    var img = selectOne('img', it);
    return a && { url: a.attrs.href, title: a.text, cover: img && (img.attrs['data-src'] || img.attrs.src) };
  }).filter(Boolean);
  return { items: items, hasNext: !!selectOne('.nav-previous a, .wp-pagenavi a.nextpostslink, a.next', doc) };
}
// chapters of a list document, newest first as Madara serves them, with release dates when present
function __list(doc) {
  if (params.chapterListSelector !== 'li.wp-manga-chapter a') return __anchors(select(params.chapterListSelector, doc));
  return select('li.wp-manga-chapter', doc).map(function (li) {
    var a = selectOne('a', li);
    var d = selectOne('.chapter-release-date', li);
    return a && a.attrs.href ? { url: a.attrs.href, title: a.text.trim(), date: d ? d.text.trim() : undefined } : null;
  }).filter(Boolean);
}
async function getChapterList(novelUrl, doc) {
  var base = __trimSlash(novelUrl);
  try {
    var found = __list(await fetchDoc(base + '/ajax/chapters/', { method: 'POST', body: '' }));
    if (found.length) return found.reverse();
  } catch (e) { log('ajax/chapters failed: ' + e.message); }
  var holder = selectOne('#manga-chapters-holder[data-id]', doc);
  if (holder) {
    try {
      var found2 = __list(await fetchDoc(baseUrl + '/wp-admin/admin-ajax.php', { form: { action: 'manga_get_chapters', manga: holder.attrs['data-id'] } }));
      if (found2.length) return found2.reverse();
    } catch (e) { log('admin-ajax failed: ' + e.message); }
  }
  return __list(doc).reverse();
}
function getChapter(url, doc) {
  if (!params.bodyFromParagraphs) return null;
  return select('.reading-content p', doc).map(outerHtmlOf).join('');
}
`,
  },
};
