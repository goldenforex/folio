/** Pieces shared by several crawlers. */

/** WordPress's standard sign-in form, used by the WordPress-based layouts. */
export const WP_LOGIN = {
  url: '{baseUrl}/wp-login.php',
  form: '#loginform',
  usernameField: 'log',
  passwordField: 'pwd',
  fields: { rememberme: 'forever', testcookie: '1' },
  successCookie: '^wordpress_logged_in_',
};

/**
 * Elements that are never chapter text on any layout: ad slots, share bars, related-post
 * widgets, comment forms. (The engine's cleaner removes scripts, forms, nav and hidden elements
 * on its own.)
 */
export const COMMON_REMOVE = [
  '.adsbygoogle',
  'ins.adsbygoogle',
  '[id^="div-gpt-ad"]',
  '.code-block',
  '.sharedaddy',
  '.share-buttons',
  '.social-share',
  '.jp-relatedposts',
  '#jp-relatedposts',
  '.related-posts',
  '#comments',
  '.comments-area',
];

/** Navigation lines that some sites put inside the chapter body. */
export const NAV_LINE_FILTERS = [
  '^\\s*(«\\s*)?(previous|prev|last|next)\\s+chapter(\\s*»)?(\\s*[|·•-]?\\s*(table of contents|index|toc))?(\\s*[|·•-]?\\s*(previous|prev|last|next)\\s+chapter(\\s*»)?)?\\s*$',
  '^\\s*(table of contents|index)\\s*$',
];

/** Script helpers: normalise anchor lists and trim URLs. */
export const SCRIPT_HELPERS = `
function __anchors(els) {
  return els.map(function (a) {
    var href = a.attrs.href || a.attrs.value || '';
    var title = (a.attrs.title && a.text.length < 2 ? a.attrs.title : a.text) || a.attrs.title || '';
    return { url: href, title: title.trim() };
  }).filter(function (c) { return c.url; });
}
function __trimSlash(u) { return String(u).split('?')[0].replace(/\\/+$/, ''); }
`;
