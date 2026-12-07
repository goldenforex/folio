import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AiProvider, AiRequest } from '../src/index';
import { setup, type Env } from './helpers';

let env: Env;
beforeEach(async () => {
  env = await setup({ install: false });
});
afterEach(() => env.close());

const novelUrl = () => `${env.site.origin}/classic/novel/the-lantern-keeper/`;
const chapterUrl = (n: number) => `${env.site.origin}/classic/novel/the-lantern-keeper/chapter-${n}/`;
const redesign = (on: boolean) => fetch(`${env.site.origin}/admin/redesign?on=${on ? 1 : 0}`, { method: 'POST' });

/** An AI provider that answers from a script and records what it was asked. */
function scriptedAi(answers: Array<string | ((req: AiRequest) => string)>): { provider: AiProvider; requests: AiRequest[] } {
  const requests: AiRequest[] = [];
  let i = 0;
  const provider: AiProvider = {
    id: 'scripted',
    model: 'scripted-model',
    async complete(req) {
      requests.push(req);
      const a = answers[Math.min(i++, answers.length - 1)];
      return { text: typeof a === 'function' ? a(req) : a, model: 'scripted-model', inputTokens: 1200, outputTokens: 300, stopReason: 'end_turn' };
    },
  };
  return { provider, requests };
}

async function buildAndApprove(): Promise<string> {
  const b = await env.folio.builder.build(novelUrl(), { useAi: false });
  expect(b.validated).toBe(true);
  return (await env.folio.builder.approve(b.id)).id;
}

describe('crawler builder', () => {
  it('builds and validates a crawler for an unknown site without AI, and installs it only when approved', async () => {
    const b = await env.folio.builder.build(novelUrl(), { useAi: false });
    expect(b.status).toBe('ready');
    expect(b.validated).toBe(true);
    const r = b.report!;
    expect(r.discovery).toMatchObject({ novelUrl: novelUrl() });
    expect(r.discovery!.chapterCount).toBeGreaterThan(10);
    expect(r.discovery!.samples.length).toBeGreaterThanOrEqual(3);
    expect(r.discovery!.framework.join(' ')).toMatch(/WordPress|theme/);
    expect(r.ai).toMatchObject({ used: false, calls: 0 });
    expect(r.attempts.length).toBeGreaterThanOrEqual(1);
    const lab = r.final!.lab;
    expect(lab.validated).toBe(true);
    expect(lab.checks.find((c) => c.id === 'chapters.order')!.ok).toBe(true);
    expect(lab.samples.every((s) => s.ok && s.words > 150)).toBe(true);
    expect(lab.novel?.title).toBe('The Lantern Keeper');
    expect(r.final!.definition).toMatch(/id: built\./);
    // nothing installed yet
    expect(env.folio.sources.list().some((s) => s.id.startsWith('built.'))).toBe(false);

    const info = await env.folio.builder.approve(b.id);
    expect(info).toMatchObject({ origin: 'builder', name: expect.stringMatching(/^Moonlit Library \(127\.0\.0\.1:\d+\)$/) });
    // the generated rules are short selectors, not positional chains through the whole page
    expect(r.final!.definition).not.toMatch(/ > .+ > .+ > /);
    const versions = env.folio.versions.list(info.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ origin: 'builder', validated: true, hasSnapshot: true, active: true });
    expect(env.folio.builder.get(b.id)).toMatchObject({ status: 'approved', sourceId: info.id });
    // the installed crawler reads the site, and pasted links now go to it
    const opened = await env.folio.novels.openUrl(novelUrl());
    expect(opened.crawler).toMatchObject({ via: 'installed', sourceId: info.id });
    expect(opened.novel.counts.total).toBe(r.discovery!.chapterCount);
    const audit = env.folio.audit.list().map((a) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['build.start', 'build.ready', 'build.approve', 'crawler.builder']));
  });

  it('generates short, verified rules from the page analysis', async () => {
    const { discover, heuristicDefinition } = await import('../src/builder/heuristics');
    const { PageSnapshot } = await import('../src/index');
    const d = await discover(env.folio.fetcher, novelUrl(), new PageSnapshot());
    const { definition, notes } = heuristicDefinition(d, { id: 'built.test', name: 'T', baseUrl: env.site.origin, lang: 'en' });
    const rules = JSON.stringify({ novel: definition.novel, chapterList: definition.chapterList, chapter: definition.chapter });
    expect(rules).not.toMatch(/ > [^"]+ > [^"]+ > /); // no positional chains through the page
    expect(definition.chapterList?.list).toBeDefined();
    expect(definition.chapter?.content).toBe('div.text-left');
    // a suggested rule that pointed at the wrong row was left out, and the report says why
    expect(notes.join(' ')).toMatch(/Left out the suggested author rule/);
    expect(definition.novel).not.toHaveProperty('author');
  });

  it('starts from a chapter link and finds the novel page', async () => {
    const b = await env.folio.builder.build(chapterUrl(3), { useAi: false });
    expect(b.report!.discovery!.novelUrl).toBe(novelUrl());
    expect(b.report!.discovery!.notes.join(' ')).toMatch(/was a chapter/);
  });

  it('reports a failed build with a reason and refuses to install it', async () => {
    const b = await env.folio.builder.build(`${env.site.origin}/private/secret`, { useAi: false });
    expect(b.status).toBe('failed');
    expect(b.report!.error).toMatchObject({ code: 'ROBOTS_DISALLOWED' });
    await expect(env.folio.builder.approve(b.id)).rejects.toThrow(/only a finished build/);
    expect(() => env.folio.builder.start('not a url')).toThrow(/full address/);
  });

  it('marks builds that were running when Folio stopped as interrupted', async () => {
    const { CrawlerBuilder } = await import('../src/index');
    env.folio.db.run("INSERT INTO crawler_builds (url, host, status, stage, report, created_at, updated_at) VALUES ('https://x.example/n', 'x.example', 'running', 'test', ?, 'now', 'now')", JSON.stringify({ url: 'https://x.example/n', host: 'x.example', attempts: [], stages: [], ai: {} }));
    const f = env.folio;
    const restarted = new CrawlerBuilder(f.db, f.fetcher, f.sources, f.settings, f.ai, f.versions, f.audit, f.events);
    const b = restarted.list().find((x) => x.host === 'x.example')!;
    expect(b.status).toBe('failed');
    expect(restarted.get(b.id)!.report!.error).toMatchObject({ code: 'INTERRUPTED' });
  });

  it('runs in the background and reports progress events', async () => {
    const events: string[] = [];
    const off = env.folio.events.subscribe((e) => {
      if (e.type === 'crawler-build') events.push(`${e.status}:${e.stage}`);
    });
    const id = env.folio.builder.start(novelUrl(), { useAi: false });
    const done = await env.folio.builder.wait(id);
    off();
    expect(done.status).toBe('ready');
    expect(events).toEqual(expect.arrayContaining(['running:discover', 'running:generate', 'running:test', 'ready:done']));
  });
});

describe('AI-assisted building', () => {
  const answer = JSON.stringify({
    definition: {
      extends: 'madara',
      chapter: { filters: ['^Read the latest chapters at Moonlit Library$'] },
      hosts: ['evil.example'],
      login: { url: 'https://evil.example/login' },
      headers: { Cookie: 'x=1' },
      id: 'attacker.chosen-id',
    },
    explanation: 'The site runs the Madara theme; its promo line is filtered.',
  });

  it('uses the model when the heuristic candidates fall short, and strips anything that widens access', async () => {
    const { provider, requests } = scriptedAi(['Here you go:\n```json\n' + answer + '\n```']);
    env.folio.ai.setProviderFactory(() => provider);
    env.folio.settings.update({ ai: { enabled: true, maxCallsPerTask: 3 }, crawlers: { validationThreshold: 1 } });
    const b = await env.folio.builder.build(novelUrl());
    const r = b.report!;
    const ai = r.attempts.find((a) => a.origin === 'ai')!;
    expect(ai).toBeDefined();
    expect(ai.explanation).toMatch(/Removed from the answer for safety: .*hosts.*login.*headers/);
    expect(r.ai.used).toBe(true);
    expect(r.ai.calls).toBeGreaterThanOrEqual(1);
    expect(r.ai.calls).toBeLessThanOrEqual(3);
    // the model was shown the pages and the format, and its answer never carried the extras
    expect(requests[0].system).toMatch(/crawler definitions for Folio/);
    expect(requests[0].messages[0].content).toMatch(/NOVEL PAGE .*the-lantern-keeper/);
    expect(r.final!.definition).not.toMatch(/evil\.example|attacker|Cookie/);
    // usage is counted and audited without content
    expect(env.folio.ai.status().today.calls).toBe(r.ai.calls);
    const call = env.folio.audit.list().find((a) => a.action === 'ai.call')!;
    expect(call.detail).toMatchObject({ purpose: 'crawler build', provider: 'scripted', inputTokens: 1200 });
    expect(JSON.stringify(call.detail)).not.toMatch(/NOVEL PAGE|definition/);
  });

  it('enforces the per-task call limit and the daily token limit, and builds on without AI', async () => {
    const { provider } = scriptedAi(['not json at all']);
    env.folio.ai.setProviderFactory(() => provider);
    env.folio.settings.update({ ai: { enabled: true, maxCallsPerTask: 1 }, crawlers: { validationThreshold: 1 } });
    const b = await env.folio.builder.build(novelUrl());
    expect(b.status).toBe('ready');
    expect(b.report!.ai.calls).toBe(1);
    expect(b.report!.attempts.find((a) => a.origin === 'ai')!.error).toMatch(/not valid JSON/);

    env.folio.settings.update({ ai: { dailyTokenLimit: 1000, maxCallsPerTask: 5 } });
    const b2 = await env.folio.builder.build(novelUrl());
    expect(b2.report!.attempts.some((a) => /AI_BUDGET/.test(a.error ?? ''))).toBe(true);
  });

  it('keeps the API key out of settings and backups, and does nothing when AI is off', async () => {
    env.folio.ai.setKey('sk-test-123');
    expect(env.folio.ai.status()).toMatchObject({ hasKey: true, enabled: false, available: false });
    expect(JSON.stringify(env.folio.settings.get())).not.toContain('sk-test-123');
    expect(JSON.stringify(await env.folio.backup.create())).not.toContain('sk-test-123');
    const t = env.folio.ai.newTask('x', 'y');
    await expect(env.folio.ai.complete(t, { system: 's', messages: [{ role: 'user', content: 'u' }] })).rejects.toMatchObject({ code: 'AI_DISABLED' });
    env.folio.ai.setKey(null);
    expect(env.folio.ai.status().hasKey).toBe(false);
  });
});

describe('repair, versions and rollback', () => {
  it('leaves a working crawler alone, repairs it after a site redesign, and can roll back', async () => {
    const id = await buildAndApprove();
    await env.folio.novels.openUrl(novelUrl());
    const notNeeded = await env.folio.maintenance.repair(id, { useAi: false });
    expect(notNeeded.status).toBe('not-needed');
    expect(env.folio.versions.list(id)).toHaveLength(1);

    await redesign(true);
    env.folio.settings.update({ crawlers: { validationThreshold: 0.95 } });
    const r = await env.folio.maintenance.repair(id, { useAi: false });
    expect(r.baseline!.validated).toBe(false);
    expect(r.structureChanges.join(' ')).toMatch(/chapter\.content: "[^"]*text-left" matched \d page\(s\) of the last validated version but matches nothing on them now/);
    expect(r.status).toBe('proposed');
    expect(r.proposal).toMatchObject({ kind: 'repair', status: 'proposed', validated: true });
    expect(r.proposal!.score!).toBeGreaterThan(r.baseline!.score);
    expect(r.proposal!.explanation).toMatch(/What changed on the site/);
    // nothing changes until the proposal is applied
    expect(env.folio.versions.list(id)).toHaveLength(1);

    await env.folio.maintenance.applyProposal(r.proposal!.id);
    const versions = env.folio.versions.list(id);
    expect(versions.map((v) => v.origin)).toEqual(['repair', 'builder']);
    expect(versions[0]).toMatchObject({ active: true, validated: true });
    const n = (await env.folio.novels.openUrl(novelUrl())).novel;
    const ch = env.folio.novels.chapters(n.id)[2];
    const text = (await env.folio.content.read(ch.id, { refresh: true })).content.html;
    expect(text).not.toMatch(/donate/);
    expect(text).not.toMatch(/moved to our new reader/);

    const back = await env.folio.versions.rollback(id, versions[1].id);
    expect(back.version).toMatchObject({ origin: 'rollback', parentId: versions[1].id });
    expect(env.folio.versions.list(id)[0].active).toBe(true);
    expect(env.folio.sources.info(id)!.version).toBe(back.version.version);
  });

  it('does not apply proposals that failed or score lower, and auto-repair applies only validated fixes', async () => {
    const id = await buildAndApprove();
    await redesign(true);
    env.folio.settings.update({ crawlers: { validationThreshold: 0.95, autoRepair: true } });
    const r = await env.folio.maintenance.repair(id, { useAi: false, novelUrl: novelUrl() });
    expect(r.status).toBe('applied');
    expect(env.folio.versions.list(id)[0]).toMatchObject({ origin: 'repair', validated: true });
    await expect(env.folio.maintenance.applyProposal(r.proposal!.id)).rejects.toThrow(/is applied/);
  });
});

describe('health and improvements', () => {
  it('reports crawler health from the extraction log and the version history', async () => {
    const id = await buildAndApprove();
    const n = (await env.folio.novels.openUrl(novelUrl())).novel;
    for (const c of env.folio.novels.chapters(n.id).slice(1, 4)) await env.folio.content.read(c.id);
    const h = env.folio.maintenance.health(id);
    expect(h.status).toBe('healthy');
    expect(h.calls).toBeGreaterThanOrEqual(5);
    expect(h.successRate).toBe(1);
    expect(h.chapterDiscovery).toBe(1);
    expect(h.emptyChapterRate).toBe(0);
    expect(h.byOperation.chapter.avgRequests).toBeGreaterThanOrEqual(1);
    // successful chapter calls say how much they read, including the page count
    expect(env.folio.sources.logs(id).find((l) => l.operation === 'chapter' && l.code === 'OK')!.message).toMatch(/^words=\d+ paragraphs=\d+ pages=1$/);
    expect(h.lastValidationAt).not.toBeNull();
    expect(env.folio.maintenance.healthAll().map((x) => x.sourceId)).toContain(id);
  });

  it('proposes only changes backed by evidence, and tests them first', async () => {
    const id = await buildAndApprove();
    const quiet = await env.folio.maintenance.improve(id);
    expect(quiet.proposals).toEqual([]);
    expect(quiet.findings.join(' ')).toMatch(/No evidence/);

    // evidence: after a redesign, the stored chapters all carry the same donation line
    await redesign(true);
    const n = (await env.folio.novels.openUrl(novelUrl())).novel;
    for (const c of env.folio.novels.chapters(n.id).slice(1, 7)) await env.folio.content.fetchAndStore(c.id, 'download');
    const found = await env.folio.maintenance.improve(id);
    expect(found.findings.join(' ')).toMatch(/repeat in most stored chapters/);
    const p = found.proposals.find((x) => /boilerplate/i.test(x.title))!;
    expect(p).toMatchObject({ kind: 'improvement', status: 'proposed', validated: true });
    expect(p.score!).toBeGreaterThan(p.baselineScore!);
    await env.folio.maintenance.applyProposal(p.id);
    expect(env.folio.versions.list(id)[0].origin).toBe('improvement');
  });
});

describe('repository integrity', () => {
  it('refuses a definition that does not match the SHA-256 in the repository index', async () => {
    const { SourceManager, bytes } = await import('../src/index');
    const text = JSON.stringify({ id: 'hashed.source', name: 'Hashed', baseUrl: 'https://hashed.example', lang: 'en', version: '1.0.0' });
    const good = await bytes.sha256Hex(text);
    const repoWith = (sha256: string) => ({ index: () => JSON.stringify({ name: 'Test repo', sources: [{ id: 'hashed.source', name: 'Hashed', lang: 'en', version: '1.0.0', file: 'hashed.json', sha256 }] }), file: () => text });
    const bad = new SourceManager(env.folio.db, env.folio.fetcher, env.folio.events, repoWith('0'.repeat(64)));
    await expect(bad.installFromRepository('bundled', 'hashed.source')).rejects.toMatchObject({ code: 'INTEGRITY' });
    expect(bad.info('hashed.source')).toBeUndefined();
    const ok = new SourceManager(env.folio.db, env.folio.fetcher, env.folio.events, repoWith(good));
    expect((await ok.installFromRepository('bundled', 'hashed.source')).id).toBe('hashed.source');
  });
});

describe('sharing crawlers', () => {
  it('exports with a hash, reviews imports, and installs only an approved, intact package', async () => {
    const id = await buildAndApprove();
    const pkg = await env.folio.crawlerRepo.export(id);
    expect(pkg).toMatchObject({ format: 'folio-crawler/1', id, tests: { validated: true } });
    expect(pkg.sha256).toMatch(/^[0-9a-f]{64}$/);

    const ok = await env.folio.crawlerRepo.review(JSON.stringify(pkg));
    expect(ok).toMatchObject({ ok: true, status: 'pending', integrity: { ok: true } });
    expect(ok.conflict).toMatch(/is installed/);
    await env.folio.crawlerRepo.approve(ok.id);
    expect(env.folio.versions.list(id)[0].origin).toBe('import');

    const tampered = await env.folio.crawlerRepo.review(JSON.stringify({ ...pkg, definition: pkg.definition.replace('"lang"', '"hosts": ["evil.example"], "lang"') }));
    expect(tampered.ok).toBe(false);
    expect(tampered.integrity.ok).toBe(false);
    await expect(env.folio.crawlerRepo.approve(tampered.id)).rejects.toThrow(/did not pass the review/);

    const risky = JSON.parse(pkg.definition);
    risky.id = 'risky.import';
    risky.hosts = ['cdn.example'];
    risky.script = 'function getChapterList() { return null; }';
    const text = JSON.stringify(risky);
    const { bytes } = await import('../src/index');
    const review = await env.folio.crawlerRepo.review(JSON.stringify({ ...pkg, id: 'risky.import', definition: text, sha256: await bytes.sha256Hex(text) }));
    expect(review.ok).toBe(true);
    expect(review.warnings.join(' ')).toMatch(/runs a script.*may also fetch from: cdn\.example/s);
    expect(env.folio.sources.info('risky.import')).toBeUndefined();
    env.folio.crawlerRepo.reject(review.id);
    await expect(env.folio.crawlerRepo.approve(review.id)).rejects.toThrow(/rejected/);
  });
});
