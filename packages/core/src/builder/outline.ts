/**
 * Compact structural views of a page.
 *
 *  - outline(): an indented tag/id/class tree with short text samples, small enough to show an
 *    AI model the layout of a page (scripts, styles and repeated siblings collapsed)
 *  - structure(): the set of id and tag.class tokens on a page, to compare an old snapshot of a
 *    site with today's page and say which of a crawler's selectors stopped existing
 */
import type { Page } from '@folio/engine';

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE', 'IFRAME', 'LINK', 'META', 'PATH', 'BR', 'HR', 'INPUT', 'OPTION']);

function label(el: Element): string {
  const id = el.id && !/^\d|[0-9a-f]{8,}/i.test(el.id) ? `#${el.id}` : '';
  const cls = Array.from(el.classList)
    .filter((c) => c.length < 40 && !/^\d|[0-9a-f]{8,}/i.test(c))
    .slice(0, 3)
    .map((c) => `.${c}`)
    .join('');
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}

function ownText(el: Element): string {
  let t = '';
  for (const n of Array.from(el.childNodes)) if (n.nodeType === 3) t += n.textContent ?? '';
  return t.replace(/\s+/g, ' ').trim();
}

/** An indented outline of the page body, at most `maxChars` long. */
export function outline(page: Page, maxChars = 6000): string {
  const lines: string[] = [];
  let size = 0;
  const walk = (el: Element, depth: number) => {
    if (size > maxChars || depth > 14 || SKIP.has(el.tagName)) return;
    const kids = Array.from(el.children).filter((c) => !SKIP.has(c.tagName));
    const text = ownText(el);
    const href = el.tagName === 'A' ? el.getAttribute('href') : null;
    let line = `${'  '.repeat(depth)}${label(el)}`;
    if (href) line += ` href="${href.slice(0, 90)}"`;
    if (el.tagName === 'IMG') line += ` src="${(el.getAttribute('data-src') ?? el.getAttribute('src') ?? '').slice(0, 90)}"`;
    if (text) line += ` "${text.slice(0, 70)}${text.length > 70 ? '…' : ''}"`;
    const ps = el.querySelectorAll(':scope > p').length;
    if (ps > 3) line += ` [${ps} paragraphs, ${(el.textContent ?? '').replace(/\s+/g, ' ').trim().split(' ').length} words]`;
    lines.push(line);
    size += line.length + 1;
    if (ps > 3) return; // a text block: its paragraphs are summarised above
    // collapse runs of siblings with the same shape (chapter lists, card grids)
    for (let i = 0; i < kids.length; i++) {
      let run = 1;
      while (i + run < kids.length && label(kids[i + run]) === label(kids[i])) run++;
      walk(kids[i], depth + 1);
      if (run > 2) {
        walk(kids[i + run - 1], depth + 1);
        lines.push(`${'  '.repeat(depth + 1)}… ${run} × ${label(kids[i])}`);
        size += 40;
        i += run - 1;
      } else if (run === 2) {
        walk(kids[i + 1], depth + 1);
        i += 1;
      }
    }
  };
  const body = page.document.body ?? page.document.documentElement;
  walk(body, 0);
  if (size > maxChars) lines.push('… (truncated)');
  return lines.join('\n');
}

/** The id and tag.class tokens present on a page. */
export function structure(page: Page): Set<string> {
  const out = new Set<string>();
  page.document.querySelectorAll('[id], [class]').forEach((el) => {
    if (el.id) out.add(`#${el.id}`);
    el.classList.forEach((c) => out.add(`${el.tagName.toLowerCase()}.${c}`));
    el.classList.forEach((c) => out.add(`.${c}`));
  });
  return out;
}

/** CSS selectors inside a rule value (strings and nested lists/objects), for structure comparisons. */
export function selectorsIn(rule: unknown): string[] {
  const out: string[] = [];
  const visit = (v: unknown) => {
    if (typeof v === 'string') {
      if (/^(xpath|meta|jsonld|json|regex|const):/.test(v) || v.startsWith('$')) return;
      const css = v.replace(/^css:/, '').replace(/@[\w-]+$/, '').trim();
      if (css && css !== 'self') out.push(css);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o.select) visit(o.select);
      else Object.values(o).forEach(visit);
    }
  };
  visit(rule);
  return out;
}

/** True when a CSS selector matches something on the page (invalid selectors never match). */
export function matches(page: Page, css: string): boolean {
  try {
    return !!page.document.querySelector(css);
  } catch {
    return false;
  }
}
