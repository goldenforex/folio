import { Page, isElement, textOf, ownTextOf, ELEMENT_NODE } from './dom';
import { findJsonLdNode, jsonPathAll, jsonToText } from './structured';
import { normalizeSpace, safeRegExp, splitList } from './text';
import type { FieldRule, RuleObject, SelectorExpr } from './types';

/** Wraps a JSON value so it can be used as the scope of relative `$.path` expressions. */
export class JsonScope {
  constructor(readonly value: unknown) {}
}

export type Scope = Document | Element | JsonScope;
export type Match = Element | string | JsonScope;

export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleError';
  }
}

export type ExprKind = 'css' | 'xpath' | 'meta' | 'jsonld' | 'json' | 'regex' | 'jsonpath' | 'const';

export interface ParsedExpr {
  kind: ExprKind;
  body: string;
  attr?: string;
  locator?: string;
  path?: string;
  types?: string[];
}

const PREFIX = /^(css|xpath|meta|jsonld|json|regex|const):/;

export function parseExpr(expr: SelectorExpr): ParsedExpr {
  if (typeof expr !== 'string' || !expr.trim()) throw new RuleError('Empty selector expression');
  const src = expr.trim();
  if (src === '$' || src.startsWith('$.') || src.startsWith('$[')) return { kind: 'jsonpath', body: src, path: src };
  const m = PREFIX.exec(src);
  const kind = (m ? m[1] : 'css') as ExprKind;
  let body = m ? src.slice(m[0].length) : src;
  const parsed: ParsedExpr = { kind, body };
  switch (kind) {
    case 'css': {
      const at = /@([A-Za-z_][\w:.-]*)$/.exec(body);
      if (at) {
        const before = body.slice(0, at.index);
        const opens = (before.match(/\[/g) ?? []).length;
        const closes = (before.match(/]/g) ?? []).length;
        if (opens === closes) {
          parsed.attr = at[1];
          body = before.trim() || 'self';
        }
      }
      parsed.body = body;
      break;
    }
    case 'json': {
      const [locator, path] = body.split('::');
      if (!locator?.trim()) throw new RuleError(`json: selector needs a locator: "${expr}"`);
      parsed.locator = locator.trim();
      parsed.path = path?.trim() || '';
      break;
    }
    case 'jsonld': {
      const dot = body.indexOf('.');
      const first = dot === -1 ? body : body.slice(0, dot);
      if (first === '*' || /^[A-Z]/.test(first)) {
        parsed.types = first.split('|').map((t) => t.trim());
        parsed.path = dot === -1 ? '' : body.slice(dot + 1);
      } else {
        parsed.types = ['*any'];
        parsed.path = body;
      }
      break;
    }
    case 'regex': {
      const rm = /^\/(.*)\/([a-z]*)$/s.exec(body);
      const re = rm ? safeRegExp(rm[1], rm[2]) : safeRegExp(body);
      if (!re) throw new RuleError(`Invalid regular expression in "${expr}"`);
      break;
    }
    default:
      break;
  }
  return parsed;
}

function scopeNode(page: Page, scope: Scope | undefined): Document | Element {
  if (!scope || scope instanceof JsonScope) return page.document;
  return scope;
}

function flattenJson(values: unknown[]): Match[] {
  const out: Match[] = [];
  for (const v of values) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) out.push(...flattenJson(v));
    else if (typeof v === 'object') out.push(new JsonScope(v));
    else out.push(String(v));
  }
  return out;
}

/** Evaluate one expression and return the raw matches. Never throws for "no match". */
export function selectAll(page: Page, scope: Scope | undefined, expr: SelectorExpr): Match[] {
  const p = parseExpr(expr);
  const node = scopeNode(page, scope);
  switch (p.kind) {
    case 'css': {
      if (scope instanceof JsonScope) return [];
      if (p.body === 'self') return [node.nodeType === ELEMENT_NODE ? (node as Element) : page.document.documentElement];
      try {
        return Array.from(node.querySelectorAll(p.body));
      } catch (e) {
        throw new RuleError(`Invalid CSS selector "${p.body}": ${(e as Error).message}`);
      }
    }
    case 'xpath': {
      if (scope instanceof JsonScope) return [];
      const doc = page.document;
      try {
        const res = doc.evaluate(p.body, node, null, 7 /* ORDERED_NODE_SNAPSHOT_TYPE */, null);
        const out: Match[] = [];
        for (let i = 0; i < res.snapshotLength; i++) {
          const n = res.snapshotItem(i)!;
          if (n.nodeType === ELEMENT_NODE) out.push(n as Element);
          else out.push(normalizeSpace(n.nodeValue ?? n.textContent));
        }
        return out;
      } catch {
        try {
          const res = doc.evaluate(p.body, node, null, 0 /* ANY_TYPE */, null);
          if (res.resultType === 2) return res.stringValue ? [res.stringValue] : [];
          if (res.resultType === 1) return Number.isFinite(res.numberValue) ? [String(res.numberValue)] : [];
          if (res.resultType === 3) return [String(res.booleanValue)];
          return [];
        } catch (e) {
          throw new RuleError(`Invalid XPath "${p.body}": ${(e as Error).message}`);
        }
      }
    }
    case 'meta': {
      const v = page.meta(p.body);
      return v ? [v] : [];
    }
    case 'jsonld': {
      const nodes = page.jsonLd;
      if (p.types![0] === '*any') {
        for (const n of nodes) {
          const r = jsonPathAll(n, p.path!);
          if (r.length) return flattenJson(r);
        }
        return [];
      }
      const target = findJsonLdNode(nodes, p.types!);
      if (!target) return [];
      return flattenJson(p.path ? jsonPathAll(target, p.path) : [target]);
    }
    case 'json': {
      const root = page.embedded(p.locator!);
      if (root === undefined) return [];
      return flattenJson(p.path ? jsonPathAll(root, p.path) : [root]);
    }
    case 'jsonpath': {
      const root = scope instanceof JsonScope ? scope.value : undefined;
      if (root === undefined) return [];
      return flattenJson(p.path === '$' ? [root] : jsonPathAll(root, p.path!));
    }
    case 'regex': {
      const rm = /^\/(.*)\/([a-z]*)$/s.exec(p.body);
      const source = rm ? rm[1] : p.body;
      const flags = (rm ? rm[2] : '').replace('g', '') + 'g';
      const re = new RegExp(source, flags);
      const hay = node === page.document ? page.html : (node as Element).outerHTML;
      const out: string[] = [];
      for (const m of hay.matchAll(re)) out.push(m[1] ?? m[0]);
      return out;
    }
    case 'const':
      return [p.body];
  }
}

const LAZY_SRC_ATTRS = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy', 'data-url', 'data-cfsrc'];

function imageSrc(el: Element): string | undefined {
  const src = el.getAttribute('src');
  const looksPlaceholder = !src || src.startsWith('data:') || /blank|placeholder|lazy|loading|spacer/i.test(src);
  if (looksPlaceholder) {
    for (const a of LAZY_SRC_ATTRS) {
      const v = el.getAttribute(a);
      if (v && !v.startsWith('data:')) return v.trim();
    }
    const srcset = el.getAttribute('data-srcset') || el.getAttribute('srcset');
    if (srcset) return srcset.split(',')[0].trim().split(/\s+/)[0];
  }
  return src?.trim() || undefined;
}

/** Text with paragraph breaks preserved (for descriptions). */
export function paragraphText(el: Element): string {
  const blocks: string[] = [];
  let buf = '';
  const flush = () => {
    const t = normalizeSpace(buf);
    if (t) blocks.push(t);
    buf = '';
  };
  const BLOCK = /^(P|DIV|BR|LI|H[1-6]|BLOCKQUOTE|SECTION|ARTICLE|TR|UL|OL|PRE)$/;
  const walk = (n: Node) => {
    if (n.nodeType === 3) buf += n.textContent;
    else if (n.nodeType === ELEMENT_NODE) {
      const tag = (n as Element).tagName;
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(tag)) return;
      const block = BLOCK.test(tag);
      if (block) flush();
      n.childNodes.forEach(walk);
      if (block) flush();
    }
  };
  walk(el);
  flush();
  return blocks.join('\n\n');
}

/** Convert a raw match into a string value according to `attr`. */
/** Normalise whitespace inside paragraphs but keep blank-line paragraph breaks. */
export function normalizeParagraphs(s: string): string {
  return s
    .split(/\n\s*\n/)
    .map((p) => normalizeSpace(p))
    .filter(Boolean)
    .join('\n\n');
}

export function matchValue(m: Match, attr?: string): string | undefined {
  if (typeof m === 'string') return (attr === 'paragraphs' ? normalizeParagraphs(m) : normalizeSpace(m)) || undefined;
  if (m instanceof JsonScope) {
    const t = jsonToText(m.value);
    return t ? (attr === 'html' ? t : attr === 'paragraphs' ? normalizeParagraphs(t) : normalizeSpace(t)) : undefined;
  }
  if (!isElement(m)) return undefined;
  const a = attr ?? 'text';
  let v: string | null | undefined;
  switch (a) {
    case 'text':
      v = textOf(m);
      break;
    case 'ownText':
      v = ownTextOf(m);
      break;
    case 'html':
      return m.innerHTML;
    case 'outerHtml':
      return m.outerHTML;
    case 'paragraphs':
      v = paragraphText(m);
      return v || undefined;
    case 'src':
      v = imageSrc(m);
      break;
    case 'href':
      v = m.getAttribute('href') ?? m.querySelector('a[href]')?.getAttribute('href');
      break;
    default:
      v = m.getAttribute(a);
  }
  const out = normalizeSpace(v);
  return out || undefined;
}

function asRuleObjects(rule: FieldRule): RuleObject[] {
  const list = Array.isArray(rule) ? rule : [rule];
  return list.map((r) => (typeof r === 'string' ? { select: r } : r)).filter((r) => r && typeof r.select === 'string');
}

function postProcess(values: string[], r: RuleObject, attr?: string): string[] {
  let out = values;
  if (r.regex) {
    const re = safeRegExp(r.regex, 'i');
    if (!re) throw new RuleError(`Invalid regex "${r.regex}"`);
    out = out.map((v) => {
      const m = re.exec(v);
      return m ? m[1] ?? m[0] : '';
    });
  }
  if (r.replace) {
    out = out.map((v) => {
      let s = v;
      for (const [pat, rep] of r.replace!) {
        const re = safeRegExp(pat, 'g');
        if (!re) throw new RuleError(`Invalid replace pattern "${pat}"`);
        s = s.replace(re, rep);
      }
      return s;
    });
  }
  out = out.map((v) => (attr === 'html' ? v.trim() : attr === 'paragraphs' ? normalizeParagraphs(v) : normalizeSpace(v))).filter((v) => v.length > 0);
  if (r.split) out = out.flatMap((v) => splitList(v, r.split === ',' ? /\s*,\s*/ : new RegExp(r.split!)));
  return out;
}

export interface EvalOptions {
  all?: boolean;
  attr?: string;
}

/**
 * Evaluate a field rule (with fallbacks) to string values. The first fallback producing a
 * non-empty result wins. `attr` supplies a default attribute when the rule names none.
 */
export function evalStrings(page: Page, scope: Scope | undefined, rule: FieldRule | undefined, opts: EvalOptions = {}): string[] {
  if (!rule) return [];
  for (const r of asRuleObjects(rule)) {
    const parsed = parseExpr(r.select);
    const attr = r.attr ?? parsed.attr ?? opts.attr;
    const all = r.all ?? opts.all ?? false;
    const matches = selectAll(page, scope, r.select);
    const take = all ? matches : matches.slice(0, 1);
    let values = take.map((m) => matchValue(m, attr)).filter((v): v is string => !!v);
    // when only the first match was taken but it was empty, keep looking through matches
    if (!all && !values.length) {
      for (const m of matches.slice(1)) {
        const v = matchValue(m, attr);
        if (v) {
          values = [v];
          break;
        }
      }
    }
    values = postProcess(values, r, attr);
    if (values.length) return values;
    if (r.default !== undefined) return [r.default];
  }
  return [];
}

export function evalString(page: Page, scope: Scope | undefined, rule: FieldRule | undefined, attr?: string): string | undefined {
  return evalStrings(page, scope, rule, { attr })[0];
}

/** Turn an HTML string (e.g. chapter HTML stored in embedded JSON) into a detached element. */
export function htmlToElement(page: Page, html: string): Element {
  const div = page.document.createElement('div');
  div.innerHTML = /<\w/.test(html) ? html : html.split(/\n{2,}|\r\n\r\n/).map((p) => `<p>${p.replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'))}</p>`).join('');
  return div;
}

/**
 * Evaluate a rule to nodes: elements for HTML selectors, JsonScope items for JSON selectors.
 * String matches that contain HTML (JSON-embedded chapter bodies) are parsed into elements.
 */
export function evalNodes(page: Page, scope: Scope | undefined, rule: FieldRule | undefined): Array<Element | JsonScope> {
  if (!rule) return [];
  for (const r of asRuleObjects(rule)) {
    const matches = selectAll(page, scope, r.select);
    const out: Array<Element | JsonScope> = [];
    for (const m of matches) {
      if (typeof m === 'string') {
        if (m.trim()) out.push(htmlToElement(page, m));
      } else if (m instanceof JsonScope) {
        out.push(m);
      } else out.push(m);
    }
    if (out.length) return out;
  }
  return [];
}

/** Validate every expression in a rule without evaluating it. Returns error strings. */
export function validateRule(rule: FieldRule | undefined, label: string): string[] {
  if (rule === undefined) return [];
  const errors: string[] = [];
  let list: RuleObject[];
  try {
    list = asRuleObjects(rule);
  } catch {
    return [`${label}: malformed rule`];
  }
  if (!list.length) errors.push(`${label}: rule has no "select" expression`);
  for (const r of list) {
    try {
      const p = parseExpr(r.select);
      if (p.kind === 'regex' || p.kind === 'css' || p.kind === 'xpath') {
        /* syntax of CSS/XPath is only fully checked at evaluation time */
      }
      if (r.regex && !safeRegExp(r.regex)) errors.push(`${label}: invalid regex "${r.regex}"`);
      for (const [pat] of r.replace ?? []) if (!safeRegExp(pat)) errors.push(`${label}: invalid replace pattern "${pat}"`);
    } catch (e) {
      errors.push(`${label}: ${(e as Error).message}`);
    }
  }
  return errors;
}
