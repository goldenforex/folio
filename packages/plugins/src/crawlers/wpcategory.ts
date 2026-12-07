/**
 * WordPress blogs where a novel is a category and each chapter a post.
 *
 * Instead of scraping archive pages (paginated, newest first, with excerpts), the crawler reads
 * the WordPress REST API: the category by slug, then its posts oldest first, walking pages by
 * the `X-WP-TotalPages` header. A landing post linked from the category page ("Read") is left
 * out, and the novel's name is stripped from chapter titles.
 *
 * Ported from lightnovel-crawler's WordPress category approach (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS, WP_LOGIN } from './common';
import type { WebsiteCrawler } from './types';

export const wpcategory: WebsiteCrawler = {
  id: 'wpcategory',
  name: 'WordPress category = novel',
  description: 'WordPress sites where a novel is a category and each chapter a post; read through the WordPress REST API.',
  domains: [],
  fingerprint: {
    url: [['/category/[^/?#]+/?(\\?.*)?$', 0.35]],
    selectors: [
      ['body.category, body.archive.category', 0.3],
      ['link[rel="https://api.w.org/"]', 0.2],
    ],
    html: [['wp-content/|wp-includes/', 0.1]],
    threshold: 0.7,
  },
  params: { apiRoot: 'wp-json/wp/v2', novelUrlPattern: '/category/([^/?#]+)', postsPerPage: 100, landingLinkSelector: 'a.btn[href]' },
  definition: {
    login: WP_LOGIN,
    urls: { stripParams: ['amp', 'share'], rewrite: [['/amp/?$', '/']] },
    chapterList: { order: 'asc' },
    chapter: {
      title: ['h1.entry-title', '.entry-title'],
      content: ['.entry-content', 'article .post-content', 'article'],
      remove: [...COMMON_REMOVE, '#jp-post-flair', '.wpcnt', '.wpa', '.post-navigation', '.entry-footer', '.entry-meta'],
      filters: NAV_LINE_FILTERS,
      next: ['a[rel="next"]@href', '.nav-next a@href'],
      prev: ['a[rel="prev"]@href', '.nav-previous a@href'],
    },
    script: `
function __api(path) { return baseUrl + '/' + params.apiRoot + '/' + path; }
function __slug(url) {
  var m = new RegExp(params.novelUrlPattern).exec(url);
  if (!m) throw new Error('Not a category URL: ' + url);
  return m[1];
}
function __unescape(s) { return textOf(selectOne('body', parse('<p>' + s + '</p>'))) || s; }
async function search(query, page) {
  var rows = await fetchJson(__api('categories?search=' + encodeURIComponent(query) + '&per_page=20&_fields=id,name,slug,count,parent,link'));
  var items = rows.filter(function (r) { return !r.parent && r.count; }).map(function (r) {
    return { url: r.link, title: __unescape(r.name), latestChapter: r.count + ' chapters' };
  });
  return { items: items, hasNext: false };
}
async function __category(url) {
  var rows = await fetchJson(__api('categories?slug=' + encodeURIComponent(__slug(url)) + '&_fields=id,name,slug,count,description'));
  if (!rows.length) throw new Error('No category found for ' + url);
  return rows[0];
}
async function getNovel(url, doc) {
  var c = await __category(url);
  var out = { title: __unescape(c.name) };
  if (c.description) out.description = textOf(selectOne('body', parse(c.description)));
  var kw = selectOne('meta[name="keywords"]', doc);
  var tags = kw ? (kw.attrs.content || '').split(',').map(function (t) { return t.trim(); }).filter(Boolean) : [];
  if (tags.length) out.tags = tags;
  return out;
}
async function getChapterList(novelUrl, doc) {
  var c = await __category(novelUrl);
  var landing = params.landingLinkSelector ? selectOne(params.landingLinkSelector, doc) : null;
  var skip = landing ? __trim(resolve(landing.attrs.href, novelUrl)) : '';
  var prefix = __unescape(c.name || '').trim();
  var rows = [];
  for (var page = 1; page < 500; page++) {
    var res = await fetchText(__api('posts?categories=' + c.id + '&per_page=' + params.postsPerPage + '&page=' + page + '&orderby=date&order=asc&_fields=link,title'), { fresh: true });
    var batch = JSON.parse(res.text);
    rows = rows.concat(batch);
    var total = parseInt(res.headers['x-wp-totalpages'] || '0', 10);
    if (total ? page >= total : batch.length < params.postsPerPage) break;
  }
  return rows.filter(function (r) { return r.link && __trim(r.link) !== skip; }).map(function (r) {
    return { url: r.link, title: __title(__unescape((r.title && r.title.rendered) || ''), prefix) };
  });
}
function __trim(u) { return String(u).replace(/\\/+$/, ''); }
function __straight(s) { return s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").toLowerCase(); }
function __title(title, prefix) {
  if (!prefix || __straight(title).indexOf(__straight(prefix)) !== 0) return title;
  var rest = title.slice(prefix.length).replace(/^[\\s\\-–—:.]+|[\\s\\-–—:.]+$/g, '');
  return !rest || /^\\d+$/.test(rest) ? title : rest;
}
`,
  },
};
