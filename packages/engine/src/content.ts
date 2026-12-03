/**
 * Chapter content cleaning.
 *
 * Takes a candidate content element and produces reader-ready, sanitised HTML made of a small
 * whitelist of block and inline elements. Navigation, ads, scripts, hidden elements and
 * duplicate lines are removed; paragraph breaks, headings, emphasis, ruby text, lists,
 * block quotes, scene breaks and illustrations are preserved.
 */
import { Page, ELEMENT_NODE, TEXT_NODE, textOf, linkDensity } from './dom';
import { escapeAttr, escapeHtml, normalizeSpace, countWords, safeRegExp } from './text';

export type BlockType = 'p' | 'h' | 'quote' | 'li' | 'pre' | 'hr' | 'img';

export interface Block {
  type: BlockType;
  level?: number;
  list?: 'ul' | 'ol';
  html: string;
  text: string;
  src?: string;
  alt?: string;
}

export interface CleanOptions {
  remove?: string[];
  filters?: string[];
  images?: boolean;
  title?: string;
}

export interface CleanResult {
  html: string;
  text: string;
  blocks: Block[];
  paragraphs: number;
  wordCount: number;
  removed: number;
}

const JUNK_TAGS =
  'script,style,noscript,iframe,frame,frameset,form,button,input,select,textarea,nav,aside,footer,svg,canvas,object,embed,template,link,meta,ins,video,audio,map,dialog,applet,amp-auto-ads,output,source,tfoot,pirate';

/**
 * Ad, share and donation blocks that are never chapter text. List adopted from
 * lightnovel-crawler's TextCleaner.bad_css (GPL-3.0, see NOTICE).
 */
export const DEFAULT_REMOVE = [
  '.adblock-service', '.sharedaddy', '.saboxplugin-wrap', '.adbox', '.ads-middle', '.ads', '.adsbygoogle', '.adsense-code',
  '.cb_p6_patreon_button', '.code-block', '.ezoic-ad-adaptive', '.ezoic-ad', '.ezoic-adpicker-ad', '.googlepublisherads',
  '.inline-ad-slot', '.jp-relatedposts', '.wp-post-navigation', "a[href*='patreon.com']", "a[href*='paypal.me']", "a[href*='ko-fi.com']",
];

/** class/id fragments that mark non-content blocks. Matched on word boundaries. */
const JUNK_NAME =
  /(?:^|[\s_-])(ads?|adsbygoogle|advert\w*|banner|sponsor\w*|promo\w*|share|sharing|social|comments?|disqus|related|sidebar|widget|breadcrumbs?|pagination|pager|page-?links|wp-pagenavi|navigation|nav|navbar|menu|footer|subscribe|newsletter|popup|modal|cookie\w*|rating|votes?|chapter-?nav|nav-?links|nextprev|prev-?next|btn|buttons?|toolbar|report|donat\w*|patreon|ko-?fi|tags?-?list|author-?box|signature)(?:$|[\s_-])/i;

const INLINE_MAP: Record<string, string> = {
  EM: 'em', I: 'em', CITE: 'em', DFN: 'em', VAR: 'em',
  STRONG: 'strong', B: 'strong',
  U: 'u', INS: 'u',
  S: 's', STRIKE: 's', DEL: 's',
  SUP: 'sup', SUB: 'sub', SMALL: 'small', MARK: 'mark', CODE: 'code', KBD: 'code', SAMP: 'code',
  RUBY: 'ruby', RT: 'rt', RP: 'rp',
};

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'LI', 'UL', 'OL', 'DL', 'DD', 'DT', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BLOCKQUOTE', 'PRE', 'TABLE', 'TBODY', 'THEAD', 'TR', 'TD', 'TH', 'FIGURE', 'FIGCAPTION', 'CENTER', 'HR', 'ADDRESS', 'DETAILS', 'SUMMARY',
]);

const LINE_BREAK = '\u0001';

const NAV_LINE = [
  /^(?:<<|«|‹|←)?\s*(?:previous|prev|next)(?:\s+(?:chapter|page|episode))?\s*(?:>>|»|›|→)?$/i,
  /^(?:table of contents|toc|index|chapter list|back to (?:novel|index|toc))$/i,
  /^(?:«|‹|<<|←)?\s*(?:prev(?:ious)?)\b.*\b(?:next)\s*(?:»|›|>>|→)?$/i,
  /^(?:上一章|下一章|目录|返回目录|上一页|下一页)$/,
];

const SCENE_BREAK = /^(?:[*＊\-–—~=•◇◆◈○●□■#·]\s*){1,12}$/;

function isHidden(el: Element): boolean {
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
  const style = (el.getAttribute('style') ?? '').toLowerCase().replace(/\s+/g, '');
  return /display:none|visibility:hidden|font-size:0(?:px)?(?:;|$)|opacity:0(?:;|$)/.test(style);
}

function junkName(el: Element): boolean {
  const name = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`;
  return name.trim().length > 0 && JUNK_NAME.test(name);
}

/** Remove non-content elements from a cloned container. Returns the number removed. */
export function stripJunk(root: Element, extraRemove: string[] = []): number {
  let removed = 0;
  const drop = (els: Iterable<Element>) => {
    for (const el of Array.from(els)) {
      if (el !== root && el.parentNode) {
        el.remove();
        removed++;
      }
    }
  };
  drop(root.querySelectorAll(JUNK_TAGS));
  for (const sel of [...DEFAULT_REMOVE, ...extraRemove]) {
    try {
      drop(root.querySelectorAll(sel));
    } catch {
      /* invalid selectors are reported by rule validation */
    }
  }
  drop(Array.from(root.querySelectorAll('*')).filter(isHidden));
  // Header elements are dropped only when they are mostly links (site headers), not chapter titles.
  drop(Array.from(root.querySelectorAll('header')).filter((h) => linkDensity(h) > 0.5));
  const total = textOf(root).length || 1;
  const named = Array.from(root.querySelectorAll('[class],[id]')).filter((el) => {
    if (!junkName(el)) return false;
    const len = textOf(el).length;
    // never let a class-name heuristic delete the bulk of the chapter
    return len / total < 0.35 || linkDensity(el) > 0.5;
  });
  drop(named);
  return removed;
}

interface Frame {
  type: BlockType;
  level?: number;
  list?: 'ul' | 'ol';
}

class BlockBuilder {
  blocks: Block[] = [];
  private html = '';
  private text = '';
  private openInline: string[] = [];
  private frames: Frame[] = [{ type: 'p' }];
  private pendingBreaks = 0;
  constructor(private readonly page: Page, private readonly images: boolean) {}

  private get frame(): Frame {
    return this.frames[this.frames.length - 1];
  }

  flush(): void {
    this.pendingBreaks = 0;
    const text = normalizeSpace(this.text.replace(new RegExp(LINE_BREAK, 'g'), '\n'));
    if (text) {
      let html = this.html;
      for (let i = this.openInline.length - 1; i >= 0; i--) html += `</${this.openInline[i]}>`;
      const f = this.frame;
      this.blocks.push({ type: f.type, level: f.level, list: f.list, html: tidyInline(html), text: this.text });
    }
    this.html = this.openInline.map((t) => `<${t}>`).join('');
    this.text = '';
  }

  private applyBreaks(): void {
    if (this.pendingBreaks >= 2) this.flush();
    else if (this.pendingBreaks === 1 && this.text.trim()) {
      this.html += LINE_BREAK;
      this.text += LINE_BREAK;
    }
    this.pendingBreaks = 0;
  }

  addText(raw: string, pre: boolean): void {
    if (!raw) return;
    const t = pre ? raw : raw.replace(/[\s ]+/g, ' ');
    if (!pre && !t.trim() && !this.text) return;
    if (t.trim()) this.applyBreaks();
    this.html += escapeHtml(t);
    this.text += t;
  }

  walk(node: Node, pre = false): void {
    if (node.nodeType === TEXT_NODE) {
      this.addText(node.textContent ?? '', pre);
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();

    if (tag === 'BR') {
      this.pendingBreaks++;
      return;
    }
    if (tag === 'IMG') {
      if (!this.images) return;
      const src = this.page.resolve(imgSrc(el));
      if (!src) return;
      const w = Number(el.getAttribute('width') ?? 0);
      if (w > 0 && w < 40) return; // tracking pixels and icons
      this.flush();
      const alt = normalizeSpace(el.getAttribute('alt'));
      this.blocks.push({ type: 'img', html: '', text: '', src, alt });
      return;
    }
    if (tag === 'HR') {
      this.flush();
      this.blocks.push({ type: 'hr', html: '', text: '' });
      return;
    }

    const inline = INLINE_MAP[tag];
    if (inline) {
      this.applyBreaks();
      this.html += `<${inline}>`;
      this.openInline.push(inline);
      el.childNodes.forEach((c) => this.walk(c, pre));
      this.openInline.pop();
      this.html += `</${inline}>`;
      return;
    }

    if (BLOCK_TAGS.has(tag)) {
      this.flush();
      const frame = this.frameFor(tag, el);
      this.frames.push(frame);
      el.childNodes.forEach((c) => this.walk(c, pre || tag === 'PRE'));
      this.flush();
      this.frames.pop();
      return;
    }
    // A, SPAN, FONT, LABEL and unknown elements: keep their content, drop the element.
    el.childNodes.forEach((c) => this.walk(c, pre));
  }

  private frameFor(tag: string, el: Element): Frame {
    const parent = this.frame;
    if (/^H[1-6]$/.test(tag)) return { type: 'h', level: Number(tag[1]) };
    if (tag === 'BLOCKQUOTE') return { type: 'quote' };
    if (tag === 'PRE') return { type: 'pre' };
    if (tag === 'UL' || tag === 'OL') return { type: parent.type === 'quote' ? 'quote' : 'p', list: tag === 'OL' ? 'ol' : 'ul' };
    if (tag === 'LI') return { type: 'li', list: parent.list ?? (el.parentElement?.tagName === 'OL' ? 'ol' : 'ul') };
    if (parent.type === 'quote' || parent.type === 'pre' || parent.type === 'h' || parent.type === 'li') return { ...parent };
    return { type: 'p' };
  }
}

function imgSrc(el: Element): string | null {
  const src = el.getAttribute('src');
  if (src && !src.startsWith('data:') && !/blank|placeholder|spacer|loading/i.test(src)) return src;
  for (const a of ['data-src', 'data-lazy-src', 'data-original', 'data-lazy']) {
    const v = el.getAttribute(a);
    if (v) return v;
  }
  const ss = el.getAttribute('srcset') || el.getAttribute('data-srcset');
  return ss ? ss.split(',')[0].trim().split(/\s+/)[0] : src;
}

/** Remove empty inline pairs and trim leading/trailing spaces of paragraph HTML. */
function tidyInline(html: string): string {
  let h = html;
  for (let i = 0; i < 3; i++) h = h.replace(/<(em|strong|u|s|sup|sub|small|mark|code|ruby|rt|rp)>\s*<\/\1>/g, '');
  for (let i = 0; i < 3; i++) {
    h = h.replace(/(\s+)(<\/(?:em|strong|u|s|sup|sub|small|mark|code)>)/g, '$2$1').replace(/(<(?:em|strong|u|s|sup|sub|small|mark|code)>)(\s+)/g, '$2$1');
  }
  return h.replace(/^(\s|\u0001)+|(\s|\u0001)+$/g, '').replace(/\s*\u0001\s*/g, LINE_BREAK);
}

function blockKey(b: Block): string {
  return normalizeSpace(b.text).toLowerCase();
}

function renderBlocks(blocks: Block[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.type === 'li') {
      const list = b.list ?? 'ul';
      const items: string[] = [];
      while (i < blocks.length && blocks[i].type === 'li' && (blocks[i].list ?? 'ul') === list) items.push(`<li>${blocks[i++].html}</li>`);
      out.push(`<${list}>${items.join('')}</${list}>`);
      continue;
    }
    if (b.type === 'quote') {
      const ps: string[] = [];
      while (i < blocks.length && blocks[i].type === 'quote') ps.push(`<p>${blocks[i++].html}</p>`);
      out.push(`<blockquote>${ps.join('')}</blockquote>`);
      continue;
    }
    switch (b.type) {
      case 'h': {
        const lvl = b.level && b.level >= 3 ? Math.min(b.level, 4) : 2;
        out.push(`<h${lvl}>${b.html}</h${lvl}>`);
        break;
      }
      case 'pre':
        out.push(`<pre>${b.html}</pre>`);
        break;
      case 'hr':
        out.push('<hr>');
        break;
      case 'img':
        out.push(`<figure><img src="${escapeAttr(b.src!)}" alt="${escapeAttr(b.alt ?? '')}" loading="lazy"></figure>`);
        break;
      default:
        out.push(`<p>${b.html}</p>`);
    }
    i++;
  }
  return out.join('\n');
}

/**
 * Clean a content element into reader HTML. The element itself is not modified.
 */
export function cleanContent(page: Page, element: Element, opts: CleanOptions = {}): CleanResult {
  const root = element.cloneNode(true) as Element;
  const removed = stripJunk(root, opts.remove);
  const builder = new BlockBuilder(page, opts.images !== false);
  root.childNodes.forEach((c) => builder.walk(c));
  builder.flush();
  let blocks = builder.blocks;

  // <br>-separated text: if the source barely used <p>, every single <br> starts a paragraph.
  const lineBreaks = blocks.reduce((n, b) => n + (b.html.split(LINE_BREAK).length - 1), 0);
  const brMode = lineBreaks >= 3 && lineBreaks > blocks.filter((b) => b.type === 'p').length;
  const expanded: Block[] = [];
  for (const b of blocks) {
    if (b.html.includes(LINE_BREAK) && (b.type === 'p' || b.type === 'quote')) {
      if (brMode) {
        const htmlParts = b.html.split(LINE_BREAK);
        const textParts = b.text.split(LINE_BREAK);
        htmlParts.forEach((h, idx) => {
          const t = textParts[idx] ?? '';
          if (normalizeSpace(t)) expanded.push({ ...b, html: balanceInline(h.trim()), text: t });
        });
        continue;
      }
      expanded.push({ ...b, html: b.html.split(LINE_BREAK).join('<br>'), text: b.text.replace(new RegExp(LINE_BREAK, 'g'), '\n') });
      continue;
    }
    expanded.push({ ...b, html: b.html.replace(new RegExp(LINE_BREAK, 'g'), '<br>'), text: b.text.replace(new RegExp(LINE_BREAK, 'g'), '\n') });
  }
  blocks = expanded.map((b) => ({ ...b, text: b.type === 'pre' ? b.text : normalizeSpace(b.text) }));

  // Scene breaks ("* * *") become horizontal rules.
  blocks = blocks.map((b) => (b.type === 'p' && SCENE_BREAK.test(b.text) && b.text.length <= 24 ? { type: 'hr', html: '', text: '' } : b));

  // Navigation lines and user-configured filters.
  const filters = (opts.filters ?? []).map((f) => safeRegExp(f, 'i')).filter((r): r is RegExp => !!r);
  blocks = blocks.filter((b) => {
    if (b.type === 'img' || b.type === 'hr') return true;
    if (!b.text) return false;
    if (b.text.length < 60 && NAV_LINE.some((re) => re.test(b.text))) return false;
    return !filters.some((re) => re.test(b.text));
  });

  // Consecutive duplicates (common with sites that repeat a paragraph in a hidden copy).
  blocks = blocks.filter((b, i) => i === 0 || b.type === 'hr' || b.type === 'img' || blockKey(b) !== blockKey(blocks[i - 1]));

  // The chapter title repeated as the first line is redundant: the reader shows the title.
  if (opts.title) {
    const title = normalizeSpace(opts.title).toLowerCase();
    for (let k = 0; k < 2 && blocks.length > 1; k++) {
      const first = blockKey(blocks[0]);
      if (first && (first === title || (first.length < 120 && (title.includes(first) || first.includes(title)) && first.length > 3))) blocks.shift();
      else break;
    }
  }
  while (blocks.length && blocks[0].type === 'hr') blocks.shift();
  while (blocks.length && blocks[blocks.length - 1].type === 'hr') blocks.pop();
  blocks = blocks.filter((b, i) => !(b.type === 'hr' && blocks[i - 1]?.type === 'hr'));

  const text = blocks
    .filter((b) => b.text)
    .map((b) => b.text)
    .join('\n\n');
  return {
    html: renderBlocks(blocks),
    text,
    blocks,
    paragraphs: blocks.filter((b) => b.type !== 'hr' && b.type !== 'img').length,
    wordCount: countWords(text),
    removed,
  };
}

/** Close tags left open after splitting a paragraph at a line break. */
function balanceInline(html: string): string {
  const stack: string[] = [];
  const re = /<(\/?)(em|strong|u|s|sup|sub|small|mark|code|ruby|rt|rp)>/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    out += html.slice(last, m.index);
    last = re.lastIndex;
    if (m[1]) {
      if (stack[stack.length - 1] === m[2]) {
        stack.pop();
        out += m[0];
      }
    } else {
      stack.push(m[2]);
      out += m[0];
    }
  }
  out += html.slice(last);
  for (let i = stack.length - 1; i >= 0; i--) out += `</${stack[i]}>`;
  return out;
}

/* ----------------------------------------------------------------------------------------- */
/* Quality checks                                                                             */
/* ----------------------------------------------------------------------------------------- */

const LOCKED =
  /(this chapter is locked|chapter locked|locked chapter|members only|premium chapter|purchase (?:this|the) chapter|unlock (?:this|the) chapter|(?:log ?in|sign ?in|subscribe|buy coins|become a (?:member|patron)) to (?:read|continue|unlock|access))/i;

export interface QualityVerdict {
  ok: boolean;
  code?: 'EMPTY_CONTENT' | 'CONTENT_TOO_SHORT' | 'CHAPTER_LOCKED';
  reason: string;
}

export function assessContent(result: CleanResult, minLength = 80): QualityVerdict {
  const len = result.text.length;
  const images = result.blocks.filter((b) => b.type === 'img').length;
  if (len === 0 && images === 0) return { ok: false, code: 'EMPTY_CONTENT', reason: 'no text left after cleaning' };
  if (len < 1500 && LOCKED.test(result.text)) {
    return { ok: false, code: 'CHAPTER_LOCKED', reason: 'the page says this chapter is locked or requires an account' };
  }
  if (len < minLength && images === 0) {
    return { ok: false, code: 'CONTENT_TOO_SHORT', reason: `only ${len} characters of text (minimum ${minLength})` };
  }
  return { ok: true, reason: `${result.paragraphs} paragraphs, ${result.wordCount} words` };
}

/* ----------------------------------------------------------------------------------------- */
/* Candidate detection                                                                        */
/* ----------------------------------------------------------------------------------------- */

/** Well-known content containers, most specific first. */
export const SEMANTIC_CONTENT_SELECTORS = [
  '[itemprop="articleBody"]',
  '#chapter-content',
  '#chapterContent',
  '#chapter_content',
  '.chapter-content',
  '.chapter__content',
  '#chr-content',
  '.chr-c',
  '.reading-content .text-left',
  '.reading-content',
  '.text-left',
  '#novel-content',
  '.novel-content',
  '.chapter-body',
  '.chapter-text',
  '#chaptercontent',
  '#content.chapter',
  '.txt',
  '#htmlContent',
  '.read-content',
  '.entry-content',
  '.post-content',
  '.article-content',
  'article .content',
  '#content',
  '.content',
  'article',
  '[role="main"]',
  'main',
];

const POSITIVE = /(content|chapter|entry|article|text|story|reader|reading|novel|post|body|prose)/i;
const NEGATIVE = /(comment|sidebar|footer|nav|menu|related|share|widget|header|meta|social|ad-|ads|sponsor|breadcrumb|pagination|rating|author-?info)/i;

function classWeight(el: Element): number {
  const name = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`;
  let w = 0;
  if (POSITIVE.test(name)) w += 25;
  if (NEGATIVE.test(name)) w -= 25;
  return w;
}

/**
 * Score containers by the amount of prose they hold (paragraphs, comma density), penalising
 * link-heavy blocks and rewarding content-like class names. Returns best candidates first.
 */
export function scoreContentCandidates(doc: Document, limit = 5): Array<{ el: Element; score: number }> {
  const scores = new Map<Element, number>();
  const add = (el: Element | null, v: number) => {
    if (!el || el.tagName === 'HTML') return;
    if (!scores.has(el)) scores.set(el, classWeight(el));
    scores.set(el, scores.get(el)! + v);
  };
  const body = doc.body;
  if (!body) return [];
  const paragraphs: Array<{ host: Element; text: string }> = [];
  body.querySelectorAll('p, pre, td, blockquote').forEach((p) => paragraphs.push({ host: p, text: textOf(p) }));
  // text separated by <br> directly inside divs counts as paragraphs of that div
  body.querySelectorAll('div, section, article').forEach((d) => {
    d.childNodes.forEach((n) => {
      if (n.nodeType === TEXT_NODE) {
        const t = normalizeSpace(n.textContent);
        if (t.length >= 25) paragraphs.push({ host: d, text: t });
      }
    });
  });
  for (const { host, text } of paragraphs) {
    if (text.length < 25) continue;
    if (host.closest('nav, footer, aside, header, form')) continue;
    const s = 1 + text.split(/[,，、]/).length + Math.min(Math.floor(text.length / 100), 3);
    const isP = host.tagName === 'P' || host.tagName === 'PRE' || host.tagName === 'BLOCKQUOTE' || host.tagName === 'TD';
    const parent = isP ? host.parentElement : host;
    add(parent, s);
    add(parent?.parentElement ?? null, s / 2);
    add(parent?.parentElement?.parentElement ?? null, s / 3);
  }
  const ranked = [...scores.entries()]
    .map(([el, score]) => ({ el, score: score * (1 - linkDensity(el)) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit);
}
