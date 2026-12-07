/**
 * The crawler lab: build a crawler for a new site, watch crawler health, review repairs and
 * improvements, roll back versions, share crawlers, and configure the optional AI assistance.
 * Nothing the builder, a repair or an improvement produces is installed without approval here
 * (unless auto-repair is turned on, which still installs only validated repairs).
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Download, FileUp, Hammer, RotateCcw, Sparkles, Stethoscope, Wand2, XCircle } from 'lucide-react';
import { api, type Source } from '../api';
import type { AiStatus, AuditEntry, BuildRecord, CrawlerVersion, HealthReport, ImportReview, LabReport, Proposal, RepairResult } from '../crawlers-api';
import { pct } from '../crawlers-api';
import { Empty, ErrorBox, Spinner, Switch, TopBar, useConfirm, useErrorToast, useToast } from '../components/ui';
import { timeAgo, useSettings } from '../hooks';
import { platform } from '../platform';

type Tab = 'build' | 'health' | 'proposals' | 'versions' | 'share' | 'ai' | 'audit';

const tone = (ok: boolean) => ({ color: ok ? 'var(--good)' : 'var(--bad)' });

function ConfidenceTag({ r }: { r: { validated: boolean; confidence: string; score: number } }) {
  return (
    <span className={`tag ${r.validated ? 'good' : r.confidence === 'low' ? 'warn' : 'bad'}`}>
      {r.validated ? 'Validated' : 'Not validated'} · {Math.round(r.score * 100)}% · {r.confidence} confidence
    </span>
  );
}

/** The lab's checks, grouped, with what passed and what failed. */
export function LabView({ lab }: { lab: LabReport }) {
  const groups = ['novel', 'chapters', 'content', 'navigation'] as const;
  return (
    <div>
      <div className="inline" style={{ marginBottom: 10 }}>
        <ConfidenceTag r={lab} />
        <span className="faint small">needs {Math.round(lab.threshold * 100)}% · {lab.chapters.count} chapters · {lab.requests ? `${lab.requests} requests` : 'pages from the test snapshot'} · {(lab.durationMs / 1000).toFixed(1)} s</span>
      </div>
      {groups.map((g) => {
        const checks = lab.checks.filter((c) => c.group === g);
        if (!checks.length) return null;
        return (
          <div key={g} className="list" style={{ marginBottom: 10 }}>
            {checks.map((c) => (
              <div key={c.id} className="row" style={{ minHeight: 44 }}>
                {c.ok ? <CheckCircle2 size={18} style={tone(true)} /> : <XCircle size={18} style={tone(false)} />}
                <div className="grow">
                  <div className="title" style={{ fontSize: 14 }}>
                    {c.label} {c.critical && !c.ok && <span className="tag bad" style={{ height: 20, marginLeft: 6 }}>critical</span>}
                  </div>
                  <div className="sub wrap">{c.detail}</div>
                </div>
              </div>
            ))}
          </div>
        );
      })}
      {lab.locked.length > 0 && <p className="faint small">Skipped {lab.locked.length} locked chapter(s); neighbouring chapters were read instead.</p>}
      {lab.samples.some((s) => s.ok) && (
        <details className="diag">
          <summary>Sampled chapters</summary>
          {lab.samples.map((s) => (
            <div key={s.url} style={{ margin: '10px 0' }}>
              <div className="small"><strong>{s.title ?? s.url}</strong> · {s.ok ? `${s.words} words · ${s.contentStrategy}` : s.error}</div>
              {s.ok && <div className="faint small" style={{ whiteSpace: 'pre-wrap' }}>{s.preview.slice(0, 300)}…</div>}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------- build */

function BuildTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const onError = useErrorToast();
  const [url, setUrl] = useState('');
  const [useAi, setUseAi] = useState(true);
  const [selected, setSelected] = useState<number | null>(null);
  const ai = useQuery({ queryKey: ['ai'], queryFn: () => api.get<AiStatus>('/ai') });
  const builds = useQuery({ queryKey: ['builds'], queryFn: () => api.get<BuildRecord[]>('/builder/builds') });
  const build = useQuery({
    queryKey: ['build', selected],
    queryFn: () => api.get<BuildRecord>(`/builder/builds/${selected}`),
    enabled: selected != null,
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 1500 : false),
  });
  useEffect(() => {
    if (build.data && build.data.status !== 'running') qc.invalidateQueries({ queryKey: ['builds'] });
  }, [build.data?.status, qc]);
  const start = useMutation({
    mutationFn: () => api.post<{ id: number }>('/builder/builds', { url: url.trim(), useAi }),
    onSuccess: (r) => {
      setSelected(r.id);
      qc.invalidateQueries({ queryKey: ['builds'] });
    },
    onError,
  });
  const approve = useMutation({
    mutationFn: (acceptUnvalidated: boolean) => api.post<Source>(`/builder/builds/${selected}/approve`, { acceptUnvalidated }),
    onSuccess: (s) => {
      toast(`Installed ${s.name}`, 'success');
      qc.invalidateQueries({ queryKey: ['build', selected] });
      qc.invalidateQueries({ queryKey: ['sources'] });
    },
    onError,
  });
  const discard = useMutation({ mutationFn: () => api.post(`/builder/builds/${selected}/discard`), onSuccess: () => qc.invalidateQueries({ queryKey: ['build', selected] }) });
  const b = build.data;
  const r = b?.report;

  return (
    <>
      <div className="card">
        <label className="label">Website address (a novel page or a chapter)</label>
        <div className="inline" style={{ flexWrap: 'nowrap' }}>
          <input className="input" placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && url.trim() && start.mutate()} />
          <button className="btn primary" onClick={() => start.mutate()} disabled={!url.trim() || start.isPending}><Hammer /> Build</button>
        </div>
        <div className="inline" style={{ marginTop: 10 }}>
          <Switch checked={useAi && !!ai.data?.available} onChange={setUseAi} label="Use AI" />
          <span className="small muted">{ai.data?.available ? `Use AI (${ai.data.model}) when the rule-based candidates fall short` : `AI off: ${ai.data?.reason ?? '…'} The builder works without it.`}</span>
        </div>
        <p className="faint small" style={{ marginBottom: 0 }}>
          Folio analyses the site, generates candidates, tests each against real chapters and repairs what fails. Requests follow the site's robots.txt and your rate limits. Nothing is installed until you approve it.
        </p>
      </div>

      {b && (
        <div className="card">
          <div className="section-head">
            <h2>{b.host}</h2>
            <span className={`tag ${b.status === 'ready' ? (b.validated ? 'good' : 'warn') : b.status === 'failed' ? 'bad' : b.status === 'approved' ? 'accent' : ''}`}>{b.status === 'running' ? `Running: ${b.stage}` : b.status}</span>
          </div>
          {b.status === 'running' && (
            <div className="inline"><Spinner /> <span className="small muted">{r?.stages.at(-1)?.detail ?? 'Starting…'}</span></div>
          )}
          {r?.error && <ErrorBox error={{ code: r.error.code, message: r.error.message }} />}
          {r?.existing && r.existing.via !== 'universal' && r.existing.via !== 'unknown' && (
            <p className="small">Already readable: {r.existing.via === 'installed' ? `an installed source (${r.existing.sourceId}) claims this site` : `the built-in ${r.existing.crawler?.name} crawler matches it`}. You can still build a dedicated crawler.</p>
          )}
          {r?.discovery && (
            <div className="small" style={{ marginBottom: 12 }}>
              <div><strong>Novel page:</strong> {r.discovery.novelUrl}</div>
              <div><strong>Chapters found:</strong> {r.discovery.chapterCount} · <strong>sampled:</strong> {r.discovery.samples.length}</div>
              {r.discovery.framework.length > 0 && <div><strong>Detected:</strong> {r.discovery.framework.join(', ')}</div>}
              {r.discovery.layoutCandidates.length > 0 && <div><strong>Similar layouts:</strong> {r.discovery.layoutCandidates.map((c) => `${c.id} (${Math.round(c.score * 100)}%)`).join(', ')}</div>}
              {r.discovery.notes.map((n, i) => <div key={i} className="faint">{n}</div>)}
            </div>
          )}
          {!!r?.attempts.length && (
            <details className="diag" open={b.status !== 'running'}>
              <summary>{r.attempts.length} candidates tested{r.ai.used ? ` · AI: ${r.ai.calls} call(s), ${r.ai.inputTokens + r.ai.outputTokens} tokens` : ''}</summary>
              <ol>
                {r.attempts.map((a, i) => (
                  <li key={i}>
                    <span className={a.validated ? 'ok' : 'fail'}>{a.validated ? '✓' : '✗'}</span>
                    <span>
                      <span className="strategy">{a.origin} · {a.label}</span>{' '}
                      <span className="detail">— {a.score != null ? `${Math.round(a.score * 100)}%` : a.error}{a.failed.length ? ` · failed: ${a.failed.join(', ')}` : ''}</span>
                      {a.explanation && <div className="faint">{a.explanation}</div>}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          )}
          {r?.final && (
            <>
              <h3 style={{ fontSize: 15 }}>Test results</h3>
              {r.final.explanation && <p className="small muted">{r.final.explanation}</p>}
              <LabView lab={r.final.lab} />
              <details className="diag">
                <summary>Generated crawler definition</summary>
                <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{r.final.definition}</pre>
              </details>
              {b.status === 'ready' && (
                <div className="inline" style={{ marginTop: 12 }}>
                  {b.validated ? (
                    <button className="btn primary" onClick={() => approve.mutate(false)} disabled={approve.isPending}><CheckCircle2 /> Approve and install</button>
                  ) : (
                    <button className="btn" onClick={async () => (await confirm({ title: 'Install a crawler that did not pass?', message: 'Some checks failed (see above). Install it anyway only if you accept those gaps.', confirm: 'Install anyway' })) && approve.mutate(true)}>Install anyway</button>
                  )}
                  <button className="btn ghost" onClick={() => discard.mutate()}>Discard</button>
                </div>
              )}
              {b.status === 'approved' && <p className="small" style={tone(true)}>Installed as {b.sourceId}.</p>}
            </>
          )}
        </div>
      )}

      <div className="section">
        <div className="section-head"><h2>Recent builds</h2></div>
        {builds.data?.length ? (
          <div className="list">
            {builds.data.map((x) => (
              <div key={x.id} className="row clickable" onClick={() => setSelected(x.id)}>
                <div className="grow">
                  <div className="title">{x.host}</div>
                  <div className="sub">{x.status}{x.score != null ? ` · ${Math.round(x.score * 100)}%` : ''}{x.validated ? ' · validated' : ''} · {timeAgo(x.createdAt)}</div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="faint small">No builds yet.</p>
        )}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------------------ health */

function HealthTab({ onVersions }: { onVersions: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const q = useQuery({ queryKey: ['crawler-health'], queryFn: () => api.get<HealthReport[]>('/crawlers/health') });
  const repair = useMutation({
    mutationFn: (id: string) => api.post<RepairResult>(`/crawlers/${encodeURIComponent(id)}/repair`, {}),
    onSuccess: (r) => {
      toast(r.message, r.status === 'no-fix-found' ? 'error' : 'success');
      qc.invalidateQueries({ queryKey: ['crawler-health'] });
      qc.invalidateQueries({ queryKey: ['proposals'] });
    },
    onError,
  });
  const improve = useMutation({
    mutationFn: (id: string) => api.post<{ proposals: Proposal[]; findings: string[] }>(`/crawlers/${encodeURIComponent(id)}/improve`, {}),
    onSuccess: (r) => {
      toast(r.findings[0] ?? 'Done', 'info');
      qc.invalidateQueries({ queryKey: ['proposals'] });
    },
    onError,
  });
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data!.length) return <Empty icon={<Stethoscope />} title="No crawlers installed">Build one in the Build tab or install a source from Extensions.</Empty>;
  const busy = repair.isPending || improve.isPending;
  return (
    <div className="list">
      {q.data!.map((h) => (
        <div key={h.sourceId} className="row" style={{ alignItems: 'flex-start' }}>
          <div className="grow">
            <div className="title">
              {h.name} <span className={`tag ${h.status === 'healthy' ? 'good' : h.status === 'degraded' ? 'warn' : h.status === 'failing' ? 'bad' : ''}`} style={{ height: 22 }}>{h.status}</span>
            </div>
            <div className="sub wrap">
              {h.calls} calls · success {pct(h.successRate)} · chapter lists {pct(h.chapterDiscovery)} · metadata {pct(h.metadataAccuracy)} · empty chapters {pct(h.emptyChapterRate)}
              {h.avgMs != null && ` · ${h.avgMs} ms avg`}
              {Object.keys(h.responseErrors).length > 0 && ` · errors: ${Object.entries(h.responseErrors).map(([k, n]) => `${k} ${n}`).join(', ')}`}
            </div>
            <div className="sub wrap faint">
              {h.lastValidationAt ? `validated ${timeAgo(h.lastValidationAt)}` : 'never validated'}
              {h.lastStructureChangeAt && ` · layout change seen ${timeAgo(h.lastStructureChangeAt)} (${h.structureChanges}×)`}
              {h.openProposals > 0 && ` · ${h.openProposals} proposal(s) to review`}
            </div>
          </div>
          <div className="inline" style={{ flexWrap: 'nowrap' }}>
            <button className="btn sm" disabled={busy} onClick={() => repair.mutate(h.sourceId)} title="Test it and repair what fails"><Wand2 /> Repair</button>
            <button className="btn sm" disabled={busy} onClick={() => improve.mutate(h.sourceId)} title="Look for evidence-based improvements"><Sparkles /></button>
            <button className="btn sm ghost" onClick={() => onVersions(h.sourceId)} title="Versions"><RotateCcw /></button>
          </div>
        </div>
      ))}
      {busy && <div className="row"><Spinner /> <span className="small muted">Testing… this reads a few chapters from the site.</span></div>}
    </div>
  );
}

/* --------------------------------------------------------------------------- proposals */

function ProposalsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const q = useQuery({ queryKey: ['proposals'], queryFn: () => api.get<Proposal[]>('/proposals') });
  const act = useMutation({
    mutationFn: ({ id, action }: { id: number; action: 'apply' | 'reject' }) => api.post(`/proposals/${id}/${action}`),
    onSuccess: (_r, v) => {
      toast(v.action === 'apply' ? 'Installed as a new version' : 'Rejected', 'success');
      qc.invalidateQueries({ queryKey: ['proposals'] });
      qc.invalidateQueries({ queryKey: ['crawler-health'] });
    },
    onError,
  });
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data!.length) return <Empty icon={<Wand2 />} title="No proposals">Repairs and improvements appear here after they were tested.</Empty>;
  return (
    <>
      {q.data!.map((p) => (
        <div key={p.id} className="card">
          <div className="section-head">
            <h2 style={{ fontSize: 15 }}>{p.title}</h2>
            <span className={`tag ${p.status === 'proposed' ? 'accent' : p.status === 'applied' ? 'good' : 'bad'}`}>{p.kind} · {p.status}</span>
          </div>
          <div className="small muted">{p.sourceId} · {timeAgo(p.createdAt)} · score {p.baselineScore != null ? `${Math.round(p.baselineScore * 100)}% → ` : ''}{p.score != null ? `${Math.round(p.score * 100)}%` : '–'}{p.validated ? ' · validated' : ''}</div>
          {p.explanation && <p className="small">{p.explanation}</p>}
          {Array.isArray(p.evidence?.structureChanges) && (p.evidence!.structureChanges as string[]).length > 0 && (
            <ul className="small faint">{(p.evidence!.structureChanges as string[]).map((c, i) => <li key={i}>{c}</li>)}</ul>
          )}
          {p.testReport && (
            <details className="diag"><summary>Test results</summary><LabView lab={p.testReport} /></details>
          )}
          {p.status === 'proposed' && (
            <div className="inline" style={{ marginTop: 10 }}>
              <button className="btn primary sm" disabled={!p.validated || act.isPending} onClick={() => act.mutate({ id: p.id, action: 'apply' })}><CheckCircle2 /> Apply</button>
              <button className="btn sm ghost" onClick={() => act.mutate({ id: p.id, action: 'reject' })}>Reject</button>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/* ---------------------------------------------------------------------------- versions */

function useDeclarativeSources() {
  return useQuery({ queryKey: ['sources'], queryFn: () => api.get<Source[]>('/sources'), select: (l) => l.filter((s) => s.kind === 'declarative') });
}

function VersionsTab({ initial }: { initial: string | null }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const onError = useErrorToast();
  const sources = useDeclarativeSources();
  const [id, setId] = useState<string | null>(initial);
  useEffect(() => setId(initial), [initial]);
  const current = id ?? sources.data?.[0]?.id ?? null;
  const q = useQuery({ queryKey: ['versions', current], queryFn: () => api.get<CrawlerVersion[]>(`/crawlers/${encodeURIComponent(current!)}/versions`), enabled: !!current });
  const rollback = useMutation({
    mutationFn: (versionId: number) => api.post(`/crawlers/${encodeURIComponent(current!)}/rollback`, { versionId }),
    onSuccess: () => {
      toast('Rolled back', 'success');
      qc.invalidateQueries({ queryKey: ['versions', current] });
    },
    onError,
  });
  return (
    <>
      <select className="select" value={current ?? ''} onChange={(e) => setId(e.target.value)} style={{ marginBottom: 12 }}>
        {sources.data?.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.id})</option>)}
      </select>
      {q.isLoading && <Spinner center />}
      {q.data && !q.data.length && <p className="faint small">No versions recorded yet. The first change by the builder, a repair or an import records one (the definition before it is kept as the baseline).</p>}
      {q.data?.map((v) => (
        <div key={v.id} className="card">
          <div className="section-head">
            <h2 style={{ fontSize: 15 }}>v{v.version} <span className="faint small">· {v.origin}</span></h2>
            <div className="inline">
              {v.active && <span className="tag good">Active</span>}
              {v.validated && <span className="tag accent">Validated {v.score != null ? `${Math.round(v.score * 100)}%` : ''}</span>}
            </div>
          </div>
          <div className="small muted">{timeAgo(v.createdAt)}{v.hasSnapshot ? ' · pages kept for regression tests' : ''}</div>
          {v.explanation && <p className="small">{v.explanation}</p>}
          <details className="diag"><summary>Definition</summary><pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{v.definition}</pre></details>
          {!v.active && (
            <button className="btn sm" style={{ marginTop: 8 }} onClick={async () => (await confirm({ title: `Roll back to v${v.version}?`, message: 'The current version stays in the history; the old definition is installed as a new version.', confirm: 'Roll back' })) && rollback.mutate(v.id)}><RotateCcw /> Roll back to this version</button>
          )}
        </div>
      ))}
    </>
  );
}

/* ------------------------------------------------------------------------------- share */

function ShareTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const sources = useDeclarativeSources();
  const [exportId, setExportId] = useState('');
  const [text, setText] = useState('');
  const [review, setReview] = useState<ImportReview | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const check = useMutation({ mutationFn: () => api.post<ImportReview>('/crawler-imports', { package: text }), onSuccess: setReview, onError });
  const decide = useMutation({
    mutationFn: (action: 'approve' | 'reject') => api.post(`/crawler-imports/${review!.id}/${action}`),
    onSuccess: (_r, action) => {
      toast(action === 'approve' ? 'Installed' : 'Rejected', 'success');
      setReview(null);
      setText('');
      qc.invalidateQueries({ queryKey: ['sources'] });
    },
    onError,
  });
  return (
    <>
      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 15 }}>Export a crawler</h3>
        <div className="inline" style={{ flexWrap: 'nowrap' }}>
          <select className="select" value={exportId} onChange={(e) => setExportId(e.target.value)}>
            <option value="">Choose a crawler…</option>
            {sources.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <button className="btn" disabled={!exportId} onClick={() => platform().saveFile(`/crawlers/${encodeURIComponent(exportId)}/export`).catch(onError)}><Download /> Export</button>
        </div>
        <p className="faint small" style={{ marginBottom: 0 }}>The package contains the definition, its SHA-256 and the latest test results.</p>
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 15 }}>Import a crawler</h3>
        <textarea className="textarea" rows={6} value={text} onChange={(e) => (setText(e.target.value), setReview(null))} placeholder="Paste a .folio-crawler.json package" spellCheck={false} />
        <input ref={file} type="file" accept=".json" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); }} />
        <div className="inline" style={{ marginTop: 10 }}>
          <button className="btn" onClick={() => file.current?.click()}><FileUp /> Load file</button>
          <button className="btn primary" disabled={!text.trim() || check.isPending} onClick={() => check.mutate()}>Review</button>
        </div>
        {review && (
          <div style={{ marginTop: 14 }}>
            <div className="title">{review.package.name} <span className="faint small">({review.package.id} v{review.package.version})</span></div>
            <ul className="small">
              <li style={tone(review.integrity.ok)}>{review.integrity.detail}</li>
              {review.compatibility.problems.map((p, i) => <li key={i} style={tone(false)}>{p}</li>)}
              {review.compatibility.ok && <li style={tone(true)}>Compatible with this Folio.</li>}
              {review.errors.map((e, i) => <li key={i} style={tone(false)}>{e}</li>)}
              {review.warnings.map((w, i) => <li key={i} style={{ color: 'var(--warn)' }}>{w}</li>)}
              {review.conflict && <li>{review.conflict}</li>}
              {review.tests && <li>Tested by the exporter: {review.tests.score != null ? `${Math.round(review.tests.score * 100)}%` : '–'}{review.tests.validated ? ', validated' : ''}. Folio has not tested it on your side yet.</li>}
            </ul>
            <div className="inline">
              <button className="btn primary sm" disabled={!review.ok || decide.isPending} onClick={() => decide.mutate('approve')}>Install</button>
              <button className="btn sm ghost" onClick={() => decide.mutate('reject')}>Reject</button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

/* ---------------------------------------------------------------------------------- ai */

function AiTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const { settings, update } = useSettings();
  const status = useQuery({ queryKey: ['ai'], queryFn: () => api.get<AiStatus>('/ai') });
  const [key, setKey] = useState('');
  const saveKey = useMutation({ mutationFn: (k: string | null) => api.put<AiStatus>('/ai/key', { key: k }), onSuccess: (s) => (qc.setQueryData(['ai'], s), setKey(''), toast('Saved', 'success')), onError });
  const test = useMutation({ mutationFn: () => api.post<{ ok: boolean; message: string }>('/ai/test'), onSuccess: (r) => toast(r.message, r.ok ? 'success' : 'error'), onError });
  if (!settings) return <Spinner center />;
  const a = settings.ai;
  const c = settings.crawlers;
  const set = (patch: Partial<typeof a>) => (update({ ai: patch }), setTimeout(() => qc.invalidateQueries({ queryKey: ['ai'] }), 300));
  return (
    <>
      <div className="card">
        <div className="section-head">
          <h2 style={{ fontSize: 15 }}>AI assistance</h2>
          <Switch checked={a.enabled} onChange={(v) => set({ enabled: v })} label="AI assistance" />
        </div>
        <p className="small muted" style={{ marginTop: 0 }}>Optional. The builder, repairs and improvements also work without AI. What the model writes is validated, run in the sandbox and tested before you can install it. Requests contain page outlines from the site you are building for, never your library or key.</p>
        <div className="field">
          <label className="label">Provider</label>
          <select className="select" value={a.provider} onChange={(e) => set({ provider: e.target.value as typeof a.provider, model: e.target.value === 'anthropic' ? 'claude-opus-5-5' : a.model })}>
            <option value="anthropic">Claude (Anthropic API)</option>
            <option value="openai-compatible">OpenAI-compatible (OpenAI, Ollama, LM Studio, llama.cpp…)</option>
          </select>
        </div>
        <div className="field"><label className="label">Model</label><input className="input" defaultValue={a.model} onBlur={(e) => set({ model: e.target.value })} /></div>
        <div className="field"><label className="label">Endpoint (empty = the provider's default)</label><input className="input" defaultValue={a.baseUrl} placeholder={a.provider === 'anthropic' ? 'https://api.anthropic.com' : 'http://localhost:11434/v1'} onBlur={(e) => set({ baseUrl: e.target.value })} /></div>
        <div className="field">
          <label className="label">API key {status.data?.hasKey ? '(saved; enter a new one to replace it)' : ''}</label>
          <div className="inline" style={{ flexWrap: 'nowrap' }}>
            <input className="input" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={status.data?.hasKey ? '••••••••' : 'Not needed for most local models'} />
            <button className="btn" disabled={!key} onClick={() => saveKey.mutate(key)}>Save</button>
            {status.data?.hasKey && <button className="btn ghost" onClick={() => saveKey.mutate(null)}>Remove</button>}
          </div>
          <div className="hint">Stored on this computer only; never shown again, never in backups.</div>
        </div>
        <div className="field">
          <label className="label">Effort</label>
          <select className="select" value={a.effort} onChange={(e) => set({ effort: e.target.value as typeof a.effort })}>
            <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
          </select>
        </div>
        <div className="inline">
          <div className="field grow"><label className="label">Tokens per request</label><input className="input" type="number" defaultValue={a.maxTokensPerRequest} onBlur={(e) => set({ maxTokensPerRequest: Number(e.target.value) })} /></div>
          <div className="field grow"><label className="label">Tokens per day (0 = no limit)</label><input className="input" type="number" defaultValue={a.dailyTokenLimit} onBlur={(e) => set({ dailyTokenLimit: Number(e.target.value) })} /></div>
        </div>
        <div className="inline">
          <div className="field grow"><label className="label">AI calls per build or repair</label><input className="input" type="number" defaultValue={a.maxCallsPerTask} onBlur={(e) => set({ maxCallsPerTask: Number(e.target.value) })} /></div>
          <div className="field grow"><label className="label">Timeout (seconds)</label><input className="input" type="number" defaultValue={a.timeoutSeconds} onBlur={(e) => set({ timeoutSeconds: Number(e.target.value) })} /></div>
        </div>
        <div className="inline">
          <span className="small muted grow">{status.data?.available ? `Ready · today: ${status.data.today.calls} calls, ${status.data.today.inputTokens + status.data.today.outputTokens} tokens` : status.data?.reason}</span>
          <button className="btn sm" disabled={!status.data?.available || test.isPending} onClick={() => test.mutate()}>Test connection</button>
        </div>
      </div>
      <div className="card">
        <h2 style={{ fontSize: 15, marginTop: 0 }}>Crawler testing</h2>
        <div className="field">
          <label className="label">Score needed to validate a crawler: {Math.round(c.validationThreshold * 100)}%</label>
          <input type="range" min={50} max={100} value={Math.round(c.validationThreshold * 100)} onChange={(e) => update({ crawlers: { validationThreshold: Number(e.target.value) / 100 } })} style={{ width: '100%' }} />
        </div>
        <div className="field"><label className="label">Minimum words per chapter</label><input className="input" type="number" defaultValue={c.minChapterWords} onBlur={(e) => update({ crawlers: { minChapterWords: Number(e.target.value) } })} /></div>
        <div className="row" style={{ padding: 0, border: 0 }}>
          <div className="grow"><div className="title" style={{ fontSize: 14 }}>Recognise site layouts automatically</div><div className="sub">Use a built-in crawler when a pasted site matches its layout.</div></div>
          <Switch checked={c.autoDetect} onChange={(v) => update({ crawlers: { autoDetect: v } })} label="Recognise layouts" />
        </div>
        <div className="row" style={{ padding: 0, border: 0 }}>
          <div className="grow"><div className="title" style={{ fontSize: 14 }}>Apply validated repairs automatically</div><div className="sub">Off: repairs wait for your approval in Proposals.</div></div>
          <Switch checked={c.autoRepair} onChange={(v) => update({ crawlers: { autoRepair: v } })} label="Auto-repair" />
        </div>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------------------- audit */

function AuditTab() {
  const q = useQuery({ queryKey: ['audit'], queryFn: () => api.get<AuditEntry[]>('/audit?limit=200') });
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data!.length) return <Empty title="Nothing recorded yet" />;
  return (
    <div className="list">
      {q.data!.map((e) => (
        <div key={e.id} className="row" style={{ minHeight: 44 }}>
          <div className="grow">
            <div className="title" style={{ fontSize: 14 }}>{e.action} <span className="faint small">· {e.actor}{e.target ? ` · ${e.target}` : ''}</span></div>
            {e.detail && <div className="sub wrap mono">{JSON.stringify(e.detail)}</div>}
          </div>
          <span className="faint small">{timeAgo(e.at)}</span>
        </div>
      ))}
    </div>
  );
}

export default function Crawlers() {
  const [tab, setTab] = useState<Tab>('build');
  const [versionsOf, setVersionsOf] = useState<string | null>(null);
  const tabs: Array<[Tab, string]> = [['build', 'Build'], ['health', 'Health'], ['proposals', 'Proposals'], ['versions', 'Versions'], ['share', 'Share'], ['ai', 'AI & testing'], ['audit', 'Audit']];
  return (
    <>
      <TopBar title="Crawler lab" back />
      <div className="tabs">
        {tabs.map(([t, label]) => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{label}</button>)}
      </div>
      {tab === 'build' && <BuildTab />}
      {tab === 'health' && <HealthTab onVersions={(id) => (setVersionsOf(id), setTab('versions'))} />}
      {tab === 'proposals' && <ProposalsTab />}
      {tab === 'versions' && <VersionsTab initial={versionsOf} />}
      {tab === 'share' && <ShareTab />}
      {tab === 'ai' && <AiTab />}
      {tab === 'audit' && <AuditTab />}
    </>
  );
}
