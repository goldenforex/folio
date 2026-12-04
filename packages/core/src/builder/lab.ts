/**
 * The crawler test laboratory.
 *
 * Runs a definition against a novel the way Folio uses it (details, full chapter list, chapters
 * from the start, middle and end of the list) and scores it with weighted checks. A crawler is
 * validated only when no critical check fails, the score reaches the threshold and enough
 * chapters were sampled; one successful extraction is never enough.
 */
import type { ChapterContent, ChapterRef, Diagnostics, NovelMetadata } from '@folio/engine';
import type { SourceDefinition } from '@folio/plugins';
import type { SourceManager } from '../services/sources';
import type { PageSnapshot, SnapshotMode } from './snapshot';

export type CheckGroup = 'novel' | 'chapters' | 'content' | 'navigation';

export interface LabCheck {
  id: string;
  group: CheckGroup;
  label: string;
  ok: boolean;
  weight: number;
  critical: boolean;
  detail: string;
}

export interface LabSample {
  index: number;
  url: string;
  title: string | null;
  ok: boolean;
  words: number;
  paragraphs: number;
  nextUrl: string | null;
  prevUrl: string | null;
  error: string | null;
  contentStrategy: string | null;
  fallbacks: string[];
  preview: string;
}

export interface LabReport {
  novelUrl: string;
  score: number;
  threshold: number;
  validated: boolean;
  confidence: 'high' | 'medium' | 'low' | 'none';
  checks: LabCheck[];
  novel: (Pick<NovelMetadata, 'title' | 'author' | 'coverUrl' | 'description' | 'genres' | 'tags' | 'status'> & { fallbacks: string[] }) | null;
  chapters: { count: number; first: ChapterRef[]; last: ChapterRef[]; duplicates: number };
  samples: LabSample[];
  contamination: string[];
  /** Chapters skipped because the site locks them (another chapter was read instead). */
  locked: string[];
  errors: Array<{ operation: string; code: string; message: string }>;
  requests: number;
  durationMs: number;
}

export interface LabOptions {
  threshold: number;
  minWords: number;
  /** Chapters to read (start, middle, end, ...). Default 3. */
  samples?: number;
  minChapters?: number;
  snapshot?: PageSnapshot;
  mode?: SnapshotMode;
  /** Revalidate cached pages (conditional requests) instead of trusting the HTTP cache. */
  fresh?: boolean;
}

const GENERIC_TITLE = /^(table of contents|contents|index|home|homepage|chapter list|chapters|novel|untitled|404|not found|page not found)$/i;
/** Chapters the site does not let this visitor read; they are skipped, not counted as failures. */
const LOCKED = new Set(['CHAPTER_LOCKED', 'ACCESS_DENIED']);
const NAV_LEFTOVER = /^\s*(«\s*)?(previous|prev|last|next)\s+chapter\b|^\s*(table of contents|index)\s*$/i;

const canon = (u: string | null | undefined) => (u ? u.replace(/#.*$/, '').replace(/\/+$/, '').replace(/^http:/, 'https:').toLowerCase() : '');

function err(e: unknown): { code: string; message: string } {
  const x = e as { code?: string; message?: string };
  return { code: x?.code ?? 'INTERNAL', message: x?.message ?? String(e) };
}

/**
 * Boilerplate: lines found at the start or end (first or last `edge` lines) of every sampled
 * chapter, such as navigation, promos and donation notes. Lines repeated in the middle of the
 * text are story (a catchphrase, a refrain) and are never reported.
 */
export function repeatedLines(texts: string[], edge = 3): string[] {
  if (texts.length < 2) return [];
  const edges = texts.map((t) => {
    const lines = t.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    return new Set([...lines.slice(0, edge), ...lines.slice(-edge)].filter((l) => l.length >= 3 && l.length <= 200));
  });
  return [...edges[0]].filter((l) => edges.every((s) => s.has(l)));
}

export async function runLab(sources: SourceManager, def: SourceDefinition, novelUrl: string, opts: LabOptions): Promise<LabReport> {
  const started = Date.now();
  const counter = { requests: 0 };
  const checks: LabCheck[] = [];
  const errors: LabReport['errors'] = [];
  const add = (id: string, group: CheckGroup, label: string, ok: boolean, weight: number, critical: boolean, detail: string) => checks.push({ id, group, label, ok, weight, critical, detail });
  const minChapters = opts.minChapters ?? 3;
  let novel: LabReport['novel'] = null;
  let list: ChapterRef[] = [];
  let listDiag: Diagnostics | undefined;
  const samples: LabSample[] = [];
  const locked: string[] = [];

  await sources
    .trial(
      def,
      async (plugin, ctx) => {
        // 1. novel details
        try {
          const r = await plugin.novel(ctx, novelUrl);
          novel = {
            title: r.data.title,
            author: r.data.author,
            coverUrl: r.data.coverUrl,
            description: r.data.description,
            genres: r.data.genres,
            tags: r.data.tags,
            status: r.data.status,
            fallbacks: (r.diagnostics?.fallbacks ?? []).map((f) => f.field),
          };
        } catch (e) {
          errors.push({ operation: 'novel', ...err(e) });
        }
        // 2. chapter list
        try {
          const r = await plugin.chapters(ctx, novelUrl);
          list = r.data;
          listDiag = r.diagnostics;
        } catch (e) {
          errors.push({ operation: 'chapters', ...err(e) });
        }
        // 3. chapter samples from the start, middle and end
        const n = list.length;
        const want = Math.max(1, opts.samples ?? 3);
        const idx = [...new Set([0, Math.floor((n - 1) / 2), n - 1, ...(want > 3 ? [1, Math.floor(n / 4), Math.floor((3 * n) / 4)] : [])])].filter((i) => i >= 0 && i < n).slice(0, want);
        const tried = new Set<number>();
        const queue = [...idx];
        while (queue.length) {
          const i = queue.shift()!;
          if (tried.has(i)) continue;
          tried.add(i);
          const ref = list[i];
          try {
            const r = await plugin.chapter(ctx, ref.url, ref.title);
            const d: ChapterContent = r.data;
            samples.push({
              index: i,
              url: ref.url,
              title: d.title ?? null,
              ok: true,
              words: d.wordCount,
              paragraphs: d.paragraphs,
              nextUrl: d.nextUrl ?? null,
              prevUrl: d.prevUrl ?? null,
              error: null,
              contentStrategy: r.diagnostics?.sources.content ?? null,
              fallbacks: (r.diagnostics?.fallbacks ?? []).map((f) => f.field),
              preview: d.text.slice(0, 4000),
            });
          } catch (e) {
            const x = err(e);
            // a locked or members-only chapter is the site's rule, not a crawler fault: note it and read a neighbour
            if (LOCKED.has(x.code)) {
              locked.push(ref.url);
              const neighbour = [i - 1, i + 1, i - 2, i + 2].find((k) => k >= 0 && k < n && !tried.has(k));
              if (neighbour !== undefined && locked.length <= 3) queue.unshift(neighbour);
              continue;
            }
            errors.push({ operation: 'chapter', ...x });
            samples.push({ index: i, url: ref.url, title: null, ok: false, words: 0, paragraphs: 0, nextUrl: null, prevUrl: null, error: `${x.code}: ${x.message}`, contentStrategy: null, fallbacks: [], preview: '' });
          }
        }
      },
      { snapshot: opts.snapshot, mode: opts.mode, counter, fresh: opts.fresh }
    )
    .catch((e) => errors.push({ operation: 'trial', ...err(e) }));

  // --- novel ---------------------------------------------------------------------------------
  const nv = novel as LabReport['novel'];
  add('novel.loads', 'novel', 'Novel details load', !!nv, 3, true, nv ? 'ok' : errors.find((e) => e.operation === 'novel')?.message ?? 'not loaded');
  const title = nv?.title?.trim() ?? '';
  let host = '';
  try {
    host = new URL(novelUrl).hostname.replace(/^www\./, '');
  } catch {
    /* invalid URL: the novel check already failed */
  }
  const titleOk = !!title && title.length <= 200 && !GENERIC_TITLE.test(title) && !/^https?:\/\//.test(title) && title.toLowerCase() !== host;
  add('novel.title', 'novel', 'Novel title', titleOk, 3, true, title ? `"${title.slice(0, 80)}"${titleOk ? '' : ' looks like a page or site name, not a novel title'}` : 'no title');
  add('novel.author', 'novel', 'Author', !!nv?.author, 1, false, nv?.author ?? 'not found');
  add('novel.description', 'novel', 'Description', (nv?.description?.length ?? 0) >= 40, 1, false, nv?.description ? `${nv.description.length} characters` : 'not found');
  add('novel.cover', 'novel', 'Cover image', !!nv?.coverUrl && /^https?:\/\//.test(nv.coverUrl), 0.5, false, nv?.coverUrl ?? 'not found');
  add('novel.genres', 'novel', 'Genres or tags', (nv?.genres.length ?? 0) + (nv?.tags.length ?? 0) > 0, 0.5, false, nv ? [...nv.genres, ...nv.tags].slice(0, 6).join(', ') || 'none' : '-');
  add('novel.status', 'novel', 'Status', !!nv && nv.status !== 'unknown', 0.5, false, nv?.status ?? '-');
  add('novel.rules', 'novel', "The crawler's own metadata rules match", !!nv && !nv.fallbacks.includes('title'), 0.5, false, nv?.fallbacks.length ? `universal engine filled in: ${nv.fallbacks.join(', ')}` : 'ok');

  // --- chapter list ----------------------------------------------------------------------------
  const listErr = errors.find((e) => e.operation === 'chapters');
  add('chapters.loads', 'chapters', 'Chapter list loads', !listErr && list.length > 0, 3, true, listErr ? `${listErr.code}: ${listErr.message}` : `${list.length} chapters`);
  add('chapters.count', 'chapters', `At least ${minChapters} chapters`, list.length >= minChapters, 2, true, `${list.length} found`);
  const keys = list.map((c) => canon(c.url));
  const duplicates = keys.length - new Set(keys).size;
  add('chapters.unique', 'chapters', 'No duplicate chapters', list.length > 0 && duplicates === 0, 2, false, duplicates ? `${duplicates} duplicates` : 'ok');
  const offSite = host ? list.filter((c) => !canon(c.url).includes(host.toLowerCase())).length : 0;
  add('chapters.site', 'chapters', 'Chapters are on the same site', list.length > 0 && offSite === 0, 1, false, offSite ? `${offSite} links to other sites` : 'ok');
  const goodTitles = list.filter((c) => c.title && !/^chapter\s*$/i.test(c.title)).length;
  add('chapters.titles', 'chapters', 'Chapters have titles', list.length > 0 && goodTitles / list.length >= 0.9, 1, false, `${goodTitles}/${list.length}`);
  const nums = list.map((c) => c.number).filter((x): x is number => typeof x === 'number');
  let back = 0;
  for (let i = 1; i < nums.length; i++) if (nums[i] < nums[i - 1] && !(list[i].volume && list[i - 1].volume && list[i].volume! > list[i - 1].volume!)) back++;
  const orderOk = nums.length < 3 || back / (nums.length - 1) <= 0.1;
  add('chapters.order', 'chapters', 'Chapters in reading order', list.length > 0 && orderOk, 2, false, nums.length < 3 ? 'too few numbered chapters to tell' : back ? `numbers go backwards ${back} times` : 'ascending');
  add('chapters.pagination', 'chapters', 'Every chapter-list page loaded', list.length > 0 && !listDiag?.paginationFailed, 1, false, listDiag?.paginationFailed ? listDiag.warnings.join(' ') : 'ok');

  // --- content ---------------------------------------------------------------------------------
  const okSamples = samples.filter((s) => s.ok);
  add('content.samples', 'content', 'Sampled chapters extract', samples.length > 0 && okSamples.length === samples.length, 4, true, samples.length ? `${okSamples.length}/${samples.length}${samples.find((s) => !s.ok) ? `; ${samples.find((s) => !s.ok)!.error}` : ''}` : 'no chapters to sample');
  const short = okSamples.filter((s) => s.words < opts.minWords);
  add('content.length', 'content', `Chapters have at least ${opts.minWords} words`, okSamples.length > 0 && short.length === 0, 2, false, okSamples.length ? okSamples.map((s) => s.words).join(', ') + ' words' : '-');
  const contamination = repeatedLines(okSamples.map((s) => s.preview)).filter((l) => !GENERIC_TITLE.test(l));
  const leftovers = okSamples.flatMap((s) => s.preview.split('\n').filter((l) => NAV_LEFTOVER.test(l)));
  const dirty = [...new Set([...contamination, ...leftovers])];
  add('content.clean', 'content', 'No navigation, ads or repeated boilerplate in the text', okSamples.length > 0 && dirty.length === 0, 2, false, dirty.length ? `found in every chapter: ${dirty.slice(0, 4).map((l) => `"${l.slice(0, 60)}"`).join(', ')}` : 'ok');
  const ruleMiss = okSamples.filter((s) => s.fallbacks.includes('content'));
  add('content.rules', 'content', "The crawler's own content rule matches", okSamples.length > 0 && ruleMiss.length === 0, 1, false, ruleMiss.length ? `universal engine used for ${ruleMiss.length} chapter(s)` : okSamples[0]?.contentStrategy ?? '-');
  add('content.titles', 'content', 'Chapter titles', okSamples.length > 0 && okSamples.every((s) => !!s.title), 0.5, false, okSamples.map((s) => s.title ?? '∅').slice(0, 3).join(' | ') || '-');

  // --- navigation ------------------------------------------------------------------------------
  const first = samples.find((s) => s.index === 0 && s.ok);
  if (list.length >= 2 && first) {
    const ok = canon(first.nextUrl) === canon(list[1].url);
    add('nav.next', 'navigation', 'Next-chapter link leads to the next chapter', ok, 1, false, first.nextUrl ? (ok ? 'ok' : `points to ${first.nextUrl}`) : 'no next link found');
  }
  const last = samples.find((s) => s.index === list.length - 1 && s.ok);
  if (list.length >= 2 && last && last !== first) {
    const ok = canon(last.prevUrl) === canon(list[list.length - 2].url);
    add('nav.prev', 'navigation', 'Previous-chapter link leads to the previous chapter', ok, 0.5, false, last.prevUrl ? (ok ? 'ok' : `points to ${last.prevUrl}`) : 'no previous link found');
  }

  const total = checks.reduce((a, c) => a + c.weight, 0);
  const score = total ? Math.round((checks.reduce((a, c) => a + (c.ok ? c.weight : 0), 0) / total) * 1000) / 1000 : 0;
  const criticalFailed = checks.some((c) => c.critical && !c.ok);
  const enoughSamples = okSamples.length >= Math.min(3, list.length);
  const validated = !criticalFailed && enoughSamples && score >= opts.threshold;
  const confidence: LabReport['confidence'] = validated ? (score >= 0.95 ? 'high' : 'medium') : !criticalFailed && score >= 0.5 ? 'low' : 'none';
  return {
    novelUrl,
    score,
    threshold: opts.threshold,
    validated,
    confidence,
    checks,
    novel: nv,
    chapters: { count: list.length, first: list.slice(0, 5), last: list.slice(-3), duplicates },
    samples: samples.map((s) => ({ ...s, preview: s.preview.slice(0, 600) })),
    contamination: dirty,
    locked,
    errors,
    requests: counter.requests,
    durationMs: Date.now() - started,
  };
}

/** The failed checks, most important first. */
export function failures(r: LabReport): LabCheck[] {
  return r.checks.filter((c) => !c.ok).sort((a, b) => Number(b.critical) - Number(a.critical) || b.weight - a.weight);
}
