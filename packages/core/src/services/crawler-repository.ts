/**
 * Sharing crawlers: export a crawler as a package, and import one after review.
 *
 * A package carries the definition text, its SHA-256, the latest test results and compatibility
 * information. Importing never trusts the package: Folio checks the hash, the format and the
 * crawler interfaces it relies on, validates the definition and compiles its script in the
 * sandbox, lists anything that widens what the crawler may do, and installs only after the user
 * approves that review.
 */
import { BUILTIN_CRAWLERS, DEFINITION_SCHEMA, compareVersions, loadRawDefinition, type SourceDefinition } from '@folio/plugins';
import { Database, json, now } from '../db/database';
import { sha256Hex } from '../util/bytes';
import type { AuditService } from './audit';
import type { CrawlerVersions } from './crawler-versions';
import type { InstalledSource, SourceManager } from './sources';

export const PACKAGE_FORMAT = 'folio-crawler/1';
const FOLIO_VERSION = '0.2.0';
const MAX_PACKAGE_BYTES = 1024 * 1024;

export interface CrawlerPackage {
  format: typeof PACKAGE_FORMAT;
  id: string;
  name: string;
  version: string;
  domains: string[];
  definition: string;
  definitionFormat: 'json' | 'yaml';
  sha256: string;
  tests: { score: number | null; validated: boolean; confidence: string | null; checkedAt: string | null } | null;
  compatibility: { folio: string; schema: string; extends: string | null };
  exportedAt: string;
}

export interface ImportReview {
  id: number;
  status: 'pending' | 'installed' | 'rejected';
  ok: boolean;
  package: { id: string; name: string; version: string; domains: string[]; sha256: string };
  integrity: { ok: boolean; detail: string };
  compatibility: { ok: boolean; problems: string[] };
  errors: string[];
  /** What this crawler would be allowed to do beyond reading its own site with rules. */
  warnings: string[];
  conflict: string | null;
  tests: CrawlerPackage['tests'];
  createdAt: string;
}

export class CrawlerRepository {
  constructor(private readonly db: Database, private readonly sources: SourceManager, private readonly versions: CrawlerVersions, private readonly audit: AuditService) {}

  async export(sourceId: string): Promise<CrawlerPackage> {
    const info = this.sources.info(sourceId);
    const text = this.sources.definitionText(sourceId);
    if (!info || !text) throw new Error(`${sourceId} is not an installed source definition.`);
    const def = loadRawDefinition(text).definition as SourceDefinition | undefined;
    const latest = this.db.get<any>('SELECT score, validated, test_report, created_at FROM crawler_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', sourceId);
    const report = json<any>(latest?.test_report, null);
    const domains = [info.baseUrl ? new URL(info.baseUrl).host : null, ...(def?.hosts ?? []), ...(def?.urls?.aliases ?? [])].filter((x): x is string => !!x);
    this.audit.record('user', 'crawler.export', sourceId, { version: info.version });
    return {
      format: PACKAGE_FORMAT,
      id: info.id,
      name: info.name,
      version: info.version,
      domains,
      definition: text,
      definitionFormat: info.format === 'yaml' ? 'yaml' : 'json',
      sha256: await sha256Hex(text),
      tests: latest ? { score: latest.score, validated: !!latest.validated, confidence: report?.confidence ?? null, checkedAt: latest.created_at } : null,
      compatibility: { folio: `>=${FOLIO_VERSION}`, schema: DEFINITION_SCHEMA, extends: def?.extends ?? null },
      exportedAt: now(),
    };
  }

  /** Check a package and keep it pending for the user's decision. Nothing is installed here. */
  async review(packageText: string): Promise<ImportReview> {
    if (packageText.length > MAX_PACKAGE_BYTES) throw new Error('The package is larger than 1 MB.');
    let pkg: Partial<CrawlerPackage>;
    try {
      pkg = JSON.parse(packageText);
    } catch {
      throw new Error('The package is not valid JSON.');
    }
    if (pkg.format !== PACKAGE_FORMAT) throw new Error(`Not a Folio crawler package (format "${String(pkg.format)}", expected "${PACKAGE_FORMAT}").`);
    if (typeof pkg.definition !== 'string' || typeof pkg.sha256 !== 'string') throw new Error('The package has no definition or no SHA-256.');

    const actual = await sha256Hex(pkg.definition);
    const integrity = actual.toLowerCase() === pkg.sha256.toLowerCase() ? { ok: true, detail: 'The definition matches its SHA-256.' } : { ok: false, detail: 'The definition does not match the SHA-256 in the package: it was changed after it was exported.' };

    const problems: string[] = [];
    const c = pkg.compatibility ?? { folio: '', schema: '', extends: null };
    if (c.schema && c.schema !== DEFINITION_SCHEMA) problems.push(`It uses definition format ${c.schema}; this Folio reads ${DEFINITION_SCHEMA}.`);
    const minFolio = /^>=\s*([\d.]+)$/.exec(c.folio ?? '')?.[1];
    if (minFolio && compareVersions(FOLIO_VERSION, minFolio) < 0) problems.push(`It needs Folio ${minFolio} or newer.`);
    if (c.extends && !BUILTIN_CRAWLERS.some((k) => k.id === c.extends) && c.extends !== 'wordpress') problems.push(`It builds on a crawler this Folio does not have: ${c.extends}.`);

    const check = await this.sources.check(pkg.definition);
    const def = check.definition;
    const warnings: string[] = [];
    let conflict: string | null = null;
    if (def) {
      if (def.script) warnings.push(`It runs a script (${new TextEncoder().encode(def.script).length} bytes) in the sandbox. Review it on the Definition tab after installing.`);
      if (def.hosts?.length) warnings.push(`It may also fetch from: ${def.hosts.join(', ')}.`);
      if (def.login) warnings.push(`It has a sign-in form posting to ${def.login.action ?? def.login.url}. Folio only sends your credentials if you enter them.`);
      if (def.headers && Object.keys(def.headers).length) warnings.push(`It adds request headers: ${Object.keys(def.headers).join(', ')}.`);
      if (def.browser) warnings.push('It loads pages through a real browser by default.');
      if (def.rateLimit && def.rateLimit.requests / def.rateLimit.perSeconds > 1) warnings.push(`It sends up to ${(def.rateLimit.requests / def.rateLimit.perSeconds).toFixed(1)} requests per second to the site.`);
      const existing = this.sources.info(def.id);
      if (existing) {
        if (compareVersions(def.version, existing.version) < 0) conflict = `Version ${existing.version} of ${def.id} is installed, newer than this package's ${def.version}; installing would be refused.`;
        else conflict = `${def.id} is installed (version ${existing.version}); installing replaces it with ${def.version}. The current version stays in its history.`;
        if (existing.origin === 'custom') conflict += ' It was edited by you.';
      }
    }
    const ok = integrity.ok && !problems.length && !check.errors.length && !(conflict ?? '').includes('refused');
    const review = {
      package: { id: def?.id ?? String(pkg.id ?? '?'), name: def?.name ?? String(pkg.name ?? '?'), version: def?.version ?? String(pkg.version ?? '?'), domains: Array.isArray(pkg.domains) ? pkg.domains.map(String).slice(0, 20) : [], sha256: pkg.sha256 },
      integrity,
      compatibility: { ok: !problems.length, problems },
      errors: check.errors,
      warnings,
      conflict,
      tests: pkg.tests ?? null,
      ok,
    };
    const id = this.db.run("INSERT INTO crawler_imports (package, review, status, created_at) VALUES (?, ?, 'pending', ?)", packageText, JSON.stringify(review), now()).lastInsertRowid;
    this.audit.record('importer', 'import.review', review.package.id, { importId: id, ok, integrity: integrity.ok, warnings: warnings.length });
    return this.getReview(id)!;
  }

  getReview(id: number): ImportReview | undefined {
    const r = this.db.get<any>('SELECT * FROM crawler_imports WHERE id = ?', id);
    return r ? { id: r.id, status: r.status, createdAt: r.created_at, ...json<any>(r.review, {}) } : undefined;
  }

  /** Install a reviewed package. Refused unless the review passed; the user's approval is this call. */
  async approve(id: number): Promise<InstalledSource> {
    const r = this.db.get<any>('SELECT * FROM crawler_imports WHERE id = ?', id);
    if (!r) throw new Error(`Import ${id} does not exist.`);
    if (r.status !== 'pending') throw new Error(`Import ${id} is ${r.status}.`);
    const review = json<any>(r.review, {});
    if (!review.ok) throw new Error('This package did not pass the review (integrity, compatibility or validation); it cannot be installed.');
    const pkg = JSON.parse(r.package) as CrawlerPackage;
    // the definition is checked again: the stored review must not be the only guard
    if ((await sha256Hex(pkg.definition)).toLowerCase() !== pkg.sha256.toLowerCase()) throw new Error('The package changed since it was reviewed.');
    const { definition, errors } = loadRawDefinition(pkg.definition);
    if (!definition) throw new Error(`Invalid definition: ${errors.join('; ')}`);
    if (this.sources.info(definition.id)) this.versions.ensureBaseline(definition.id);
    const { info } = await this.versions.install(definition, { origin: 'import', actor: 'user', explanation: `Imported from a crawler package (SHA-256 ${pkg.sha256.slice(0, 12)}…).`, report: null, sourceOrigin: 'import' });
    this.db.run("UPDATE crawler_imports SET status = 'installed' WHERE id = ?", id);
    this.audit.record('user', 'import.install', info.id, { importId: id });
    return info;
  }

  reject(id: number): void {
    this.db.run("UPDATE crawler_imports SET status = 'rejected' WHERE id = ? AND status = 'pending'", id);
    this.audit.record('user', 'import.reject', null, { importId: id });
  }
}
