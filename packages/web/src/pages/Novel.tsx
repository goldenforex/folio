import { Fragment, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownWideNarrow, ArrowUpNarrowWide, BookmarkPlus, BookOpen, Check, CheckCheck, CircleDashed, Download, ExternalLink, FileDown, Heart, HeartOff,
  Loader2, MoreVertical, RefreshCw, Trash2, X, Bookmark as BookmarkIcon,
} from 'lucide-react';
import { api, useImage, type Category, type Chapter, type NovelDetail } from '../api';
import { Cover, ErrorBox, Sheet, Spinner, Switch, TopBar, useConfirm, useErrorToast, useToast } from '../components/ui';
import { download, formatDate, NOVEL_STATUS_LABEL, STATUS_LABEL, timeAgo } from '../hooks';

type Filter = 'all' | 'unread' | 'downloaded';

function HeroBackground({ url, referer }: { url: string | null; referer: string }) {
  const src = useImage(url, referer);
  return src ? <div className="hero-bg" style={{ backgroundImage: `url("${src}")` }} /> : null;
}

export default function NovelPage() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [desc, setDesc] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const formats = useQuery({ queryKey: ['export-formats'], queryFn: () => api.get<Array<{ id: string; label: string }>>('/export/formats'), staleTime: 10 * 60_000 });
  const [menu, setMenu] = useState<null | 'more' | 'download' | 'export' | 'categories' | { chapter: Chapter }>(null);
  const [limit, setLimit] = useState(200);
  const [refreshErrors, setRefreshErrors] = useState<Array<{ operation: string; code: string; message: string; diagnostics?: any }>>([]);

  const q = useQuery({ queryKey: ['novel', id], queryFn: () => api.get<NovelDetail>(`/novels/${id}`) });
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api.get<Category[]>('/categories'), enabled: menu === 'categories' });
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['novel', id] });
    qc.invalidateQueries({ queryKey: ['library'] });
  };

  const refresh = useMutation({
    mutationFn: () => api.post<{ added: number[]; errors: typeof refreshErrors }>(`/novels/${id}/refresh`, {}),
    onSuccess: (r) => {
      setRefreshErrors(r.errors);
      toast(r.errors.length ? 'Refreshed with errors' : r.added.length ? `${r.added.length} new chapters` : 'Up to date', r.errors.length ? 'error' : 'success');
      invalidate();
    },
    onError,
  });
  const toggleLibrary = useMutation({
    mutationFn: (add: boolean) => (add ? api.post(`/library/${id}`, {}) : api.del(`/library/${id}`)),
    onSuccess: (_r, add) => {
      toast(add ? 'Added to library' : 'Removed from library', 'success');
      invalidate();
    },
    onError,
  });
  const patch = useMutation({ mutationFn: (b: Record<string, unknown>) => api.patch(`/novels/${id}`, b), onSuccess: invalidate, onError });
  const markRead = useMutation({ mutationFn: (b: { ids: number[]; read: boolean }) => api.post('/chapters/read', b), onSuccess: invalidate, onError });
  const markPrev = useMutation({ mutationFn: (cid: number) => api.post(`/chapters/${cid}/read-previous`, {}), onSuccess: invalidate, onError });
  const enqueue = useMutation({
    mutationFn: (b: { chapterIds?: number[]; novelId?: number; filter?: string }) => api.post<{ queued: number; alreadyDownloaded: number; alreadyQueued: number }>('/downloads', b),
    onSuccess: (r) => {
      toast(r.queued ? `${r.queued} chapter${r.queued > 1 ? 's' : ''} queued` : 'Already downloaded', 'success');
      invalidate();
    },
    onError,
  });
  const deleteContent = useMutation({ mutationFn: (ids: number[]) => api.del<{ deleted: number }>('/chapters/content', { ids }), onSuccess: (r) => (toast(`Deleted ${r.deleted} downloads`), invalidate()), onError });

  const chapters = useMemo(() => {
    let list = q.data?.chapters ?? [];
    if (filter === 'unread') list = list.filter((c) => !c.read);
    if (filter === 'downloaded') list = list.filter((c) => c.stored === 'download');
    return desc ? [...list].reverse() : list;
  }, [q.data, filter, desc]);
  // Volume headings when the source reports more than one volume
  const volumes = useMemo(() => {
    const all = q.data?.chapters ?? [];
    const byVol = new Map<number, number[]>();
    for (const c of all) if (c.volume != null) byVol.set(c.volume, [...(byVol.get(c.volume) ?? []), c.id]);
    return byVol.size > 1 ? byVol : null;
  }, [q.data]);

  if (q.isLoading) return <Spinner center />;
  if (q.error) return (<><TopBar title="" back /><ErrorBox error={q.error} /></>);
  const { novel, related, bookmarks } = q.data!;
  const cont = q.data!.continue;
  const selecting = selected.size > 0;
  const toggleSel = (cid: number) => setSelected((s) => {
    const n = new Set(s);
    if (n.has(cid)) n.delete(cid);
    else n.add(cid);
    return n;
  });
  const bookmarked = new Set(bookmarks.map((b) => b.chapterId));

  return (
    <>
      <TopBar title={selecting ? `${selected.size} selected` : ''} back>
        {selecting ? (
          <>
            <button className="icon-btn" title="Mark read" onClick={() => (markRead.mutate({ ids: [...selected], read: true }), setSelected(new Set()))}><CheckCheck /></button>
            <button className="icon-btn" title="Mark unread" onClick={() => (markRead.mutate({ ids: [...selected], read: false }), setSelected(new Set()))}><CircleDashed /></button>
            <button className="icon-btn" title="Download" onClick={() => (enqueue.mutate({ chapterIds: [...selected] }), setSelected(new Set()))}><Download /></button>
            <button className="icon-btn" title="Delete downloads" onClick={() => (deleteContent.mutate([...selected]), setSelected(new Set()))}><Trash2 /></button>
            <button className="icon-btn" title="Clear selection" onClick={() => setSelected(new Set())}><X /></button>
          </>
        ) : (
          <>
            <button className="icon-btn" onClick={() => refresh.mutate()} disabled={refresh.isPending} aria-label="Refresh">
              {refresh.isPending ? <Loader2 className="spin" /> : <RefreshCw />}
            </button>
            <button className="icon-btn" onClick={() => setMenu('download')} aria-label="Download"><Download /></button>
            <button className="icon-btn" onClick={() => setMenu('more')} aria-label="More"><MoreVertical /></button>
          </>
        )}
      </TopBar>

      <div className="hero">
        <HeroBackground url={novel.coverUrl} referer={novel.url} />
        <div className="hero-content">
          <div className="hero-cover"><Cover url={novel.coverUrl} title={novel.title} referer={novel.url} /></div>
          <div style={{ minWidth: 0, paddingBottom: 4 }}>
            <h1>{novel.title}</h1>
            <div className="meta">
              {novel.author && <span>{novel.author}</span>}
              <span>{NOVEL_STATUS_LABEL[novel.status] ?? novel.status} · {novel.sourceName ?? novel.sourceId}{!novel.sourceInstalled && ' (not installed)'}</span>
              <span>{novel.counts.total} chapters{novel.counts.downloaded ? ` · ${novel.counts.downloaded} downloaded` : ''}</span>
            </div>
          </div>
        </div>
      </div>

      <div className="action-bar">
        {cont ? (
          <button className="btn primary" onClick={() => nav(`/read/${cont.chapterId}`)}>
            <BookOpen /> {cont.started ? 'Continue' : 'Start reading'}
          </button>
        ) : novel.counts.total > 0 ? (
          <button className="btn primary" onClick={() => nav(`/read/${q.data!.chapters[0].id}`)}><BookOpen /> Read again</button>
        ) : null}
        <button className="btn" onClick={() => toggleLibrary.mutate(!novel.inLibrary)}>
          {novel.inLibrary ? <><HeartOff /> In library</> : <><Heart /> Add to library</>}
        </button>
        {novel.inLibrary && (
          <select className="select" style={{ width: 'auto', height: 40, borderRadius: 999 }} value={novel.readingStatus} onChange={(e) => patch.mutate({ readingStatus: e.target.value })} aria-label="Reading status">
            {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        )}
      </div>
      {cont?.started && <div className="small muted" style={{ marginTop: -8, marginBottom: 12 }}>Next: {cont.title}{cont.progress > 0 && cont.progress < 1 ? ` · ${Math.round(cont.progress * 100)}%` : ''}</div>}

      {refreshErrors.map((e, i) => (
        <div key={i} style={{ marginBottom: 12 }}>
          <ErrorBox error={e} title={e.operation === 'details' ? 'Details' : 'Chapter list'} />
        </div>
      ))}

      {novel.description && (
        <div className={`description ${expanded ? '' : 'clamped'}`} onClick={() => setExpanded(!expanded)} style={{ cursor: 'pointer' }}>
          {novel.description}
        </div>
      )}
      {(novel.genres.length > 0 || novel.tags.length > 0) && (
        <div className="tags" style={{ marginTop: 12 }}>
          {novel.genres.map((g) => <span key={g} className="tag accent">{g}</span>)}
          {novel.tags.map((t) => <span key={t} className="tag">{t}</span>)}
        </div>
      )}
      {novel.altTitles.length > 0 && <p className="small faint">Also known as: {novel.altTitles.join(' · ')}</p>}

      {related.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="small muted" style={{ marginBottom: 8 }}>Also available from</div>
          <div className="inline">
            {related.map((r) => (
              <button key={r.id} className="btn sm" onClick={() => nav(`/novel/${r.id}`)}>
                {r.sourceName ?? r.sourceId}{r.inLibrary ? ' · in library' : ''}
              </button>
            ))}
          </div>
        </div>
      )}

      {bookmarks.length > 0 && (
        <section className="section">
          <div className="section-head"><h2>Bookmarks</h2></div>
          <div className="list">
            {bookmarks.slice(0, 5).map((b) => (
              <div key={b.id} className="row clickable" onClick={() => nav(`/read/${b.chapterId}?p=${b.paragraph}`)}>
                <BookmarkIcon size={18} color="var(--accent)" />
                <div className="grow">
                  <div className="title">{b.chapterTitle}</div>
                  <div className="sub">{b.note || b.excerpt || `Paragraph ${b.paragraph + 1}`}</div>
                </div>
                <span className="faint small">{timeAgo(b.createdAt)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="section">
        <div className="section-head">
          <h2>{novel.counts.total} chapters</h2>
          <button className="icon-btn" onClick={() => setDesc(!desc)} aria-label="Reverse order">{desc ? <ArrowDownWideNarrow /> : <ArrowUpNarrowWide />}</button>
        </div>
        <div className="chips">
          {(['all', 'unread', 'downloaded'] as Filter[]).map((f) => (
            <button key={f} className={`chip ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All' : f === 'unread' ? `Unread (${novel.counts.unread})` : `Downloaded (${novel.counts.downloaded})`}
            </button>
          ))}
        </div>
        {!chapters.length ? (
          <div className="card muted small">{novel.chaptersFetchedAt ? 'No chapters match this filter.' : 'The chapter list has not been loaded. Tap refresh.'}</div>
        ) : (
          <div className="list">
            {chapters.slice(0, limit).map((c, i, shown) => (
              <Fragment key={c.id}>
              {volumes && c.volume != null && (i === 0 || shown[i - 1].volume !== c.volume) && (
                <div className="volume-head">
                  <span>Volume {formatVolume(c.volume)}</span>
                  <span className="faint small">{volumes.get(c.volume)?.length ?? 0} chapters</span>
                  <span className="spacer" />
                  <button
                    className="btn sm"
                    onClick={() => {
                      const ids = volumes.get(c.volume!) ?? [];
                      const all = ids.every((x) => selected.has(x));
                      setSelected((prev) => {
                        const next = new Set(prev);
                        for (const x of ids) all ? next.delete(x) : next.add(x);
                        return next;
                      });
                    }}
                  >
                    {(volumes.get(c.volume) ?? []).every((x) => selected.has(x)) ? 'Deselect' : 'Select'}
                  </button>
                </div>
              )}
              <div
                className={`chapter-row ${c.read ? 'read' : ''} ${selected.has(c.id) ? 'selected' : ''}`}
                onClick={() => (selecting ? toggleSel(c.id) : nav(`/read/${c.id}`))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  toggleSel(c.id);
                }}
              >
                {selecting && <input type="checkbox" checked={selected.has(c.id)} readOnly />}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="chapter-title">{c.title}</div>
                  <div className="chapter-meta">
                    {c.publishedAt && <span>{formatDate(c.publishedAt)}</span>}
                    {!c.read && c.progress > 0 && <span style={{ color: 'var(--accent)' }}>{Math.round(c.progress * 100)}%</span>}
                    {bookmarked.has(c.id) && <BookmarkIcon size={12} />}
                  </div>
                </div>
                {c.downloadStatus === 'queued' || c.downloadStatus === 'running' ? <Loader2 size={18} className="muted spin" /> : c.stored === 'download' ? <Check size={18} color="var(--good)" aria-label="Downloaded" /> : null}
                <button className="icon-btn" onClick={(e) => (e.stopPropagation(), setMenu({ chapter: c }))} aria-label="Chapter actions">
                  <MoreVertical size={18} />
                </button>
              </div>
              </Fragment>
            ))}
          </div>
        )}
        {chapters.length > limit && (
          <button className="btn block" style={{ marginTop: 12 }} onClick={() => setLimit(limit + 500)}>
            Show more ({chapters.length - limit} more)
          </button>
        )}
        <p className="hint">Tip: right-click or long-press a chapter to select several.</p>
      </section>

      {menu && typeof menu === 'object' && (
        <Sheet title={menu.chapter.title} onClose={() => setMenu(null)}>
          <button className="menu-item" onClick={() => (markRead.mutate({ ids: [menu.chapter.id], read: !menu.chapter.read }), setMenu(null))}>
            {menu.chapter.read ? <CircleDashed /> : <Check />} Mark as {menu.chapter.read ? 'unread' : 'read'}
          </button>
          <button className="menu-item" onClick={() => (markPrev.mutate(menu.chapter.id), setMenu(null))}><CheckCheck /> Mark previous chapters as read</button>
          {menu.chapter.stored === 'download' ? (
            <button className="menu-item danger" onClick={() => (deleteContent.mutate([menu.chapter.id]), setMenu(null))}><Trash2 /> Delete download</button>
          ) : (
            <button className="menu-item" onClick={() => (enqueue.mutate({ chapterIds: [menu.chapter.id] }), setMenu(null))}><Download /> Download</button>
          )}
          <button className="menu-item" onClick={() => (setSelected(new Set([menu.chapter.id])), setMenu(null))}><BookmarkPlus /> Select</button>
          <a className="menu-item" href={menu.chapter.url} target="_blank" rel="noreferrer noopener"><ExternalLink /> Open on the website</a>
        </Sheet>
      )}

      {menu === 'download' && (
        <Sheet title="Download for offline reading" onClose={() => setMenu(null)}>
          {(() => {
            const unread = q.data!.chapters.filter((c) => !c.read && c.stored !== 'download');
            return (
              <>
                <button className="menu-item" onClick={() => (enqueue.mutate({ chapterIds: unread.slice(0, 5).map((c) => c.id) }), setMenu(null))} disabled={!unread.length}><Download /> Next 5 unread chapters</button>
                <button className="menu-item" onClick={() => (enqueue.mutate({ chapterIds: unread.slice(0, 20).map((c) => c.id) }), setMenu(null))} disabled={!unread.length}><Download /> Next 20 unread chapters</button>
                <button className="menu-item" onClick={() => (enqueue.mutate({ novelId: id, filter: 'unread' }), setMenu(null))}><Download /> All unread chapters</button>
                <button className="menu-item" onClick={() => (enqueue.mutate({ novelId: id, filter: 'all' }), setMenu(null))}><Download /> Entire novel ({novel.counts.total})</button>
                {novel.counts.downloaded > 0 && (
                  <button className="menu-item danger" onClick={async () => {
                    setMenu(null);
                    if (await confirm({ title: 'Delete all downloads?', message: `${novel.counts.downloaded} chapters of ${novel.title} will be removed from this device.`, confirm: 'Delete', danger: true })) {
                      await api.del(`/novels/${id}/content?kind=download`);
                      invalidate();
                    }
                  }}><Trash2 /> Delete all downloads</button>
                )}
                <p className="hint">Downloads respect the source's rate limit and only fetch chapters you do not already have. Only download novels you are allowed to keep a copy of.</p>
              </>
            );
          })()}
        </Sheet>
      )}

      {menu === 'more' && (
        <Sheet title={novel.title} onClose={() => setMenu(null)}>
          {novel.inLibrary && <button className="menu-item" onClick={() => setMenu('categories')}><BookmarkPlus /> Categories</button>}
          <button className="menu-item" onClick={() => setMenu('export')}><FileDown /> Export…</button>
          <a className="menu-item" href={novel.url} target="_blank" rel="noreferrer noopener"><ExternalLink /> Open on the website</a>
          {novel.inLibrary && (
            <div className="menu-item" style={{ cursor: 'default' }}>
              <RefreshCw /> <span style={{ flex: 1 }}>Check for new chapters</span>
              <Switch checked={novel.updateEnabled} onChange={(v) => patch.mutate({ updateEnabled: v })} />
            </div>
          )}
        </Sheet>
      )}

      {menu === 'export' && (
        <Sheet title="Export" onClose={() => setMenu(null)}>
          <p className="muted small" style={{ marginTop: 0 }}>
            Exports include the {novel.counts.downloaded || 'stored'} chapters saved on this device, with titles, paragraph formatting and metadata. Export only content you are authorised to reproduce.
          </p>
          {(formats.data ?? [{ id: 'epub', label: 'EPUB' }]).map((f) => (
            <button
              key={f.id}
              className="menu-item"
              onClick={async () => {
                setMenu(null);
                toast(`Preparing ${f.label}…`);
                try {
                  await download(`/novels/${id}/export?format=${f.id}`);
                } catch (e) {
                  onError(e);
                }
              }}
            >
              <FileDown /> {f.label} <span className="faint small">.{f.id}</span>
            </button>
          ))}
          {formats.data && !formats.data.some((f) => f.id === 'pdf') && <p className="hint">Install Calibre on the computer running Folio to also export Kindle, PDF and Word files.</p>}
        </Sheet>
      )}

      {menu === 'categories' && (
        <Sheet title="Categories" onClose={() => setMenu(null)}>
          {!cats.data ? <Spinner /> : !cats.data.length ? (
            <p className="muted small">No categories yet. Create them from the Library screen.</p>
          ) : (
            cats.data.map((c) => (
              <label key={c.id} className="menu-item" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={novel.categories.includes(c.id)}
                  onChange={(e) => patch.mutate({ categories: e.target.checked ? [...novel.categories, c.id] : novel.categories.filter((x) => x !== c.id) })}
                />
                {c.name}
              </label>
            ))
          )}
        </Sheet>
      )}
    </>
  );
}

function formatVolume(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
