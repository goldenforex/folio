/**
 * Structured data: JSON-LD, JSON embedded in <script> elements or JS variables, and a small
 * JSON path language used by rules (`props.pageProps.novel.chapters[*].title`, `**.author`).
 */

/** Parse every application/ld+json block and flatten @graph containers into one node list. */
export function extractJsonLd(doc: Document): any[] {
  const out: any[] = [];
  doc.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    const raw = (s.textContent ?? '').trim();
    if (!raw) return;
    const parsed = tryParseJson(raw) ?? tryParseJson(raw.replace(/[\u0000-\u001F]+/g, ' '));
    if (parsed === undefined) return;
    const visit = (node: any) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (node && typeof node === 'object') {
        if (Array.isArray(node['@graph'])) node['@graph'].forEach(visit);
        if (node['@type'] || node.name || node.headline) out.push(node);
      }
    };
    visit(parsed);
  });
  return out;
}

export function jsonLdTypes(node: any): string[] {
  const t = node?.['@type'];
  if (!t) return [];
  return (Array.isArray(t) ? t : [t]).map((x) => String(x).toLowerCase());
}

/** First JSON-LD node whose @type is one of `types` ('*' matches any node). */
export function findJsonLdNode(nodes: any[], types: string[]): any | undefined {
  const wanted = types.map((t) => t.toLowerCase());
  if (wanted.includes('*')) return nodes[0];
  return nodes.find((n) => jsonLdTypes(n).some((t) => wanted.includes(t)));
}

export function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Starting at `start` (which must point at `{` or `[`), return the balanced JSON-ish slice,
 * honouring strings and escapes. Returns undefined when unbalanced.
 */
export function sliceBalanced(src: string, start: number): string | undefined {
  const open = src[start];
  if (open !== '{' && open !== '[') return undefined;
  let depth = 0;
  let inStr: string | null = null;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') inStr = c;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return undefined;
}

/** Lenient parse for object literals written in JS (single quotes, trailing commas, bare keys). */
export function parseJsLiteral(raw: string): unknown {
  const strict = tryParseJson(raw);
  if (strict !== undefined) return strict;
  let s = raw
    // single-quoted strings -> double-quoted
    .replace(/'((?:[^'\\]|\\.)*)'/g, (_m, inner: string) => JSON.stringify(inner.replace(/\\'/g, "'").replace(/\\"/g, '"')))
    // bare keys
    .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
    // trailing commas
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/\bundefined\b/g, 'null')
    .replace(/!0\b/g, 'true')
    .replace(/!1\b/g, 'false');
  return tryParseJson(s);
}

/**
 * Locate embedded JSON.
 *   "script#__NEXT_DATA__"      -> JSON text content of the first matching element
 *   "var(window.__NUXT_DATA__)" -> object literal assigned to that variable in any inline script
 */
export function findEmbeddedJson(doc: Document, locator: string): unknown {
  const varMatch = /^var\((.+)\)$/.exec(locator.trim());
  if (varMatch) {
    const name = varMatch[1].trim();
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^\\w$.])${esc}\\s*=\\s*(?:JSON\\.parse\\()?`, 'g');
    for (const s of Array.from(doc.querySelectorAll('script:not([src])'))) {
      const code = s.textContent ?? '';
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(code))) {
        let i = m.index + m[0].length;
        while (i < code.length && /\s/.test(code[i])) i++;
        // JSON.parse("...") form
        if (code[i] === '"' || code[i] === "'") {
          const q = code[i];
          let j = i + 1;
          while (j < code.length && code[j] !== q) j += code[j] === '\\' ? 2 : 1;
          const inner = tryParseJson(code.slice(i, j + 1).replace(/^'|'$/g, '"'));
          if (typeof inner === 'string') {
            const v = tryParseJson(inner);
            if (v !== undefined) return v;
          }
          continue;
        }
        const slice = sliceBalanced(code, i);
        if (slice) {
          const v = parseJsLiteral(slice);
          if (v !== undefined) return v;
        }
      }
    }
    return undefined;
  }
  let el: Element | null = null;
  try {
    el = doc.querySelector(locator);
  } catch {
    return undefined;
  }
  if (!el) return undefined;
  const raw = (el.textContent ?? '').trim() || el.getAttribute('data-json') || el.getAttribute('data-props') || '';
  return raw ? parseJsLiteral(raw) : undefined;
}

/* ----------------------------------------------------------------------------------------- */
/* JSON path                                                                                  */
/* ----------------------------------------------------------------------------------------- */

type Seg = { kind: 'key'; key: string } | { kind: 'index'; index: number } | { kind: 'wild' } | { kind: 'deep'; key: string };

export function parseJsonPath(path: string): Seg[] {
  const segs: Seg[] = [];
  let p = path.trim().replace(/^\$\.?/, '');
  const re = /\*\*\.?([^.[\]]+)|\[(\d+|\*)\]|\[["']([^"']+)["']\]|\.?([^.[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p))) {
    if (m[0] === '') break;
    if (m[1] !== undefined) segs.push({ kind: 'deep', key: m[1] });
    else if (m[2] !== undefined) segs.push(m[2] === '*' ? { kind: 'wild' } : { kind: 'index', index: Number(m[2]) });
    else if (m[3] !== undefined) segs.push({ kind: 'key', key: m[3] });
    else if (m[4] !== undefined) segs.push(m[4] === '*' ? { kind: 'wild' } : { kind: 'key', key: m[4] });
  }
  return segs;
}

function deepCollect(v: unknown, key: string, out: unknown[], depth = 0): void {
  if (depth > 40 || v === null || typeof v !== 'object') return;
  if (Array.isArray(v)) {
    v.forEach((x) => deepCollect(x, key, out, depth + 1));
    return;
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (k === key) out.push(val);
    deepCollect(val, key, out, depth + 1);
  }
}

/** Evaluate a path and return every match (wildcards and deep scans may yield several). */
export function jsonPathAll(root: unknown, path: string): unknown[] {
  let current: unknown[] = [root];
  for (const seg of parseJsonPath(path)) {
    const next: unknown[] = [];
    for (const v of current) {
      if (v === null || v === undefined) continue;
      if (seg.kind === 'key') {
        if (typeof v === 'object' && !Array.isArray(v) && seg.key in (v as object)) next.push((v as any)[seg.key]);
        else if (Array.isArray(v)) v.forEach((x) => x && typeof x === 'object' && seg.key in x && next.push((x as any)[seg.key]));
      } else if (seg.kind === 'index') {
        if (Array.isArray(v) && seg.index < v.length) next.push(v[seg.index]);
      } else if (seg.kind === 'wild') {
        if (Array.isArray(v)) next.push(...v);
        else if (typeof v === 'object') next.push(...Object.values(v as object));
      } else {
        deepCollect(v, seg.key, next);
      }
    }
    current = next;
  }
  // flatten one level of arrays at the end so "chapters" and "chapters[*]" behave alike for lists
  return current.filter((v) => v !== undefined);
}

export function jsonPath(root: unknown, path: string): unknown {
  return jsonPathAll(root, path)[0];
}

/** Convert a JSON value into display text (objects use name/title/value when present). */
export function jsonToText(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(jsonToText).filter(Boolean);
    return parts.length ? parts.join(', ') : undefined;
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['name', 'title', 'value', '@value', 'url', 'contentUrl', 'text']) {
      if (typeof o[k] === 'string') return o[k] as string;
    }
  }
  return undefined;
}
