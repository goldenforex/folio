/**
 * Built-in source templates for widely used novel-site themes.
 *
 * A source definition can say `extends: madara` and only provide its name and base URL; any
 * field it does set overrides the template, `params` tune the template's script, and its own
 * `script` hooks replace the template's hooks of the same name.
 *
 * Ported from lightnovel-crawler's templates (https://github.com/lncrawl/lightnovel-crawler,
 * GPL-3.0): the selectors, request shapes and chapter-list strategies follow
 * lncrawl/templates/*.py, rewritten for Folio's rule format and sandboxed scripts. See NOTICE.
 */
import type { SourceDefinition } from './definition';

export interface SourceTemplate {
  id: string;
  name: string;
  description: string;
  /** Default values of `params`, shown to people writing definitions. */
  params: Record<string, unknown>;
  definition: Partial<SourceDefinition>;
}

/** WordPress's standard sign-in form, used by the WordPress-based themes. */
const WP_LOGIN = {
  url: '{baseUrl}/wp-login.php',
  form: '#loginform',
  usernameField: 'log',
  passwordField: 'pwd',
  fields: { rememberme: 'forever', testcookie: '1' },
  successCookie: '^wordpress_logged_in_',
};

/** Normalises a chapter anchor list in scripts. */
const COMMON = `
function __anchors(els) {
  return els.map(function (a) {
    var href = a.attrs.href || a.attrs.value || '';
    var title = (a.attrs.title && a.text.length < 2 ? a.attrs.title : a.text) || a.attrs.title || '';
    return { url: href, title: title.trim() };
  }).filter(function (c) { return c.url; });
}
function __trimSlash(u) { return String(u).split('?')[0].replace(/\\/+$/, ''); }
`;

const madara: SourceTemplate = {
  id: 'madara',
  name: 'Madara / WP-Manga (WordPress)',
  description: 'WordPress sites on the Madara theme (".wp-manga-chapter" chapter lists, "/ajax/chapters/").',
  params: { chapterListSelector: 'li.wp-manga-chapter a', listPath: 'novel', bodyFromParagraphs: false },
  definition: {
    login: WP_LOGIN,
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
      cover: ['.summary_image a img@src', '.summary_image img@src'],
      author: ['.author-content a[href*="manga-author"]', '.author-content a'],
      genres: { select: '.genres-content a', all: true },
      description: ['.description-summary .summary__content', '.description-summary', '.summary__content'],
      status: '.post-status .post-content_item:last-child .summary-content',
    },
    chapterList: { order: 'asc' },
    chapter: {
      content: ['div.reading-content .text-left', 'div.reading-content'],
      remove: ['h3', 'a[href="javascript:void(0)"]'],
    },
    script: COMMON + `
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
async function getChapterList(novelUrl, doc) {
  var base = __trimSlash(novelUrl);
  try {
    var list = await fetchDoc(base + '/ajax/chapters/', { method: 'POST', body: '' });
    var found = select(params.chapterListSelector, list);
    if (found.length) return __anchors(found).reverse();
  } catch (e) { log('ajax/chapters failed: ' + e.message); }
  var holder = selectOne('#manga-chapters-holder[data-id]', doc);
  if (holder) {
    try {
      var alt = await fetchDoc(baseUrl + '/wp-admin/admin-ajax.php', { form: { action: 'manga_get_chapters', manga: holder.attrs['data-id'] } });
      var found2 = select(params.chapterListSelector, alt);
      if (found2.length) return __anchors(found2).reverse();
    } catch (e) { log('admin-ajax failed: ' + e.message); }
  }
  return __anchors(select(params.chapterListSelector, doc)).reverse();
}
function getChapter(url, doc) {
  if (!params.bodyFromParagraphs) return null;
  return select('.reading-content p', doc).map(outerHtmlOf).join('');
}
`,
  },
};

const novelfull: SourceTemplate = {
  id: 'novelfull',
  name: 'NovelFull-style',
  description: 'NovelFull / ReadNovelFull layouts ("#list-page", "ul.list-chapter", "/ajax/chapter-archive").',
  params: { chapterListOnNovelPage: false },
  definition: {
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
      genres: { select: "xpath://*[contains(@class,'info')]//li[h3[contains(.,'Genre') or contains(.,'Tag')]]//a", all: true },
      status: "xpath://*[contains(@class,'info')]//li[h3[contains(.,'Status')]]//a",
    },
    chapter: { content: ['#chr-content', '#chapter-content'], remove: ['div[id^="pf-"]', '.ads', '.ad-insert'] },
    script: COMMON + `
async function getChapterList(novelUrl, doc) {
  if (params.chapterListOnNovelPage) {
    var anchors = select('ul.list-chapter > li > a[href]', doc);
    if (anchors.length) return __anchors(anchors);
  }
  var rating = selectOne('#rating[data-novel-id]', doc);
  if (!rating) return __anchors(select('ul.list-chapter > li > a[href]', doc));
  var id = rating.attrs['data-novel-id'];
  var path = /ajaxChapterOptionUrl\\s*=/.test(pageHtml(doc)) ? '/ajax-chapter-option?novelId=' : '/ajax/chapter-archive?novelId=';
  var list = await fetchDoc(baseUrl + path + encodeURIComponent(id));
  return __anchors(select('ul.list-chapter > li > a[href], select > option[value]', list));
}
`,
  },
};

const novelmtl: SourceTemplate = {
  id: 'novelmtl',
  name: 'NovelMTL-style',
  description: 'NovelMTL-like layouts (POST search form, paginated "ul.chapter-list").',
  params: {},
  definition: {
    rateLimit: { requests: 1, perSeconds: 1.4 },
    novel: {
      title: '.novel-info .novel-title',
      cover: ['#novel figure.cover img@data-src', '#novel figure.cover img@src'],
      author: '.novel-info .author span[itemprop="author"]',
      genres: { select: '.categories a', all: true },
      description: '.summary .content',
    },
    chapter: { content: '.chapter-content', title: '.chapter-title' },
    script: COMMON + `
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
  return out.map(function (c) { return c; });
}
`,
  },
};

const novelpub: SourceTemplate = {
  id: 'novelpub',
  name: 'NovelPub-style',
  description: 'NovelPub / LightNovelPub layouts (token search, "/chapters/page-N" lists).',
  params: {},
  definition: {
    rateLimit: { requests: 1, perSeconds: 3 },
    novel: {
      title: 'article#novel .novel-title',
      cover: ['article#novel figure.cover > img@data-src', 'article#novel figure.cover > img@src'],
      author: "article#novel span[itemprop='author']",
      genres: { select: 'article#novel .categories a', all: true },
      description: 'article#novel .summary .content',
    },
    chapter: {
      content: '.chapter-content',
      title: '.chapter-title',
      remove: ['div', '.adsbox', '.ad-container', 'p > strong > strong', '.OUTBRAIN', 'p[class]', '.ad', 'p:nth-child(1) > strong', '.noveltopads', '.chadsticky'],
    },
    script: COMMON + `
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
  var listUrl = __trimSlash(novelUrl) + '/chapters';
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

const freewebnovel: SourceTemplate = {
  id: 'freewebnovel',
  name: 'FreeWebNovel-style',
  description: 'FreeWebNovel-like layouts (POST search, "#idData" chapter list, hidden promo lines).',
  params: {},
  definition: {
    rateLimit: { requests: 1, perSeconds: 2 },
    search: { url: '{baseUrl}/search/', method: 'POST', body: 'searchkey={query}', list: '.col-content .con .txt h3 a', link: 'css:self@href', title: 'css:self' },
    novel: { title: '.m-desc h1.tit', cover: '.m-imgtxt img@src', author: ".m-imgtxt a[href*='/authors/']" },
    chapterList: { list: '#idData li > a', url: 'css:self@href', title: ['css:self@title', 'css:self'] },
    chapter: {
      content: '.m-read',
      remove: ['h4', 'sub'],
      filters: ['Updates by Freewebnovel\\. com', 'Search Freewebnovel\\.com\\. on google', '[fF]ree\\s?[Ww]eb\\s?[nN]ovel[.\\s]?([cC][oO0][mM])'],
    },
    script: `
function getChapter(url, doc) {
  // the site hides a randomised promo paragraph with a <style> rule; drop whatever it targets
  var body = selectOne('.m-read', doc);
  if (!body) return null;
  select('style', doc).forEach(function (s) {
    var css = textOf(s);
    if (!/p:nth-last-child\\(\\d+\\)/.test(css)) return;
    var re = /([^{}]+)\\{[^}]*\\}/g, m;
    while ((m = re.exec(css))) {
      m[1].split(',').forEach(function (sel) {
        sel = sel.trim();
        if (sel && !/p:nth-last-child\\(\\d+\\)/.test(sel)) { try { remove(sel, body); } catch (e) {} }
      });
    }
  });
  var txt = selectOne('.txt', body) || body;
  return htmlOf(txt).normalize('NFKC');
}
`,
  },
};

const mangastream: SourceTemplate = {
  id: 'mangastream',
  name: 'MangaStream / LightNovel WordPress themes',
  description: 'WordPress "MangaStream"-family themes used by many novel sites (".eplister" chapter lists).',
  params: {},
  definition: {
    login: WP_LOGIN,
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
      cover: ['.thumbook img@src', 'meta:og:image', '.sertothumb img@src'],
      author: ".spe a[href*='/writer/']",
      tags: { select: ".bottom.tags a[href*='/tag/']", all: true },
      description: ['.entry-content[itemprop="description"]', '.synp .entry-content', '.entry-content'],
    },
    chapterList: { order: 'asc' },
    chapter: { content: ['#readernovel', '#readerarea', '.entry-content'], remove: ['h3'], title: ['.epl-title', 'h1.entry-title'] },
    script: `
function getChapterList(novelUrl, doc) {
  var first = selectOne('.eplister li', doc);
  var cls = first ? (first.attrs['class'] || '') : '';
  var num = first ? (first.attrs['data-num'] || '0') : '0';
  var items = select('.eplister li a', doc).map(function (a) {
    var t = selectOne('.epl-title', a) || selectOne('.epl-num', a);
    return { url: a.attrs.href, title: (t ? t.text : a.text).trim() };
  });
  return num === '1' || cls.indexOf('tseplsfrst') < 0 ? items.reverse() : items;
}
`,
  },
};

const wpcategory: SourceTemplate = {
  id: 'wpcategory',
  name: 'WordPress category = novel',
  description: 'WordPress sites where a novel is a category and each chapter a post; read through the WordPress REST API.',
  params: { apiRoot: 'wp-json/wp/v2', novelUrlPattern: '/category/([^/?#]+)', postsPerPage: 100, landingLinkSelector: 'a.btn[href]' },
  definition: {
    login: WP_LOGIN,
    chapterList: { order: 'asc' },
    chapter: { content: ['.entry-content', 'article .post-content', 'article'] },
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

const blogger: SourceTemplate = {
  id: 'blogger',
  name: 'Blogger label = novel',
  description: 'Blogger-hosted sites where a novel is a label and each chapter a post; read through the Blogger JSON feed.',
  params: { pageSize: 500, nonNovelLabels: ['chapter', 'chapters', 'bölüm', 'bolum', 'project', 'projects', 'announcement', 'announcements', 'news', 'update', 'updates', 'release', 'releases'] },
  definition: {
    rateLimit: { requests: 1, perSeconds: 1 },
    chapterList: { order: 'asc' },
    chapter: { content: ['.post-body', '.entry-content'] },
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

export const TEMPLATES: Record<string, SourceTemplate> = Object.fromEntries(
  [madara, novelfull, novelmtl, novelpub, freewebnovel, mangastream, wpcategory, blogger].map((t) => [t.id, t])
);
// Aliases used by lightnovel-crawler for the same theme.
TEMPLATES.wordpress = madara;
