/**
 * Crawler versions: every definition the builder, a repair, an improvement, a rollback or an
 * import installs is kept with its explanation, test report and page snapshot, so any change can
 * be reviewed and rolled back. Version numbers only go up (a rollback installs the old definition
 * under a new version number), so the normal "never downgrade" install rule keeps working.
 */
import { compareVersions, loadRawDefinition, serializeDefinition, type SourceDefinition } from '@folio/plugins';
import { Database, json, now } from '../db/database';
import type { EventBus } from '../events';
import type { BlobStore } from '../storage/blobs';
import { sha1Hex } from '../util/bytes';
import { PageSnapshot } from '../builder/snapshot';
import type { LabReport } from '../builder/lab';
import type { AuditActor, AuditService } from './audit';
import type { InstalledSource, SourceManager } from './sources';

export type VersionOrigin = 'builder' | 'repair' | 'improvement' | 'rollback' | 'import' | 'baseline';

export interface CrawlerVersion {
  id: number;
  sourceId: string;
  version: string;
  origin: VersionOrigin;
  explanation: string | null;
  score: number | null;
  validated: boolean;
  parentId: number | null;
  hasSnapshot: boolean;
  createdAt: string;
  definition: string;
  testReport: LabReport | null;
  active: boolean;
}

/** The next patch version above every given version. */
export function nextVersion(...versions: Array<string | null | undefined>): string {
  const top = versions.filter((v): v is string => !!v && /^\d+(\.\d+){0,2}/.test(v)).sort((a, b) => compareVersions(b, a))[0] ?? '1.0.0';
  const [maj = 1, min = 0, pat = 0] = top.split(/[.-]/).slice(0, 3).map((x) => Number(x) || 0);
  return `${maj}.${min}.${pat + 1}`;
}

export class CrawlerVersions {
  constructor(
    private readonly db: Database,
    private readonly sources: SourceManager,
    private readonly blobs: BlobStore,
    private readonly audit: AuditService,
    private readonly events: EventBus
  ) {}

  private row(r: any): CrawlerVersion {
    const installed = this.sources.info(r.source_id);
    return {
      id: r.id,
      sourceId: r.source_id,
      version: r.version,
      origin: r.origin,
      explanation: r.explanation,
      score: r.score,
      validated: !!r.validated,
      parentId: r.parent_id,
      hasSnapshot: !!r.snapshot_key,
      createdAt: r.created_at,
      definition: r.definition,
      testReport: json(r.test_report, null),
      active: installed?.version === r.version,
    };
  }

  list(sourceId: string): CrawlerVersion[] {
    return this.db.all<any>('SELECT * FROM crawler_versions WHERE source_id = ? ORDER BY id DESC', sourceId).map((r) => this.row(r));
  }

  get(id: number): CrawlerVersion | undefined {
    const r = this.db.get<any>('SELECT * FROM crawler_versions WHERE id = ?', id);
    return r ? this.row(r) : undefined;
  }

  latestValidated(sourceId: string): CrawlerVersion | undefined {
    const r = this.db.get<any>('SELECT * FROM crawler_versions WHERE source_id = ? AND validated = 1 ORDER BY id DESC LIMIT 1', sourceId);
    return r ? this.row(r) : undefined;
  }

  async storeSnapshot(s: PageSnapshot): Promise<string | null> {
    if (!s.size) return null;
    const bytes = s.toBytes();
    const key = sha1Hex(bytes);
    await this.blobs.put('snapshot', key, bytes);
    return key;
  }

  async loadSnapshot(key: string | null | undefined): Promise<PageSnapshot | null> {
    if (!key) return null;
    const b = await this.blobs.get('snapshot', key);
    return b ? PageSnapshot.fromBytes(b) : null;
  }

  async snapshotOf(versionId: number): Promise<PageSnapshot | null> {
    return this.loadSnapshot(this.db.get<any>('SELECT snapshot_key FROM crawler_versions WHERE id = ?', versionId)?.snapshot_key);
  }

  /** The installed definition of a source, parsed (null for built-in sources). */
  currentDefinition(sourceId: string): SourceDefinition | null {
    const text = this.sources.definitionText(sourceId);
    if (!text) return null;
    try {
      return loadRawDefinition(text).definition ?? null;
    } catch {
      return null;
    }
  }

  /** Record what is installed now as the first version, before changing a source that has none. */
  ensureBaseline(sourceId: string): CrawlerVersion | undefined {
    if (this.db.get('SELECT 1 FROM crawler_versions WHERE source_id = ? LIMIT 1', sourceId)) return undefined;
    const text = this.sources.definitionText(sourceId);
    const info = this.sources.info(sourceId);
    if (!text || !info) return undefined;
    const id = this.db.run(
      'INSERT INTO crawler_versions (source_id, version, definition, origin, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      sourceId, info.version, text, 'baseline', 'The definition that was installed before Folio first changed it.', now()
    ).lastInsertRowid;
    return this.get(id);
  }

  /**
   * Install a definition as a new version and record it. The version number is set above every
   * earlier one. Only definitions that passed the lab may be installed by automated callers
   * (`requireValidated`).
   */
  async install(
    def: SourceDefinition,
    opts: { origin: VersionOrigin; actor: AuditActor; explanation: string; report: LabReport | null; snapshotKey?: string | null; parentId?: number | null; sourceOrigin?: string; requireValidated?: boolean }
  ): Promise<{ info: InstalledSource; version: CrawlerVersion }> {
    if (opts.requireValidated && !opts.report?.validated) throw new Error('Refusing to install a crawler revision that did not pass the test lab.');
    const existing = this.sources.info(def.id);
    const latest = this.db.get<{ version: string }>('SELECT version FROM crawler_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', def.id)?.version;
    const version = existing || latest ? nextVersion(existing?.version, latest, def.version) : def.version;
    const final: SourceDefinition = { ...def, version };
    const text = serializeDefinition(final, existing?.format === 'yaml' ? 'yaml' : 'json');
    const info = await this.sources.install(text, opts.sourceOrigin ?? existing?.origin ?? 'builder');
    const id = this.db.run(
      'INSERT INTO crawler_versions (source_id, version, definition, origin, explanation, test_report, score, validated, parent_id, snapshot_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      def.id, version, text, opts.origin, opts.explanation.slice(0, 4000), opts.report ? JSON.stringify(opts.report) : null, opts.report?.score ?? null, opts.report?.validated ? 1 : 0, opts.parentId ?? null, opts.snapshotKey ?? null, now()
    ).lastInsertRowid;
    this.audit.record(opts.actor, `crawler.${opts.origin}`, def.id, { version, score: opts.report?.score ?? null, validated: !!opts.report?.validated });
    this.events.emit({ type: 'crawler-changed', sourceId: def.id });
    return { info, version: this.get(id)! };
  }

  /** Install an earlier version's definition again (under a new version number). */
  async rollback(sourceId: string, versionId: number): Promise<{ info: InstalledSource; version: CrawlerVersion }> {
    const v = this.get(versionId);
    if (!v || v.sourceId !== sourceId) throw new Error(`Version ${versionId} does not belong to ${sourceId}.`);
    const { definition, errors } = loadRawDefinition(v.definition);
    if (!definition) throw new Error(`That version's definition is no longer valid: ${errors.join('; ')}`);
    this.ensureBaseline(sourceId);
    return this.install(definition, {
      origin: 'rollback',
      actor: 'user',
      explanation: `Rolled back to version ${v.version} (${v.origin}${v.explanation ? `: ${v.explanation.slice(0, 200)}` : ''}).`,
      report: v.testReport,
      snapshotKey: this.db.get<any>('SELECT snapshot_key FROM crawler_versions WHERE id = ?', versionId)?.snapshot_key ?? null,
      parentId: v.id,
    });
  }
}
