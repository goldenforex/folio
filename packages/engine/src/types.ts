/**
 * Public data model of the universal extraction engine.
 *
 * The engine is pure: it never performs network I/O, never touches the database and knows
 * nothing about the frontend. Callers hand it HTML (plus the URL it came from) and optional
 * extraction rules, and get structured results or an ExtractionError with diagnostics back.
 */

export type NovelStatus = 'ongoing' | 'completed' | 'hiatus' | 'cancelled' | 'unknown';

export interface NovelMetadata {
  url: string;
  title: string;
  author?: string;
  coverUrl?: string;
  description?: string;
  altTitles: string[];
  genres: string[];
  tags: string[];
  status: NovelStatus;
}

export interface NovelSummary {
  url: string;
  title: string;
  coverUrl?: string;
  author?: string;
  description?: string;
  latestChapter?: string;
}

export interface ChapterRef {
  url: string;
  title: string;
  /** Parsed chapter number (e.g. 12, 12.5). null when the title carries none (prologue, extras). */
  number: number | null;
  volume?: number | null;
  /** ISO-8601 date or null. */
  publishedAt?: string | null;
}

export interface ChapterContent {
  url: string;
  title?: string;
  /** Sanitised HTML made only of block elements the reader understands. */
  html: string;
  /** Plain text, paragraphs separated by blank lines. */
  text: string;
  wordCount: number;
  paragraphs: number;
  prevUrl?: string;
  nextUrl?: string;
  /** Number of source pages merged into this chapter (multi-page chapters). */
  pages: number;
}

/* ----------------------------------------------------------------------------------------- */
/* Rules                                                                                      */
/* ----------------------------------------------------------------------------------------- */

/**
 * A single selector expression. Prefixes choose the extraction method:
 *
 *   css:div.title          CSS selector (the default when no prefix is given)
 *   css:a.cover@href       ...with a trailing @attribute, @text, @html or @ownText
 *   xpath://h1/text()      XPath 1.0 (attribute and text nodes return their value)
 *   meta:og:title          <meta property|name=...> content
 *   jsonld:Book.author.name  first JSON-LD node of @type Book, then a JSON path ("*" = any type)
 *   json:script#__NEXT_DATA__::props.pageProps.novel.title   JSON inside an element, then a path
 *   json:var(window.__DATA__)::chapters[*].title              JSON assigned to a JS variable
 *   regex:/"bookId":(\d+)/  regular expression over the raw HTML (capture group 1)
 *   $.title                JSON path relative to the current JSON list item
 *   const:Some value       literal value
 */
export type SelectorExpr = string;

export interface RuleObject {
  select: SelectorExpr;
  /** 'text' (default), 'html', 'ownText' or any attribute name. */
  attr?: string;
  /** Collect every match instead of the first one. */
  all?: boolean;
  /** Regular expression applied to each value; capture group 1 (or the whole match) is kept. */
  regex?: string;
  /** Ordered [pattern, replacement] pairs applied with the global flag. */
  replace?: [string, string][];
  /** Split a value into a list (genres "Action, Fantasy"). */
  split?: string;
  /** Value used when nothing matched. */
  default?: string;
}

/** A field rule. An array is a list of fallbacks tried in order. */
export type FieldRule = SelectorExpr | RuleObject | Array<SelectorExpr | RuleObject>;

export interface PaginationRule {
  /** Selector for the next page link. */
  next?: FieldRule;
  /** Detect pagination automatically when no rule is given (default true). */
  auto?: boolean;
  /** Safety cap on followed pages. */
  maxPages?: number;
}

export interface NovelRules {
  title?: FieldRule;
  author?: FieldRule;
  cover?: FieldRule;
  description?: FieldRule;
  altTitles?: FieldRule;
  genres?: FieldRule;
  tags?: FieldRule;
  status?: FieldRule;
  /** Maps lower-cased source wording to a status, e.g. { "en cours": "ongoing" }. */
  statusMap?: Record<string, NovelStatus>;
}

export interface ChapterListRules {
  /** Selects the repeating items (elements, or JSON values for json:/jsonld: selectors). */
  list?: FieldRule;
  url?: FieldRule;
  title?: FieldRule;
  number?: FieldRule;
  date?: FieldRule;
  /** 'auto' (default) puts chapters in ascending order; 'asc'/'desc' declare the page order. */
  order?: 'auto' | 'asc' | 'desc';
  pagination?: PaginationRule;
}

export interface ChapterRules {
  content?: FieldRule;
  title?: FieldRule;
  /** Extra CSS selectors removed from the content before cleaning. */
  remove?: string[];
  /** Regular expressions; paragraphs matching any of them are dropped (watermarks etc.). */
  filters?: string[];
  next?: FieldRule;
  prev?: FieldRule;
  /** Pagination inside one chapter (a chapter split across several pages). */
  pagination?: PaginationRule;
  /** Minimum characters of text for a valid chapter (default 80). */
  minLength?: number;
  /** Keep <img> illustrations (default true). */
  images?: boolean;
}

export interface ListingRules {
  list?: FieldRule;
  url?: FieldRule;
  title?: FieldRule;
  cover?: FieldRule;
  author?: FieldRule;
  description?: FieldRule;
  latestChapter?: FieldRule;
  pagination?: PaginationRule;
}

export interface ExtractionRules {
  novel?: NovelRules;
  chapterList?: ChapterListRules;
  chapter?: ChapterRules;
  listing?: ListingRules;
}

/* ----------------------------------------------------------------------------------------- */
/* Diagnostics                                                                                */
/* ----------------------------------------------------------------------------------------- */

export interface DiagnosticStep {
  strategy: string;
  field?: string;
  ok: boolean;
  detail: string;
}

export interface Diagnostics {
  url: string;
  operation: string;
  steps: DiagnosticStep[];
  warnings: string[];
  /** Which strategy produced each field. */
  sources: Record<string, string>;
  /**
   * Fields where the source's own rule failed and the universal engine filled in the value.
   * The result is still usable, but the site has probably changed its layout.
   */
  fallbacks?: Array<{ field: string; rule: string; used: string; reason: string }>;
  /** A later page of a paginated chapter list could not be loaded; the list may be incomplete. */
  paginationFailed?: boolean;
  durationMs?: number;
}

export type ExtractionErrorCode =
  | 'PARSE_ERROR'
  | 'INVALID_RULE'
  | 'NO_TITLE'
  | 'NO_CHAPTERS'
  | 'NO_RESULTS'
  | 'EMPTY_CONTENT'
  | 'CONTENT_TOO_SHORT'
  | 'CHAPTER_LOCKED'
  | 'BLOCKED'
  | 'JS_REQUIRED';

export interface ExtractionResult<T> {
  data: T;
  diagnostics: Diagnostics;
}
