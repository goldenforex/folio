import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, Download, History as HistoryIcon, Link2, Puzzle, Search } from 'lucide-react';
import { api, describeCrawlerChoice, type CrawlerChoice, type HomeData, type Novel } from '../api';
import { CoverCard, Empty, ErrorBox, Spinner, TopBar, useErrorToast, useToast } from '../components/ui';
import { timeAgo } from '../hooks';

export default function Home() {
  const nav = useNavigate();
  const onError = useErrorToast();
  const [url, setUrl] = useState('');
  const { data, error, isLoading } = useQuery({ queryKey: ['home'], queryFn: () => api.get<HomeData>('/home') });
  const toast = useToast();
  const open = useMutation({
    mutationFn: (u: string) => api.post<{ novel: Novel; crawler?: CrawlerChoice }>('/novels/open', { url: u }),
    onSuccess: (r) => {
      // say which crawler read the novel when it was chosen just now (not for an installed source)
      const note = r.crawler && r.crawler.via !== 'installed' ? describeCrawlerChoice(r.crawler) : '';
      if (note) toast(note, r.crawler?.fallback ? 'error' : 'info');
      nav(`/novel/${r.novel.id}`);
    },
    onError,
  });

  if (isLoading) return <Spinner center />;
  if (error) return <ErrorBox error={error} />;
  const d = data!;
  const problems = d.sources.filter((s) => s.enabled && (s.broken || s.lastError));
  const noSources = d.sources.length === 0;

  return (
    <>
      <TopBar title="Folio">
        <button className="icon-btn" onClick={() => nav('/history')} aria-label="History">
          <HistoryIcon />
        </button>
        <button className="icon-btn" onClick={() => nav('/discover')} aria-label="Search">
          <Search />
        </button>
      </TopBar>

      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) open.mutate(url.trim());
        }}
      >
        <label className="label" htmlFor="open-url">
          Open a novel from a link
        </label>
        <div className="inline" style={{ flexWrap: 'nowrap' }}>
          <input id="open-url" className="input" placeholder="https://… novel page URL" value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" />
          <button className="btn primary" disabled={!url.trim() || open.isPending}>
            {open.isPending ? <Spinner /> : <Link2 />} Open
          </button>
        </div>
        <div className="hint">Installed sources handle their own sites. Other sites are read with automatic extraction.</div>
      </form>

      {noSources && (
        <div className="section">
          <Empty icon={<Puzzle />} title="Install a source to get started" action={<button className="btn primary" onClick={() => nav('/extensions')}>Browse extensions</button>}>
            Sources are plugins that know how to read a website. Install one from the bundled repository, or create your own from any site.
          </Empty>
        </div>
      )}

      {d.continueReading.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2>Continue reading</h2>
            <Link to="/history">History</Link>
          </div>
          <div className="shelf">
            {d.continueReading.map((h) => (
              <CoverCard
                key={h.novelId}
                title={h.novelTitle}
                coverUrl={h.coverUrl}
                sub={h.target ? h.target.title : 'Finished'}
                progress={h.progress < 1 ? h.progress : undefined}
                onClick={() => (h.target ? nav(`/read/${h.target.chapterId}`) : nav(`/novel/${h.novelId}`))}
              />
            ))}
          </div>
        </section>
      )}

      {problems.length > 0 && (
        <section className="section">
          <div className="error-box">
            <div className="head">
              <AlertTriangle />
              <div>
                <div className="msg">
                  <strong>{problems.length === 1 ? 'A source reported a problem' : `${problems.length} sources reported problems`}</strong>
                </div>
                {problems.slice(0, 3).map((p) => (
                  <div key={p.id} className="small muted" style={{ marginTop: 4 }}>
                    <Link to={`/extensions/${encodeURIComponent(p.id)}`} style={{ color: 'var(--text)', fontWeight: 600 }}>
                      {p.name}
                    </Link>
                    : {p.broken ?? p.lastError}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      <section className="section">
        <div className="section-head">
          <h2>Recent updates</h2>
          <Link to="/updates">{d.unseenUpdates ? `${d.unseenUpdates} new` : 'All updates'}</Link>
        </div>
        {d.updates.length ? (
          <div className="list">
            {d.updates.slice(0, 6).map((u) => (
              <div key={u.id} className="row clickable" onClick={() => nav(`/read/${u.chapterId}`)}>
                {!u.read && <span className="dot" />}
                <div className="grow">
                  <div className="title">{u.novelTitle}</div>
                  <div className="sub">{u.chapterTitle}</div>
                </div>
                <span className="faint small">{timeAgo(u.foundAt)}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="card muted small">New chapters of novels in your library appear here after an update check.</div>
        )}
      </section>

      <section className="section">
        <div className="section-head">
          <h2>Your library</h2>
          <Link to="/library">Open</Link>
        </div>
        <div className="stat-grid">
          <div className="stat">
            <div className="n">{d.stats.novels}</div>
            <div className="l">Novels</div>
          </div>
          <div className="stat">
            <div className="n">{d.stats.read}</div>
            <div className="l">Chapters read</div>
          </div>
          <div className="stat">
            <div className="n">{Math.max(0, d.stats.chapters - d.stats.read)}</div>
            <div className="l">Unread chapters</div>
          </div>
          <Link to="/downloads" className="stat">
            <div className="n inline">
              {d.stats.downloaded}
              {d.downloads.queued + d.downloads.running > 0 && <Download size={16} color="var(--accent)" />}
            </div>
            <div className="l">Downloaded{d.downloads.queued + d.downloads.running > 0 ? ` · ${d.downloads.queued + d.downloads.running} in queue` : ''}</div>
          </Link>
        </div>
      </section>
    </>
  );
}
