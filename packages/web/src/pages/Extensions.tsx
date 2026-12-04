import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowUpCircle, Download, FileUp, FlaskConical, Plus, Puzzle, Trash2, Wand2 } from 'lucide-react';
import { api, type RepoEntry, type Source } from '../api';
import { Empty, ErrorBox, Sheet, Spinner, Switch, TopBar, useConfirm, useErrorToast, useToast } from '../components/ui';
import { timeAgo } from '../hooks';

export function SourceIcon({ name }: { name: string }) {
  const letters = name.replace(/\(.*?\)/g, '').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return <div className="source-icon">{letters || '?'}</div>;
}

function health(s: Source): { tone: 'good' | 'bad' | 'warn' | ''; text: string } {
  if (s.broken) return { tone: 'bad', text: 'Broken' };
  if (!s.enabled) return { tone: '', text: 'Disabled' };
  if (s.lastErrorAt && (!s.lastOkAt || s.lastErrorAt > s.lastOkAt)) return { tone: 'warn', text: 'Last call failed' };
  if (s.lastOkAt) return { tone: 'good', text: `OK ${timeAgo(s.lastOkAt)}` };
  return { tone: '', text: 'Not used yet' };
}

function Installed() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const onError = useErrorToast();
  const q = useQuery({ queryKey: ['sources'], queryFn: () => api.get<Source[]>('/sources') });
  const toggle = useMutation({
    mutationFn: (s: Source) => api.patch(`/sources/${encodeURIComponent(s.id)}`, { enabled: !s.enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['sources'] }),
    onError,
  });
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  const list = q.data!;
  const declarative = list.filter((s) => s.kind === 'declarative');
  return (
    <>
      {!declarative.length && (
        <Empty icon={<Puzzle />} title="No sources installed">
          Open the Browse tab to install a bundled source, paste a source definition, or create one for any website.
        </Empty>
      )}
      <div className="list">
        {list.map((s) => {
          const h = health(s);
          return (
            <div key={s.id} className="row clickable" onClick={() => nav(`/extensions/${encodeURIComponent(s.id)}`)}>
              <SourceIcon name={s.name} />
              <div className="grow">
                <div className="title">{s.name}</div>
                <div className="sub">
                  {s.lang.toUpperCase()} · v{s.version} · {s.kind === 'builtin' ? 'built-in' : s.origin === 'bundled' ? 'bundled' : s.origin.startsWith('repository:') ? 'repository' : 'custom'}
                  {h.text && <> · <span style={{ color: h.tone === 'good' ? 'var(--good)' : h.tone === 'bad' ? 'var(--bad)' : h.tone === 'warn' ? 'var(--warn)' : undefined }}>{h.text}</span></>}
                </div>
              </div>
              {s.broken && <AlertTriangle size={18} color="var(--bad)" />}
              <div onClick={(e) => e.stopPropagation()}>
                <Switch checked={s.enabled} onChange={() => toggle.mutate(s)} label={`Enable ${s.name}`} />
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

function Browse() {
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const [filter, setFilter] = useState('');
  const q = useQuery({ queryKey: ['repo-available'], queryFn: () => api.get<RepoEntry[]>('/repositories/available') });
  const install = useMutation({
    mutationFn: (e: RepoEntry) => api.post<Source>('/repositories/install', { repository: e.repository, id: e.id }),
    onSuccess: (s) => {
      toast(`Installed ${s.name}`, 'success');
      qc.invalidateQueries({ queryKey: ['repo-available'] });
      qc.invalidateQueries({ queryKey: ['sources'] });
    },
    onError,
  });
  const updateAll = useMutation({
    mutationFn: () => api.post<Array<{ id: string; ok: boolean; error?: string }>>('/sources/update-all', {}),
    onSuccess: (r) => {
      toast(r.length ? `Updated ${r.filter((x) => x.ok).length} of ${r.length} sources` : 'All sources are up to date', 'success');
      qc.invalidateQueries({ queryKey: ['repo-available'] });
      qc.invalidateQueries({ queryKey: ['sources'] });
    },
    onError,
  });
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  const list = q.data!.filter((e) => !filter || `${e.name} ${e.description ?? ''} ${e.lang}`.toLowerCase().includes(filter.toLowerCase()));
  const updates = q.data!.filter((e) => e.updateAvailable).length;
  return (
    <>
      <div className="inline" style={{ marginBottom: 12, flexWrap: 'nowrap' }}>
        <div className="search-field">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
          <input className="input" placeholder="Search sources" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        {updates > 0 && (
          <button className="btn primary" onClick={() => updateAll.mutate()} disabled={updateAll.isPending}><ArrowUpCircle /> Update {updates}</button>
        )}
      </div>
      {!list.length ? (
        <Empty title="No sources found">Add a repository in the Repositories tab, or create a source for a website.</Empty>
      ) : (
        <div className="list">
          {list.map((e) => (
            <div key={e.repository + e.id} className="row">
              <SourceIcon name={e.name} />
              <div className="grow">
                <div className="title">{e.name}</div>
                <div className="sub wrap">{e.lang.toUpperCase()} · v{e.version} · {e.description}</div>
              </div>
              {e.installedVersion && !e.updateAvailable ? (
                <span className="tag good">Installed</span>
              ) : (
                <button className="btn sm" onClick={() => install.mutate(e)} disabled={install.isPending}>
                  {e.updateAvailable ? <><ArrowUpCircle /> Update</> : <><Download /> Install</>}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Repositories() {
  const qc = useQueryClient();
  const onError = useErrorToast();
  const toast = useToast();
  const [url, setUrl] = useState('');
  const q = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Array<{ url: string; name: string | null }>>('/repositories') });
  const add = useMutation({
    mutationFn: (u: string) => api.post<{ name: string }>('/repositories', { url: u }),
    onSuccess: (r) => {
      toast(`Added ${r.name}`, 'success');
      setUrl('');
      qc.invalidateQueries({ queryKey: ['repositories'] });
      qc.invalidateQueries({ queryKey: ['repo-available'] });
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (u: string) => api.del(`/repositories?url=${encodeURIComponent(u)}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['repositories'] });
      qc.invalidateQueries({ queryKey: ['repo-available'] });
    },
  });
  return (
    <>
      <form className="card" onSubmit={(e) => (e.preventDefault(), url.trim() && add.mutate(url.trim()))}>
        <label className="label">Add a repository</label>
        <div className="inline" style={{ flexWrap: 'nowrap' }}>
          <input className="input" placeholder="https://example.com/folio/index.json" value={url} onChange={(e) => setUrl(e.target.value)} />
          <button className="btn primary" disabled={!url.trim() || add.isPending}>Add</button>
        </div>
        <div className="hint">A repository is a JSON index of source definitions (see docs/PLUGIN_GUIDE.md). Only add repositories you trust; sources run in a sandbox and can only reach their own sites.</div>
      </form>
      <div className="list" style={{ marginTop: 12 }}>
        {q.data?.map((r) => (
          <div key={r.url} className="row">
            <div className="grow">
              <div className="title">{r.name ?? r.url}</div>
              <div className="sub">{r.url === 'bundled' ? 'Ships with Folio' : r.url}</div>
            </div>
            {r.url !== 'bundled' && <button className="icon-btn" onClick={() => remove.mutate(r.url)} aria-label="Remove repository"><Trash2 /></button>}
          </div>
        ))}
      </div>
    </>
  );
}

interface SourceTemplateInfo {
  id: string;
  name: string;
  description: string;
  params: Record<string, unknown>;
}

/** A minimal definition that extends a template: only the site details need filling in. */
export function templateStarter(t: SourceTemplateInfo): string {
  const params = Object.entries(t.params);
  return [
    'schema: folio-source/1',
    'id: my.site            # unique, lowercase, e.g. com.example',
    'name: My Site',
    'baseUrl: https://example.com',
    'lang: en',
    'version: 1.0.0',
    `extends: ${t.id}`,
    ...(params.length ? ['# Template settings (defaults shown). Change only what differs on this site:', 'params:', ...params.map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`)] : []),
    '',
  ].join('\n');
}

function AddSourceSheet({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [text, setText] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const file = useRef<HTMLInputElement>(null);
  const templates = useQuery({ queryKey: ['source-templates'], queryFn: () => api.get<SourceTemplateInfo[]>('/sources/templates'), staleTime: Infinity });
  const applyTemplate = async (id: string) => {
    const t = templates.data?.find((x) => x.id === id);
    if (!t) return;
    if (text.trim() && !(await confirm({ title: 'Replace the text?', message: 'The definition box will be replaced with a starter for this site template.', confirm: 'Replace' }))) return;
    setText(templateStarter(t));
    setErrors([]);
  };
  const check = useMutation({
    mutationFn: () => api.post<{ errors: string[]; manifest?: { name: string; id: string } }>('/sources/check', { text }),
    onSuccess: (r) => setErrors(r.errors.length ? r.errors : []),
  });
  const install = useMutation({
    mutationFn: (allowDowngrade: boolean) => api.post<Source>('/sources', { text, allowDowngrade }),
    onSuccess: (s) => {
      toast(`Installed ${s.name}`, 'success');
      qc.invalidateQueries({ queryKey: ['sources'] });
      onClose();
      nav(`/extensions/${encodeURIComponent(s.id)}`);
    },
    onError: async (e: any) => {
      if (e.code === 'DOWNGRADE' && (await confirm({ title: 'Install an older version?', message: e.message, confirm: 'Install anyway' }))) install.mutate(true);
      else setErrors(String(e.message).split('\n- ').filter(Boolean));
    },
  });
  return (
    <Sheet title="Add a source" onClose={onClose} wide>
      <p className="muted small" style={{ marginTop: 0 }}>
        Paste a source definition in JSON or YAML, or load it from a file. Definitions are validated before installation; scripts run in a sandbox without network or file access.
      </p>
      {!!templates.data?.length && (
        <div className="field">
          <label className="label">Start from a site template</label>
          <select className="select" value="" onChange={(e) => applyTemplate(e.target.value)}>
            <option value="">Choose the theme the site uses…</option>
            {templates.data.map((t) => <option key={t.id} value={t.id}>{t.name}: {t.description}</option>)}
          </select>
          <div className="hint">Many novel sites run on a common theme. Pick it, then fill in the site's name and address. See docs/PLUGIN_GUIDE.md for details.</div>
        </div>
      )}
      <textarea className="textarea" rows={14} value={text} onChange={(e) => (setText(e.target.value), setErrors([]))} placeholder={'schema: folio-source/1\nid: my.source\nname: My Source\nbaseUrl: https://example.com\nlang: en\nversion: 1.0.0\n…'} spellCheck={false} />
      <input ref={file} type="file" accept=".json,.yaml,.yml,.txt" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); }} />
      {errors.length > 0 && (
        <div className="error-box" style={{ marginTop: 10 }}>
          <div className="head"><AlertTriangle /><div className="msg">{errors.map((er, i) => <div key={i}>{er}</div>)}</div></div>
        </div>
      )}
      {check.data && !check.data.errors.length && <p className="small" style={{ color: 'var(--good)' }}>Valid definition: {check.data.manifest?.name} ({check.data.manifest?.id})</p>}
      <div className="inline" style={{ marginTop: 12 }}>
        <button className="btn" onClick={() => file.current?.click()}><FileUp /> Load file</button>
        <button className="btn" onClick={() => (onClose(), nav('/discover/add'))}><Wand2 /> Create from a website</button>
        <span className="spacer" />
        <button className="btn" onClick={() => check.mutate()} disabled={!text.trim()}>Validate</button>
        <button className="btn primary" onClick={() => install.mutate(false)} disabled={!text.trim() || install.isPending}>Install</button>
      </div>
    </Sheet>
  );
}

export default function Extensions() {
  const [tab, setTab] = useState<'installed' | 'browse' | 'repos'>('installed');
  const [adding, setAdding] = useState(false);
  const nav = useNavigate();
  return (
    <>
      <TopBar title="Extensions">
        <button className="btn sm" onClick={() => nav('/crawlers')}><FlaskConical /> Crawler lab</button>
        <button className="btn sm primary" onClick={() => setAdding(true)}><Plus /> Add source</button>
      </TopBar>
      <div className="tabs">
        <button className={tab === 'installed' ? 'active' : ''} onClick={() => setTab('installed')}>Installed</button>
        <button className={tab === 'browse' ? 'active' : ''} onClick={() => setTab('browse')}>Browse</button>
        <button className={tab === 'repos' ? 'active' : ''} onClick={() => setTab('repos')}>Repositories</button>
      </div>
      {tab === 'installed' ? <Installed /> : tab === 'browse' ? <Browse /> : <Repositories />}
      {adding && <AddSourceSheet onClose={() => setAdding(false)} />}
    </>
  );
}
