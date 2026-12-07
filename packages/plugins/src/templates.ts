/**
 * Site templates: the built-in website crawlers by id, for `extends:` in source definitions.
 *
 * A definition can say `extends: madara` and only provide its name and base URL; any field it
 * does set overrides the crawler's, `params` tune the crawler's script, and its own `script`
 * hooks replace the crawler's hooks of the same name. The crawlers themselves live in
 * ./crawlers (one module per layout).
 */
import { CRAWLERS_BY_ID, type WebsiteCrawler } from './crawlers';

/** A built-in crawler used as a template (kept as its own name for existing callers). */
export type SourceTemplate = WebsiteCrawler;

export const TEMPLATES: Readonly<Record<string, SourceTemplate>> = CRAWLERS_BY_ID;
