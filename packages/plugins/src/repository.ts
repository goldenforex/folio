/**
 * Source repositories: a JSON index listing installable source definitions, in the spirit of
 * Tachiyomi extension repos. An index can live on disk (the bundled `sources/` directory) or
 * at an http(s) URL the user adds.
 *
 * {
 *   "name": "Folio bundled sources",
 *   "sources": [
 *     { "id": "folio.testsite.classic", "name": "...", "lang": "en", "version": "1.0.0",
 *       "file": "testsite-classic.yaml", "description": "...", "baseUrl": "..." }
 *   ]
 * }
 */
export interface RepositoryEntry {
  id: string;
  name: string;
  lang: string;
  version: string;
  /** Path relative to the index, or absolute URL, of the definition file. */
  file: string;
  description?: string;
  baseUrl?: string;
  nsfw?: boolean;
  icon?: string;
  /** SHA-256 (hex) of the definition file. When present, Folio refuses a file that does not match it. */
  sha256?: string;
}

export interface RepositoryIndex {
  name: string;
  description?: string;
  sources: RepositoryEntry[];
}

export function validateRepositoryIndex(input: unknown): { index?: RepositoryIndex; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') return { errors: ['Index must be an object'] };
  const idx = input as RepositoryIndex;
  if (typeof idx.name !== 'string') errors.push('name: required');
  if (!Array.isArray(idx.sources)) errors.push('sources: must be a list');
  else
    idx.sources.forEach((s, i) => {
      for (const k of ['id', 'name', 'lang', 'version', 'file'] as const) if (typeof s?.[k] !== 'string') errors.push(`sources[${i}].${k}: required`);
      if (s?.sha256 !== undefined && (typeof s.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(s.sha256))) errors.push(`sources[${i}].sha256: 64 hex characters`);
    });
  return errors.length ? { errors } : { index: idx, errors };
}
