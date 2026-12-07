/**
 * Shared helpers for the crawler tests: local HTML fixtures and a SourceContext whose network is
 * a fixed table of URL -> response. Nothing here touches a live website.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine, type Page } from '@folio/engine';
import { createSource, type FetchInit, type SourceContext } from '../../src/index';

const DIR = join(__dirname, '..', 'fixtures', 'crawlers');

/** Chapter text used by the fixtures: paragraphs with emphasis, bold and a sub-heading. */
export const PROSE = [
  '<p>The fog came in off the water before dawn, and with it came the quiet that the harbour town had learned to fear. <em>Not tonight,</em> Mei thought, lifting the first lantern from its hook.</p>',
  "<p>She had kept the lanterns for eleven winters now. Her grandmother had kept them for forty, and her grandmother's mother before that, all the way back to the year the bells first rang.</p>",
  '<p><strong>Rule one:</strong> a lantern is never allowed to go out while the fog is in the streets. Rule two was harder, and nobody had ever written it down.</p>',
  '<h4>The Harbour</h4>',
  '<p>Down by the water the boats knocked against the pier like sleepers turning in their beds. Somewhere a dog barked once and then thought better of it.</p>',
  "<p>Mei walked the long way round, past the chandler's shop and the shuttered inn, counting the flames as she went. Thirty-one. There should have been thirty-two.</p>",
].join('\n');

/** A fixture file, with {{PROSE}} replaced by the chapter text above. */
export function fixture(path: string): string {
  return readFileSync(join(DIR, path), 'utf8').replaceAll('{{PROSE}}', PROSE);
}

export function page(path: string, url: string): Page {
  return engine.parse(fixture(path), url);
}

type Route = string | { text: string; headers?: Record<string, string>; status?: number };

/** A SourceContext answering from `routes` ("POST <url>" for posts); anything else is a 404. */
export function fakeCtx(routes: Record<string, Route>) {
  const calls: Array<{ url: string; init: FetchInit }> = [];
  const fetch = async (url: string, init: FetchInit = {}) => {
    calls.push({ url, init });
    const key = init.method === 'POST' ? `POST ${url}` : url;
    const r = routes[key];
    if (r === undefined) throw Object.assign(new Error(`HTTP_ERROR: HTTP 404 for ${key}`), { code: 'HTTP_ERROR', status: 404 });
    const text = typeof r === 'string' ? r : r.text;
    const headers = { 'content-type': 'text/html', ...(typeof r === 'string' ? {} : r.headers ?? {}) };
    return { url, status: 200, headers, text, fromCache: false };
  };
  const ctx: SourceContext = {
    fetch,
    page: async (u, i) => {
      const r = await fetch(u, i);
      return engine.parse(r.text, r.url);
    },
    engine,
    settings: {},
    log: () => undefined,
  };
  return { ctx, calls };
}

/** A source that extends a crawler, as the registry creates for a detected site. */
export function crawlerSource(crawlerId: string, extra: Record<string, unknown> = {}) {
  return createSource({ id: `test.${crawlerId}`, name: `Test ${crawlerId}`, baseUrl: 'https://site.example', lang: 'en', version: '1.0.0', extends: crawlerId, ...extra } as any);
}

/** Every paragraph of PROSE made it into the chapter (order kept). */
export function expectProse(text: string): void {
  const markers = ['The fog came in off the water', 'She had kept the lanterns', 'Rule one:', 'The Harbour', 'Down by the water', 'Thirty-one.'];
  let at = -1;
  for (const m of markers) {
    const i = text.indexOf(m);
    if (i < 0) throw new Error(`chapter text is missing "${m}"`);
    if (i < at) throw new Error(`"${m}" is out of order`);
    at = i;
  }
}
