/**
 * The Autonomous Crawler Builder.
 *
 *   URL -> check existing crawlers -> discover the site (novel page, chapter list, chapters from
 *   the start, middle and end) -> generate candidates (heuristic rules, a built-in crawler the
 *   site resembles, and an AI draft when AI is on) -> test each in the lab -> repair the best one
 *   in rounds (heuristic patches, then AI fixes) -> report.
 *
 * Nothing is installed until the user approves the report. Every candidate is a declarative
 * definition (optionally with a sandboxed script) and is validated, compiled and tested under
 * the same network rules as installed sources. Builds and their AI usage are audited.
 */
import { CrawlerRegistry, normalizeHost, normalizeSourceUrl, serializeDefinition, type SourceDefinition } from '@folio/plugins';
import { engine } from '@folio/engine';
import { Database, json, now } from '../db/database';
import type { EventBus } from '../events';
import type { Fetcher } from '../net/fetcher';
import { AiError } from '../ai/types';
import type { AiService } from '../ai/service';
import { aiDefinition } from '../builder/ai-generator';
import { discover, DiscoveryFailed, heuristicDefinition, repairPatches, templateDefinitions, type Base, type Discovery } from '../builder/heuristics';
import { failures, runLab, type LabReport } from '../builder/lab';
import { PageSnapshot } from '../builder/snapshot';
import type { AuditService } from './audit';
import type { CrawlerVersions } from './crawler-versions';
import type { SettingsService } from './settings';
import type { InstalledSource, SourceManager } from './sources';

export interface BuildAttempt {
  round: number;
  origin: 'heuristic' | 'template' | 'ai' | 'repair' | 'ai-repair';
  label: string;
  explanation: string;
  score: number | null;
  validated: boolean;
  failed: string[];
  error?: string;
}

export interface BuildReport {
  url: string;
  host: string;
  existing: { via: string; sourceId: string | null; crawler: { id: string; name: string } | null; evidence: string[] } | null;
  discovery: { novelUrl: string; chapterCount: number; samples: string[]; framework: string[]; layoutCandidates: Array<{ id: string; score: number }>; notes: string[] } | null;
  attempts: BuildAttempt[];
  final: { origin: BuildAttempt['origin']; explanation: string; definition: string; lab: LabReport } | null;
  ai: { used: boolean; available: boolean; reason: string | null; calls: number; inputTokens: number; outputTokens: number };
  stages: Array<{ stage: string; at: string; detail: string }>;
  error?: { code: string; message: string };
}

export interface BuildRecord {
  id: number;
  url: string;
  host: string;
  status: 'running' | 'ready' | 'failed' | 'approved' | 'discarded';
  stage: string | null;
  score: number | null;
  confidence: string | null;
  validated: boolean;
  sourceId: string | null;
  createdAt: string;
  updatedAt: string;
  report: BuildReport | null;
}

const MAX_ROUNDS = 3;

export class CrawlerBuilder {
  private running = new Map<number, Promise<BuildRecord>>();

  constructor(
    private readonly db: Database,
    private readonly fetcher: Fetcher,
    private readonly sources: SourceManager,
    private readonly settings: SettingsService,
    private readonly ai: AiService,
    private readonly versions: CrawlerVersions,
    private readonly audit: AuditService,
    private readonly events: EventBus
  ) {
    // builds that were running when Folio last stopped will never finish: say so
    for (const r of this.db.all<any>("SELECT id, report FROM crawler_builds WHERE status = 'running'")) {
      const report = json<BuildReport | null>(r.report, null);
      const message = 'Folio stopped before this build finished. Start it again.';
      if (report) report.error = { code: 'INTERRUPTED', message };
      this.db.run("UPDATE crawler_builds SET status = 'failed', stage = 'failed', error = ?, report = ?, updated_at = ? WHERE id = ?", message, report ? JSON.stringify(report) : null, now(), r.id);
    }
  }

  private row(r: any): BuildRecord {
    return {
      id: r.id,
      url: r.url,
      host: r.host,
      status: r.status,
      stage: r.stage,
      score: r.score,
      confidence: r.confidence,
      validated: !!r.validated,
      sourceId: r.source_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      report: json(r.report, null),
    };
  }

  get(id: number): BuildRecord | undefined {
    const r = this.db.get<any>('SELECT * FROM crawler_builds WHERE id = ?', id);
    return r ? this.row(r) : undefined;
  }

  list(limit = 50): BuildRecord[] {
    return this.db.all<any>('SELECT * FROM crawler_builds ORDER BY id DESC LIMIT ?', Math.min(200, limit)).map((r) => ({ ...this.row(r), report: null }));
  }

  /** Start a build in the background; progress arrives as "crawler-build" events. */
  start(url: string, opts: { useAi?: boolean } = {}): number {
    const id = this.create(url);
    const p = this.run(id, opts).finally(() => this.running.delete(id));
    this.running.set(id, p);
    return id;
  }

  /** Run a build to the end (the API's start() runs this in the background). */
  async build(url: string, opts: { useAi?: boolean } = {}): Promise<BuildRecord> {
    return this.run(this.create(url), opts);
  }

  /** Wait for a background build (tests, CLI). */
  wait(id: number): Promise<BuildRecord> {
    return this.running.get(id) ?? Promise.resolve(this.get(id)!);
  }

  private create(rawUrl: string): number {
    let url: string;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http');
      url = normalizeSourceUrl(u.toString(), undefined);
    } catch {
      throw new Error('Enter the full address (http:// or https://) of a novel page or a chapter.');
    }
    const ts = now();
    const id = this.db.run("INSERT INTO crawler_builds (url, host, status, stage, created_at, updated_at) VALUES (?, ?, 'running', 'queued', ?, ?)", url, normalizeHost(new URL(url).host), ts, ts).lastInsertRowid;
    this.audit.record('builder', 'build.start', normalizeHost(new URL(url).host), { buildId: id, url });
    return id;
  }

  private async run(id: number, opts: { useAi?: boolean }): Promise<BuildRecord> {
    const rec = this.get(id)!;
    const cfg = this.settings.get().crawlers;
    const aiStatus = this.ai.status();
    const useAi = (opts.useAi ?? true) && aiStatus.available;
    const task = this.ai.newTask('crawler build', rec.host);
    const report: BuildReport = {
      url: rec.url,
      host: rec.host,
      existing: null,
      discovery: null,
      attempts: [],
      final: null,
      ai: { used: false, available: aiStatus.available, reason: aiStatus.reason, calls: 0, inputTokens: 0, outputTokens: 0 },
      stages: [],
    };
    const stage = (name: string, detail: string) => {
      report.stages.push({ stage: name, at: now(), detail });
      this.db.run('UPDATE crawler_builds SET stage = ?, report = ?, updated_at = ? WHERE id = ?', name, JSON.stringify(report), now(), id);
      this.events.emit({ type: 'crawler-build', buildId: id, status: 'running', stage: name, detail });
    };
    const snapshot = new PageSnapshot();
    const base: Base = {
      id: `built.${rec.host.replace(/[^a-z0-9.-]/g, '-')}`.slice(0, 64).replace(/[.-]+$/, ''),
      name: rec.host.slice(0, 60),
      baseUrl: `${new URL(rec.url).protocol}//${new URL(rec.url).host}`,
      lang: 'en',
    };
    const lab = (def: SourceDefinition, novelUrl: string) => runLab(this.sources, def, novelUrl, { threshold: cfg.validationThreshold, minWords: cfg.minChapterWords, snapshot, mode: 'replay-or-record' });
    let best: { def: SourceDefinition; lab: LabReport; origin: BuildAttempt['origin']; explanation: string } | null = null;
    const consider = (def: SourceDefinition, l: LabReport, origin: BuildAttempt['origin'], label: string, explanation: string, round: number) => {
      report.attempts.push({ round, origin, label, explanation, score: l.score, validated: l.validated, failed: failures(l).map((c) => c.id) });
      // on a tie, a built-in crawler wins over hand-made rules: it also brings maintained chapter-list
      // strategies, navigation and cleaning
      const tieToTemplate = !!best && l.score === best.lab.score && origin === 'template' && best.origin === 'heuristic';
      if (!best || l.score > best.lab.score || (l.validated && !best.lab.validated) || tieToTemplate) best = { def, lab: l, origin, explanation };
    };

    try {
      // 1. is there a crawler for this site already?
      stage('existing', 'Checking installed sources and built-in crawlers');
      try {
        const p = await this.sources.previewCrawler(rec.url);
        report.existing = { via: p.via, sourceId: p.sourceId, crawler: p.crawler, evidence: p.evidence };
      } catch (e) {
        report.existing = { via: 'unknown', sourceId: null, crawler: null, evidence: [(e as Error).message] };
      }

      // 2. discovery
      stage('discover', 'Finding the novel page, its chapter list and sample chapters');
      const d: Discovery = await discover(this.fetcher, rec.url, snapshot, new CrawlerRegistry());
      base.lang = d.lang;
      // name the crawler after the site ("Moonlit Library (moonlit.example)") when the site says its name
      const novelPage = engine.parse(d.novelHtml, d.novelUrl);
      const siteName = (novelPage.meta('og:site_name') ?? novelPage.document.querySelector('#site-title, .site-title')?.textContent ?? '').replace(/\s+/g, ' ').trim();
      novelPage.dispose();
      if (siteName && siteName.length <= 50 && siteName.toLowerCase() !== rec.host) base.name = `${siteName} (${rec.host})`.slice(0, 80);
      report.discovery = { novelUrl: d.novelUrl, chapterCount: d.chapters.length, samples: d.samples.map((s) => s.url), framework: d.framework, layoutCandidates: d.layoutCandidates, notes: d.notes };

      // 3. candidates
      stage('generate', 'Generating crawler candidates');
      const h = heuristicDefinition(d, base);
      stage('test', 'Testing the heuristic candidate');
      consider(h.definition, await lab(h.definition, d.novelUrl), 'heuristic', 'Rules from the page analysis', h.notes.join(' '), 0);
      for (const t of templateDefinitions(d, base)) {
        stage('test', `Testing the ${t.definition.extends} candidate`);
        consider(t.definition, await lab(t.definition, d.novelUrl), 'template', `Built-in ${t.definition.extends} crawler`, t.note, 0);
      }
      if (useAi && !best!.lab.validated) {
        stage('generate', 'Asking the AI model for a draft');
        const r = await this.tryAi(() => aiDefinition(this.ai, task, d, base, null, null), report, 0, 'ai');
        if (r?.definition) consider(r.definition, await lab(r.definition, d.novelUrl), 'ai', 'AI draft', r.explanation, 0);
      }

      // 4. repair rounds on the best candidate: until it validates, then while failed checks remain
      //    and a round still improves the score
      for (let round = 1; round <= MAX_ROUNDS && best && failures((best as any).lab).length > 0; round++) {
        const current = best as { def: SourceDefinition; lab: LabReport };
        stage('repair', `Round ${round}: fixing ${failures(current.lab).map((c) => c.label).slice(0, 3).join(', ')}`);
        const before = current.lab.score;
        for (const patch of repairPatches(current.lab, current.def, snapshot, d.analysis).slice(0, 6)) {
          const def = patch.apply(current.def);
          try {
            consider(def, await lab(def, d.novelUrl), 'repair', patch.label, patch.explanation, round);
          } catch (e) {
            report.attempts.push({ round, origin: 'repair', label: patch.label, explanation: patch.explanation, score: null, validated: false, failed: [], error: (e as Error).message });
          }
          if ((best as any).lab.score === 1) break;
        }
        if (useAi && !(best as any).lab.validated && !task.exhausted) {
          const cur = best as { def: SourceDefinition; lab: LabReport };
          const r = await this.tryAi(() => aiDefinition(this.ai, task, d, base, cur.def, cur.lab), report, round, 'ai-repair');
          if (r?.definition) consider(r.definition, await lab(r.definition, d.novelUrl), 'ai-repair', 'AI fix', r.explanation, round);
        }
        if ((best as any).lab.score <= before) break; // no progress: stop
      }

      // 5. result
      const b = best as { def: SourceDefinition; lab: LabReport; origin: BuildAttempt['origin']; explanation: string } | null;
      if (!b) throw new Error('No candidate could be tested.');
      report.final = { origin: b.origin, explanation: b.explanation, definition: serializeDefinition(b.def, 'yaml'), lab: b.lab };
      report.ai = { ...report.ai, used: task.calls > 0, calls: task.calls, inputTokens: task.inputTokens, outputTokens: task.outputTokens };
      const snapshotKey = await this.versions.storeSnapshot(snapshot);
      this.db.run(
        "UPDATE crawler_builds SET status = 'ready', stage = 'done', report = ?, definition = ?, score = ?, confidence = ?, validated = ?, snapshot_key = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(report), JSON.stringify(b.def), b.lab.score, b.lab.confidence, b.lab.validated ? 1 : 0, snapshotKey, now(), id
      );
      this.audit.record('builder', 'build.ready', rec.host, { buildId: id, score: b.lab.score, validated: b.lab.validated, aiCalls: task.calls });
      this.events.emit({ type: 'crawler-build', buildId: id, status: 'ready', stage: 'done', detail: b.lab.validated ? `Validated (score ${b.lab.score})` : `Not validated (score ${b.lab.score})` });
    } catch (e) {
      const code = e instanceof DiscoveryFailed ? e.code : (e as { code?: string }).code ?? 'BUILD_FAILED';
      report.error = { code, message: (e as Error).message };
      report.ai = { ...report.ai, used: task.calls > 0, calls: task.calls, inputTokens: task.inputTokens, outputTokens: task.outputTokens };
      this.db.run("UPDATE crawler_builds SET status = 'failed', stage = 'failed', report = ?, error = ?, updated_at = ? WHERE id = ?", JSON.stringify(report), report.error.message, now(), id);
      this.audit.record('builder', 'build.failed', rec.host, { buildId: id, code });
      this.events.emit({ type: 'crawler-build', buildId: id, status: 'failed', stage: 'failed', detail: report.error.message });
    }
    return this.get(id)!;
  }

  /** One AI step; its failure is recorded and the build carries on without it. */
  private async tryAi<T extends { definition: SourceDefinition | null; explanation: string; removed: string[]; errors: string[] }>(fn: () => Promise<T>, report: BuildReport, round: number, origin: 'ai' | 'ai-repair'): Promise<T | null> {
    try {
      const r = await fn();
      if (!r.definition) {
        report.attempts.push({ round, origin, label: origin === 'ai' ? 'AI draft' : 'AI fix', explanation: r.explanation, score: null, validated: false, failed: [], error: `Rejected: ${r.errors.join('; ')}` });
        return null;
      }
      if (r.removed.length) r.explanation = `${r.explanation} (Removed from the answer for safety: ${r.removed.join(', ')}.)`.trim();
      return r;
    } catch (e) {
      const msg = e instanceof AiError ? `${e.code}: ${e.message}` : (e as Error).message;
      report.attempts.push({ round, origin, label: origin === 'ai' ? 'AI draft' : 'AI fix', explanation: '', score: null, validated: false, failed: [], error: msg });
      return null;
    }
  }

  /**
   * Install a build's crawler after the user reviewed it. A crawler that did not pass the lab is
   * installed only when the user explicitly accepts that (`acceptUnvalidated`).
   */
  async approve(id: number, opts: { acceptUnvalidated?: boolean } = {}): Promise<InstalledSource> {
    const r = this.db.get<any>('SELECT * FROM crawler_builds WHERE id = ?', id);
    if (!r) throw new Error(`Build ${id} does not exist.`);
    if (r.status !== 'ready') throw new Error(`Build ${id} is ${r.status}; only a finished build can be installed.`);
    if (!r.validated && !opts.acceptUnvalidated) throw new Error('This crawler did not pass the test lab. Review the failed checks; install it anyway only if you accept that.');
    const report = json<BuildReport | null>(r.report, null);
    const def = JSON.parse(r.definition) as SourceDefinition;
    const { info } = await this.versions.install(def, {
      origin: 'builder',
      actor: 'user',
      explanation: report?.final?.explanation || 'Built by the crawler builder.',
      report: report?.final?.lab ?? null,
      snapshotKey: r.snapshot_key,
      sourceOrigin: 'builder',
    });
    this.db.run("UPDATE crawler_builds SET status = 'approved', source_id = ?, updated_at = ? WHERE id = ?", info.id, now(), id);
    this.audit.record('user', 'build.approve', info.id, { buildId: id, validated: !!r.validated });
    return info;
  }

  discard(id: number): void {
    this.db.run("UPDATE crawler_builds SET status = 'discarded', updated_at = ? WHERE id = ? AND status IN ('ready', 'failed')", now(), id);
    this.audit.record('user', 'build.discard', null, { buildId: id });
  }
}
