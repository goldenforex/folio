import { describe, expect, it } from 'vitest';
import { engine } from '@folio/engine';
import { BUILTIN_CRAWLERS, CrawlerRegistry, createSource, normalizeSourceUrl, validateDefinition, validateUrlRules } from '../../src/index';
import { page } from './helpers';

/** One representative page per crawler, and the crawler it must be recognised as. */
const PAGES: Array<[string, string, string]> = [
  ['madara', 'madara/novel.html', 'https://site.example/novel/lantern/'],
  ['madara', 'madara/chapter.html', 'https://site.example/novel/lantern/chapter-2/'],
  ['novelfull', 'novelfull/novel.html', 'https://site.example/ashes-of-the-guild.html'],
  ['novelfull', 'novelfull/chapter.html', 'https://site.example/ashes-of-the-guild/chapter-2-the-ledger.html'],
  ['novelmtl', 'novelmtl/novel.html', 'https://site.example/lantern-road.html'],
  ['novelmtl', 'novelmtl/chapter.html', 'https://site.example/lantern-road/chapter-2.html'],
  ['novelpub', 'novelpub/novel.html', 'https://site.example/novel/starfall-academy'],
  ['novelpub', 'novelpub/chapter.html', 'https://site.example/novel/starfall-academy/chapter-2'],
  ['freewebnovel', 'freewebnovel/novel.html', 'https://site.example/iron-orchard.html'],
  ['freewebnovel', 'freewebnovel/chapter.html', 'https://site.example/iron-orchard/chapter-2.html'],
  ['mangastream', 'mangastream/series.html', 'https://site.example/series/glass-tide/'],
  ['mangastream', 'mangastream/chapter.html', 'https://site.example/glass-tide-chapter-2/'],
  ['wpcategory', 'wpcategory/category.html', 'https://site.example/category/off-guard/'],
  ['blogger', 'blogger/label.html', 'https://site.example/search/label/My%20Novel'],
  ['wptoc', 'wptoc/toc.html', 'https://serial.example/table-of-contents/'],
];

describe('crawler registry', () => {
  const registry = new CrawlerRegistry();

  it('has a fingerprint, a configuration and a unique id for every built-in crawler', () => {
    const ids = BUILTIN_CRAWLERS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['madara', 'novelfull', 'novelmtl', 'novelpub', 'freewebnovel', 'mangastream', 'wpcategory', 'blogger', 'wptoc']));
    for (const c of BUILTIN_CRAWLERS) {
      expect(Object.keys(c.fingerprint).length, c.id).toBeGreaterThan(0);
      expect(c.definition.chapter?.content, c.id).toBeDefined();
      // every crawler is a valid template for a definition
      expect(validateDefinition({ id: `x.${c.id}`, name: 'X', baseUrl: 'https://x.example', lang: 'en', version: '1.0.0', extends: c.id }).errors, c.id).toEqual([]);
    }
  });

  it('recognises each layout as its own crawler, and as no other above threshold', () => {
    for (const [expected, file, url] of PAGES) {
      const ranked = registry.detect(page(file, url));
      expect(ranked[0]?.crawler.id, file).toBe(expected);
      const others = ranked.filter((m) => m.crawler.id !== expected && m.score >= (m.crawler.fingerprint.threshold ?? 0.6));
      expect(others.map((m) => `${m.crawler.id}:${m.score}`), file).toEqual([]);
    }
  });

  it('matches nothing on ordinary pages, so the universal engine is used', () => {
    const plain = engine.parse('<html><head><title>My blog</title></head><body><article><h1>Hello</h1><p>Just a post about my garden, nothing to do with novels.</p></article></body></html>', 'https://blog.example/hello');
    const sel = registry.select('https://blog.example/hello', plain);
    expect(sel).toMatchObject({ crawler: null, reason: 'none' });
    expect(sel.evidence[0]).toMatch(/no layout markers|below its threshold/);
  });

  it('prefers a domain mapping (exact host, then *.suffix) over the fingerprint, ignoring www', () => {
    const r = new CrawlerRegistry();
    r.setDomainMap({ 'novels.example.com': 'novelfull', '*.reads.example': 'madara' });
    const madaraPage = page('madara/novel.html', 'https://www.novels.example.com/novel/lantern/');
    expect(r.select('https://www.novels.example.com/novel/lantern/', madaraPage)).toMatchObject({ reason: 'domain', crawler: { id: 'novelfull' } });
    expect(r.forUrl('https://cn.reads.example/x')?.id).toBe('madara');
    expect(r.forUrl('https://reads.example.org/x')).toBeUndefined();
    expect(() => r.addDomains('nope', ['a.example'])).toThrow(/Unknown crawler/);
  });
});

describe('URL normalisation rules', () => {
  const base = 'https://site.example';

  it('drops fragments and tracking parameters always, and the configured ones on request', () => {
    expect(normalizeSourceUrl('https://site.example/c/1/?utm_source=x&fbclid=y&page=2#top', undefined)).toBe('https://site.example/c/1/?page=2');
    expect(normalizeSourceUrl('https://site.example/c/1/?style=paged&page=2', { stripParams: ['style'] })).toBe('https://site.example/c/1/?page=2');
  });

  it('maps alias hosts to the base host, rewrites, and adds or removes trailing slashes', () => {
    const rules = { aliases: ['m.site.example', 'old-site.example'], rewrite: [['/amp/?$', '/']] as Array<[string, string]>, trailingSlash: 'add' as const };
    expect(normalizeSourceUrl('http://m.site.example/novel/x/amp/', rules, base)).toBe('https://site.example/novel/x/');
    expect(normalizeSourceUrl('https://old-site.example/novel/x', rules, base)).toBe('https://site.example/novel/x/');
    expect(normalizeSourceUrl('https://site.example/novel/x.html', rules, base)).toBe('https://site.example/novel/x.html'); // files keep their name
    expect(normalizeSourceUrl('https://site.example/novel/x///', { trailingSlash: 'remove' }, base)).toBe('https://site.example/novel/x');
    expect(normalizeSourceUrl('not a url', rules, base)).toBe('not a url');
  });

  it('validates rules, and a source matches and canonicalises its alias hosts', async () => {
    expect(validateUrlRules({ aliases: ['bad host!'], rewrite: [['(', 'x']], trailingSlash: 'sometimes' })).toHaveLength(3);
    const src = await createSource({ id: 'alias.test', name: 'A', baseUrl: base, lang: 'en', version: '1.0.0', urls: { aliases: ['m.site.example'] } } as any);
    expect(src.matches('https://m.site.example/novel/x')).toBe(true);
    expect(src.matches('https://other.example/novel/x')).toBe(false);
    expect(src.normalizeUrl('https://m.site.example/novel/x?utm_medium=a')).toBe('https://site.example/novel/x');
    src.dispose();
  });
});

describe('sandbox bridge', () => {
  it('refuses a script that would replace the host bridge, with a load error instead of silent failures', async () => {
    const def = { id: 'clash.test', name: 'C', baseUrl: 'https://site.example', lang: 'en', version: '1.0.0', script: 'function __host(u) { return u; }\nfunction getChapterList() { return null; }' };
    await expect(createSource(def as any)).rejects.toThrow();
    const ok = await createSource({ ...def, script: 'function __hostOf(u) { return u; }\nfunction getChapterList() { return null; }' } as any);
    ok.dispose();
  });
});
