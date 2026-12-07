/**
 * FreeWebNovel layout.
 *
 * Search is a POST of `searchkey`. Novel pages show `.m-desc` / `.m-imgtxt` metadata and the
 * whole chapter list in `#idData`. Chapter text is `.m-read .txt`; the site appends promo lines
 * and hides a randomised one with an inline `<style>` rule (`p:nth-last-child(N)`), which the
 * script removes by reading that rule. Previous/next are `#prev_url` / `#next_url`.
 *
 * Ported from lightnovel-crawler's freewebnovel template (GPL-3.0, see NOTICE).
 */
import { COMMON_REMOVE, NAV_LINE_FILTERS } from './common';
import type { WebsiteCrawler } from './types';

export const freewebnovel: WebsiteCrawler = {
  id: 'freewebnovel',
  name: 'FreeWebNovel-style',
  description: 'FreeWebNovel-like layouts (POST search, "#idData" chapter list, hidden promo lines).',
  domains: [],
  fingerprint: {
    selectors: [
      ['#idData', 0.4],
      ['.m-imgtxt', 0.3],
      ['.m-desc', 0.2],
      ['.m-read', 0.35],
      ['.m-read .txt', 0.1],
      ['.top h1.tit, .m-desc h1.tit', 0.15],
      ['#next_url, #prev_url', 0.2],
    ],
    threshold: 0.6,
  },
  params: {},
  definition: {
    rateLimit: { requests: 1, perSeconds: 2 },
    search: { url: '{baseUrl}/search/', method: 'POST', body: 'searchkey={query}', list: '.col-content .con .txt h3 a', link: 'css:self@href', title: 'css:self' },
    novel: {
      title: '.m-desc h1.tit',
      cover: '.m-imgtxt img@src',
      author: ".m-imgtxt a[href*='/authors/']",
      genres: { select: ".m-imgtxt a[href*='/genre/']", all: true },
      status: ["xpath://*[contains(@class,'m-imgtxt')]//div[contains(@class,'item')][.//span[contains(@title,'Status')]]//*[contains(@class,'s1')]"],
      description: ['.m-desc .txt .inner', '.m-desc .txt'],
    },
    chapterList: { list: '#idData li > a', url: 'css:self@href', title: ['css:self@title', 'css:self'], order: 'asc' },
    chapter: {
      title: ['.chapter', 'span.chapter', '.top .tit'],
      content: '.m-read',
      // the chapter title is repeated as an <h4> at the top of the text; later headings are story text
      remove: [...COMMON_REMOVE, '.txt > h4:first-child', 'sub'],
      filters: [...NAV_LINE_FILTERS, 'Updates by Freewebnovel\\. com', 'Search Freewebnovel\\.com\\. on google', '[fF]ree\\s?[Ww]eb\\s?[nN]ovel[.\\s]?([cC][oO0][mM])'],
      next: ['#next_url@href', 'a.next@href'],
      prev: ['#prev_url@href', 'a.prev@href'],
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
