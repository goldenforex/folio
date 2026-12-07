/**
 * Crawler maintenance: health monitoring, self-repair and the improvement manager.
 *
 *  - health(): success and failure rates, chapter discovery and metadata accuracy, empty-chapter
 *    frequency, response errors, timings and request counts, last validation and last structure
 *    change, all from the extraction log and the version history
 *  - repair(): when a crawler fails, test it, compare today's pages with the pages of its last
 *    validated version, generate corrections (heuristic, then AI), test them, run a regression
 *    check, and keep a proposal. Nothing is changed when the current version still passes, and a
 *    revision is installed only after it passed the lab (automatically only when Settings >
 *    Crawlers > auto-repair is on)
 *  - improve(): look for evidence of a problem or a measurable gain (selectors that keep breaking,
 *    chapter lists out of order, boilerplate in stored chapters, needless requests, a better
 *    built-in crawler) and turn each into a tested proposal
 */
import { engine } from '@folio/engine';
import { CrawlerRegistry, resolveTemplate, type SourceDefinition } from '@folio/plugins';
import { Database, json, now } from '../db/database';
import type { Fetcher } from '../net/fetcher';
import type { AiService } from '../ai/service';
import { AiError } from '../ai/types';
import { aiDefinition } from '../builder/ai-generator';
import { discover, filtersFor, repairPatches, type Base, type Patch } from '../builder/heuristics';
import { failures, runLab, type LabReport } from '../builder/lab';
import { matches, selectorsIn } from '../builder/outline';
import { PageSnapshot } from '../builder/snapshot';
import type { AuditService } from './audit';
import type { ContentService } from './content';
import type { CrawlerVersions } from './crawler-versions';
import type { SettingsService } from './settings';
import type { SourceManager } from './sources';

export interface HealthReport {
  sourceId: string;
  name: string;
  status: 'healthy' | 'degraded' | 'failing' | 'unused';
  calls: number;
  successRate: number | null;
  failureRate: number | null;
  byOperation: Record<string, { calls: number; ok: number; avgMs: number | null; avgRequests: number | null }>;
  /** Share of chapter-list calls that found chapters. */
  chapterDiscovery: number | null;
  /** Share of novel-details calls that succeeded without the universal engine filling in. */
  metadataAccuracy: number | null;
  /** Share of chapter calls that ended with empty or too-short text. */
  emptyChapterRate: number | null;
  responseErrors: Record<string, number>;
  structureChanges: number;
  avgMs: number | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastValidationAt: string | null;
  lastStructureChangeAt: string | null;
  openProposals: number;
}

export interface Proposal {
  id: number;
  sourceId: string;
  kind: 'repair' | 'improvement';
  title: string;
  evidence: Record<string, unknown> | null;
  explanation: string | null;
  score: number | null;
  baselineScore: number | null;
  validated: boolean;
  status: 'proposed' | 'applied' | 'rejected' | 'failed';
  testReport: LabReport | null;
  definition: SourceDefinition | null;
  createdAt: string;
  updatedAt: string;
}

export interface RepairResult {
  status: 'not-needed' | 'proposed' | 'applied' | 'no-fix-found' | 'failed';
  message: string;
  baseline: LabReport | null;
  structureChanges: string[];
  proposal: Proposal | null;
  attempts: Array<{ label: string; origin: string; score: number | null; validated: boolean; error?: string }>;
}

const RESPONSE_ERRORS = new Set(['HTTP_ERROR', 'NETWORK', 'TIMEOUT', 'RATE_LIMITED', 'CHALLENGE', 'ACCESS_DENIED', 'BLOCKED', 'ROBOTS_DISALLOWED']);
const EMPTY = new Set(['EMPTY_CONTENT', 'CONTENT_TOO_SHORT']);
const AI_KEYS = ['extends', 'params', 'novel', 'chapterList', 'chapter', 'urls', 'script'] as const;
const clone = (d: SourceDefinition): SourceDefinition => JSON.parse(JSON.stringify(d));

export class CrawlerMaintenance {
  constructor(
    private readonly db: Database,
    private readonly fetcher: Fetcher,
    private readonly sources: SourceManager,
    private readonly settings: SettingsService,
    private readonly ai: AiService,
    private readonly versions: CrawlerVersions,
    private readonly content: ContentService,
    private readonly audit: AuditService
  ) {}

  /* ---------------------------------------------------------------------------------------- */
  /* Health                                                                                   */
  /* ---------------------------------------------------------------------------------------- */

  health(sourceId: string): HealthReport {
    const info = this.sources.info(sourceId);
    const logs = this.db.all<any>("SELECT * FROM extraction_logs WHERE source_id = ? AND operation NOT IN ('select', 'script', 'plugin') ORDER BY id DESC LIMIT 300", sourceId);
    const byOperation: HealthReport['byOperation'] = {};
    const responseErrors: Record<string, number> = {};
    let ok = 0;
    let ms = 0;
    let msN = 0;
    for (const l of logs) {
      const op = (byOperation[l.operation] ??= { calls: 0, ok: 0, avgMs: null, avgRequests: null });
      op.calls++;
      if (l.ok) {
        op.ok++;
        ok++;
      } else if (RESPONSE_ERRORS.has(l.code)) responseErrors[l.code] = (responseErrors[l.code] ?? 0) + 1;
      if (l.duration_ms != null) {
        op.avgMs = ((op.avgMs ?? 0) * (op.calls - 1) + l.duration_ms) / op.calls;
        ms += l.duration_ms;
        msN++;
      }
      if (l.requests != null) op.avgRequests = ((op.avgRequests ?? 0) * (op.calls - 1) + l.requests) / op.calls;
    }
    for (const op of Object.values(byOperation)) {
      if (op.avgMs != null) op.avgMs = Math.round(op.avgMs);
      if (op.avgRequests != null) op.avgRequests = Math.round(op.avgRequests * 10) / 10;
    }
    const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 1000 : null);
    const chapterLists = logs.filter((l) => l.operation === 'chapters');
    const novels = logs.filter((l) => l.operation === 'novel');
    const chapters = logs.filter((l) => l.operation === 'chapter');
    const structure = logs.filter((l) => l.code === 'STRUCTURE_CHANGED');
    const calls = logs.length;
    const successRate = rate(ok, calls);
    const lastValidation = this.db.get<any>('SELECT created_at FROM crawler_versions WHERE source_id = ? AND validated = 1 ORDER BY id DESC LIMIT 1', sourceId)?.created_at ?? null;
    const status: HealthReport['status'] = !calls ? 'unused' : successRate! < 0.6 ? 'failing' : successRate! < 0.95 || structure.length > 0 ? 'degraded' : 'healthy';
    return {
      sourceId,
      name: info?.name ?? sourceId,
      status,
      calls,
      successRate,
      failureRate: successRate == null ? null : Math.round((1 - successRate) * 1000) / 1000,
      byOperation,
      chapterDiscovery: rate(chapterLists.filter((l) => l.ok).length, chapterLists.length),
      metadataAccuracy: rate(novels.filter((l) => l.ok && l.code !== 'STRUCTURE_CHANGED').length, novels.length),
      emptyChapterRate: rate(chapters.filter((l) => EMPTY.has(l.code)).length, chapters.length),
      responseErrors,
      structureChanges: structure.length,
      avgMs: msN ? Math.round(ms / msN) : null,
      lastSuccessAt: logs.find((l) => l.ok)?.created_at ?? null,
      lastFailureAt: logs.find((l) => !l.ok)?.created_at ?? null,
      lastValidationAt: lastValidation,
      lastStructureChangeAt: structure[0]?.created_at ?? null,
      openProposals: this.db.get<any>("SELECT COUNT(*) AS n FROM crawler_proposals WHERE source_id = ? AND status = 'proposed'", sourceId)?.n ?? 0,
    };
  }

  healthAll(): HealthReport[] {
    return this.sources.list().filter((s) => s.kind === 'declarative').map((s) => this.health(s.id));
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Proposals                                                                                */
  /* ---------------------------------------------------------------------------------------- */

  private proposalRow(r: any): Proposal {
    return {
      id: r.id,
      sourceId: r.source_id,
      kind: r.kind,
      title: r.title,
      evidence: json(r.evidence, null),
      explanation: r.explanation,
      score: r.score,
      baselineScore: r.baseline_score,
      validated: !!r.validated,
      status: r.status,
      testReport: json(r.test_report, null),
      definition: json(r.definition, null),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  proposals(sourceId?: string): Proposal[] {
    const rows = sourceId
      ? this.db.all<any>('SELECT * FROM crawler_proposals WHERE source_id = ? ORDER BY id DESC LIMIT 100', sourceId)
      : this.db.all<any>('SELECT * FROM crawler_proposals ORDER BY id DESC LIMIT 100');
    return rows.map((r) => this.proposalRow(r));
  }

  proposal(id: number): Proposal | undefined {
    const r = this.db.get<any>('SELECT * FROM crawler_proposals WHERE id = ?', id);
    return r ? this.proposalRow(r) : undefined;
  }

  private saveProposal(p: { sourceId: string; kind: Proposal['kind']; title: string; evidence: Record<string, unknown>; explanation: string; definition: SourceDefinition | null; report: LabReport | null; baseline: number | null; status: Proposal['status'] }): Proposal {
    const ts = now();
    const id = this.db.run(
      'INSERT INTO crawler_proposals (source_id, kind, title, evidence, definition, explanation, test_report, score, baseline_score, validated, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      p.sourceId, p.kind, p.title.slice(0, 200), JSON.stringify(p.evidence), p.definition ? JSON.stringify(p.definition) : null, p.explanation.slice(0, 4000), p.report ? JSON.stringify(p.report) : null, p.report?.score ?? null, p.baseline, p.report?.validated ? 1 : 0, p.status, ts, ts
    ).lastInsertRowid;
    this.audit.record(p.kind === 'repair' ? 'repair' : 'improver', `proposal.${p.status}`, p.sourceId, { proposalId: id, title: p.title, score: p.report?.score ?? null, baseline: p.baseline });
    return this.proposal(id)!;
  }

  /** Install a tested proposal. Only validated proposals that are at least as good as the version they replace. */
  async applyProposal(id: number, actor: 'user' | 'repair' = 'user'): Promise<Proposal> {
    const p = this.proposal(id);
    if (!p) throw new Error(`Proposal ${id} does not exist.`);
    if (p.status !== 'proposed') throw new Error(`Proposal ${id} is ${p.status}.`);
    if (!p.definition || !p.validated || !p.testReport) throw new Error('Only a proposal that passed the test lab can be applied.');
    if (p.baselineScore != null && (p.score ?? 0) < p.baselineScore) throw new Error('This proposal scores lower than the installed version; it is not applied.');
    this.versions.ensureBaseline(p.sourceId);
    const parent = this.db.get<any>('SELECT id FROM crawler_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', p.sourceId)?.id ?? null;
    const snapshotKey = (p.evidence?.snapshotKey as string | undefined) ?? null;
    await this.versions.install(p.definition, { origin: p.kind === 'repair' ? 'repair' : 'improvement', actor, explanation: p.explanation ?? p.title, report: p.testReport, snapshotKey, parentId: parent, requireValidated: true });
    this.db.run("UPDATE crawler_proposals SET status = 'applied', updated_at = ? WHERE id = ?", now(), id);
    return this.proposal(id)!;
  }

  rejectProposal(id: number): void {
    this.db.run("UPDATE crawler_proposals SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'proposed'", now(), id);
    this.audit.record('user', 'proposal.reject', this.proposal(id)?.sourceId ?? null, { proposalId: id });
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Repair                                                                                   */
  /* ---------------------------------------------------------------------------------------- */

  private definitionOf(sourceId: string): SourceDefinition {
    const def = this.versions.currentDefinition(sourceId);
    if (!def) throw new Error(`${sourceId} is not an installed source definition (built-in sources cannot be repaired).`);
    return def;
  }

  /** A novel to test a source with: given, the most recently read in the library, or one from its log. */
  private testNovel(sourceId: string, given?: string): string {
    if (given) return given;
    const lib = this.db.get<any>('SELECT url FROM novels WHERE source_id = ? ORDER BY COALESCE(last_read_at, added_at, details_fetched_at) DESC LIMIT 1', sourceId)?.url;
    if (lib) return lib;
    const logged = this.db.get<any>("SELECT url FROM extraction_logs WHERE source_id = ? AND operation IN ('novel', 'chapters') AND url IS NOT NULL ORDER BY id DESC LIMIT 1", sourceId)?.url;
    if (logged) return logged;
    const versionNovel = this.versions.latestValidated(sourceId)?.testReport?.novelUrl;
    if (versionNovel) return versionNovel;
    throw new Error('No novel to test this source with. Open a novel from it first, or give a novel URL.');
  }

  private labOpts(snapshot: PageSnapshot, mode: 'replay-or-record' | 'replay', fresh = false) {
    const c = this.settings.get().crawlers;
    return { threshold: c.validationThreshold, minWords: c.minChapterWords, snapshot, mode, fresh };
  }

  /** Which of a definition's selectors existed on the old pages and are gone from today's. */
  structureChanges(def: SourceDefinition, before: PageSnapshot, after: PageSnapshot): string[] {
    const out: string[] = [];
    const fields: Array<[string, unknown]> = [
      ...Object.entries(def.novel ?? {}).map(([k, v]) => [`novel.${k}`, v] as [string, unknown]),
      ['chapterList.list', def.chapterList?.list],
      ['chapter.content', def.chapter?.content],
      ['chapter.title', def.chapter?.title],
      ['chapter.next', def.chapter?.next],
    ];
    // compare the same pages then and now: a selector that matched a page before and does not match it now
    const now_ = new Set(after.urls());
    const common = before.urls().filter((u) => now_.has(u)).slice(0, 12);
    const pairs = common
      .map((u) => ({ u, a: before.html(u), b: after.html(u) }))
      .filter((p) => p.a && p.b)
      .map((p) => ({ u: p.u, old: engine.parse(p.a!, p.u), cur: engine.parse(p.b!, p.u) }));
    try {
      for (const [field, rule] of fields) {
        for (const css of selectorsIn(rule)) {
          const lost = pairs.filter((p) => matches(p.old, css) && !matches(p.cur, css)).map((p) => p.u);
          if (lost.length) out.push(`${field}: "${css}" matched ${lost.length} page(s) of the last validated version but matches nothing on them now (e.g. ${lost[0]})`);
        }
      }
    } finally {
      pairs.forEach((p) => (p.old.dispose(), p.cur.dispose()));
    }
    return out;
  }

  async repair(sourceId: string, opts: { novelUrl?: string; useAi?: boolean; auto?: boolean } = {}): Promise<RepairResult> {
    const def = this.definitionOf(sourceId);
    const novelUrl = this.testNovel(sourceId, opts.novelUrl);
    const attempts: RepairResult['attempts'] = [];
    const recentFailures = this.db.all<any>("SELECT code, operation, message, created_at FROM extraction_logs WHERE source_id = ? AND (ok = 0 OR code IN ('STRUCTURE_CHANGED', 'PAGINATION_FAILED', 'ORDER_SUSPECT')) ORDER BY id DESC LIMIT 20", sourceId);
    this.audit.record('repair', 'repair.start', sourceId, { novelUrl, recentFailures: recentFailures.length });

    // 1. does the current version still work? (cached pages are revalidated)
    const snapshot = new PageSnapshot();
    const baseline = await runLab(this.sources, def, novelUrl, this.labOpts(snapshot, 'replay-or-record', true));
    if (baseline.validated && !failures(baseline).some((c) => c.critical)) {
      this.audit.record('repair', 'repair.not-needed', sourceId, { score: baseline.score });
      return { status: 'not-needed', message: `The installed version passes the test lab (score ${baseline.score}); nothing was changed.`, baseline, structureChanges: [], proposal: null, attempts };
    }

    // 2. what changed since the last validated version?
    const lastGood = this.versions.latestValidated(sourceId);
    const oldSnapshot = lastGood ? await this.versions.snapshotOf(lastGood.id) : null;
    // compare with the template merged in, so selectors that come from a built-in crawler count too
    const changes = oldSnapshot ? this.structureChanges(resolveTemplate(def), oldSnapshot, snapshot) : [];

    // 3. candidate corrections, in rounds: each round builds on the best candidate so far, so a
    //    change that broke two things is fixed by two corrections together
    let analysis;
    let d;
    try {
      d = await discover(this.fetcher, novelUrl, snapshot, new CrawlerRegistry());
      analysis = d.analysis;
    } catch {
      /* repairs that need the page analysis are skipped */
    }

    let best: { def: SourceDefinition; report: LabReport; label: string; explanation: string } | null = null;
    const tryCandidate = async (c: { def: SourceDefinition; label: string; explanation: string; origin: string }) => {
      try {
        const report = await runLab(this.sources, c.def, novelUrl, this.labOpts(snapshot, 'replay-or-record'));
        attempts.push({ label: c.label, origin: c.origin, score: report.score, validated: report.validated });
        if (!best || report.score > best.report.score) best = { def: c.def, report, label: c.label, explanation: c.explanation };
      } catch (e) {
        attempts.push({ label: c.label, origin: c.origin, score: null, validated: false, error: (e as Error).message });
      }
    };
    const steps: string[] = [];
    // until it validates, then while failed checks remain and a round still improves the score
    for (let round = 0; round < 3 && failures((best as any)?.report ?? baseline).length > 0; round++) {
      const from = (best as any)?.def ?? def;
      const fromReport: LabReport = (best as any)?.report ?? baseline;
      const before = fromReport.score;
      for (const p of repairPatches(fromReport, from, snapshot, analysis).slice(0, 8)) {
        await tryCandidate({ def: p.apply(from), label: p.label, explanation: [...steps, p.explanation].join(' '), origin: 'heuristic' });
        if ((best as any)?.report.score === 1) break;
      }
      const now_ = best as { report: LabReport; label: string; explanation: string } | null;
      if (!now_ || now_.report.score <= before) break; // no progress
      steps.splice(0, steps.length, now_.explanation);
    }
    if (!(best as any)?.report.validated && (opts.useAi ?? true) && this.ai.available() && d) {
      const task = this.ai.newTask('crawler repair', sourceId);
      const base: Base = { id: def.id, name: def.name, baseUrl: def.baseUrl, lang: def.lang };
      for (let round = 0; round < 2 && !task.exhausted && !(best as any)?.report.validated; round++) {
        const from = (best as any)?.def ?? def;
        const fromReport = (best as any)?.report ?? baseline;
        try {
          const r = await aiDefinition(this.ai, task, d, base, from, fromReport);
          if (!r.definition) {
            attempts.push({ label: 'AI fix', origin: 'ai', score: null, validated: false, error: `Rejected: ${r.errors.join('; ')}` });
            continue;
          }
          // keep everything the AI may not change (search, sign-in, hosts...) from the installed definition
          const merged = clone(from);
          for (const k of AI_KEYS) if ((r.definition as any)[k] !== undefined) (merged as any)[k] = (r.definition as any)[k];
          await tryCandidate({ def: merged, label: 'AI fix', explanation: r.explanation, origin: 'ai' });
        } catch (e) {
          attempts.push({ label: 'AI fix', origin: 'ai', score: null, validated: false, error: e instanceof AiError ? `${e.code}: ${e.message}` : (e as Error).message });
          break;
        }
      }
    }

    const b = best as { def: SourceDefinition; report: LabReport; label: string; explanation: string } | null;
    if (!b || !b.report.validated || b.report.score < baseline.score) {
      const proposal = b
        ? this.saveProposal({ sourceId, kind: 'repair', title: `Repair attempt: ${b.label}`, evidence: { recentFailures, structureChanges: changes, attempts }, explanation: b.explanation, definition: b.def, report: b.report, baseline: baseline.score, status: 'failed' })
        : null;
      return { status: 'no-fix-found', message: 'No tested correction passed the lab. The installed version was left unchanged.', baseline, structureChanges: changes, proposal, attempts };
    }

    // 4. regression: on the pages of the last validated version, a correction must not break
    //    what still exists there; if those pages did not change, it must still pass on them
    let regression: { score: number; validated: boolean } | null = null;
    if (oldSnapshot && lastGood?.testReport?.novelUrl) {
      try {
        const r = await runLab(this.sources, b.def, lastGood.testReport.novelUrl, this.labOpts(oldSnapshot, 'replay'));
        regression = { score: r.score, validated: r.validated };
      } catch {
        regression = { score: 0, validated: false };
      }
      if (!changes.length && !regression.validated) {
        const proposal = this.saveProposal({ sourceId, kind: 'repair', title: `Rejected repair: ${b.label}`, evidence: { recentFailures, structureChanges: changes, regression, attempts }, explanation: `${b.explanation} It fails on the pages of the last validated version although those did not change, so it is not used.`, definition: b.def, report: b.report, baseline: baseline.score, status: 'rejected' });
        return { status: 'no-fix-found', message: 'The best correction fails the regression test on the stored pages; nothing was changed.', baseline, structureChanges: changes, proposal, attempts };
      }
    }

    const snapshotKey = await this.versions.storeSnapshot(snapshot);
    const explanation = [b.explanation, changes.length ? `What changed on the site: ${changes.join('; ')}.` : '', `Test score ${baseline.score} → ${b.report.score}.`].filter(Boolean).join(' ');
    let proposal = this.saveProposal({ sourceId, kind: 'repair', title: `Repair: ${b.label}`, evidence: { recentFailures, structureChanges: changes, regression, attempts, snapshotKey }, explanation, definition: b.def, report: b.report, baseline: baseline.score, status: 'proposed' });
    if (opts.auto ?? this.settings.get().crawlers.autoRepair) {
      proposal = await this.applyProposal(proposal.id, 'repair');
      return { status: 'applied', message: `Repaired and installed (${b.label}); score ${baseline.score} → ${b.report.score}.`, baseline, structureChanges: changes, proposal, attempts };
    }
    return { status: 'proposed', message: `A tested repair is ready for review (${b.label}); score ${baseline.score} → ${b.report.score}.`, baseline, structureChanges: changes, proposal, attempts };
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Improvements                                                                             */
  /* ---------------------------------------------------------------------------------------- */

  /** Evidence-based improvement ideas for a source, each tested before it is proposed. */
  async improve(sourceId: string, opts: { novelUrl?: string } = {}): Promise<{ proposals: Proposal[]; findings: string[] }> {
    const def = this.definitionOf(sourceId);
    const logs = this.db.all<any>("SELECT * FROM extraction_logs WHERE source_id = ? AND operation NOT IN ('select', 'script', 'plugin') ORDER BY id DESC LIMIT 300", sourceId);
    const findings: string[] = [];
    const ideas: Array<{ patch: Patch; evidence: Record<string, unknown>; aim: 'score' | 'requests' }> = [];

    // selectors that keep breaking
    const brokenFields = new Map<string, { n: number; used: Map<string, number> }>();
    for (const l of logs.filter((x) => x.code === 'STRUCTURE_CHANGED')) {
      for (const f of json<any>(l.diagnostics, {})?.fallbacks ?? []) {
        const e = brokenFields.get(f.field) ?? { n: 0, used: new Map() };
        e.n++;
        e.used.set(f.used, (e.used.get(f.used) ?? 0) + 1);
        brokenFields.set(f.field, e);
      }
    }
    for (const [field, e] of brokenFields) {
      if (e.n < 3) continue;
      const used = [...e.used.entries()].sort((a, b) => b[1] - a[1])[0][0];
      findings.push(`The ${field} rule missed ${e.n} times recently; the universal engine used "${used}" instead.`);
      const semantic = /^semantic (.+)$/.exec(used)?.[1];
      ideas.push({
        aim: 'score',
        evidence: { field, misses: e.n, usedInstead: used },
        patch: {
          label: semantic ? `Use "${semantic}" for ${field}` : `Drop the broken ${field} rule`,
          explanation: `The ${field} rule stopped matching ${e.n} times; ${semantic ? `"${semantic}" found the content every time instead` : 'the universal engine did better without it'}.`,
          apply: (d) => {
            const x = clone(d);
            if (field === 'content') x.chapter = { ...(x.chapter ?? {}), ...(semantic ? { content: semantic } : {}) };
            if (field === 'content' && !semantic && x.chapter) delete x.chapter.content;
            if (field === 'chapters' && x.chapterList) delete x.chapterList.list;
            if (x.novel && field in x.novel) delete (x.novel as any)[field];
            return x;
          },
        },
      });
    }

    // chapter lists out of order
    const orderLogs = logs.filter((l) => l.code === 'ORDER_SUSPECT');
    if (orderLogs.length >= 2) {
      findings.push(`The chapter list came back out of reading order ${orderLogs.length} times.`);
      for (const order of ['asc', 'desc'] as const) {
        if (def.chapterList?.order === order) continue;
        ideas.push({ aim: 'score', evidence: { orderSuspect: orderLogs.length }, patch: { label: `Chapter order: ${order}`, explanation: `Chapter lists were out of order ${orderLogs.length} times with order "${def.chapterList?.order ?? 'auto'}".`, apply: (d) => ({ ...clone(d), chapterList: { ...(d.chapterList ?? {}), order } }) } });
      }
    }

    // needless requests per chapter
    const chapterLogs = logs.filter((l) => l.operation === 'chapter' && l.ok && l.requests != null);
    const avgReq = chapterLogs.length ? chapterLogs.reduce((a, l) => a + l.requests, 0) / chapterLogs.length : 0;
    // successful chapter calls log "pages=N": a chapter that really spans pages needs the extra requests
    const multiPage = chapterLogs.some((l) => Number(/pages=(\d+)/.exec(l.message ?? '')?.[1] ?? 1) > 1 || json<any>(l.diagnostics, {})?.steps?.some((s: any) => s.strategy === 'page 2' && s.ok));
    if (chapterLogs.length >= 5 && avgReq >= 2 && !multiPage) {
      findings.push(`Reading a chapter takes ${avgReq.toFixed(1)} requests on average although no chapter spans several pages.`);
      ideas.push({ aim: 'requests', evidence: { avgRequests: avgReq }, patch: { label: 'Stop following in-chapter pagination', explanation: `Chapters made ${avgReq.toFixed(1)} requests each without any extra page being used.`, apply: (d) => ({ ...clone(d), chapter: { ...(d.chapter ?? {}), pagination: { auto: false } } }) } });
    }

    // boilerplate repeated in stored chapters
    const stored = this.db.all<any>('SELECT cc.chapter_id FROM chapter_content cc JOIN chapters c ON c.id = cc.chapter_id JOIN novels n ON n.id = c.novel_id WHERE n.source_id = ? ORDER BY cc.fetched_at DESC LIMIT 12', sourceId);
    if (stored.length >= 5) {
      const texts: string[] = [];
      for (const s of stored) {
        const c = await this.content.stored(s.chapter_id);
        if (!c) continue;
        const p = engine.parse(`<html><body>${c.html}</body></html>`, 'https://stored.invalid/');
        texts.push(Array.from(p.document.querySelectorAll('p, h2, h3, h4, li')).map((e) => (e.textContent ?? '').trim()).join('\n'));
        p.dispose();
      }
      // lines at the start or end of at least 60% of stored chapters (repeats inside the text are story)
      const counts = new Map<string, number>();
      for (const t of texts) {
        const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
        for (const line of new Set([...lines.slice(0, 3), ...lines.slice(-3)].filter((l) => l.length >= 3 && l.length <= 200))) counts.set(line, (counts.get(line) ?? 0) + 1);
      }
      const repeated = [...counts.entries()].filter(([, n]) => n / texts.length >= 0.6).map(([l]) => l);
      if (repeated.length) {
        findings.push(`${repeated.length} line(s) repeat in most stored chapters, e.g. "${repeated[0].slice(0, 60)}".`);
        ideas.push({ aim: 'score', evidence: { repeated: repeated.slice(0, 10), chaptersChecked: texts.length }, patch: { label: 'Filter boilerplate found in stored chapters', explanation: `These lines appear in most chapters already downloaded: ${repeated.slice(0, 3).map((l) => `"${l.slice(0, 50)}"`).join(', ')}.`, apply: (d) => ({ ...clone(d), chapter: { ...(d.chapter ?? {}), filters: [...(d.chapter?.filters ?? []), ...filtersFor(repeated)] } }) } });
      }
    }

    // a built-in crawler that now fits the site better: only worth testing when the crawler has problems
    const hasProblems = logs.some((l) => !l.ok || ['STRUCTURE_CHANGED', 'ORDER_SUSPECT', 'PAGINATION_FAILED'].includes(l.code));
    if (!def.extends && hasProblems) {
      const novelUrl = (() => {
        try {
          return this.testNovel(sourceId, opts.novelUrl);
        } catch {
          return null;
        }
      })();
      if (novelUrl) {
        try {
          const r = await this.fetcher.fetchText(novelUrl);
          const page = engine.parse(r.text, r.url);
          const sel = new CrawlerRegistry().select(novelUrl, page);
          page.dispose();
          if (sel.crawler) {
            findings.push(`The site's pages match the built-in ${sel.crawler.name} crawler (score ${sel.score}).`);
            ideas.push({ aim: 'score', evidence: { crawler: sel.crawler.id, score: sel.score, markers: sel.evidence }, patch: { label: `Build on the ${sel.crawler.name} crawler`, explanation: `The site uses the ${sel.crawler.name} layout; building on it adds its chapter-list strategy, navigation and cleaning.`, apply: (d) => ({ ...clone(d), extends: sel.crawler!.id }) } });
          }
        } catch {
          /* the page could not be read: no layout idea */
        }
      }
    }

    if (!ideas.length) return { proposals: [], findings: findings.length ? findings : ['No evidence of a problem or a measurable improvement; the crawler is left as it is.'] };

    // test every idea against the installed version on the same pages
    const novelUrl = this.testNovel(sourceId, opts.novelUrl);
    const snapshot = new PageSnapshot();
    const baseline = await runLab(this.sources, def, novelUrl, this.labOpts(snapshot, 'replay-or-record', true));
    const proposals: Proposal[] = [];
    const tested: Array<{ idea: (typeof ideas)[number]; candidate: SourceDefinition; report: LabReport | null }> = [];
    for (const idea of ideas.slice(0, 6)) {
      const candidate = idea.patch.apply(def);
      let report: LabReport | null = null;
      try {
        report = await runLab(this.sources, candidate, novelUrl, this.labOpts(snapshot, 'replay-or-record'));
      } catch {
        report = null;
      }
      tested.push({ idea, candidate, report });
    }
    const snapshotKey = await this.versions.storeSnapshot(snapshot);
    for (const { idea, candidate, report } of tested) {
      const better = !!report && report.validated && (report.score > baseline.score || (report.score >= baseline.score && idea.aim === 'requests' && report.requests < baseline.requests));
      proposals.push(
        this.saveProposal({
          sourceId,
          kind: 'improvement',
          title: idea.patch.label,
          evidence: { ...idea.evidence, baselineRequests: baseline.requests, requests: report?.requests ?? null, snapshotKey },
          explanation: `${idea.patch.explanation}${better ? '' : ' Tested: no measurable benefit, so it is not proposed for installation.'}`,
          definition: candidate,
          report,
          baseline: baseline.score,
          status: better ? 'proposed' : 'rejected',
        })
      );
    }
    return { proposals, findings };
  }
}
