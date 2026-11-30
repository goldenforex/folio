/** Node HTML backend: jsdom (parse5, WHATWG-compliant). Scripts never run, nothing is loaded. */
import { JSDOM, VirtualConsole } from 'jsdom';

const silentConsole = new VirtualConsole();

export function parseHtml(html: string, url: string | undefined): { document: Document; dispose: () => void } {
  const dom = new JSDOM(html, { url, contentType: 'text/html', virtualConsole: silentConsole });
  return {
    document: dom.window.document as unknown as Document,
    dispose: () => {
      try {
        dom.window.close();
      } catch {
        /* already closed */
      }
    },
  };
}
