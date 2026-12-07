/**
 * Generic WordPress novel: a "Table of Contents" page or post whose body links to every chapter,
 * each chapter being an ordinary post (the layout of most self-published web serials hosted on
 * WordPress or WordPress.com, such as Worm or A Practical Guide to Evil).
 *
 * The chapter list is every same-site link in the entry body, in page order, skipping share
 * buttons, images, comment and category links and the page itself; scheme-less links
 * ("site.com/2013/…") are repaired. The novel title is the page heading, or the site title when
 * the heading is just "Table of Contents". Chapters are `.entry-content` without Jetpack share,
 * like and related-post boxes, and without the "Previous Chapter / Next Chapter" lines most
 * serials put at the top and bottom, which are used for navigation instead.
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS } from './common';
import type { WebsiteCrawler } from './types';

export const wptoc: WebsiteCrawler = {
  id: 'wptoc',
  name: 'WordPress table of contents',
  description: 'Self-published serials on WordPress: a table-of-contents page linking to chapter posts.',
  domains: [],
  fingerprint: {
    selectors: [
      ['.entry-content', 0.15],
      ['body.page, article.page, article.type-page', 0.1],
      ['link[rel="https://api.w.org/"]', 0.1],
    ],
    html: [['wp-content/|wp-includes/|s0\\.wp\\.com|wordpress\\.com', 0.2]],
    counts: [['.entry-content a[href]', 25, 0.3]],
    url: [['table-of-contents|/contents/?$|/toc/?$|/index/?$', 0.2]],
    threshold: 0.6,
    priority: -1,
  },
  params: { minChapters: 3 },
  definition: {
    urls: { stripParams: ['share', 'amp', 'nb', 'replytocom'], rewrite: [['/amp/?$', '/']] },
    novel: {
      cover: ['.entry-content img@src', 'meta:og:image'],
      description: ['meta:og:description', 'meta:description'],
    },
    chapterList: { order: 'asc' },
    chapter: {
      title: ['h1.entry-title', '.entry-title', 'h1.post-title'],
      content: ['article .entry-content', '.entry-content', '.post-content', '.post-body'],
      remove: [...COMMON_REMOVE, '#jp-post-flair', '.wpcnt', '.wpa', '.wpl-likebox', '.post-navigation', '.entry-footer', '.entry-meta', '.nav-links'],
      filters: NAV_LINE_FILTERS,
      next: [
        "xpath://div[contains(@class,'entry-content')]//a[contains(translate(normalize-space(.),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'),'next chapter')]/@href",
        'a[rel="next"]@href',
        '.nav-next a@href',
      ],
      prev: [
        "xpath://div[contains(@class,'entry-content')]//a[contains(translate(normalize-space(.),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'),'previous chapter') or contains(translate(normalize-space(.),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'),'last chapter')]/@href",
        'a[rel="prev"]@href',
        '.nav-previous a@href',
      ],
    },
    script: `
function __hostOf(u) { var m = /^https?:\\/\\/([^\\/?#]+)/i.exec(u); return m ? m[1].replace(/^www\\./, '').toLowerCase() : ''; }
function getNovel(url, doc) {
  var h = selectOne('h1.entry-title, .entry-title, h1.page-title', doc);
  var heading = h ? h.text.trim() : '';
  if (heading && !/^(table of )?contents$|^index$|^toc$|^chapters?( list)?$/i.test(heading)) return { title: heading };
  var site = selectOne('#site-title a, .site-title a, .site-title, #site-title', doc);
  return site ? { title: site.text.trim() } : {};
}
function getChapterList(novelUrl, doc) {
  var body = selectOne('article .entry-content', doc) || selectOne('.entry-content', doc) || selectOne('.post-body', doc);
  if (!body) return null;
  var home = __hostOf(novelUrl), self = novelUrl.split('#')[0].replace(/\\/+$/, '');
  var out = [], byUrl = {};
  select('a[href]', body).forEach(function (a) {
    var href = (a.attrs.href || '').trim();
    if (!href || href.charAt(0) === '#' || /^(mailto|javascript):/i.test(href)) return;
    // repair links written without a scheme ("site.com/2013/11/19/chapter/")
    if (/^[a-z0-9-]+(\\.[a-z0-9-]+)+\\//i.test(href)) href = 'https://' + href;
    var abs = resolve(href, novelUrl);
    if (__hostOf(abs) !== home) return;
    if (/[?&](share|replytocom)=|\\/(wp-content|wp-admin|wp-login\\.php|tag|author|feed|comments)\\/|#comment|\\.(jpe?g|png|gif|webp|pdf)$/i.test(abs)) return;
    if (abs.split('#')[0].replace(/\\/+$/, '') === self) return;
    var title = a.text.trim(), key = abs.split('#')[0].replace(/\\/+$/, '');
    // the same chapter is often linked twice in a row (text, then an empty <br> link): keep one, with its title
    if (byUrl[key]) { if (!byUrl[key].title && title) byUrl[key].title = title; return; }
    byUrl[key] = { url: abs, title: title };
    out.push(byUrl[key]);
  });
  return out.length >= params.minChapters ? out : null;
}
`,
  },
};
