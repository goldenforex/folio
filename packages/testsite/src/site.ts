/**
 * The Folio test site: one server, three deliberately different site layouts.
 *
 *   /classic/  WordPress "Madara"-style theme: CSS classes, lazy images, ads, descending TOC
 *   /modern/   Next.js-style app: JSON-LD, paginated TOC, chapters only in __NEXT_DATA__, JSON search API
 *   /archive/  2000s table layout: <br> text, Chinese chapter numbering, POST search,
 *              separate TOC page, chapters split over two pages
 *   /members/  the /classic/ theme behind a WordPress sign-in form (user "reader",
 *              password "correct-horse"); POST /admin/expire-sessions signs everyone out
 *   /guarded/  the /classic/ theme behind a Cloudflare-style "verify you are human" page that
 *              a person passes by pressing a button
 *
 * It exists so that the bundled source plugins have a real, authorised website to run against
 * in development and in the automated tests.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOVELS, chapterCount, chapterDate, chapterParagraphs, chapterTitle, type TestNovel } from './content';

export interface SiteResponse {
  status: number;
  type: string;
  body: string;
  headers?: Record<string, string>;
}

export interface SiteState {
  /** Extra chapters published at runtime (POST /admin/publish). */
  extra: Record<string, number>;
  /** Count of requests per path, for tests. */
  hits: Record<string, number>;
  /** The /classic/ layout after a site redesign (POST /admin/redesign?on=1), for crawler repair tests. */
  redesign?: boolean;
  /** Signed-in session tokens of /members/. */
  memberTokens: string[];
  /** Tokens of people who passed the /guarded/ check. */
  guardTokens: string[];
}

export const MEMBER_LOGIN = { username: 'reader', password: 'correct-horse' };

function cookiesOf(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const token = () => createHash('sha1').update(String(Math.random()) + Date.now()).digest('hex').slice(0, 24);

function members(method: string, path: string, q: URLSearchParams, body: string, base: string, st: SiteState, cookie: Record<string, string>): SiteResponse {
  if (path === '/wp-login.php') {
    const form = (error = '') => html(`<!DOCTYPE html><html><head><title>Log In &lsaquo; Moonlit Members</title></head><body class="login">
${error ? `<div id="login_error"><strong>Error:</strong> ${error}</div>` : ''}
<form name="loginform" id="loginform" action="${base}/wp-login.php" method="post">
<p><label for="user_login">Username or Email Address</label><input type="text" name="log" id="user_login"></p>
<p><label for="user_pass">Password</label><input type="password" name="pwd" id="user_pass"></p>
<p class="forgetmenot"><input name="rememberme" type="checkbox" id="rememberme" value="forever"> <label for="rememberme">Remember Me</label></p>
<p class="submit"><input type="submit" name="wp-submit" id="wp-submit" value="Log In"><input type="hidden" name="redirect_to" value="${base}/"><input type="hidden" name="testcookie" value="1"></p>
</form></body></html>`, { 'Set-Cookie': 'wordpress_test_cookie=WP%20Cookie%20check; path=/' });
    if (method !== 'POST') return form();
    const f = new URLSearchParams(body);
    if (!cookie.wordpress_test_cookie) return form('Cookies are blocked or not supported by your browser.');
    if (f.get('log') !== MEMBER_LOGIN.username || f.get('pwd') !== MEMBER_LOGIN.password) return form('The password you entered for the username is incorrect.');
    const t = token();
    st.memberTokens.push(t);
    return { status: 302, type: 'text/html', body: '', headers: { Location: f.get('redirect_to') || `${base}/`, 'Set-Cookie': `wordpress_logged_in_5f3a=${MEMBER_LOGIN.username}%7C${t}; path=/members; HttpOnly` } };
  }
  const t = decodeURIComponent(cookie.wordpress_logged_in_5f3a ?? '').split('|')[1];
  if (!t || !st.memberTokens.includes(t)) {
    return { status: 403, type: 'text/html; charset=utf-8', body: `<!DOCTYPE html><html><head><title>Members only</title></head><body><p>Please <a href="${base}/wp-login.php">log in</a> to read this page.</p></body></html>` };
  }
  return classic(path, q, base, st);
}

function guarded(path: string, q: URLSearchParams, base: string, st: SiteState, cookie: Record<string, string>): SiteResponse {
  if (path === '/__pass') {
    const t = token();
    st.guardTokens.push(t);
    return { status: 302, type: 'text/html', body: '', headers: { Location: q.get('back') || `${base}/`, 'Set-Cookie': `guard_clearance=${t}; path=/guarded; Max-Age=3600` } };
  }
  if (!cookie.guard_clearance || !st.guardTokens.includes(cookie.guard_clearance)) {
    return {
      status: 403,
      type: 'text/html; charset=utf-8',
      headers: { 'cf-mitigated': 'challenge' },
      body: `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="challenge-platform"><h1>Verify you are human</h1>
<p>This test page stands in for a Cloudflare check. A person passes it by pressing the button.</p>
<form action="${base}/__pass" method="get"><input type="hidden" name="back" value="${base}${path}"><button id="human" type="submit">I am human</button></form></div></body></html>`,
    };
  }
  return classic(path, q, base, st);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtDate = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function cover(n: TestNovel, base: string): string {
  return `${base}/static/covers/${n.slug}.svg`;
}

function chapterLabel(n: TestNovel, i: number): string {
  return i === 0 ? 'Prologue' : `Chapter ${i} - ${chapterTitle(n, i)}`;
}

const CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
export function toChinese(num: number): string {
  if (num < 10) return CN[num];
  if (num < 20) return '十' + (num % 10 ? CN[num % 10] : '');
  if (num < 100) return CN[Math.floor(num / 10)] + '十' + (num % 10 ? CN[num % 10] : '');
  const h = Math.floor(num / 100);
  const rest = num % 100;
  return CN[h] + '百' + (rest === 0 ? '' : rest < 10 ? '零' + CN[rest] : (rest < 20 ? '一' : '') + toChinese(rest));
}

function coverSvg(n: TestNovel): string {
  const hue = (n.id * 47) % 360;
  const words = n.title.split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 14) {
      lines.push(cur.trim());
      cur = w;
    } else cur += ' ' + w;
  }
  lines.push(cur.trim());
  const text = lines.map((l, i) => `<text x="150" y="${190 + i * 34}" text-anchor="middle" font-family="Georgia, serif" font-size="28" fill="#fff">${esc(l)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue},45%,38%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},50%,16%)"/></linearGradient></defs><rect width="300" height="450" fill="url(#g)"/><circle cx="150" cy="110" r="42" fill="none" stroke="rgba(255,255,255,.55)" stroke-width="3"/>${text}<text x="150" y="410" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="rgba(255,255,255,.8)">${esc(n.author)}</text></svg>`;
}

/* ----------------------------------------------------------------------------------------- */
/* classic                                                                                    */
/* ----------------------------------------------------------------------------------------- */

function classicShell(base: string, title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} &ndash; Moonlit Library</title>
<meta property="og:site_name" content="Moonlit Library"><meta name="viewport" content="width=device-width">
<script>window.adsbygoogle = window.adsbygoogle || [];</script></head>
<body class="wp-theme-madara"><header class="site-header"><div class="c-header__top"><nav class="main-navigation"><ul class="main-menu">
<li><a href="${base}/">Home</a></li><li><a href="${base}/novels/?m_orderby=views">Popular</a></li><li><a href="${base}/novels/?m_orderby=latest">Latest</a></li>
<li><a href="${base}/novel-genre/fantasy/">Fantasy</a></li></ul></nav>
<form role="search" method="get" class="search-form" action="${base}/"><input type="text" name="s" placeholder="Search..."><input type="hidden" name="post_type" value="wp-manga"><button type="submit">Search</button></form></div></header>
<div class="site-content">${body}</div>
<aside class="sidebar"><div class="widget"><h4>Popular this week</h4>${NOVELS.filter((n) => n.layouts.includes('classic')).slice(0, 3).map((n) => `<a href="${base}/novel/${n.slug}/">${esc(n.title)}</a>`).join('<br>')}</div></aside>
<footer class="site-footer"><p>&copy; Moonlit Library test site</p><a href="${base}/privacy/">Privacy</a></footer></body></html>`;
}

function classicCard(n: TestNovel, base: string, extra: Record<string, number>): string {
  const last = chapterCount(n, extra) - 1;
  return `<div class="page-item-detail"><div class="item-thumb"><a href="${base}/novel/${n.slug}/" title="${esc(n.title)}"><img class="img-responsive lazyload" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="${cover(n, base)}" alt="${esc(n.title)}"></a></div>
<div class="item-summary"><div class="post-title"><h3 class="h5"><a href="${base}/novel/${n.slug}/">${esc(n.title)}</a></h3></div>
<div class="list-chapter"><div class="chapter-item"><span class="chapter"><a href="${base}/novel/${n.slug}/chapter-${last}/">Chapter ${last}</a></span></div></div></div></div>`;
}

function classicListing(base: string, title: string, novels: TestNovel[], pageNo: number, link: (p: number) => string, extra: Record<string, number>): string {
  const per = 3;
  const total = Math.max(1, Math.ceil(novels.length / per));
  const items = novels.slice((pageNo - 1) * per, pageNo * per);
  const nav = `<div class="wp-pagenavi">${pageNo > 1 ? `<a class="previouspostslink" href="${link(pageNo - 1)}">«</a>` : ''}${Array.from({ length: total }, (_, i) => (i + 1 === pageNo ? `<span class="current">${i + 1}</span>` : `<a class="page" href="${link(i + 1)}">${i + 1}</a>`)).join('')}${pageNo < total ? `<a class="nextpostslink" rel="next" href="${link(pageNo + 1)}">»</a>` : ''}</div>`;
  return classicShell(base, title, `<div class="c-page"><h1 class="h4">${esc(title)}</h1><div class="page-listing-item"><div class="row">${items.map((n) => classicCard(n, base, extra)).join('\n')}</div></div>${nav}</div>`);
}

function classicNovel(n: TestNovel, base: string, extra: Record<string, number>): string {
  const count = chapterCount(n, extra);
  const chapters = Array.from({ length: count }, (_, i) => count - 1 - i)
    .map((i) => `<li class="wp-manga-chapter"><a href="${base}/novel/${n.slug}/${i === 0 ? 'prologue' : `chapter-${i}`}/">${esc(chapterLabel(n, i))}</a>${i === n.lockedChapter ? ' <span class="premium">🔒</span>' : ''}<span class="chapter-release-date"><i>${fmtDate(chapterDate(n, i))}</i></span></li>`)
    .join('\n');
  return classicShell(base, n.title, `<div class="profile-manga"><div class="post-title"><h1>${esc(n.title)}</h1></div>
<div class="summary_image"><a href="${base}/novel/${n.slug}/"><img class="img-responsive lazyload" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="${cover(n, base)}" alt="${esc(n.title)}"></a></div>
<div class="summary_content">
${n.altTitles.length ? `<div class="post-content_item"><div class="summary-heading"><h5>Alternative</h5></div><div class="summary-content">${esc(n.altTitles.join('; '))}</div></div>` : ''}
<div class="post-content_item"><div class="summary-heading"><h5>Author(s)</h5></div><div class="summary-content"><div class="author-content"><a href="${base}/novel-author/${n.author.toLowerCase().replace(/\W+/g, '-')}/" rel="tag">${esc(n.author)}</a></div></div></div>
<div class="post-content_item"><div class="summary-heading"><h5>Genre(s)</h5></div><div class="summary-content"><div class="genres-content">${n.genres.map((g) => `<a href="${base}/novel-genre/${g.toLowerCase().replace(/\W+/g, '-')}/" rel="tag">${esc(g)}</a>`).join(', ')}</div></div></div>
<div class="post-content_item"><div class="summary-heading"><h5>Tag(s)</h5></div><div class="summary-content"><div class="tags-content">${n.tags.map((t) => `<a href="${base}/novel-tag/${t.toLowerCase().replace(/\W+/g, '-')}/">${esc(t)}</a>`).join(', ')}</div></div></div>
<div class="post-status"><div class="post-content_item"><div class="summary-heading"><h5>Status</h5></div><div class="summary-content">${n.status === 'ongoing' ? 'OnGoing' : n.status === 'completed' ? 'Completed' : 'On Hold'}</div></div></div>
</div></div>
<div class="description-summary"><div class="summary__content">${n.description.map((p) => `<p>${esc(p)}</p>`).join('')}</div></div>
<div class="ad adsbygoogle"><a href="https://ads.example/">Sponsored: lamps and lanterns</a></div>
<div class="page-content-listing single-page"><div class="listing-chapters_wrap"><ul class="main version-chap">${chapters}</ul></div></div>`);
}

function classicChapter(n: TestNovel, i: number, base: string, extra: Record<string, number>, redesign = false): SiteResponse {
  const count = chapterCount(n, extra);
  if (i < 0 || i >= count) return notFound();
  const href = (k: number) => `${base}/novel/${n.slug}/${k === 0 ? 'prologue' : `chapter-${k}`}/`;
  const nav = `<div class="nav-links"><div class="nav-previous">${i > 0 ? `<a href="${href(i - 1)}" class="btn prev_page">Prev</a>` : ''}</div><div class="nav-next">${i < count - 1 ? `<a href="${href(i + 1)}" class="btn next_page">Next</a>` : ''}</div></div>`;
  let body: string;
  if (i === n.lockedChapter) {
    body = `<div class="reading-content"><div class="text-left"><div class="premium-block"><p>This chapter is locked. Log in to read it, or unlock it with 15 coins.</p><a href="${base}/login/">Log in</a></div></div></div>`;
  } else {
    const paras = chapterParagraphs(n, i);
    const html = paras
      .map((p, k) => {
        let s = `<p>${esc(p)}</p>`;
        if (k === 3) s += `\n<div class="code-block code-block-3"><ins class="adsbygoogle" data-ad-slot="123"></ins><script>(adsbygoogle = window.adsbygoogle || []).push({});</script></div>`;
        if (k === 6) s += `\n<p class="hidden-watermark" style="display:none">Stolen from Moonlit Library.</p>`;
        return s;
      })
      .join('\n');
    body = redesign
      ? // after the redesign the old container only holds a notice; the text moved to a new reader and every chapter gained a donation line
        `<div class="reading-content"><p>This chapter moved to our new reader.</p></div><article class="reader-v2"><h2 class="reader-title">${esc(chapterLabel(n, i))}</h2>\n${html}\n<p>Support Moonlit Library at moonlit.example/donate</p></article>`
      : `<div class="reading-content"><div class="text-left"><h3>${esc(chapterLabel(n, i))}</h3>\n${html}\n<p>Read the latest chapters at Moonlit Library</p></div></div>`;
  }
  const page = classicShell(base, `${n.title} - ${chapterLabel(n, i)}`, `<div class="c-breadcrumb"><a href="${base}/">Home</a> / <a href="${base}/novel/${n.slug}/">${esc(n.title)}</a></div>${nav}${body}${nav}<div id="comments" class="comments-area"><h3>Comments</h3><p>Thank you for the chapter! I have been waiting all week for this update and it was worth it.</p></div>`);
  return html(page);
}

function classic(path: string, q: URLSearchParams, base: string, st: SiteState): SiteResponse {
  const novels = NOVELS.filter((n) => n.layouts.includes('classic'));
  const pageNo = Math.max(1, Number(q.get('page') ?? 1) || 1);
  if (path === '/' && q.get('s') !== null) {
    const s = (q.get('s') ?? '').toLowerCase();
    const found = novels.filter((n) => n.title.toLowerCase().includes(s) || n.author.toLowerCase().includes(s));
    const items = found
      .map((n) => `<div class="c-tabs-item__content"><div class="tab-thumb"><a href="${base}/novel/${n.slug}/"><img src="${cover(n, base)}" alt="${esc(n.title)}"></a></div><div class="tab-summary"><div class="post-title"><h3 class="h4"><a href="${base}/novel/${n.slug}/">${esc(n.title)}</a></h3></div><div class="mg_author"><div class="summary-heading">Authors</div><div class="summary-content"><a href="#">${esc(n.author)}</a></div></div></div></div>`)
      .join('\n');
    return html(classicShell(base, `Search: ${s}`, `<div class="search-wrap"><h1 class="h4">${found.length} results for "${esc(s)}"</h1><div class="c-tabs-item">${items || '<p class="no-results">No novels found.</p>'}</div></div>`));
  }
  if (path === '/') {
    const latest = [...novels].sort((a, b) => b.id - a.id);
    return html(classicShell(base, 'Home', `<h2>Latest updates</h2><div class="page-listing-item"><div class="row">${latest.map((n) => classicCard(n, base, st.extra)).join('')}</div></div>`));
  }
  if (path === '/novels/') {
    const order = q.get('m_orderby') ?? 'latest';
    const sorted = order === 'views' ? [...novels].sort((a, b) => b.views - a.views) : [...novels].sort((a, b) => chapterDate(b, chapterCount(b, st.extra) - 1).getTime() - chapterDate(a, chapterCount(a, st.extra) - 1).getTime());
    return html(classicListing(base, order === 'views' ? 'Most popular' : 'Latest', sorted, pageNo, (p) => `${base}/novels/?m_orderby=${order}&page=${p}`, st.extra));
  }
  let m = /^\/novel-genre\/([\w-]+)\/$/.exec(path);
  if (m) {
    const g = m[1];
    const list = novels.filter((n) => n.genres.some((x) => x.toLowerCase().replace(/\W+/g, '-') === g));
    return html(classicListing(base, `Genre: ${g}`, list, pageNo, (p) => `${base}/novel-genre/${g}/?page=${p}`, st.extra));
  }
  m = /^\/novel\/([\w-]+)\/$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.slug === m![1]);
    return n ? html(classicNovel(n, base, st.extra)) : notFound();
  }
  m = /^\/novel\/([\w-]+)\/(?:chapter-(\d+)|(prologue))\/$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.slug === m![1]);
    return n ? classicChapter(n, m[3] ? 0 : Number(m[2]), base, st.extra, !!st.redesign) : notFound();
  }
  return notFound();
}

/* ----------------------------------------------------------------------------------------- */
/* modern                                                                                     */
/* ----------------------------------------------------------------------------------------- */

const TOC_PAGE = 25;

function modernShell(title: string, head: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} | Quillhaven</title><meta name="viewport" content="width=device-width,initial-scale=1">${head}
<link rel="preload" href="/_next/static/chunks/main.js" as="script"></head><body>${body}
<script src="/_next/static/chunks/webpack.js" defer></script><script src="/_next/static/chunks/main.js" defer></script><script src="/_next/static/chunks/pages/_app.js" defer></script></body></html>`;
}

function modernNovelJson(n: TestNovel, base: string) {
  return { slug: n.slug, title: n.title, url: `${base}/book/${n.slug}`, cover: cover(n, base), author: n.author, synopsis: n.description.join(' '), status: n.status, genres: n.genres };
}

function modern(path: string, q: URLSearchParams, base: string, st: SiteState): SiteResponse {
  const novels = NOVELS.filter((n) => n.layouts.includes('modern'));
  const pageNo = Math.max(1, Number(q.get('page') ?? 1) || 1);
  if (path === '/api/search' || path === '/api/novels') {
    const s = (q.get('q') ?? '').toLowerCase();
    let list = path === '/api/search' ? novels.filter((n) => n.title.toLowerCase().includes(s) || n.tags.some((t) => t.toLowerCase().includes(s))) : [...novels];
    if (q.get('sort') === 'popular') list.sort((a, b) => b.views - a.views);
    if (q.get('sort') === 'updated') list.sort((a, b) => b.id - a.id);
    const per = 3;
    const slice = list.slice((pageNo - 1) * per, pageNo * per);
    return { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify({ results: slice.map((n) => modernNovelJson(n, base)), page: pageNo, hasMore: pageNo * per < list.length }) };
  }
  if (path === '/' || path === '') {
    const data = { props: { pageProps: { featured: novels.map((n) => modernNovelJson(n, base)) } }, page: '/', buildId: 'folio-test' };
    return html(modernShell('Home', '', `<div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`));
  }
  let m = /^\/book\/([\w-]+)$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.slug === m![1]);
    if (!n) return notFound();
    const count = chapterCount(n, st.extra);
    const pages = Math.ceil(count / TOC_PAGE);
    const start = (pageNo - 1) * TOC_PAGE;
    const items = Array.from({ length: Math.min(TOC_PAGE, count - start) }, (_, k) => start + k)
      .map((i) => `<li class="toc-item"><a class="toc-link" href="/modern/book/${n.slug}/c/${i}"><span class="toc-num">${i === 0 ? '' : `${i}. `}</span><span class="toc-name">${esc(i === 0 ? 'Prologue' : chapterTitle(n, i))}</span></a><time datetime="${chapterDate(n, i).toISOString()}">${fmtDate(chapterDate(n, i))}</time></li>`)
      .join('');
    const ld = {
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebSite', name: 'Quillhaven', url: `${base}/` },
        { '@type': 'Book', name: n.title, alternateName: n.altTitles, author: { '@type': 'Person', name: n.author }, image: cover(n, base), description: n.description.join('\n\n'), genre: n.genres, keywords: n.tags.join(', '), creativeWorkStatus: n.status === 'completed' ? 'Completed' : n.status === 'hiatus' ? 'Hiatus' : 'Ongoing', url: `${base}/book/${n.slug}` },
      ],
    };
    const pager = pages > 1 ? `<nav class="pagination" aria-label="Chapter pages">${Array.from({ length: pages }, (_, k) => (k + 1 === pageNo ? `<span class="current">${k + 1}</span>` : `<a href="/modern/book/${n.slug}?page=${k + 1}">${k + 1}</a>`)).join(' ')}${pageNo < pages ? ` <a rel="next" href="/modern/book/${n.slug}?page=${pageNo + 1}">Next ›</a>` : ''}</nav>` : '';
    return html(modernShell(n.title, `<script type="application/ld+json">${JSON.stringify(ld)}</script><meta property="og:title" content="${esc(n.title)}"><meta property="og:image" content="${cover(n, base)}">`, `<div id="__next"><main class="layout"><section class="hero"><img class="hero-cover" src="${cover(n, base)}" alt=""><h1 class="hero-title">${esc(n.title)}</h1><p class="hero-author">by ${esc(n.author)}</p><div class="hero-synopsis">${n.description.map((p) => `<p>${esc(p)}</p>`).join('')}</div></section><section class="toc-section"><h2>Contents · ${count} chapters</h2><ol class="toc">${items}</ol>${pager}</section></main></div>`));
  }
  m = /^\/book\/([\w-]+)\/c\/(\d+)$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.slug === m![1]);
    const i = Number(m[2]);
    if (!n || i >= chapterCount(n, st.extra)) return notFound();
    const count = chapterCount(n, st.extra);
    const content = chapterParagraphs(n, i)
      .map((p) => (p === '* * *' ? '<hr/>' : `<p>${esc(p).replace(/^(&quot;.*?&quot;)/, '<em>$1</em>')}</p>`))
      .join('');
    const data = {
      props: { pageProps: { novel: { slug: n.slug, title: n.title }, chapter: { index: i, title: i === 0 ? 'Prologue' : `Chapter ${i}: ${chapterTitle(n, i)}`, content, prev: i > 0 ? `/modern/book/${n.slug}/c/${i - 1}` : null, next: i < count - 1 ? `/modern/book/${n.slug}/c/${i + 1}` : null, publishedAt: chapterDate(n, i).toISOString() } } },
      page: '/book/[slug]/c/[n]',
      buildId: 'folio-test',
    };
    return html(modernShell(`${n.title} - ${data.props.pageProps.chapter.title}`, '', `<div id="__next"><div class="reader-skeleton"></div></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`));
  }
  return notFound();
}

/* ----------------------------------------------------------------------------------------- */
/* archive                                                                                    */
/* ----------------------------------------------------------------------------------------- */

function archiveShell(title: string, body: string): string {
  return `<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>${esc(title)} - 青云书阁</title></head>
<body bgcolor=#FFFFFF><table width=100% class="topbar"><tr><td><a href="/archive/">首页</a> | <a href="/archive/top.html">排行榜</a></td>
<td align=right><form action="/archive/search.php" method="post"><input type="text" name="searchkey" size="20"><input type="hidden" name="searchtype" value="articlename"><input type="submit" value="搜索"></form></td></tr></table>
${body}<div class="footer" align=center>Copyright 青云书阁 test archive</div></body></html>`;
}

function archiveRows(list: TestNovel[], st: SiteState): string {
  return `<table class="grid" width="100%"><tr><th>书名</th><th>最新章节</th><th>作者</th></tr>${list
    .map((n) => {
      const last = chapterCount(n, st.extra) - 1;
      return `<tr><td class="odd"><a href="/archive/book/${n.id}/">${esc(n.title)}</a></td><td class="even"><a href="/archive/book/${n.id}/${last}.html">第${toChinese(last)}章 ${esc(chapterTitle(n, last))}</a></td><td class="odd">${esc(n.author)}</td></tr>`;
    })
    .join('')}</table>`;
}

function archive(path: string, q: URLSearchParams, body: string, method: string, st: SiteState): SiteResponse {
  const novels = NOVELS.filter((n) => n.layouts.includes('archive'));
  if (path === '/' || path === '/top.html') {
    const list = path === '/top.html' ? [...novels].sort((a, b) => b.views - a.views) : novels;
    return html(archiveShell(path === '/' ? '首页' : '排行榜', `<div class="box"><h2>${path === '/' ? '最近更新' : '排行榜'}</h2>${archiveRows(list, st)}</div>`));
  }
  if (path === '/search.php') {
    const params = method === 'POST' ? new URLSearchParams(body) : q;
    const key = (params.get('searchkey') ?? '').toLowerCase();
    const found = novels.filter((n) => n.title.toLowerCase().includes(key) || n.author.toLowerCase().includes(key));
    return html(archiveShell('搜索结果', `<div class="box"><h2>搜索结果: ${esc(key)}</h2>${found.length ? archiveRows(found, st) : '<p>没有找到</p>'}</div>`));
  }
  let m = /^\/book\/(\d+)\/$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.id === Number(m![1]));
    if (!n) return notFound();
    return html(archiveShell(n.title, `<table width="90%" align="center" class="bookinfo"><tr><td width="160"><img src="${cover(n, '/archive')}" width="150" alt="${esc(n.title)}"></td><td>
<h1>${esc(n.title)}</h1><p>作者：${esc(n.author)}</p><p>类型：${esc(n.genres.join(' / '))}</p><p>状态：${n.status === 'completed' ? '完结' : '连载'}</p>
<div id="intro">${n.description.map(esc).join('<br><br>')}</div><p><a href="/archive/book/${n.id}/index.html">章节目录</a></p></td></tr></table>`));
  }
  m = /^\/book\/(\d+)\/index\.html$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.id === Number(m![1]));
    if (!n) return notFound();
    const count = chapterCount(n, st.extra);
    const items = Array.from({ length: count }, (_, i) => `<dd><a href="/archive/book/${n.id}/${i}.html">${i === 0 ? '序章' : `第${toChinese(i)}章`} ${esc(i === 0 ? 'Prologue' : chapterTitle(n, i))}</a></dd>`).join('');
    return html(archiveShell(`${n.title} 章节目录`, `<div class="box"><h1>${esc(n.title)}</h1><dl class="chapterlist"><dt>正文</dt>${items}</dl></div>`));
  }
  m = /^\/book\/(\d+)\/(\d+)(?:_(2))?\.html$/.exec(path);
  if (m) {
    const n = novels.find((x) => x.id === Number(m![1]));
    const i = Number(m[2]);
    if (!n || i >= chapterCount(n, st.extra)) return notFound();
    const count = chapterCount(n, st.extra);
    const paras = chapterParagraphs(n, i);
    const half = Math.ceil(paras.length / 2);
    const second = m[3] === '2';
    const part = second ? paras.slice(half) : paras.slice(0, half);
    const text = part.map((p) => '&nbsp;&nbsp;&nbsp;&nbsp;' + esc(p)).join('<br><br>');
    const title = `${i === 0 ? '序章' : `第${toChinese(i)}章`} ${i === 0 ? 'Prologue' : chapterTitle(n, i)}`;
    const prev = i > 0 ? `<a href="/archive/book/${n.id}/${i - 1}.html">上一章</a>` : '';
    const next = i < count - 1 ? `<a href="/archive/book/${n.id}/${i + 1}.html">下一章</a>` : '';
    const nav = second
      ? `<div class="page-nav">${prev} <a href="/archive/book/${n.id}/${i}.html">上一页</a> <a href="/archive/book/${n.id}/index.html">目录</a> ${next}</div>`
      : `<div class="page-nav">${prev} <a href="/archive/book/${n.id}/index.html">目录</a> <a href="/archive/book/${n.id}/${i}_2.html">下一页</a></div>`;
    return html(archiveShell(title, `<table width="90%" align=center><tr><td><h1>${esc(title)}${second ? ' (2/2)' : ' (1/2)'}</h1>${nav}<div id="content">${text}<br><br><div align=center><script>show_ad();</script></div></div>${nav}</td></tr></table>`));
  }
  return notFound();
}

/* ----------------------------------------------------------------------------------------- */

function html(body: string, headers?: Record<string, string>): SiteResponse {
  return { status: 200, type: 'text/html; charset=utf-8', body, headers };
}

function notFound(): SiteResponse {
  return { status: 404, type: 'text/html; charset=utf-8', body: '<html><head><title>404 Not Found</title></head><body><h1>Not found</h1></body></html>' };
}

export function createState(): SiteState {
  return { extra: {}, hits: {}, memberTokens: [], guardTokens: [] };
}

/** Route a request. `origin` is e.g. "http://127.0.0.1:4100". */
export function handle(method: string, rawUrl: string, body: string, origin: string, state: SiteState, cookieHeader = ''): SiteResponse {
  const u = new URL(rawUrl, origin);
  const p = u.pathname;
  state.hits[p] = (state.hits[p] ?? 0) + 1;
  if (p === '/robots.txt') return { status: 200, type: 'text/plain', body: 'User-agent: *\nDisallow: /private/\n' };
  if (p.startsWith('/private/')) return html('<html><head><title>Private</title></head><body><p>Robots are asked not to read this page.</p></body></html>');
  // A temporarily failing page: /flaky/<key>?fail=N answers HTTP <status> (default 503) to the
  // first N requests for that key, then the page. Used to test retries with backoff.
  const flaky = /^\/flaky\/([\w-]+)$/.exec(p);
  if (flaky) {
    const n = (state.hits[`flaky:${flaky[1]}`] = (state.hits[`flaky:${flaky[1]}`] ?? 0) + 1);
    if (n <= Number(u.searchParams.get('fail') ?? 1)) return { status: Number(u.searchParams.get('status') ?? 503), type: 'text/html; charset=utf-8', body: '<html><head><title>Service unavailable</title></head><body><p>Try again later.</p></body></html>' };
    return html(`<html><head><title>Flaky ${flaky[1]}</title></head><body><p>Served after ${n - 1} failures.</p></body></html>`);
  }
  if (p === '/admin/redesign' && method === 'POST') {
    state.redesign = u.searchParams.get('on') === '1';
    return { status: 200, type: 'application/json', body: JSON.stringify({ redesign: state.redesign }) };
  }
  if (p === '/admin/publish' && method === 'POST') {
    const slug = u.searchParams.get('slug') ?? '';
    const count = Number(u.searchParams.get('count') ?? 1);
    if (!NOVELS.some((n) => n.slug === slug)) return { status: 404, type: 'application/json', body: '{"error":"unknown novel"}' };
    state.extra[slug] = (state.extra[slug] ?? 0) + count;
    return { status: 200, type: 'application/json', body: JSON.stringify({ slug, extra: state.extra[slug] }) };
  }
  // The bundled test-site source definitions, rewritten to the address this request came in on
  // (lets any Folio install them as a repository, including one reached over the LAN).
  const repo = /^\/folio-sources\/([\w.-]+\.(?:json|ya?ml))$/.exec(p);
  if (repo) {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'sources');
    const name = repo[1];
    if (name === 'index.json') {
      const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
      index.name = 'Folio test site';
      index.sources = index.sources.filter((s: { id: string }) => s.id.startsWith('folio.testsite.')).map((s: { baseUrl?: string }) => ({ ...s, baseUrl: s.baseUrl?.replace('http://127.0.0.1:4100', origin) }));
      return { status: 200, type: 'application/json', body: JSON.stringify(index) };
    }
    if (!name.startsWith('testsite-') || !existsSync(join(dir, name))) return notFound();
    return { status: 200, type: 'text/plain; charset=utf-8', body: readFileSync(join(dir, name), 'utf8').replaceAll('http://127.0.0.1:4100', origin) };
  }
  if (p === '/admin/expire-sessions' && method === 'POST') {
    state.memberTokens.length = 0;
    state.guardTokens.length = 0;
    return { status: 200, type: 'application/json', body: '{"ok":true}' };
  }
  if (p === '/redirect') return { status: 302, type: 'text/html', body: '', headers: { Location: u.searchParams.get('to') ?? '/' } };
  if (p === '/admin/state') return { status: 200, type: 'application/json', body: JSON.stringify(state) };
  const cov = /^\/(?:classic|modern|archive)\/static\/covers\/([\w-]+)\.svg$/.exec(p);
  if (cov) {
    const n = NOVELS.find((x) => x.slug === cov[1]);
    return n ? { status: 200, type: 'image/svg+xml', body: coverSvg(n), headers: { 'Cache-Control': 'public, max-age=86400' } } : notFound();
  }
  if (p === '/' || p === '') {
    return html(`<!doctype html><html><head><title>Folio test site</title></head><body style="font-family:sans-serif;max-width:640px;margin:40px auto">
<h1>Folio test site</h1><p>An authorised local website used to develop and test Folio's source plugins. Three layouts serve the same catalogue:</p>
<ul><li><a href="/classic/">Moonlit Library</a>: WordPress-style theme</li><li><a href="/modern/book/ashes-of-aurelia">Quillhaven</a>: JavaScript app with JSON-LD and embedded JSON</li><li><a href="/archive/">青云书阁</a>: classic table layout, chapters split over two pages</li>
<li><a href="/members/wp-login.php">Moonlit Members</a>: sign-in required (reader / correct-horse)</li><li><a href="/guarded/">Moonlit Guarded</a>: behind a "verify you are human" check</li></ul></body></html>`);
  }
  const base = `${origin}/${p.split('/')[1]}`;
  if (p.startsWith('/classic/')) return classic(p.slice('/classic'.length), u.searchParams, base, state);
  if (p.startsWith('/members/')) return members(method, p.slice('/members'.length), u.searchParams, body, base, state, cookiesOf(cookieHeader));
  if (p.startsWith('/guarded/')) return guarded(p.slice('/guarded'.length), u.searchParams, base, state, cookiesOf(cookieHeader));
  if (p === '/modern' || p.startsWith('/modern/')) return modern(p.slice('/modern'.length) || '/', u.searchParams, base, state);
  if (p.startsWith('/archive/')) return archive(p.slice('/archive'.length), u.searchParams, body, method, state);
  return notFound();
}

export function etagOf(body: string): string {
  return `"${createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`;
}
