/**
 * Built-in "Any website" source: reads a novel from any URL the user pastes, using only the
 * engine's automatic detection (no rules). It cannot search, because search needs a site-specific
 * URL; for that, create a custom source from the Discover > Add website flow.
 */
import type { ChapterContent, ChapterRef, NovelMetadata, NovelSummary } from '@folio/engine';
import { SourceError, type PagedResult, type SourceContext, type SourceManifest, type SourcePlugin, type SourceResult } from '@folio/plugins';

export const AUTO_SOURCE_ID = 'folio.auto';

export class AutoSource implements SourcePlugin {
  readonly manifest: SourceManifest = {
    id: AUTO_SOURCE_ID,
    name: 'Any website (automatic)',
    baseUrl: '',
    lang: 'multi',
    version: '1.0.0',
    description: 'Opens a novel from any public URL using automatic extraction. No search.',
    kind: 'builtin',
    capabilities: { search: false, popular: false, latest: false, genres: false },
    extraction: ['auto', 'json-ld', 'embedded-json', 'heuristic', 'readability'],
    settings: [],
  };

  matches(): boolean {
    return false;
  }

  async search(): Promise<PagedResult<NovelSummary>> {
    throw new SourceError('UNSUPPORTED', 'The automatic source cannot search. Paste a novel URL instead, or create a custom source for the site.');
  }

  async novel(ctx: SourceContext, url: string): Promise<SourceResult<NovelMetadata>> {
    const page = await ctx.page(url);
    try {
      const r = ctx.engine.novel(page);
      r.data.url = url;
      return r;
    } finally {
      page.dispose();
    }
  }

  async chapters(ctx: SourceContext, url: string): Promise<SourceResult<ChapterRef[]>> {
    const page = await ctx.page(url, { fresh: true });
    try {
      const r = await ctx.engine.chapterListAll(page, (u) => ctx.page(u, { fresh: true }));
      if (!r.data.length) {
        const { ExtractionError } = await import('@folio/engine');
        throw new ExtractionError('NO_CHAPTERS', 'No chapter links were detected on this page. Try the novel\'s table-of-contents page, or create a custom source with a chapter list rule.', r.diagnostics);
      }
      return r;
    } finally {
      page.dispose();
    }
  }

  async chapter(ctx: SourceContext, url: string, knownTitle?: string): Promise<SourceResult<ChapterContent>> {
    const page = await ctx.page(url);
    try {
      return await ctx.engine.chapter(page, (u) => ctx.page(u), { knownTitle });
    } finally {
      page.dispose();
    }
  }
}
