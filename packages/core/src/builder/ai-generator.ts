/**
 * AI-assisted crawler generation and repair.
 *
 * The model sees compact outlines of the site's pages, the current definition and the failed lab
 * checks, and answers with a definition in Folio's source format. Its answer is untrusted input:
 * it is parsed defensively, stripped of anything that could widen access (extra hosts, headers,
 * sign-in, browser mode), given the builder's own id and site, validated, compiled in the QuickJS
 * sandbox and tested in the lab before anyone can install it.
 */
import { engine } from '@folio/engine';
import { BUILTIN_CRAWLERS, MAX_SCRIPT_BYTES, validateDefinition, type SourceDefinition } from '@folio/plugins';
import type { AiService, AiTask } from '../ai/service';
import type { LabReport } from './lab';
import { outline } from './outline';
import type { Base, Discovery } from './heuristics';

const FORMAT_GUIDE = `You write crawler definitions for Folio, a light-novel reader. A definition is JSON:
{
  "extends": optional built-in crawler id to build on (${BUILTIN_CRAWLERS.map((c) => c.id).join(', ')}),
  "novel": { "title", "author", "cover", "description", "genres", "tags", "status": rules },
  "chapterList": { "list": rule for one element per chapter, "url": rule inside it (e.g. "css:self@href" or "a@href"), "title": rule inside it, "order": "asc" | "desc" | "auto", "pagination": { "next": rule } },
  "chapter": { "content": rule (the element holding the chapter text), "title": rule, "remove": [CSS selectors removed from the text], "filters": [regexes of paragraphs to drop], "next": rule, "prev": rule },
  "urls": { "stripParams": [query parameters to drop], "trailingSlash": "keep" | "add" | "remove" },
  "script": optional JavaScript (see below)
}
A rule is a string or a list of strings tried in order: a CSS selector ("div.title", text content), "sel@attr" for an attribute (e.g. "img@src", "a@href"), "xpath:...", "meta:og:title", "jsonld:Book.author.name", "const:value". Any field you leave out is filled by Folio's universal extraction engine, so only write rules that are more precise than generic detection.
Write "script" only when rules cannot express the site (a chapter list loaded from another URL, text split oddly). It runs in a sandbox: functions getChapterList(novelUrl, doc), parseChapter(url), getNovel(url, doc) may use select(css, within), selectOne, textOf, htmlOf, attr, resolve(href, base), fetchDoc(url) (only this site). Return null from a hook to fall back to the rules.
Rules must be general: they must work on every novel and chapter of the site, not only the pages shown.
Answer with one JSON object and nothing else: {"definition": {...}, "explanation": "one or two sentences on what you chose and why"}.`;

const ALLOWED_KEYS = ['extends', 'params', 'novel', 'chapterList', 'chapter', 'urls', 'script'] as const;

/** The first JSON object in a model's answer (bare, or in a ```json fence). */
export function parseJsonAnswer(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  for (const candidate of [fenced, text]) {
    if (!candidate) continue;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      /* try the next form */
    }
  }
  return null;
}

/**
 * Keep only the parts of a generated definition the builder accepts, under the builder's own
 * identity. Returns the definition and what was removed.
 */
export function sanitizeGenerated(raw: unknown, base: Base): { definition: SourceDefinition | null; removed: string[]; errors: string[] } {
  const removed: string[] = [];
  const obj = (raw && typeof raw === 'object' ? ((raw as any).definition ?? raw) : null) as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { definition: null, removed, errors: ['The answer contained no definition object.'] };
  const def: Record<string, unknown> = { schema: 'folio-source/1', id: base.id, name: base.name, baseUrl: base.baseUrl, lang: base.lang, version: '1.0.0' };
  for (const [k, v] of Object.entries(obj)) {
    if ((ALLOWED_KEYS as readonly string[]).includes(k)) def[k] = v;
    else if (!['schema', 'id', 'name', 'baseUrl', 'lang', 'version', 'description'].includes(k)) removed.push(k);
  }
  if (typeof def.script === 'string' && new TextEncoder().encode(def.script).length > MAX_SCRIPT_BYTES) {
    delete def.script;
    removed.push('script (too large)');
  }
  const { definition, errors } = validateDefinition(def);
  // keep the definition as written (validation returns it merged with its template)
  return { definition: definition ? (def as unknown as SourceDefinition) : null, removed, errors };
}

function pagesBlock(d: Discovery): string {
  const novel = engine.parse(d.novelHtml, d.novelUrl);
  const parts = [`NOVEL PAGE ${d.novelUrl}\n${outline(novel, 5000)}`];
  novel.dispose();
  for (const s of d.samples.slice(0, 2)) {
    const p = engine.parse(s.html, s.url);
    parts.push(`CHAPTER PAGE ${s.url} (listed as "${s.ref.title}")\n${outline(p, 3500)}`);
    p.dispose();
  }
  return parts.join('\n\n');
}

function reportBlock(r: LabReport): string {
  const failed = r.checks.filter((c) => !c.ok).map((c) => `- ${c.critical ? '[critical] ' : ''}${c.label}: ${c.detail}`);
  const errs = r.errors.map((e) => `- ${e.operation}: ${e.code} ${e.message}`);
  return [`Score ${r.score} (needs ${r.threshold}).`, failed.length ? `Failed checks:\n${failed.join('\n')}` : 'No failed checks.', errs.length ? `Errors:\n${errs.join('\n')}` : ''].filter(Boolean).join('\n');
}

/** Ask the model for a definition (first draft, or a fix of `current` given its lab report). */
export async function aiDefinition(
  ai: AiService,
  task: AiTask,
  d: Discovery,
  base: Base,
  current: SourceDefinition | null,
  report: LabReport | null,
  previousErrors: string[] = []
): Promise<{ definition: SourceDefinition | null; explanation: string; removed: string[]; errors: string[] }> {
  const strip = (x: SourceDefinition | null) => (x ? Object.fromEntries(Object.entries(x).filter(([k]) => (ALLOWED_KEYS as readonly string[]).includes(k))) : null);
  const user = [
    `Site: ${base.baseUrl}. Detected: ${[...d.framework, ...d.layoutCandidates.map((c) => `${c.id} layout score ${c.score}`)].join('; ') || 'nothing specific'}.`,
    `The novel has ${d.chapters.length} chapters; the first are ${d.chapters.slice(0, 3).map((c) => `"${c.title}" ${c.url}`).join(', ')}.`,
    pagesBlock(d),
    current ? `CURRENT DEFINITION\n${JSON.stringify(strip(current), null, 1)}` : 'There is no definition yet: write the first one.',
    report ? `TEST RESULTS OF THE CURRENT DEFINITION\n${reportBlock(report)}\nFix the failed checks without breaking what passes.` : '',
    previousErrors.length ? `Your previous answer was rejected: ${previousErrors.join('; ')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const res = await ai.complete(task, { system: FORMAT_GUIDE, messages: [{ role: 'user', content: user }] });
  const parsed = parseJsonAnswer(res.text);
  if (!parsed) return { definition: null, explanation: '', removed: [], errors: ['The answer was not valid JSON.'] };
  const explanation = typeof (parsed as any).explanation === 'string' ? String((parsed as any).explanation).slice(0, 600) : '';
  const s = sanitizeGenerated(parsed, base);
  return { ...s, explanation };
}
