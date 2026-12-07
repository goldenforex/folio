/**
 * Blogger-hosted sites where a novel is a label and each chapter a post.
 *
 * The chapter list comes from the label's JSON feed (`feeds/posts/summary/-/<label>?alt=json`),
 * read in batches by `start-index` until `openSearch$totalResults` is reached, then reversed to
 * oldest first. An info post titled exactly like the novel is left out. Chapter text is
 * `.post-body`, with Blogger's "Newer Post" / "Older Post" links as next / previous.
 *
 * Ported from lightnovel-crawler's Blogger approach (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS } from './common';
import type { WebsiteCrawler } from './types';

export const blogger: WebsiteCrawler = {
  id: 'blogger',
  name: 'Blogger label = novel',
  description: 'Blogger-hosted sites where a novel is a label and each chapter a post; read through the Blogger JSON feed.',
  domains: [],
  fingerprint: {
    selectors: [
      ['meta[name="generator"][content="Blogger"], meta[name="generator"][content="blogger"]', 0.45],
      ['link[rel="alternate"][href*="/feeds/posts/default"]', 0.25],
      ['.post-body', 0.1],
    ],
    html: [['www\\.blogger\\.com/static|blogger\\.com/feeds|BloggerSans', 0.2]],
    url: [['/search/label/', 0.3]],
    threshold: 0.6,
  },
  params: { pageSize: 500, nonNovelLabels: ['chapter', 'chapters', 'bölüm', 'bolum', 'project', 'projects', 'announcement', 'announcements', 'news', 'update', 'updates', 'release', 'releases'] },
  definition: {
    rateLimit: { requests: 1, perSeconds: 1 },
    urls: { stripParams: ['m', 'showComment'] },
    chapterList: { order: 'asc' },
    chapter: {
      title: ['h3.post-title', '.post-title', 'h1.entry-title'],
      content: ['.post-body', '.entry-content'],
      remove: [...COMMON_REMOVE, '.post-share-buttons', '.post-footer', '.blog-pager'],
      filters: NAV_LINE_FILTERS,
      next: ['a.blog-pager-newer-link@href', '#Blog1_blog-pager-newer-link@href'],
      prev: ['a.blog-pager-older-link@href', '#Blog1_blog-pager-older-link@href'],
    },
    script: `
function __feed(path, q) { return baseUrl + '/' + path + '?alt=json&' + q; }
function __label(url) {
  var m = /\\/search\\/label\\/([^/?#&]+)/.exec(url);
  if (!m) throw new Error('Not a label URL: ' + url);
  return m[1];
}
function __name(label) { return decodeURIComponent(label).replace(/\\+/g, ' ').trim(); }
async function search(query, page) {
  var feed = (await fetchJson(__feed('feeds/posts/summary', 'max-results=0'))).feed || {};
  var needle = query.trim().toLowerCase();
  var skip = params.nonNovelLabels.map(function (s) { return s.toLowerCase(); });
  var items = (feed.category || []).map(function (c) { return c.term; }).filter(function (t) {
    return t && skip.indexOf(t.trim().toLowerCase()) < 0 && t.toLowerCase().indexOf(needle) >= 0;
  }).map(function (t) { return { url: baseUrl + '/search/label/' + encodeURIComponent(t), title: t }; });
  return { items: items, hasNext: false };
}
function getNovel(url, doc) { return { title: __name(__label(url)), tags: [] }; }
async function getChapterList(novelUrl, doc) {
  var label = __label(novelUrl);
  var name = __name(label).toLowerCase();
  var entries = [], start = 1;
  while (true) {
    var feed = (await fetchJson(__feed('feeds/posts/summary/-/' + label, 'max-results=' + params.pageSize + '&start-index=' + start), { fresh: true })).feed || {};
    var batch = feed.entry || [];
    entries = entries.concat(batch);
    var total = parseInt(((feed['openSearch$totalResults'] || {})['$t']) || '0', 10);
    if (!batch.length || entries.length >= total) break;
    start += batch.length;
  }
  return entries.reverse().map(function (e) {
    var link = (e.link || []).filter(function (l) { return l.rel === 'alternate' && l.href; })[0];
    var title = ((e.title || {})['$t'] || '').trim();
    var parts = title.split(/\\s+[-–—]\\s+/);
    if (parts.length > 1 && /^\\s*(chapter|ch\\.?|episode|ep\\.?|part|vol)\\b/i.test(parts.slice(1).join(' - '))) title = parts.slice(1).join(' - ').trim();
    return link && title.toLowerCase() !== name ? { url: link.href, title: title } : null;
  }).filter(Boolean);
}
`,
  },
};
