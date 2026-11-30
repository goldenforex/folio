import { JSDOM, VirtualConsole } from 'jsdom';
import { normalizeSpace } from './text';
import { extractJsonLd, findEmbeddedJson, tryParseJson } from './structured';

const silentConsole = new VirtualConsole();

/**
 * A parsed HTML document plus the URL it was loaded from.
 *
 * Parsing uses jsdom (parse5 under the hood), which follows the WHATWG HTML parsing algorithm:
 * malformed markup is repaired exactly the way browsers repair it. Scripts are never executed
 * and no sub-resources are loaded, so parsing untrusted HTML is safe.
 */
export class Page {
  readonly url: string;
  readonly html: string;
  readonly document: Document;
  private readonly dom: JSDOM;
  private _jsonLd?: any[];
  private embeddedCache = new Map<string, unknown>();

  constructor(html: string, url: string) {
    this.html = html ?? '';
    let base = 'about:blank';
    try {
      base = new URL(url).toString();
    } catch {
      /* keep about:blank: relative links then stay unresolved */
    }
    this.url = base;
    this.dom = new JSDOM(this.html, { url: base === 'about:blank' ? undefined : base, contentType: 'text/html', virtualConsole: silentConsole });
    this.document = this.dom.window.document;
  }

  static parse(html: string, url: string): Page {
    return new Page(html, url);
  }

  get window(): Window {
    return this.dom.window as unknown as Window;
  }

  /** Resolve a possibly relative URL against the page URL. Returns undefined for junk. */
  resolve(href: string | null | undefined): string | undefined {
    if (!href) return undefined;
    const h = href.trim();
    if (!h || h.startsWith('javascript:') || h.startsWith('mailto:') || h.startsWith('tel:') || h === '#') return undefined;
    try {
      const u = new URL(h, this.url === 'about:blank' ? undefined : this.url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
      return u.toString();
    } catch {
      return undefined;
    }
  }

  get jsonLd(): any[] {
    if (!this._jsonLd) this._jsonLd = extractJsonLd(this.document);
    return this._jsonLd;
  }

  /** JSON embedded in the page: an element (`script#__NEXT_DATA__`) or a JS variable (`var(name)`). */
  embedded(locator: string): unknown {
    if (this.embeddedCache.has(locator)) return this.embeddedCache.get(locator);
    // "$body": the whole response is JSON (API endpoints)
    const value = locator === '$body' ? tryParseJson(this.html.trim()) : findEmbeddedJson(this.document, locator);
    this.embeddedCache.set(locator, value);
    return value;
  }

  meta(...names: string[]): string | undefined {
    for (const name of names) {
      const el = this.document.querySelector(
        `meta[property="${cssEscape(name)}"], meta[name="${cssEscape(name)}"], meta[itemprop="${cssEscape(name)}"]`
      );
      const v = normalizeSpace(el?.getAttribute('content'));
      if (v) return v;
    }
    return undefined;
  }

  get title(): string {
    return normalizeSpace(this.document.title);
  }

  /** Visible-ish text length of the body; used to detect JS-rendered shells. */
  get bodyTextLength(): number {
    return normalizeSpace(this.document.body?.textContent).length;
  }

  dispose(): void {
    try {
      this.dom.window.close();
    } catch {
      /* already closed */
    }
  }
}

export function cssEscape(s: string): string {
  return s.replace(/["\\]/g, '\\$&');
}

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;

export function isElement(n: unknown): n is Element {
  return !!n && typeof n === 'object' && (n as Node).nodeType === ELEMENT_NODE;
}

export function textOf(el: Element | null | undefined): string {
  if (!el) return '';
  return normalizeSpace(el.textContent);
}

/** Text of the element's own text nodes only (excludes children). */
export function ownTextOf(el: Element): string {
  let s = '';
  el.childNodes.forEach((n) => {
    if (n.nodeType === TEXT_NODE) s += n.textContent ?? '';
  });
  return normalizeSpace(s);
}

/** Total length of text inside links divided by total text length. */
export function linkDensity(el: Element): number {
  const total = textOf(el).length;
  if (total === 0) return 0;
  let linked = 0;
  el.querySelectorAll('a').forEach((a) => (linked += textOf(a).length));
  return Math.min(1, linked / total);
}

/** Build a reasonably stable CSS selector for an element (used for rule suggestions). */
export function selectorFor(el: Element, root?: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== root && cur.tagName && cur.tagName.toLowerCase() !== 'html') {
    const tag = cur.tagName.toLowerCase();
    const id = cur.getAttribute('id');
    if (id && /^[A-Za-z][\w-]*$/.test(id) && !/\d{3,}/.test(id)) {
      parts.unshift(`${tag}#${id}`);
      break;
    }
    const classes = [...cur.classList].filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !/\d{3,}/.test(c) && c.length < 40).slice(0, 2);
    let part = tag + classes.map((c) => '.' + c).join('');
    if (!classes.length && cur.parentElement) {
      const same = [...cur.parentElement.children].filter((c) => c.tagName === cur!.tagName);
      if (same.length > 1 && tag !== 'body') part += `:nth-of-type(${same.indexOf(cur) + 1})`;
    }
    parts.unshift(part);
    if (tag === 'body' || parts.length >= 4) break;
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}
