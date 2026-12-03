import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startTestSite, type RunningTestSite } from '@folio/testsite';
import { createFolio, type Folio } from '../src/node';

export function makeFolio(opts: { background?: boolean } = {}): Folio {
  return createFolio({ dbPath: ':memory:', sourcesDir: SOURCES_DIR, background: opts.background });
}

export const SOURCES_DIR = join(__dirname, '..', '..', '..', 'sources');

export function sourceText(file: string, origin: string): string {
  return readFileSync(join(SOURCES_DIR, file), 'utf8').replaceAll('http://127.0.0.1:4100', origin);
}

export interface Env {
  site: RunningTestSite;
  folio: Folio;
  close(): Promise<void>;
}

/** A fresh in-memory Folio wired to a fresh test site on a random port. */
export async function setup(opts: { install?: boolean; background?: boolean } = {}): Promise<Env> {
  const site = await startTestSite(0);
  const folio = makeFolio({ background: opts.background ?? false });
  const port = new URL(site.origin).port;
  folio.settings.update({ network: { allowedPrivateHosts: [`127.0.0.1:${port}`], requestsPerSecond: 200, cacheTtlMinutes: 30 } });
  if (opts.install !== false) {
    for (const f of ['testsite-classic.json', 'testsite-modern.yaml', 'testsite-archive.yaml']) {
      // lift the polite production rate limit so the suite runs quickly against the local site
      const text = sourceText(f, site.origin).replace(/(requests"?:\s*)\d+/, '$1200');
      await folio.sources.install(text, 'bundled');
    }
  }
  return {
    site,
    folio,
    async close() {
      await folio.close();
      await site.close();
    },
  };
}
