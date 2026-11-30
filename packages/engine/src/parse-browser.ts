/**
 * Browser/WebView HTML backend (the iOS app): the platform's own DOMParser, which implements
 * the same WHATWG parsing algorithm plus CSS selectors and XPath. Documents created this way
 * are inert: scripts do not run and images, styles and frames are not loaded.
 */
export function parseHtml(html: string, url: string | undefined): { document: Document; dispose: () => void } {
  const document = new DOMParser().parseFromString(html, 'text/html');
  if (url) {
    // make relative links and Readability's URL fixing resolve against the page, not the app
    document.querySelectorAll('base').forEach((b) => b.remove());
    const base = document.createElement('base');
    base.setAttribute('href', url);
    (document.head ?? document.documentElement).prepend(base);
  }
  return { document, dispose: () => undefined };
}
