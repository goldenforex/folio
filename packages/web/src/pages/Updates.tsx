import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, CheckCheck, Download, RefreshCw } from 'lucide-react';
import { api, type UpdateEntry } from '../api';
import { Cover, Empty, ErrorBox, Spinner, TopBar, useErrorToast, useToast } from '../components/ui';
import { timeAgo, formatDate } from '../hooks';

interface UpdatesResponse {
  items: UpdateEntry[];
  unseen: number;
  running: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

export default function Updates() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const q = useQuery({ queryKey: ['updates', 'feed'], queryFn: () => api.get<UpdatesResponse>('/updates?limit=300') });
  const progress = useQuery<{ running: boolean; done: number; total: number; current?: string }>({ queryKey: ['update-progress'], queryFn: () => null as any, enabled: false });
  const running = progress.data?.running ?? q.data?.running;

  const run = useMutation({
    mutationFn: () => api.post('/updates/run', {}),
    onSuccess: () => {
      qc.setQueryData(['update-progress'], { running: true, done: 0, total: 0 });
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => undefined);
    },
    onError,
  });
  const seen = useMutation({
    mutationFn: () => api.post('/updates/seen', {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['updates'] }),
  });
  const dl = useMutation({
    mutationFn: (ids: number[]) => api.post<{ queued: number }>('/downloads', { chapterIds: ids }),
    onSuccess: (r) => toast(`${r.queued} chapters queued`, 'success'),
    onError,
  });

  const groups = new Map<string, UpdateEntry[]>();
  for (const u of q.data?.items ?? []) {
    const day = formatDate(u.foundAt);
    groups.set(day, [...(groups.get(day) ?? []), u]);
  }
  const notDownloaded = (q.data?.items ?? []).filter((u) => !u.read && u.stored !== 'download').map((u) => u.chapterId);

  return (
    <>
      <TopBar title="Updates">
        {notDownloaded.length > 0 && (
          <button className="icon-btn" onClick={() => dl.mutate(notDownloaded)} aria-label="Download unread new chapters" title="Download unread new chapters">
            <Download />
          </button>
        )}
        <button className="icon-btn" onClick={() => seen.mutate()} aria-label="Mark all as seen" title="Mark all as seen">
          <CheckCheck />
        </button>
        <button className="btn sm primary" onClick={() => run.mutate()} disabled={!!running}>
          <RefreshCw className={running ? 'spin' : ''} /> {running ? 'Checking…' : 'Check now'}
        </button>
      </TopBar>

      {running && progress.data && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="inline small" style={{ marginBottom: 8 }}>
            <span style={{ flex: 1 }} className="muted">{progress.data.current ? `Checking ${progress.data.current}` : 'Starting…'}</span>
            <span className="faint">{progress.data.done}/{progress.data.total}</span>
          </div>
          <div className="progress-bar"><div style={{ width: `${progress.data.total ? (progress.data.done / progress.data.total) * 100 : 5}%` }} /></div>
        </div>
      )}

      {q.data && (
        <p className="small faint" style={{ marginTop: 0 }}>
          {q.data.lastRunAt ? `Last checked ${timeAgo(q.data.lastRunAt)}.` : 'Not checked yet.'} {q.data.nextRunAt ? `Next automatic check ${new Date(q.data.nextRunAt).toLocaleString()}.` : 'Automatic checks are off (Settings > Updates).'}
        </p>
      )}

      {q.isLoading ? (
        <Spinner center />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : !q.data?.items.length ? (
        <Empty icon={<Bell />} title="No new chapters yet">
          Folio checks the novels in your library for new chapters on a schedule. New chapters show up here, newest first.
        </Empty>
      ) : (
        [...groups.entries()].map(([day, items]) => (
          <section key={day} className="section">
            <div className="section-head"><h2 className="small muted" style={{ fontSize: 13.5 }}>{day}</h2></div>
            <div className="list">
              {items.map((u) => (
                <div key={u.id} className="row clickable" onClick={() => nav(`/read/${u.chapterId}`)}>
                  <div className="thumb" onClick={(e) => (e.stopPropagation(), nav(`/novel/${u.novelId}`))}>
                    <Cover url={u.coverUrl} title="" />
                  </div>
                  <div className="grow">
                    <div className="title" style={{ opacity: u.read ? 0.55 : 1 }}>{u.novelTitle}</div>
                    <div className="sub">{u.chapterTitle}</div>
                  </div>
                  {u.stored === 'download' ? <span className="tag good">Offline</span> : null}
                  {!u.seen && !u.read && <span className="dot" />}
                </div>
              ))}
            </div>
          </section>
        ))
      )}
    </>
  );
}
