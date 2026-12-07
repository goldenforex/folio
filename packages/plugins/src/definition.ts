/**
 * Declarative source definitions (JSON or YAML): parsing and validation.
 *
 * A definition is data, not code. The only code it may carry is an optional `script` of
 * parser hooks, which runs inside the QuickJS sandbox with no network, file system or timers.
 */
import YAML from 'yaml';
import { validateRule } from '@folio/engine';
import type { ChapterListRules, ChapterRules, ListingRules, NovelRules, NovelStatus, FieldRule } from '@folio/engine';
export type { FieldRule };
import type { SettingDefinition } from './types';
import { TEMPLATES } from './templates';
import { validateUrlRules, type UrlRules } from './urls';

export const DEFINITION_SCHEMA = 'folio-source/1';

export interface RequestTemplate {
  /** URL template; variables: {baseUrl} {query} {page} {pageIndex} {genre} {novelUrl} {novelPath} {novelSlug} {setting.KEY} */
  url: string;
  method?: 'GET' | 'POST';
  /** Body template for POST requests (form-encoded unless headers say otherwise). */
  body?: string;
  headers?: Record<string, string>;
}

/** A listing request (search, popular, latest, genre) plus the rules to read its results. */
export interface ListingDefinition extends RequestTemplate {
  /** Repeating result items. Omit to auto-detect result cards. */
  list?: FieldRule;
  /** Novel URL inside an item (default: first link). */
  link?: FieldRule;
  title?: FieldRule;
  cover?: FieldRule;
  author?: FieldRule;
  description?: FieldRule;
  latestChapter?: FieldRule;
  /** Next-page link; when omitted pagination is auto-detected. */
  next?: FieldRule;
  /** For JSON APIs: a value that is truthy when more pages exist (e.g. json:$body::hasMore). */
  hasMore?: FieldRule;
  /** Treat the first page number as 0 instead of 1. */
  zeroBasedPages?: boolean;
}

export function listingRules(l: ListingDefinition): ListingRules {
  return {
    list: l.list,
    url: l.link,
    title: l.title,
    cover: l.cover,
    author: l.author,
    description: l.description,
    latestChapter: l.latestChapter,
    pagination: l.next ? { next: l.next } : undefined,
  };
}

/**
 * Signing in with the user's own account. Folio fetches `url` first (collecting cookies such as
 * WordPress's test cookie), then submits the credentials. Only the user's own credentials are
 * used; nothing is bypassed.
 */
export interface LoginDefinition {
  /** The sign-in page, e.g. "{baseUrl}/wp-login.php". */
  url: string;
  /** CSS selector of the sign-in <form> on that page: its hidden fields and action are used. */
  form?: string;
  /** Where to POST the credentials when there is no `form` (defaults to `url`). */
  action?: string;
  /** Field names for the credentials (default "username" and "password"). */
  usernameField?: string;
  passwordField?: string;
  /** Extra form fields, e.g. { rememberme: forever }. */
  fields?: Record<string, string>;
  /** Signed in when a cookie whose name matches this regex exists afterwards, e.g. "^wordpress_logged_in_". */
  successCookie?: string;
  /** Signed in when the response matches this regex. */
  successText?: string;
  /** Wrong username or password when the response matches this regex. */
  failureText?: string;
}

export interface SourceDefinition {
  schema?: string;
  /** Inherit from a built-in template (see templates.ts), e.g. "madara". */
  extends?: string;
  /** Values for the template's script (see the template's documented params). */
  params?: Record<string, unknown>;
  /** Listing kinds served by an async `listing(kind, page)` script hook. */
  listings?: Array<'popular' | 'latest'>;
  id: string;
  name: string;
  baseUrl: string;
  lang: string;
  version: string;
  description?: string;
  icon?: string;
  nsfw?: boolean;
  hosts?: string[];
  headers?: Record<string, string>;
  rateLimit?: { requests: number; perSeconds: number };
  settings?: SettingDefinition[];
  search?: ListingDefinition;
  popular?: ListingDefinition;
  latest?: ListingDefinition;
  /** Genre browsing: `options` are the genres offered, the listing fields read the results. */
  genres?: { options: Array<{ name: string; value: string }> } & ListingDefinition;
  novel?: NovelRules & { statusMap?: Record<string, NovelStatus> };
  chapterList?: ChapterListRules & { request?: RequestTemplate };
  chapter?: ChapterRules & { parserPosition?: 'first' | 'last' };
  /** Sign in with the user's own account (see LoginDefinition), or use a `login` script hook. */
  login?: LoginDefinition;
  /** Load this site's pages through a real browser by default (for JavaScript-rendered sites). */
  browser?: boolean;
  /** URL normalisation: alias hosts, parameters to drop, rewrites, trailing slash (see urls.ts). */
  urls?: UrlRules;
  /**
   * Sandboxed JavaScript. Synchronous parse hooks: parseSearch, parseListing, parseNovel,
   * parseChapterList, parseChapter, chapterListUrl. Asynchronous crawler hooks that may fetch:
   * search, listing, genre, getNovel, getChapterList, getChapter, login.
   */
  script?: string;
}

const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization']);
const TEMPLATE_VARS = /\{(baseUrl|query|page|pageIndex|genre|novelUrl|novelPath|novelSlug|setting\.[A-Za-z0-9_]+)\}/g;
export const MAX_SCRIPT_BYTES = 256 * 1024;

export function parseDefinition(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('The definition is empty.');
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch (e) {
      throw new Error(`Invalid JSON: ${(e as Error).message}`);
    }
  }
  try {
    return YAML.parse(trimmed, { maxAliasCount: 50 });
  } catch (e) {
    throw new Error(`Invalid YAML: ${(e as Error).message}`);
  }
}

function isHttpUrl(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

function checkTemplate(t: unknown, label: string, errors: string[], needs?: string): void {
  if (typeof t !== 'string' || !t.trim()) {
    errors.push(`${label}: url template is required`);
    return;
  }
  const unknown = t.replace(TEMPLATE_VARS, '').match(/\{[^}]*\}/g);
  if (unknown) errors.push(`${label}: unknown template variable(s) ${unknown.join(', ')}`);
  if (needs && !t.includes(needs)) errors.push(`${label}: template must contain ${needs}`);
  const sample = t.replace(TEMPLATE_VARS, 'x').replace('xx', 'x');
  if (!/^\{baseUrl\}/.test(t) && !isHttpUrl(sample)) errors.push(`${label}: must start with {baseUrl} or be an absolute http(s) URL`);
}

function checkHeaders(h: unknown, label: string, errors: string[]): void {
  if (h === undefined) return;
  if (typeof h !== 'object' || h === null || Array.isArray(h)) {
    errors.push(`${label}: headers must be an object`);
    return;
  }
  for (const [k, v] of Object.entries(h)) {
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) errors.push(`${label}: header "${k}" cannot be set by a source`);
    if (typeof v !== 'string') errors.push(`${label}: header "${k}" must be a string`);
  }
}

function checkRules(obj: Record<string, unknown> | undefined, fields: string[], label: string, errors: string[]): void {
  if (!obj) return;
  for (const f of fields) if (obj[f] !== undefined) errors.push(...validateRule(obj[f] as FieldRule, `${label}.${f}`));
}

const LISTING_FIELDS = ['list', 'link', 'title', 'cover', 'author', 'description', 'latestChapter', 'next', 'hasMore'];

/** Validate a parsed definition. Returns a list of human-readable errors (empty = valid). */
export function validateDefinition(input: unknown): { definition?: SourceDefinition; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { errors: ['The definition must be an object.'] };
  const raw = input as SourceDefinition;
  if (raw.extends !== undefined && (typeof raw.extends !== 'string' || !TEMPLATES[raw.extends])) {
    return { errors: [`extends: unknown template "${String(raw.extends)}" (available: ${Object.keys(TEMPLATES).join(', ')})`] };
  }
  if (raw.params !== undefined && (typeof raw.params !== 'object' || raw.params === null || Array.isArray(raw.params))) errors.push('params: must be an object');
  if (raw.listings !== undefined && (!Array.isArray(raw.listings) || raw.listings.some((k) => k !== 'popular' && k !== 'latest'))) errors.push('listings: list of "popular" / "latest"');
  const d = resolveTemplate(raw);
  if (d.schema !== undefined && d.schema !== DEFINITION_SCHEMA) errors.push(`schema: unsupported "${d.schema}" (expected ${DEFINITION_SCHEMA})`);
  if (typeof d.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(d.id)) errors.push('id: 3-64 lowercase letters, digits, ".", "_" or "-"');
  if (typeof d.name !== 'string' || !d.name.trim() || d.name.length > 80) errors.push('name: required, at most 80 characters');
  if (!isHttpUrl(d.baseUrl)) errors.push('baseUrl: must be an absolute http(s) URL without credentials');
  if (typeof d.lang !== 'string' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$|^multi$/.test(d.lang)) errors.push('lang: a language code such as "en" or "zh-Hans"');
  if (typeof d.version !== 'string' || !/^\d+(\.\d+){0,2}(-[\w.]+)?$/.test(d.version)) errors.push('version: semantic version such as "1.2.0"');
  if (d.hosts !== undefined && (!Array.isArray(d.hosts) || d.hosts.some((h) => typeof h !== 'string' || !/^[a-z0-9.-]+(:\d+)?$/i.test(h)))) errors.push('hosts: list of hostnames');
  checkHeaders(d.headers, 'headers', errors);
  if (d.rateLimit !== undefined) {
    const r = d.rateLimit;
    if (!r || typeof r.requests !== 'number' || typeof r.perSeconds !== 'number' || r.requests <= 0 || r.perSeconds <= 0) errors.push('rateLimit: { requests: >0, perSeconds: >0 }');
  }
  if (d.settings !== undefined) {
    if (!Array.isArray(d.settings)) errors.push('settings: must be a list');
    else
      d.settings.forEach((s, i) => {
        if (!s || typeof s.key !== 'string' || !/^[A-Za-z0-9_]+$/.test(s.key)) errors.push(`settings[${i}].key: letters, digits and _`);
        if (!['string', 'number', 'boolean', 'select'].includes(s?.type)) errors.push(`settings[${i}].type: string | number | boolean | select`);
      });
  }
  for (const key of ['search', 'popular', 'latest', 'genres'] as const) {
    const l = d[key] as ListingDefinition | undefined;
    if (!l) continue;
    checkTemplate(l.url, key, errors);
    const need = key === 'search' ? '{query}' : key === 'genres' ? '{genre}' : undefined;
    if (need && typeof l.url === 'string' && !l.url.includes(need) && !(l.body ?? '').includes(need)) errors.push(`${key}: the url or body template must contain ${need}`);
    checkHeaders(l.headers, `${key}.headers`, errors);
    if (l.method && l.method !== 'GET' && l.method !== 'POST') errors.push(`${key}.method: GET or POST`);
    checkRules(l as any, LISTING_FIELDS, key, errors);
  }
  if (d.genres && (!Array.isArray(d.genres.options) || d.genres.options.some((g) => typeof g?.name !== 'string' || typeof g?.value !== 'string'))) {
    errors.push('genres.options: list of { name, value }');
  }
  checkRules(d.novel as any, ['title', 'author', 'cover', 'description', 'altTitles', 'genres', 'tags', 'status'], 'novel', errors);
  checkRules(d.chapterList as any, ['list', 'url', 'title', 'number', 'date'], 'chapterList', errors);
  if (d.chapterList?.request) checkTemplate(d.chapterList.request.url, 'chapterList.request', errors);
  if (d.chapterList?.pagination?.next) errors.push(...validateRule(d.chapterList.pagination.next, 'chapterList.pagination.next'));
  checkRules(d.chapter as any, ['content', 'title', 'next', 'prev'], 'chapter', errors);
  if (d.chapter?.remove && (!Array.isArray(d.chapter.remove) || d.chapter.remove.some((s) => typeof s !== 'string'))) errors.push('chapter.remove: list of CSS selectors');
  if (d.chapter?.filters) {
    for (const f of d.chapter.filters) {
      try {
        new RegExp(f);
      } catch {
        errors.push(`chapter.filters: invalid regex "${f}"`);
      }
    }
  }
  if (d.login !== undefined) {
    const l = d.login;
    if (!l || typeof l !== 'object') errors.push('login: must be an object');
    else {
      checkTemplate(l.url, 'login', errors);
      if (l.action !== undefined) checkTemplate(l.action, 'login.action', errors);
      if (l.form !== undefined && typeof l.form !== 'string') errors.push('login.form: CSS selector');
      for (const k of ['usernameField', 'passwordField'] as const) if (l[k] !== undefined && (typeof l[k] !== 'string' || !l[k])) errors.push(`login.${k}: field name`);
      if (l.fields !== undefined && (typeof l.fields !== 'object' || Object.values(l.fields).some((v) => typeof v !== 'string'))) errors.push('login.fields: map of strings');
      for (const k of ['successCookie', 'successText', 'failureText'] as const) {
        if (l[k] === undefined) continue;
        try {
          new RegExp(String(l[k]));
        } catch {
          errors.push(`login.${k}: invalid regex`);
        }
      }
    }
  }
  if (d.browser !== undefined && typeof d.browser !== 'boolean') errors.push('browser: true or false');
  errors.push(...validateUrlRules(d.urls));
  if (d.script !== undefined) {
    if (typeof d.script !== 'string') errors.push('script: must be a string');
    else if (new TextEncoder().encode(d.script).length > MAX_SCRIPT_BYTES) errors.push(`script: larger than ${MAX_SCRIPT_BYTES / 1024} KB`);
  }
  return errors.length ? { errors } : { definition: d, errors };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Lists that accumulate (like lncrawl's cleaner sets) instead of being replaced. */
const CONCAT_KEYS = new Set(['remove', 'filters', 'stripParams', 'aliases', 'rewrite']);

function merge(base: unknown, over: unknown, key = ''): unknown {
  if (over === undefined) return base;
  if (CONCAT_KEYS.has(key) && Array.isArray(base) && Array.isArray(over)) return [...base, ...over];
  if (isPlainObject(base) && isPlainObject(over)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v, k);
    return out;
  }
  return over;
}

/** Marks a definition already merged with its template (not serialised, so stored text stays as written). */
const RESOLVED = Symbol('folio.resolved');

/**
 * Merge a definition over its template. The definition's own script hooks win. Resolving an
 * already resolved definition returns it unchanged (otherwise the template's script and lists
 * would be merged in twice).
 */
export function resolveTemplate(def: SourceDefinition): SourceDefinition {
  if (!def.extends || (def as any)[RESOLVED]) return def;
  const t = TEMPLATES[def.extends];
  if (!t) return def;
  const { script: tScript, ...tDef } = t.definition;
  const merged = merge(tDef, { ...def, script: undefined }) as SourceDefinition;
  merged.params = { ...t.params, ...(def.params ?? {}) };
  merged.script = [tScript, def.script].filter(Boolean).join('\n;\n') || undefined;
  Object.defineProperty(merged, RESOLVED, { value: true, enumerable: false });
  return merged;
}

/** Parse and validate definition text, returning the definition as written (not merged with its template). */
export function loadRawDefinition(text: string): { definition?: SourceDefinition; errors: string[] } {
  const raw = parseDefinition(text);
  const { definition, errors } = validateDefinition(raw);
  return definition ? { definition: raw as SourceDefinition, errors } : { errors };
}

export function loadDefinition(text: string): SourceDefinition {
  const { definition, errors } = validateDefinition(parseDefinition(text));
  if (!definition) throw new Error(`Invalid source definition:\n- ${errors.join('\n- ')}`);
  return definition;
}

export function serializeDefinition(def: SourceDefinition, format: 'json' | 'yaml' = 'json'): string {
  return format === 'yaml' ? YAML.stringify(def) : JSON.stringify(def, null, 2);
}

export interface TemplateVars {
  baseUrl: string;
  query?: string;
  page?: number;
  genre?: string;
  novelUrl?: string;
  settings?: Record<string, unknown>;
  zeroBasedPages?: boolean;
}

/** Fill a URL/body template. Values are URL-encoded except baseUrl and novelUrl. */
export function fillTemplate(template: string, v: TemplateVars, encode = true): string {
  const enc = (s: string) => (encode ? encodeURIComponent(s) : s);
  const page = v.page ?? 1;
  let novelPath = '';
  let novelSlug = '';
  if (v.novelUrl) {
    try {
      const u = new URL(v.novelUrl);
      novelPath = u.pathname.replace(/\/$/, '');
      novelSlug = novelPath.split('/').filter(Boolean).pop() ?? '';
    } catch {
      /* leave empty */
    }
  }
  return template.replace(TEMPLATE_VARS, (_m, name: string) => {
    switch (name) {
      case 'baseUrl':
        return v.baseUrl.replace(/\/$/, '');
      case 'query':
        return enc(v.query ?? '');
      case 'page':
        return String(v.zeroBasedPages ? page - 1 : page);
      case 'pageIndex':
        return String(page - 1);
      case 'genre':
        return enc(v.genre ?? '');
      case 'novelUrl':
        return (v.novelUrl ?? '').replace(/\/$/, '');
      case 'novelPath':
        return novelPath;
      case 'novelSlug':
        return enc(novelSlug);
      default: {
        const key = name.slice('setting.'.length);
        return enc(String(v.settings?.[key] ?? ''));
      }
    }
  });
}
