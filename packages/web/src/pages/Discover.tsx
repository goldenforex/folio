import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Compass, Globe, Plus, Search as SearchIcon } from 'lucide-react';
import { api, qs, type Novel, type SearchHit, type Source, type WorkGroup } from '../api';
import { CoverCard, Empty, ErrorBox, Sheet, Spinner, TopBar, useErrorToast, useOnScreen } from '../components/ui';

type Mode = 'popular' | 'latest' | 'genre' | 'search';

function useOpenHit() {
  const nav = useNavigate();
  const onError = useErrorToast();
  return useMutation({
    mutationFn: (h: SearchHit) =>
      h.novelId ? Promise.resolve({ novel: { id: h.novelId } as Novel }) : api.post<{ novel: Novel }>('/novels/open', { sourceId: h.sourceId, url: h.url, title: h.title, coverUrl: h.coverUrl, author: h.author, description: h.description }),
    onSuccess: (r) => nav(`/novel/${r.novel.id}`),
    onError,
  });
}

function SourceBrowser({ source, query }: { source: Source; query: string }) {
  const caps = source.manifest!.capabilities;
  const initial: Mode = query ? 'search' : caps.popular ? 'popular' : caps.latest ? 'latest' : caps.genres ? 'genre' : 'search';
  const [mode, setMode] = useState<Mode>(initial);
  const [genre, setGenre] = useState(source.manifest?.genres?.[0]?.value ?? '');
  useEffect(() => setMode(query ? 'search' : initial), [query, source.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = useOpenHit();

  const path = (page: number) => {
    const id = encodeURIComponent(source.id);
    if (mode === 'search') return `/sources/${id}/search${qs({ q: query, page })}`;
    if (mode === 'genre') return `/sources/${id}/genre/${encodeURIComponent(genre)}${qs({ page })}`;
    return `/sources/${id}/listing/${mode}${qs({ page })}`;
  };
  const enabled = mode !== 'search' || !!query;
  const res = useInfiniteQuery({
    queryKey: ['browse', source.id, mode, genre, query],
    queryFn: ({ pageParam }) => api.get<{ items: SearchHit[]; hasNext: boolean }>(path(pageParam)),
    initialPageParam: 1,
    getNextPageParam: (last, all) => (last.hasNext ? all.length + 1 : undefined),
    enabled,
  });
  const more = useOnScreen<HTMLDivElement>(() => res.fetchNextPage(), !!res.hasNextPage && !res.isFetchingNextPage);
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (res.data?.pages.flatMap((p) => p.items) ?? []).filter((i) => (seen.has(i.url) ? false : (seen.add(i.url), true)));
  }, [res.data]);

  return (
    <>
      <div className="tabs">
        {caps.popular && <button className={mode === 'popular' ? 'active' : ''} onClick={() => setMode('popular')}>Popular</button>}
        {caps.latest && <button className={mode === 'latest' ? 'active' : ''} onClick={() => setMode('latest')}>Latest</button>}
        {caps.genres && <button className={mode === 'genre' ? 'active' : ''} onClick={() => setMode('genre')}>Genres</button>}
        {caps.search && query && <button className={mode === 'search' ? 'active' : ''} onClick={() => setMode('search')}>Search</button>}
      </div>
      {mode === 'genre' && (
        <div className="chips">
          {source.manifest?.genres?.map((g) => (
            <button key={g.value} className={`chip ${genre === g.value ? 'active' : ''}`} onClick={() => setGenre(g.value)}>
              {g.name}
            </button>
          ))}
        </div>
      )}
      {!enabled ? (
        <Empty icon={<SearchIcon />} title={caps.search ? 'Search this source' : 'This source cannot search'}>
          {caps.search ? 'Type a title or author above.' : 'Paste a novel link on the Home screen instead.'}
        </Empty>
      ) : res.isLoading ? (
        <Spinner center />
      ) : res.error ? (
        <ErrorBox error={res.error} action={<button className="btn sm" onClick={() => res.refetch()}>Retry</button>} />
      ) : !items.length ? (
        <Empty title="No novels found" />
      ) : (
        <>
          <div className="cover-grid">
            {items.map((h) => (
              <CoverCard key={h.url} title={h.title} coverUrl={h.coverUrl} referer={source.baseUrl} sub={h.latestChapter ?? h.author} inLibrary={h.inLibrary} onClick={() => open.mutate(h)} />
            ))}
          </div>
          <div ref={more} className="center">{res.isFetchingNextPage && <div className="spinner" />}</div>
        </>
      )}
    </>
  );
}

function GlobalSearch({ query }: { query: string }) {
  const open = useOpenHit();
  const [pick, setPick] = useState<WorkGroup | null>(null);
  const res = useQuery({
    queryKey: ['global-search', query],
    queryFn: () => api.get<{ groups: WorkGroup[]; perSource: Array<{ sourceId: string; sourceName: string; count: number; error?: { code: string; message: string } }> }>(`/search${qs({ q: query })}`),
    enabled: !!query,
    staleTime: 120_000,
  });
  if (!query)
    return (
      <Empty icon={<Compass />} title="Search every source at once">
        Results from all enabled sources are merged, and the same novel found on several sites is shown once.
      </Empty>
    );
  if (res.isLoading) return <Spinner center />;
  if (res.error) return <ErrorBox error={res.error} />;
  const r = res.data!;
  const failed = r.perSource.filter((p) => p.error);
  return (
    <>
      <div className="chips">
        {r.perSource.map((p) => (
          <span key={p.sourceId} className={`tag ${p.error ? 'bad' : p.count ? 'accent' : ''}`} title={p.error?.message}>
            {p.sourceName}: {p.error ? p.error.code : p.count}
          </span>
        ))}
      </div>
      {failed.length > 0 && <p className="small faint" style={{ marginTop: 0 }}>{failed.map((f) => `${f.sourceName}: ${f.error!.message}`).join(' · ')}</p>}
      {!r.groups.length ? (
        <Empty title={`No results for “${query}”`}>{r.perSource.length ? 'Try a shorter title.' : 'No enabled source supports search. Install one in Extensions.'}</Empty>
      ) : (
        <div className="cover-grid">
          {r.groups.map((g) => (
            <CoverCard
              key={g.key + g.hits[0].sourceId}
              title={g.title}
              coverUrl={g.coverUrl}
              sub={g.hits.length > 1 ? `${g.hits.length} sources` : g.hits[0].sourceName}
              inLibrary={g.hits.some((h) => h.inLibrary)}
              onClick={() => (g.hits.length > 1 ? setPick(g) : open.mutate(g.hits[0]))}
            />
          ))}
        </div>
      )}
      {pick && (
        <Sheet title={pick.title} onClose={() => setPick(null)}>
          <p className="muted small" style={{ marginTop: 0 }}>Available from {pick.hits.length} sources. Choose where to read it:</p>
          <div className="list">
            {pick.hits.map((h) => (
              <div key={h.sourceId + h.url} className="row clickable" onClick={() => open.mutate(h)}>
                <Globe size={18} className="muted" />
                <div className="grow">
                  <div className="title">{h.sourceName}</div>
                  <div className="sub">{h.latestChapter ?? h.url}</div>
                </div>
                {h.inLibrary && <span className="tag accent">In library</span>}
              </div>
            ))}
          </div>
        </Sheet>
      )}
    </>
  );
}

export default function Discover() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const [input, setInput] = useState(params.get('q') ?? '');
  const query = params.get('q') ?? '';
  const sourceId = params.get('source') ?? '';
  const sources = useQuery({ queryKey: ['sources'], queryFn: () => api.get<Source[]>('/sources') });
  const browsable = (sources.data ?? []).filter((s) => s.enabled && s.kind === 'declarative' && s.manifest && !s.broken);
  const selected = browsable.find((s) => s.id === sourceId);

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k);
    setParams(next, { replace: true });
  };

  return (
    <>
      <TopBar title="Discover">
        <button className="btn sm" onClick={() => nav('/discover/add')}>
          <Plus /> Add website
        </button>
      </TopBar>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          set({ q: input.trim() });
        }}
        style={{ marginBottom: 12 }}
      >
        <div className="search-field">
          <SearchIcon />
          <input className="input" placeholder={selected ? `Search ${selected.name}` : 'Search all sources'} value={input} onChange={(e) => setInput(e.target.value)} enterKeyHint="search" />
        </div>
      </form>
      <div className="chips">
        <button className={`chip ${!selected ? 'active' : ''}`} onClick={() => set({ source: '' })}>
          All sources
        </button>
        {browsable.map((s) => (
          <button key={s.id} className={`chip ${selected?.id === s.id ? 'active' : ''}`} onClick={() => set({ source: s.id })}>
            {s.name}
          </button>
        ))}
      </div>
      {sources.isLoading ? (
        <Spinner center />
      ) : !browsable.length ? (
        <Empty icon={<Compass />} title="No sources installed" action={<button className="btn primary" onClick={() => nav('/extensions')}>Open Extensions</button>}>
          Install a source plugin, or add any website with the source creator.
        </Empty>
      ) : selected ? (
        <SourceBrowser key={selected.id} source={selected} query={query} />
      ) : (
        <GlobalSearch query={query} />
      )}
    </>
  );
}
