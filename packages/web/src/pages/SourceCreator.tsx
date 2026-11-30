import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Play, Save, ScanSearch } from 'lucide-react';
import { api, type Diagnostics, type SiteAnalysis, type Source } from '../api';
import { DiagnosticsView, ErrorBox, Spinner, TopBar, useErrorToast, useToast } from '../components/ui';

type PreviewKind = 'novel' | 'chapterList' | 'chapter' | 'listing';
type PreviewResult = { ok: true; data: any; diagnostics: Diagnostics } | { ok: false; error: { code: string; message: string; diagnostics?: Diagnostics } };

interface RuleState {
  novel: { title: string; author: string; cover: string; description: string; genres: string; status: string };
  chapterList: { list: string; url: string; title: string; date: string; order: 'auto' | 'asc' | 'desc' };
  chapter: { content: string; title: string; remove: string; filters: string };
  listing: { list: string; url: string; title: string; cover: string };
}

const EMPTY: RuleState = {
  novel: { title: '', author: '', cover: '', description: '', genres: '', status: '' },
  chapterList: { list: '', url: '', title: '', date: '', order: 'auto' },
  chapter: { content: '', title: '', remove: '', filters: '' },
  listing: { list: '', url: '', title: '', cover: '' },
};

const EXPR_HINT = 'CSS selector (default), css:a@href, xpath://h1, meta:og:title, jsonld:Book.name, json:script#__NEXT_DATA__::path';

function clean<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && !(Array.isArray(v) && !v.length))) as Partial<T>;
}

function toRules(s: RuleState) {
  const n = s.novel;
  return {
    novel: clean({ title: n.title, author: n.author, cover: n.cover, description: n.description, status: n.status, genres: n.genres ? { select: n.genres, all: true } : '' }),
    chapterList: clean({ list: s.chapterList.list, url: s.chapterList.url, title: s.chapterList.title, date: s.chapterList.date, order: s.chapterList.order === 'auto' ? '' : s.chapterList.order }),
    chapter: clean({
      content: s.chapter.content,
      title: s.chapter.title,
      remove: s.chapter.remove.split(',').map((x) => x.trim()).filter(Boolean),
      filters: s.chapter.filters.split('\n').map((x) => x.trim()).filter(Boolean),
    }),
    listing: clean({ list: s.listing.list, url: s.listing.url, title: s.listing.title, cover: s.listing.cover }),
  };
}

function RuleInput({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <>
      <label className="label">{label}</label>
      <input className="input mono" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder ?? 'auto-detect'} spellCheck={false} />
    </>
  );
}

function Preview({ result, kind }: { result?: PreviewResult; kind: PreviewKind }) {
  if (!result) return null;
  if (!result.ok) return <div style={{ marginTop: 12 }}><ErrorBox error={result.error} /></div>;
  const d = result.data;
  let body: ReactNode;
  if (kind === 'novel') {
    body = (
      <dl className="kv">
        {(['title', 'author', 'status', 'coverUrl'] as const).map((k) => <><dt key={k}>{k}</dt><dd key={k + 'v'}>{d[k] || <span className="faint">—</span>}</dd></>)}
        <dt>genres</dt><dd>{d.genres?.join(', ') || <span className="faint">—</span>}</dd>
        <dt>description</dt><dd style={{ whiteSpace: 'pre-line' }}>{d.description?.slice(0, 400) || <span className="faint">—</span>}</dd>
      </dl>
    );
  } else if (kind === 'chapterList') {
    body = (
      <>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>{d.length} chapters found</div>
        {d.slice(0, 4).map((c: any) => <div key={c.url} className="small">#{c.number ?? '–'} {c.title} <span className="faint mono">{c.url}</span></div>)}
        {d.length > 6 && <div className="small faint">…</div>}
        {d.slice(-2).map((c: any) => d.length > 4 && <div key={c.url} className="small">#{c.number ?? '–'} {c.title}</div>)}
      </>
    );
  } else if (kind === 'chapter') {
    body = (
      <>
        <div style={{ fontWeight: 600 }}>{d.title}</div>
        <div className="small muted" style={{ marginBottom: 8 }}>{d.paragraphs} paragraphs · {d.wordCount} words{d.nextUrl ? ' · next link found' : ''}{d.prevUrl ? ' · previous link found' : ''}</div>
        <div className="preview-box">{d.text.slice(0, 1500)}{d.text.length > 1500 ? '…' : ''}</div>
      </>
    );
  } else {
    body = (
      <>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>{d.length} results</div>
        {d.slice(0, 6).map((n: any) => <div key={n.url} className="small">{n.title} <span className="faint mono">{n.url}</span></div>)}
      </>
    );
  }
  return (
    <div className="card" style={{ marginTop: 12, background: 'var(--surface-2)' }}>
      <div className="inline small" style={{ color: 'var(--good)', marginBottom: 8 }}><CheckCircle2 size={16} /> Extraction succeeded</div>
      {body}
      <DiagnosticsView diagnostics={result.diagnostics} />
    </div>
  );
}

export default function SourceCreator() {
  const nav = useNavigate();
  const toast = useToast();
  const onError = useErrorToast();
  const [url, setUrl] = useState('');
  const [analysis, setAnalysis] = useState<SiteAnalysis | null>(null);
  const [rules, setRules] = useState<RuleState>(EMPTY);
  const [urls, setUrls] = useState({ novel: '', chapter: '', listing: '' });
  const [search, setSearch] = useState({ url: '', method: 'GET' as 'GET' | 'POST', body: '', query: '' });
  const [meta, setMeta] = useState({ name: '', id: '', baseUrl: '', lang: 'en', perSeconds: 1 });
  const [previews, setPreviews] = useState<Partial<Record<PreviewKind | 'search', PreviewResult>>>({});

  const analyze = useMutation({
    mutationFn: (u: string) => api.post<{ ok: true; analysis: SiteAnalysis; claimedBy: string | null } | { ok: false; error: { code: string; message: string } }>('/discover/analyze', { url: u }),
    onSuccess: (r) => {
      if (!r.ok) {
        setAnalysis(null);
        return;
      }
      const a = r.analysis;
      setAnalysis(a);
      const s = a.suggestedRules ?? {};
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      setRules({
        novel: { ...EMPTY.novel, ...Object.fromEntries(Object.entries(s.novel ?? {}).map(([k, v]) => [k, str(v)])) },
        chapterList: { ...EMPTY.chapterList, list: str(s.chapterList?.list), url: str(s.chapterList?.url), title: str(s.chapterList?.title) },
        chapter: { ...EMPTY.chapter, content: str(s.chapter?.content) },
        listing: { ...EMPTY.listing, list: str(s.listing?.list) },
      });
      const firstChapter = a.chapterGroups[0]?.sample[0]?.url ?? '';
      setUrls({ novel: a.pageType === 'chapter' || a.pageType === 'listing' ? '' : a.url, chapter: a.pageType === 'chapter' ? a.url : firstChapter, listing: a.pageType === 'listing' ? a.url : '' });
      if (a.search) setSearch((x) => ({ ...x, url: a.search!.url, method: a.search!.method, body: a.search!.body ?? '' }));
      const u = new URL(a.url);
      const host = u.hostname.replace(/^www\./, '');
      setMeta((m) => ({ ...m, baseUrl: u.origin, name: m.name || host, id: m.id || `custom.${host.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}` }));
      setPreviews({});
    },
    onError,
  });

  const preview = useMutation({
    mutationFn: async (kind: PreviewKind | 'search') => {
      if (kind === 'search') {
        const template = { url: search.url.replace(meta.baseUrl, '{baseUrl}'), method: search.method, body: search.body || undefined };
        const r = await api.post<PreviewResult>('/discover/preview-search', { template, baseUrl: meta.baseUrl, query: search.query || 'a', rules: toRules(rules) });
        return { kind, r };
      }
      const target = kind === 'novel' || kind === 'chapterList' ? urls.novel : kind === 'chapter' ? urls.chapter : urls.listing;
      const r = await api.post<PreviewResult>('/discover/preview', { url: target, kind, rules: toRules(rules) });
      return { kind, r };
    },
    onSuccess: ({ kind, r }) => setPreviews((p) => ({ ...p, [kind]: r })),
    onError,
  });

  const payload = useMemo(() => {
    const searchUrl = search.url ? search.url.replace(meta.baseUrl, '{baseUrl}').replace(/=(?:%7Bquery%7D|\{query\})/i, '={query}') : '';
    return {
      id: meta.id,
      name: meta.name,
      baseUrl: meta.baseUrl,
      lang: meta.lang,
      rules: toRules(rules),
      search: searchUrl ? { url: searchUrl, method: search.method, body: search.body || undefined } : undefined,
      rateLimit: { requests: 1, perSeconds: meta.perSeconds },
    };
  }, [rules, search, meta]);

  const build = useMutation({ mutationFn: () => api.post<{ definition?: unknown; errors: string[] }>('/discover/build', payload) });
  const save = useMutation({
    mutationFn: () => api.post<Source>('/discover/save', payload),
    onSuccess: (s) => {
      toast(`Saved ${s.name}`, 'success');
      nav(`/extensions/${encodeURIComponent(s.id)}`);
    },
    onError,
  });

  const set = <K extends keyof RuleState>(section: K, key: keyof RuleState[K], value: string) => setRules((r) => ({ ...r, [section]: { ...r[section], [key]: value } }));
  const result = analyze.data;

  return (
    <>
      <TopBar title="Add a website" back />
      <p className="muted small" style={{ marginTop: 0, lineHeight: 1.55 }}>
        Paste the address of a novel's page (or one chapter) on a public site you are allowed to read. Folio inspects the page, suggests extraction rules, lets you test and adjust them, and saves the result as a custom source plugin.
      </p>

      <form className="card" onSubmit={(e) => (e.preventDefault(), url.trim() && analyze.mutate(url.trim()))}>
        <div className="step"><span className="step-n">1</span><strong>Inspect a page</strong></div>
        <div className="inline" style={{ flexWrap: 'nowrap' }}>
          <input className="input" placeholder="https://example.com/novel/some-title/" value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" />
          <button className="btn primary" disabled={!url.trim() || analyze.isPending}>{analyze.isPending ? <Spinner /> : <ScanSearch />} Analyse</button>
        </div>
      </form>

      {result && !result.ok && <div style={{ marginTop: 12 }}><ErrorBox error={result.error} title="The page could not be inspected" /></div>}

      {analysis && (
        <>
          <div className="card" style={{ marginTop: 12 }}>
            <div className="inline" style={{ marginBottom: 10 }}>
              <strong style={{ flex: 1 }}>{analysis.title || analysis.url}</strong>
              <span className={`tag ${analysis.pageType === 'unknown' ? 'warn' : 'accent'}`}>{analysis.pageType === 'unknown' ? 'Unrecognised page' : `${analysis.pageType} page · ${Math.round(analysis.confidence * 100)}%`}</span>
            </div>
            {result?.ok && result.claimedBy && <p className="small" style={{ marginTop: 0 }}>Already handled by the installed source <strong>{result.claimedBy}</strong>.</p>}
            {analysis.blocked && <ErrorBox error={{ code: analysis.blocked.code, message: analysis.blocked.reason }} />}
            {analysis.issues.map((i) => <div key={i} className="inline small" style={{ color: 'var(--warn)', marginTop: 4, flexWrap: 'nowrap', alignItems: 'flex-start' }}><AlertTriangle size={15} style={{ flex: 'none', marginTop: 2 }} /> {i}</div>)}
            <div className="grid-2" style={{ marginTop: 12 }}>
              <div>
                <div className="label">Detected metadata</div>
                {analysis.novel ? (
                  <dl className="kv">
                    <dt>Title</dt><dd>{analysis.novel.data.title} <span className="faint small">({analysis.novel.sources.title})</span></dd>
                    <dt>Author</dt><dd>{analysis.novel.data.author ?? '—'}</dd>
                    <dt>Status</dt><dd>{analysis.novel.data.status}</dd>
                    <dt>Genres</dt><dd>{analysis.novel.data.genres.join(', ') || '—'}</dd>
                  </dl>
                ) : <div className="small faint">{analysis.novelError ?? 'None'}</div>}
              </div>
              <div>
                <div className="label">Chapter links</div>
                {analysis.chapterGroups.length ? analysis.chapterGroups.slice(0, 3).map((g) => (
                  <button key={g.selector} className="btn sm" style={{ margin: '0 6px 6px 0' }} onClick={() => setRules((r) => ({ ...r, chapterList: { ...r.chapterList, list: `${g.selector} a`, url: 'css:self@href', title: 'css:self' } }))}>
                    {g.chapterLike} links · <span className="mono" style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis' }}>{g.selector}</span>
                  </button>
                )) : <div className="small faint">No chapter links detected</div>}
                <div className="label" style={{ marginTop: 10 }}>Chapter text</div>
                <div className="small">{analysis.content ? `${analysis.content.words} words via ${analysis.content.strategy}` : <span className="faint">{analysis.contentError ?? 'Not a chapter page'}</span>}</div>
              </div>
            </div>
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <div className="step"><span className="step-n">2</span><strong>Adjust and test the rules</strong></div>
            <p className="hint" style={{ marginTop: 0 }}>Leave a field empty to use automatic detection. Expressions: {EXPR_HINT}. A trailing @attr reads an attribute.</p>

            <h4 style={{ margin: '16px 0 8px' }}>Novel page</h4>
            <div className="rule-grid">
              <label className="label">Test URL</label>
              <input className="input mono" value={urls.novel} onChange={(e) => setUrls({ ...urls, novel: e.target.value })} placeholder="URL of a novel page" />
              <RuleInput label="Title" value={rules.novel.title} onChange={(v) => set('novel', 'title', v)} />
              <RuleInput label="Author" value={rules.novel.author} onChange={(v) => set('novel', 'author', v)} />
              <RuleInput label="Cover" value={rules.novel.cover} onChange={(v) => set('novel', 'cover', v)} placeholder="auto-detect (e.g. .cover img@src)" />
              <RuleInput label="Description" value={rules.novel.description} onChange={(v) => set('novel', 'description', v)} />
              <RuleInput label="Genres" value={rules.novel.genres} onChange={(v) => set('novel', 'genres', v)} placeholder="auto-detect (all matches are used)" />
              <RuleInput label="Status" value={rules.novel.status} onChange={(v) => set('novel', 'status', v)} />
            </div>
            <button className="btn sm" style={{ marginTop: 10 }} disabled={!urls.novel || preview.isPending} onClick={() => preview.mutate('novel')}><Play /> Preview metadata</button>
            <Preview result={previews.novel} kind="novel" />

            <h4 style={{ margin: '22px 0 8px' }}>Chapter list</h4>
            <div className="rule-grid">
              <RuleInput label="Items" value={rules.chapterList.list} onChange={(v) => set('chapterList', 'list', v)} placeholder="auto-detect (e.g. ul.chapters li)" />
              <RuleInput label="Link" value={rules.chapterList.url} onChange={(v) => set('chapterList', 'url', v)} placeholder="a@href" />
              <RuleInput label="Title" value={rules.chapterList.title} onChange={(v) => set('chapterList', 'title', v)} placeholder="a" />
              <RuleInput label="Date" value={rules.chapterList.date} onChange={(v) => set('chapterList', 'date', v)} placeholder="optional, e.g. time@datetime" />
              <label className="label">Page order</label>
              <select className="select" value={rules.chapterList.order} onChange={(e) => set('chapterList', 'order', e.target.value)}>
                <option value="auto">Detect automatically</option>
                <option value="asc">Oldest first</option>
                <option value="desc">Newest first</option>
              </select>
            </div>
            <button className="btn sm" style={{ marginTop: 10 }} disabled={!urls.novel || preview.isPending} onClick={() => preview.mutate('chapterList')}><Play /> Preview chapter list</button>
            <Preview result={previews.chapterList} kind="chapterList" />

            <h4 style={{ margin: '22px 0 8px' }}>Chapter text</h4>
            <div className="rule-grid">
              <label className="label">Test URL</label>
              <input className="input mono" value={urls.chapter} onChange={(e) => setUrls({ ...urls, chapter: e.target.value })} placeholder="URL of one chapter" />
              <RuleInput label="Content" value={rules.chapter.content} onChange={(v) => set('chapter', 'content', v)} placeholder="auto-detect (e.g. #chapter-content)" />
              <RuleInput label="Title" value={rules.chapter.title} onChange={(v) => set('chapter', 'title', v)} />
              <RuleInput label="Remove" value={rules.chapter.remove} onChange={(v) => set('chapter', 'remove', v)} placeholder=".ads, .share (comma separated)" />
              <label className="label">Drop lines</label>
              <textarea className="textarea" style={{ minHeight: 64 }} value={rules.chapter.filters} onChange={(e) => set('chapter', 'filters', e.target.value)} placeholder={'^Translator:\nRead more at'} />
            </div>
            <button className="btn sm" style={{ marginTop: 10 }} disabled={!urls.chapter || preview.isPending} onClick={() => preview.mutate('chapter')}><Play /> Preview chapter</button>
            <Preview result={previews.chapter} kind="chapter" />

            <h4 style={{ margin: '22px 0 8px' }}>Search (optional)</h4>
            <div className="rule-grid">
              <label className="label">URL template</label>
              <input className="input mono" value={search.url} onChange={(e) => setSearch({ ...search, url: e.target.value })} placeholder="https://example.com/?s={query}" />
              <label className="label">Method</label>
              <select className="select" value={search.method} onChange={(e) => setSearch({ ...search, method: e.target.value as 'GET' | 'POST' })}>
                <option>GET</option>
                <option>POST</option>
              </select>
              {search.method === 'POST' && (<><label className="label">Body</label><input className="input mono" value={search.body} onChange={(e) => setSearch({ ...search, body: e.target.value })} placeholder="keyword={query}" /></>)}
              <RuleInput label="Result items" value={rules.listing.list} onChange={(v) => set('listing', 'list', v)} placeholder="auto-detect result cards" />
              <RuleInput label="Result title" value={rules.listing.title} onChange={(v) => set('listing', 'title', v)} placeholder="auto" />
              <label className="label">Test query</label>
              <input className="input" value={search.query} onChange={(e) => setSearch({ ...search, query: e.target.value })} placeholder="a title to search for" />
            </div>
            <button className="btn sm" style={{ marginTop: 10 }} disabled={!search.url || !meta.baseUrl || preview.isPending} onClick={() => preview.mutate('search')}><Play /> Test search</button>
            <Preview result={previews.search} kind="listing" />
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <div className="step"><span className="step-n">3</span><strong>Save as a source</strong></div>
            <div className="grid-2">
              <div className="field"><label className="label">Name</label><input className="input" value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} /></div>
              <div className="field"><label className="label">Id</label><input className="input mono" value={meta.id} onChange={(e) => setMeta({ ...meta, id: e.target.value })} /></div>
              <div className="field"><label className="label">Base URL</label><input className="input mono" value={meta.baseUrl} onChange={(e) => setMeta({ ...meta, baseUrl: e.target.value })} /></div>
              <div className="field">
                <label className="label">Language · speed limit</label>
                <div className="inline" style={{ flexWrap: 'nowrap' }}>
                  <input className="input" style={{ width: 80 }} value={meta.lang} onChange={(e) => setMeta({ ...meta, lang: e.target.value })} />
                  <select className="select" value={meta.perSeconds} onChange={(e) => setMeta({ ...meta, perSeconds: Number(e.target.value) })}>
                    <option value={1}>1 request / second</option>
                    <option value={2}>1 request / 2 seconds</option>
                    <option value={5}>1 request / 5 seconds</option>
                  </select>
                </div>
              </div>
            </div>
            {build.data?.errors?.length ? <ErrorBox error={{ code: 'INVALID_DEFINITION', message: build.data.errors.join('; ') }} /> : null}
            {build.data?.definition ? <pre className="code" style={{ marginBottom: 12 }}>{JSON.stringify(build.data.definition, null, 2)}</pre> : null}
            <div className="inline">
              <button className="btn" onClick={() => build.mutate()}>Show definition</button>
              <span className="spacer" />
              <button className="btn primary" onClick={() => save.mutate()} disabled={!meta.name || !meta.id || !meta.baseUrl || save.isPending}><Save /> Save source</button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
