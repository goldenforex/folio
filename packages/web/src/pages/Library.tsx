import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownUp, FolderPlus, LayoutGrid, List as ListIcon, Library as LibraryIcon, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { api, qs, type Category, type Novel } from '../api';
import { Cover, CoverCard, Empty, ErrorBox, Sheet, Spinner, Switch, TopBar, useConfirm, useErrorToast, useToast } from '../components/ui';
import { STATUS_LABEL, timeAgo, useDebounced, useSettings } from '../hooks';

const SORTS: Array<[string, string]> = [
  ['lastRead', 'Last read'],
  ['lastUpdated', 'Recently updated'],
  ['added', 'Date added'],
  ['title', 'Title'],
  ['unread', 'Unread count'],
  ['progress', 'Progress'],
];

export default function Library() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const { settings, update } = useSettings();
  const [category, setCategory] = useState<string>('');
  const [status, setStatus] = useState<string>('');
  const [q, setQ] = useState('');
  const [unread, setUnread] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [sheet, setSheet] = useState<null | 'filter' | 'categories'>(null);
  const [newCat, setNewCat] = useState('');
  const query = useDebounced(q, 250);
  const sort = settings?.library.sort ?? 'lastRead';
  const display = settings?.library.display ?? 'grid';

  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api.get<Category[]>('/categories') });
  const lib = useQuery({
    queryKey: ['library', category, status, query, sort, unread, downloaded],
    queryFn: () => api.get<Novel[]>(`/library${qs({ category, status, q: query, sort, unread, downloaded })}`),
  });
  const refresh = useMutation({
    mutationFn: () => api.post('/updates/run', {}),
    onSuccess: () => toast('Checking sources for new chapters…'),
    onError,
  });
  const addCat = useMutation({
    mutationFn: (name: string) => api.post<Category>('/categories', { name }),
    onSuccess: () => {
      setNewCat('');
      qc.invalidateQueries({ queryKey: ['categories'] });
    },
    onError,
  });
  const delCat = useMutation({
    mutationFn: (id: number) => api.del(`/categories/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['categories'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      setCategory('');
    },
    onError,
  });

  const filtersOn = !!status || unread || downloaded;

  return (
    <>
      <TopBar title="Library">
        <button className="icon-btn" onClick={() => refresh.mutate()} aria-label="Check for updates" disabled={refresh.isPending}>
          <RefreshCw />
        </button>
        <button className={`icon-btn ${filtersOn ? 'active' : ''}`} onClick={() => setSheet('filter')} aria-label="Filter and sort">
          <SlidersHorizontal />
        </button>
        <button className="icon-btn" onClick={() => update({ library: { display: display === 'grid' ? 'list' : 'grid' } })} aria-label="Toggle layout">
          {display === 'grid' ? <ListIcon /> : <LayoutGrid />}
        </button>
      </TopBar>

      <div className="search-field" style={{ marginBottom: 12 }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        <input className="input" placeholder="Search your library" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      <div className="chips">
        <button className={`chip ${category === '' ? 'active' : ''}`} onClick={() => setCategory('')}>
          All
        </button>
        {cats.data?.map((c) => (
          <button key={c.id} className={`chip ${category === String(c.id) ? 'active' : ''}`} onClick={() => setCategory(String(c.id))}>
            {c.name} <span className="count">{c.count}</span>
          </button>
        ))}
        <button className={`chip ${category === 'none' ? 'active' : ''}`} onClick={() => setCategory('none')}>
          Uncategorised
        </button>
        <button className="chip" onClick={() => setSheet('categories')} aria-label="Manage categories">
          <FolderPlus size={15} /> Edit
        </button>
      </div>

      {lib.isLoading ? (
        <Spinner center />
      ) : lib.error ? (
        <ErrorBox error={lib.error} />
      ) : !lib.data?.length ? (
        q || filtersOn || category ? (
          <Empty title="Nothing matches">Try other filters or search terms.</Empty>
        ) : (
          <Empty icon={<LibraryIcon />} title="Your library is empty" action={<button className="btn primary" onClick={() => nav('/discover')}>Discover novels</button>}>
            Add novels from Discover or by pasting a link on the Home screen. They will be checked for new chapters automatically.
          </Empty>
        )
      ) : display === 'grid' ? (
        <div className="cover-grid">
          {lib.data.map((n) => (
            <CoverCard
              key={n.id}
              title={n.title}
              coverUrl={n.coverUrl}
              referer={n.url}
              sub={n.sourceName ?? n.sourceId}
              unread={settings?.library.showUnreadBadge !== false ? n.counts.unread : undefined}
              downloaded={n.counts.downloaded}
              progress={n.progress}
              onClick={() => nav(`/novel/${n.id}`)}
            />
          ))}
        </div>
      ) : (
        <div className="list">
          {lib.data.map((n) => (
            <div key={n.id} className="row clickable" onClick={() => nav(`/novel/${n.id}`)}>
              <div className="thumb">
                <Cover url={n.coverUrl} title="" referer={n.url} />
              </div>
              <div className="grow">
                <div className="title">{n.title}</div>
                <div className="sub">
                  {STATUS_LABEL[n.readingStatus]} · {n.counts.read}/{n.counts.total} read{n.lastReadAt ? ` · ${timeAgo(n.lastReadAt)}` : ''}
                </div>
                <div className="progress-bar" style={{ marginTop: 6, height: 4 }}>
                  <div style={{ width: `${Math.round(n.progress * 100)}%` }} />
                </div>
              </div>
              {n.counts.unread > 0 && <span className="badge">{n.counts.unread}</span>}
            </div>
          ))}
        </div>
      )}

      {sheet === 'filter' && (
        <Sheet title="Filter and sort" onClose={() => setSheet(null)}>
          <label className="label">Reading status</label>
          <div className="chips" style={{ flexWrap: 'wrap' }}>
            <button className={`chip ${!status ? 'active' : ''}`} onClick={() => setStatus('')}>
              Any
            </button>
            {Object.entries(STATUS_LABEL).map(([k, v]) => (
              <button key={k} className={`chip ${status === k ? 'active' : ''}`} onClick={() => setStatus(k)}>
                {v}
              </button>
            ))}
          </div>
          <div className="row" style={{ padding: '12px 0' }}>
            <div className="grow">Only with unread chapters</div>
            <Switch checked={unread} onChange={setUnread} />
          </div>
          <div className="row" style={{ padding: '12px 0' }}>
            <div className="grow">Only with downloads</div>
            <Switch checked={downloaded} onChange={setDownloaded} />
          </div>
          <label className="label" style={{ marginTop: 12 }}>
            <ArrowDownUp size={14} style={{ verticalAlign: -2 }} /> Sort by
          </label>
          <div className="chips" style={{ flexWrap: 'wrap' }}>
            {SORTS.map(([k, v]) => (
              <button key={k} className={`chip ${sort === k ? 'active' : ''}`} onClick={() => update({ library: { sort: k } })}>
                {v}
              </button>
            ))}
          </div>
        </Sheet>
      )}

      {sheet === 'categories' && (
        <Sheet title="Categories" onClose={() => setSheet(null)}>
          <form
            className="inline"
            style={{ flexWrap: 'nowrap', marginBottom: 12 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (newCat.trim()) addCat.mutate(newCat.trim());
            }}
          >
            <input className="input" placeholder="New category" value={newCat} onChange={(e) => setNewCat(e.target.value)} />
            <button className="btn primary" disabled={!newCat.trim()}>
              Add
            </button>
          </form>
          {cats.data?.length ? (
            <div className="list">
              {cats.data.map((c) => (
                <div key={c.id} className="row">
                  <div className="grow">
                    <div className="title">{c.name}</div>
                    <div className="sub">{c.count} novels</div>
                  </div>
                  <button
                    className="btn sm danger"
                    onClick={async () => {
                      if (await confirm({ title: `Delete "${c.name}"?`, message: 'Novels in it stay in your library.', confirm: 'Delete', danger: true })) delCat.mutate(c.id);
                    }}
                  >
                    Delete
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted small">No categories yet. Categories group novels in your library; a novel can be in several.</p>
          )}
        </Sheet>
      )}
    </>
  );
}
