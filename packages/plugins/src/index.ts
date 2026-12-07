/**
 * @folio/plugins: the source plugin SDK.
 *
 *  - types.ts        SourcePlugin / SourceContext / SourceManifest interfaces
 *  - definition.ts   declarative JSON/YAML source definitions: parse, validate, templates
 *  - declarative.ts  runtime turning a definition into a SourcePlugin
 *  - sandbox.ts      QuickJS sandbox for optional parser scripts
 *  - repository.ts   source repository index format (for browsing/installing sources)
 *  - crawlers/       website-specific crawlers (one module per layout) and the crawler registry
 *  - urls.ts         URL normalisation rules
 */
export * from './types';
export * from './definition';
export { DeclarativeSource, manifestFromDefinition } from './declarative';
export { ScriptSandbox, HOOKS, SYNC_HOOKS, ASYNC_HOOKS, type HookName, type SandboxNetwork } from './sandbox';
export { TEMPLATES, type SourceTemplate } from './templates';
export { BUILTIN_CRAWLERS, CRAWLERS_BY_ID, CrawlerRegistry, detectLayout, normalizeHost, type CrawlerFingerprint, type CrawlerSelection, type LayoutMatch, type WebsiteCrawler } from './crawlers';
export { normalizeSourceUrl, validateUrlRules, hostMatches, type UrlRules } from './urls';
export * from './repository';

import { loadDefinition, type SourceDefinition } from './definition';
import { DeclarativeSource } from './declarative';

/** Parse, validate and instantiate a definition in one step. */
export async function createSourceFromText(text: string, opts: { scriptTimeoutMs?: number; log?: (m: string) => void } = {}): Promise<DeclarativeSource> {
  return DeclarativeSource.create(loadDefinition(text), opts);
}

export async function createSource(def: SourceDefinition, opts: { scriptTimeoutMs?: number; log?: (m: string) => void } = {}): Promise<DeclarativeSource> {
  return DeclarativeSource.create(def, opts);
}

/** Compare dotted versions: >0 when a is newer than b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}
