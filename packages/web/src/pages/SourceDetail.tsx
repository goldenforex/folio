import { useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Compass, Download, FlaskConical, RotateCcw, Save, Trash2, XCircle } from 'lucide-react';
import { api, type LogEntry, type Source, type TestStep } from '../api';
import { DiagnosticsView, ErrorBox, Spinner, Switch, TopBar, useConfirm, useErrorToast, useToast } from '../components/ui';
import { timeAgo } from '../hooks';
import { SourceIcon } from './Extensions';
import { SourceAccess } from './SourceAccess';

export default function SourceDetail() {
  const id = decodeURIComponent(useParams().id ?? '');
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const [params] = useSearchParams();
  const [tab, setTab] = useState<'info' | 'access' | 'logs' | 'definition'>(params.get('tab') === 'access' ? 'access' : 'info');
  const [query, setQuery] = useState('');
  const q = useQuery({ queryKey: ['source', id], queryFn: () => api.get<Source>(`/sources/${encodeURIComponent(id)}`) });
  const logs = useQuery({ queryKey: ['source-logs', id], queryFn: () => api.get<LogEntry[]>(`/sources/${encodeURIComponent(id)}/logs`), enabled: tab === 'logs' });
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['source', id] });
    qc.invalidateQueries({ queryKey: ['sources'] });
  };
  const patch = useMutation({ mutationFn: (b: Record<string, unknown>) => api.patch(`/sources/${encodeURIComponent(id)}`, b), onSuccess: invalidate, onError });
  const test = useMutation({ mutationFn: () => api.post<{ ok: boolean; steps: TestStep[] }>(`/sources/${encodeURIComponent(id)}/test`, { query: query || undefined }), onSettled: invalidate });
  const remove = useMutation({
    mutationFn: () => api.del(`/sources/${encodeURIComponent(id)}`),
    onSuccess: () => {
      toast('Source removed. Novels from it stay in your library.', 'success');
      qc.invalidateQueries({ queryKey: ['sources'] });
      nav('/extensions');
    },
    onError,
  });
  const clearLogs = useMutation({ mutationFn: () => api.del(`/sources/${encodeURIComponent(id)}/logs`), onSuccess: () => qc.invalidateQueries({ queryKey: ['source-logs', id] }) });

  if (q.isLoading) return <Spinner center />;
  if (q.error) return (<><TopBar title="Source" back /><ErrorBox error={q.error} /></>);
  const s = q.data!;
  const m = s.manifest;

  return (
    <>
      <TopBar title={s.name} back>
        {m?.capabilities && (m.capabilities.popular || m.capabilities.latest || m.capabilities.search) && (
          <button className="icon-btn" onClick={() => nav(`/discover?source=${encodeURIComponent(id)}`)} aria-label="Browse"><Compass /></button>
        )}
      </TopBar>

      <div className="card inline" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
        <SourceIcon name={s.name} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700 }}>{s.name}</div>
          <div className="small muted">{s.id} · v{s.version} · {s.lang.toUpperCase()} · {s.kind}</div>
          {m?.description && <p className="small" style={{ marginBottom: 0, lineHeight: 1.5 }}>{m.description}</p>}
        </div>
        <Switch checked={s.enabled} onChange={(v) => patch.mutate({ enabled: v })} label="Enabled" />
      </div>

      {s.broken && <div style={{ marginTop: 12 }}><ErrorBox error={{ code: 'BROKEN', message: s.broken }} /></div>}
      {!s.broken && s.lastError && s.lastErrorAt && (!s.lastOkAt || s.lastErrorAt > s.lastOkAt) && (
        <div style={{ marginTop: 12 }}><ErrorBox error={{ code: 'LAST_ERROR', message: `${s.lastError} (${timeAgo(s.lastErrorAt)})` }} /></div>
      )}

      <div className="tabs" style={{ marginTop: 16 }}>
        <button className={tab === 'info' ? 'active' : ''} onClick={() => setTab('info')}>Overview</button>
        {s.kind === 'declarative' && <button className={tab === 'access' ? 'active' : ''} onClick={() => setTab('access')}>Sign-in &amp; access</button>}
        <button className={tab === 'logs' ? 'active' : ''} onClick={() => setTab('logs')}>Extraction log</button>
        {s.definition && <button className={tab === 'definition' ? 'active' : ''} onClick={() => setTab('definition')}>Definition</button>}
      </div>

      {tab === 'info' && (
        <div className="stack">
          {m && (
            <div className="card">
              <dl className="kv">
                <dt>Website</dt><dd>{m.baseUrl ? <a href={m.baseUrl} target="_blank" rel="noreferrer noopener" style={{ color: 'var(--accent)' }}>{m.baseUrl}</a> : 'Any URL'}</dd>
                <dt>Features</dt><dd className="tags">{Object.entries(m.capabilities).map(([k, v]) => <span key={k} className={`tag ${v ? 'accent' : ''}`} style={{ opacity: v ? 1 : 0.5 }}>{k}</span>)}</dd>
                <dt>Extraction</dt><dd className="tags">{m.extraction.map((e) => <span key={e} className="tag">{e}</span>)}</dd>
                <dt>Rate limit</dt><dd>{m.rateLimit ? `${m.rateLimit.requests} request(s) per ${m.rateLimit.perSeconds} s` : 'Global default'}</dd>
                <dt>Installed</dt><dd>{timeAgo(s.installedAt)} · {s.origin}</dd>
                <dt>Last success</dt><dd>{s.lastOkAt ? timeAgo(s.lastOkAt) : 'never'}</dd>
              </dl>
            </div>
          )}

          <div className="card">
            <div className="section-head" style={{ marginBottom: 8 }}><h2>Test this source</h2></div>
            <p className="small muted" style={{ marginTop: 0 }}>Runs a listing or search, opens the first novel, loads its chapter list and extracts the first chapter.</p>
            <div className="inline" style={{ flexWrap: 'nowrap' }}>
              <input className="input" placeholder="Search term (optional)" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button className="btn primary" onClick={() => test.mutate()} disabled={test.isPending || !s.enabled}>
                {test.isPending ? <Spinner /> : <FlaskConical />} Run test
              </button>
            </div>
            {test.error && <div style={{ marginTop: 10 }}><ErrorBox error={test.error} /></div>}
            {test.data && (
              <div className="list" style={{ marginTop: 12 }}>
                {test.data.steps.map((st, i) => (
                  <div key={i} className="row" style={{ alignItems: 'flex-start' }}>
                    {st.ok ? <CheckCircle2 size={18} color="var(--good)" /> : <XCircle size={18} color="var(--bad)" />}
                    <div className="grow">
                      <div className="title">{st.name} <span className="faint small">· {st.ms} ms</span></div>
                      <div className="sub wrap">{st.detail}</div>
                      {!st.ok && <DiagnosticsView diagnostics={st.diagnostics} />}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {m && m.settings.length > 0 && (
            <div className="card">
              <div className="section-head" style={{ marginBottom: 8 }}><h2>Source settings</h2></div>
              {m.settings.map((d) => {
                const v = s.settings[d.key] ?? d.default;
                return (
                  <div key={d.key} className="field">
                    <label className="label">{d.label}</label>
                    {d.type === 'boolean' ? (
                      <Switch checked={!!v} onChange={(x) => patch.mutate({ settings: { [d.key]: x } })} />
                    ) : d.type === 'select' ? (
                      <select className="select" value={String(v ?? '')} onChange={(e) => patch.mutate({ settings: { [d.key]: e.target.value } })}>
                        {d.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    ) : (
                      <input className="input" type={d.type === 'number' ? 'number' : 'text'} defaultValue={String(v ?? '')} onBlur={(e) => patch.mutate({ settings: { [d.key]: e.target.value } })} />
                    )}
                    {d.description && <div className="hint">{d.description}</div>}
                  </div>
                );
              })}
            </div>
          )}

          {s.kind === 'declarative' && (
            <div className="card">
              <div className="section-head" style={{ marginBottom: 8 }}><h2>Updates</h2></div>
              <div className="inline">
                <span style={{ flex: 1 }}>Check this source for new chapters</span>
                <Switch checked={s.updateEnabled} onChange={(v) => patch.mutate({ updateEnabled: v })} />
              </div>
              <div className="field" style={{ marginTop: 12, marginBottom: 0 }}>
                <label className="label">Minimum hours between checks (empty = global setting)</label>
                <input className="input" type="number" min={0} step={1} defaultValue={s.updateIntervalHours ?? ''} onBlur={(e) => patch.mutate({ updateIntervalHours: e.target.value === '' ? null : Number(e.target.value) })} />
              </div>
            </div>
          )}

          {s.kind === 'declarative' && (
            <button
              className="btn danger"
              onClick={async () => {
                if (await confirm({ title: `Remove ${s.name}?`, message: 'Novels from this source stay in your library and downloaded chapters remain readable, but nothing new can be fetched until it is reinstalled.', confirm: 'Remove', danger: true })) remove.mutate();
              }}
            >
              <Trash2 /> Remove source
            </button>
          )}
        </div>
      )}

      {tab === 'logs' && (
        <>
          <div className="inline" style={{ marginBottom: 10 }}>
            <span className="small muted" style={{ flex: 1 }}>Errors and warnings from this source, newest first.</span>
            <button className="btn sm" onClick={() => clearLogs.mutate()}>Clear</button>
          </div>
          {logs.isLoading ? <Spinner center /> : !logs.data?.length ? (
            <div className="card muted small">Nothing logged. Failed searches, unreadable chapters and extraction warnings appear here with full diagnostics.</div>
          ) : (
            <div className="list">
              {logs.data.map((l) => (
                <div key={l.id} className="row" style={{ alignItems: 'flex-start' }}>
                  {l.ok ? <CheckCircle2 size={18} color="var(--warn)" /> : <XCircle size={18} color="var(--bad)" />}
                  <div className="grow">
                    <div className="title">{l.operation}{l.code ? ` · ${l.code}` : ''} <span className="faint small">· {timeAgo(l.createdAt)}{l.durationMs ? ` · ${l.durationMs} ms` : ''}</span></div>
                    <div className="sub wrap">{l.message}</div>
                    {l.url && <div className="sub mono">{l.url}</div>}
                    <DiagnosticsView diagnostics={l.diagnostics} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {tab === 'access' && <SourceAccess source={s} />}

      {tab === 'definition' && s.definition && <DefinitionEditor source={s} onSaved={invalidate} />}
    </>
  );
}

/** Edit a declarative source in place: validate, save (re-installs it), download a copy. */
function DefinitionEditor({ source, onSaved }: { source: Source; onSaved: () => void }) {
  const nav = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const original = source.definition ?? '';
  const [text, setText] = useState(original);
  const [errors, setErrors] = useState<string[]>([]);
  const [valid, setValid] = useState<string | null>(null);
  const dirty = text !== original;
  const check = useMutation({
    mutationFn: () => api.post<{ errors: string[]; manifest?: { name: string; id: string; version: string } }>('/sources/check', { text }),
    onSuccess: (r) => {
      setErrors(r.errors);
      setValid(r.errors.length ? null : `Valid: ${r.manifest?.name} (${r.manifest?.id})`);
    },
  });
  const save = useMutation({
    mutationFn: () => api.post<Source>('/sources', { text, allowDowngrade: true }),
    onSuccess: (s) => {
      toast(`Saved ${s.name} v${s.version}`, 'success');
      onSaved();
      if (s.id !== source.id) nav(`/extensions/${encodeURIComponent(s.id)}`, { replace: true });
    },
    onError: (e: any) => setErrors(String(e.message).replace(/^Invalid source definition:\n- /, '').split('\n- ').filter(Boolean)),
  });
  const onSave = async () => {
    const r = await check.mutateAsync();
    if (r.errors.length) return;
    if (r.manifest && r.manifest.id !== source.id && !(await confirm({ title: 'Save as a new source?', message: `The id changed to "${r.manifest.id}", so this is installed as a separate source. "${source.id}" stays installed.`, confirm: 'Save as new' }))) return;
    if (source.origin !== 'custom' && r.manifest?.id === source.id && !(await confirm({ title: 'Edit an installed source?', message: 'Saving makes this your own copy: automatic repository updates will no longer replace it. Reinstall it from Extensions › Browse to go back to the repository version.', confirm: 'Save' }))) return;
    save.mutate();
  };
  const download = () => {
    const blob = new Blob([text], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${source.id}.${text.trim().startsWith('{') ? 'json' : 'yaml'}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <div className="stack">
      <p className="small muted" style={{ margin: 0 }}>
        Edit the definition and save to apply it straight away. Run the test on the Overview tab afterwards. The format is described in docs/PLUGIN_GUIDE.md.
      </p>
      <textarea
        className="textarea"
        style={{ minHeight: '55vh' }}
        value={text}
        spellCheck={false}
        onChange={(e) => (setText(e.target.value), setErrors([]), setValid(null))}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 's') (e.preventDefault(), onSave());
          if (e.key === 'Tab' && !e.shiftKey) {
            e.preventDefault();
            const el = e.currentTarget;
            const { selectionStart: a, selectionEnd: b } = el;
            setText(text.slice(0, a) + '  ' + text.slice(b));
            requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
          }
        }}
        aria-label="Source definition"
      />
      {errors.length > 0 && <ErrorBox error={{ code: 'INVALID_DEFINITION', message: errors.join('\n') }} />}
      {valid && <p className="small" style={{ color: 'var(--good)', margin: 0 }}>{valid}</p>}
      <div className="inline">
        <button className="btn" onClick={download}><Download /> Download</button>
        <button className="btn" onClick={() => (setText(original), setErrors([]), setValid(null))} disabled={!dirty}><RotateCcw /> Revert</button>
        <span className="spacer" />
        <button className="btn" onClick={() => check.mutate()} disabled={check.isPending}>Validate</button>
        <button className="btn primary" onClick={onSave} disabled={!dirty || save.isPending || check.isPending}>{save.isPending ? <Spinner /> : <Save />} Save</button>
      </div>
    </div>
  );
}
